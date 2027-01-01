import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Factory, store, type Host, type Task } from '../src/controller.ts';
import { git, head, fullScope } from '../src/git.ts';
import { unitReview } from '../src/group.ts';
import { openFactoryTeam } from '../../pi-swarm/src/team.ts';

const report = {
  proposal: '核查上限',
  risk: '缺实现',
  verify: '对照',
  evidence: [{ path: 'src/test', quote: '2000' }],
};
const result = {
  kind: 'research' as const,
  summary: '先测量',
  candidates: [{ proposal: '对照', evidence: ['src/test'], tradeoff: '缺实测', verification: '比较延迟' }],
  missingEvidence: ['缺实测'],
  nextActions: ['运行基准'],
};
const audit = { omissions: [], questions: [], evidenceRequests: [] };
function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'factory-replay-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'vortex');
  mkdirSync(join(repo, 'src'), { recursive: true });
  git(repo, 'init', '-q');
  for (const name of ['src/test', 'src/doc', 'src/cli', 'config', 'src/handler'])
    writeFileSync(
      join(repo, name),
      name === 'config' ? 'PRIVATE_MARK' : name === 'src/handler' ? 'maxResults:2000' : '2000',
    );
  git(repo, 'add', '.');
  git(repo, '-c', 'user.name=Test', '-c', 'user.email=t@test.invalid', 'commit', '-qm', 'fixture');
  const base = head(repo),
    panel = { second: 'test/b', send: ['.'] },
    goal = '组织专家团自主规划 vortex 下一轮迭代';
  const calls: string[] = [],
    prompts: string[] = [],
    responses: unknown[] = [];
  const host: Host = {
    progress() {},
    confirm: async () => false,
    panel: {
      open: openFactoryTeam,
      async ask(member, stage, prompt, _, charge) {
        charge();
        calls.push(stage + member);
        prompts.push(prompt);
        return JSON.stringify(report);
      },
    },
    async ask(role, prompt, _, charge) {
      charge();
      calls.push(role);
      prompts.push(prompt);
      const v = responses.shift();
      if (v instanceof Error) throw v;
      return typeof v === 'string' ? v : JSON.stringify(v);
    },
  };
  const f = new Factory(root, repo, 'test/a', host, t.signal, undefined, {
    scope: fullScope,
    base,
    budget: 10,
    panel,
  });
  mkdirSync(f.dir);
  const task = f.task;
  task.goal = goal;
  task.used = 7;
  task.pending = {
    goal,
    evidence: { scope: fullScope, paths: ['src/test', 'src/doc', 'src/cli', 'config'] },
    experts: {
      scope: fullScope,
      panel,
      reports: { 'proposal:A': report, 'proposal:B': report, 'challenge:A': report, 'challenge:B': report },
    },
  };
  const file = join(f.dir, 'task.json');
  const save = () => store(file, task);
  save();
  const open = (budget = 10, scope = fullScope) =>
    new Factory(root, repo, 'test/a', host, t.signal, task.id, { scope, base, budget, panel });
  const disk = (): Task => JSON.parse(readFileSync(file, 'utf8'));
  return { open, goal, task, calls, prompts, responses, disk, save, root, repo, base, host };
}
test('历史 7/10：空步骤纠正后研究可查，不重复专家，不进入开发', async (t) => {
  const x = fixture(t);
  x.responses.push({ steps: [] }, result, audit);
  const job = x.open();
  await job.design(x.goal);
  assert.deepEqual(x.calls, ['design', 'design', 'challenge']);
  assert.equal(x.disk().used, 10);
  assert.equal(x.disk().phase, '研究完成');
  assert.equal(existsSync(job.task.site.work), false);
  await assert.rejects(job.approve(1, 'deliver'));
  assert.throws(() =>
    unitReview(
      {
        id: job.task.id,
        repo: x.repo,
        base: x.base,
        version: 0,
        dependsOn: [],
        state: '待核实',
        readOnly: false,
      },
      job,
    ),
  );
});
test('反查传输中断，恢复只补反查', async (t) => {
  const x = fixture(t);
  x.responses.push(result, new Error('断网'), audit);
  await assert.rejects(x.open().design(x.goal), /断网/);
  await x.open().design(x.goal);
  assert.deepEqual(x.calls, ['design', 'challenge', 'challenge']);
  assert.equal(x.disk().used, 10);
});
test('收窄授权后所有外发材料排除旧报告、反馈和候选', async (t) => {
  const x = fixture(t);
  const p = x.task.pending!;
  p.draft = { round: 1, feedback: 'PRIVATE_MARK', candidate: { ...result, summary: 'PRIVATE_MARK' } };
  p.experts!.reports['proposal:A'] = { ...report, proposal: 'PRIVATE_MARK' };
  x.save();
  x.responses.push(result, audit);
  await x.open(15, { read: ['src'], send: ['src'] }).design(x.goal);
  assert.deepEqual(x.calls, ['proposalA', 'proposalB', 'design', 'challenge']);
  assert.doesNotMatch(x.prompts.join(' '), /PRIVATE_MARK/);
});
test('补证改变公共材料时重评双方，额度不够交付阶段建议', async (t) => {
  for (const budget of [10, 17]) {
    const x = fixture(t);
    x.responses.push(
      result,
      { ...audit, evidenceRequests: ['maxResults handler'] },
      { search: 'maxResults' },
      { read: ['src/handler'] },
      result,
      audit,
    );
    await x.open(budget).design(x.goal);
    assert.equal(x.disk().used, budget === 10 ? 9 : 15);
    assert.equal(x.disk().phase, budget === 10 ? '阶段建议' : '研究完成');
    if (budget === 17) {
      assert.equal(x.calls.filter((c) => c.startsWith('proposal')).length, 2);
      assert.match(x.prompts.at(-1)!, /src\/handler/);
    }
  }
});
test('反查缺实测不搜索，业务问题优先于源码补证', async (t) => {
  const x = fixture(t);
  x.responses.push(result, { ...audit, questions: ['确认业务'], evidenceRequests: ['handler'] });
  await x.open(18).design(x.goal);
  assert.equal(x.calls.length, 2);
  assert.equal(x.disk().phase, '待决策');
});
test('配置仓只补充主模型旁证，不改项目合同或重发专家', async (t) => {
  const x = fixture(t);
  mkdirSync(join(x.repo, '.pi'));
  const cfg = {
    files: ['src/test'],
    probes: [{ script: 'src/doc', scenario: 'test', id: 'a', before: 1, expected: 2 }],
    budget: 20,
  };
  writeFileSync(join(x.repo, '.pi/factory.json'), JSON.stringify(cfg));
  git(x.repo, 'add', '.');
  git(x.repo, '-c', 'user.email=test@test', '-c', 'user.name=test', 'commit', '-qm', 'config');
  const base = head(x.repo);
  const f = new Factory(x.root, x.repo, 'test/a', x.host, t.signal, undefined, {
    base,
    scope: fullScope,
    budget: 20,
    intent: 'research',
    panel: { second: 'test/b', send: ['src/test'] },
  });
  x.responses.push(
    result,
    { ...audit, evidenceRequests: ['maxResults'] },
    { read: ['src/handler'] },
    result,
    audit,
  );
  await f.design(x.goal);
  assert.equal(x.calls.filter((c) => c.startsWith('proposal')).length, 2);
  assert.match(x.prompts.at(-1)!, /src\/handler/);
  assert.deepEqual(JSON.parse(readFileSync(join(x.repo, '.pi/factory.json'), 'utf8')), cfg);
  const job = new Factory(x.root, x.repo, 'test/a', x.host, t.signal, undefined, {
    base,
    scope: fullScope,
    budget: 20,
    intent: 'delivery',
  });
  x.responses.push(
    result,
    { ...audit, evidenceRequests: ['配置旁证'], omissions: ['核实配置取值'] },
    { read: ['config'] },
    {
      subject: '修复',
      behavior: '对照',
      design: 'PRIVATE_MARK',
      questions: [],
      steps: [{ id: 's', goal: '修复', files: ['src/test'], checks: ['a'], dependsOn: [], done: '验证' }],
    },
    audit,
  );
  const rev = await job.design('修复');
  assert.ok('plan' in rev);
  assert.deepEqual(rev.blockers, []);
  assert.deepEqual(rev.supplementalSources, ['config']);
  assert.match(x.prompts.at(-2)!, /核实配置取值/);
  const scope = { read: ['src', '.pi'], send: ['src', '.pi'] };
  const resumed = new Factory(x.root, x.repo, 'test/a', x.host, t.signal, job.task.id, {
    base,
    scope,
    budget: 20,
  });
  const sent = x.calls.length;
  await assert.rejects(resumed.approve(1, 'deliver'), /config/);
  assert.equal(x.calls.length, sent);
  assert.equal(existsSync(resumed.task.site.work), false);
});
test('首轮已读材料在第二轮中断后保留，继续调查时不丢失', async (t) => {
  const x = fixture(t);
  delete x.task.pending!.evidence;
  delete x.task.pending!.experts;
  x.save();
  x.responses.push({ read: ['src/test'] }, new Error('断网'), { done: true }, result, audit);
  await assert.rejects(x.open(20).design(x.goal), /断网/);
  assert.deepEqual(x.disk().pending?.inquiry?.paths, ['src/test']);
  await x.open(20).design(x.goal);
  assert.match(x.prompts[2], /2000/);
  assert.equal(x.disk().phase, '研究完成');
});
test('补证命中后暂停，恢复只读不重搜；传输中断不自动重派', async (t) => {
  const x = fixture(t);
  x.responses.push(
    result,
    { ...audit, evidenceRequests: ['maxResults'] },
    { search: 'maxResults' },
    { read: ['src/handler'] },
    result,
    audit,
  );
  x.host.event = (e) => {
    if (e.stage === 'supplement' && e.action === 'read') throw Error('停在搜索后');
  };
  await assert.rejects(x.open(17).design(x.goal), /停在搜索后/);
  assert.deepEqual(x.disk().pending?.extra?.list, ['src/handler']);
  delete x.host.event;
  await x.open(17).design(x.goal);
  assert.equal(x.disk().used, 15);
  assert.match(x.prompts[3], /禁止再次搜索/);
  const y = fixture(t);
  y.responses.push(result, { ...audit, evidenceRequests: ['maxResults'] }, new Error('断网'));
  await assert.rejects(y.open(17).design(y.goal), /断网/);
  await y.open(17).design(y.goal);
  assert.equal(y.disk().used, 10);
  assert.equal(y.disk().phase, '阶段建议');
});
test('初查命中后进入读取，末轮不再搜索；只更新受影响的 B', async (t) => {
  const x = fixture(t);
  x.task.used = 1;
  delete x.task.pending!.experts;
  delete x.task.pending!.evidence;
  x.save();
  x.responses.push(
    { list: 'src' },
    { read: ['src/test'] },
    { read: ['src/doc'] },
    { read: ['src/cli'] },
    result,
    { ...audit, evidenceRequests: ['maxResults'], reassess: ['B'] },
    { search: 'maxResults' },
    { read: ['src/handler'] },
    result,
    audit,
  );
  await x.open(14).design(x.goal);
  assert.match(x.prompts[1], /禁止再次搜索/);
  assert.doesNotMatch(x.prompts[3], /"search"/);
  assert.equal(x.disk().used, 14);
  assert.deepEqual(
    x.calls.filter((c) => c.startsWith('proposal')),
    ['proposalA', 'proposalB', 'proposalB'],
  );
});
test('同现场交付预留实施和终审：余三次拒绝，余四次才允许综合', async (t) => {
  const x = fixture(t);
  x.task.intent = 'delivery';
  x.save();
  await assert.rejects(x.open().design(x.goal), /至少需 4 次请求，剩余 3 次，差 1 次/);
  assert.deepEqual(x.calls, []);
  x.responses.push(result, audit);
  await x.open(11).design(x.goal);
  assert.equal(x.disk().phase, '交付待补证');
  assert.equal(x.disk().version, 0);
});
test('空候选说明缺口；现有证据可修正时只重做综合反查', async (t) => {
  const x = fixture(t);
  x.responses.push(result, { ...audit, omissions: ['缺实测依据'] }, { ...result, candidates: [] }, audit);
  await x.open(11).design(x.goal);
  assert.deepEqual(x.calls, ['design', 'challenge', 'design', 'challenge']);
  assert.equal(x.disk().phase, '待补证');
  assert.match(x.prompts[2], /缺实测依据/);
});
test('补证无命中不追加读取，已用机会持久化', async (t) => {
  const x = fixture(t);
  x.responses.push(result, { ...audit, evidenceRequests: ['未知实现'] }, { search: 'absent-xyz' });
  const study = await x.open(17).design(x.goal);
  assert.ok('result' in study);
  assert.equal(study.pending.supplemented, true);
  assert.equal(x.calls.length, 3);
  assert.equal(x.disk().phase, '阶段建议');
});
test('补证无命中仍可用本轮余下机会修订已知遗漏', async (t) => {
  const x = fixture(t);
  x.responses.push(
    result,
    { ...audit, omissions: ['删除未实测的结论'], evidenceRequests: ['未知实现'] },
    { search: 'missing-abc' },
    result,
    audit,
  );
  await x.open(17).design(x.goal);
  assert.match(x.prompts[3], /删除未实测的结论/);
  assert.equal(x.calls.length, 5);
});
test('实测流程：读文件、搜索、再次搜索后仍保留一轮取证，无分歧直接交付', async (t) => {
  const x = fixture(t);
  x.task.used = 1;
  delete x.task.pending!.experts;
  delete x.task.pending!.evidence;
  x.save();
  x.responses.push(
    { read: ['src/test'] },
    { search: 'maxResults' },
    { list: 'src' },
    { read: ['src/handler'] },
    result,
    audit,
  );
  await x.open(10).design(x.goal);
  assert.match(x.prompts[3], /src\/handler/);
  assert.match(x.prompts[4], /maxResults:2000/);
  assert.equal(x.disk().used, 9);
  assert.equal(x.disk().phase, '研究完成');
});
test('余额只够反查时已有方案保留为阶段建议，不空转重写', async (t) => {
  const x = fixture(t);
  x.responses.push(result, { ...audit, omissions: ['核实耗时口径'] });
  const rev = await x.open(9).design(x.goal);
  assert.ok('result' in rev);
  assert.equal(x.disk().phase, '阶段建议');
  assert.equal(rev.audit.omissions[0], '核实耗时口径');
  assert.equal(x.calls.length, 2);
});
test('连续无效，恢复也不追加第三次综合', async (t) => {
  const x = fixture(t);
  x.responses.push('bad', { ...result, steps: [] });
  await assert.rejects(x.open().design(x.goal));
  await assert.rejects(x.open(14).design(x.goal));
  assert.equal(x.calls.length, 2);
});
