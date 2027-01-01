import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openFactoryTeam } from '../../pi-swarm/src/team.ts';
import { consult, panelMinimum, type PanelHost, type Reports } from '../src/experts.ts';
import { Factory, type Host } from '../src/controller.ts';
import { git, head, fullScope } from '../src/git.ts';

const panel = { second: 'test/b', send: ['shared'] };
const opinion = (proposal: string, quote = 'rows') =>
  JSON.stringify({ proposal, risk: '遗漏', verify: '行数', evidence: [{ path: 'shared', quote }] });
function group(ask: PanelHost['ask'], signal = new AbortController().signal) {
  const progress: string[] = [];
  const calls: string[] = [];
  const reports: Reports = {};
  const options: Parameters<typeof consult>[0] = {
    task: 'id',
    goal: '优化',
    base: 'sha',
    files: { shared: 'rows', secret: 'SENTINEL' },
    scope: fullScope,
    panel,
    primary: 'test/a',
    host: { open: openFactoryTeam, ask },
    signal,
    reports,
    progress: (line) => progress.push(line),
    charge: (stage, member) => calls.push(`${stage}:${member}`),
    save() {},
    archiveLate() {
      assert.fail('正常回报不应进入迟到档案');
    },
  };
  return { options, progress, calls };
}

test('独立提案只用共同材料，交叉阶段可见双方提案，引用回查，汇合只传进度', async () => {
  const { options, progress, calls } = group(async (member, stage, prompt, _, charge) => {
    charge();
    assert.doesNotMatch(prompt, /SENTINEL|secret/);
    if (stage === 'proposal') assert.doesNotMatch(prompt, /PRIVATE/);
    else for (const id of ['A', 'B']) assert.ok(prompt.includes(`PRIVATE-${id}`));
    return opinion(`PRIVATE-${member}`);
  });
  await consult(options);
  assert.deepEqual(calls, ['proposal:A', 'proposal:B', 'challenge:A', 'challenge:B']);
  assert.doesNotMatch(progress.join(''), /PRIVATE/);
  assert.match(progress.at(-1)!, /4\/4/);
  assert.equal(panelMinimum(true, false), 8);
  await assert.rejects(consult({ ...options, primary: panel.second }), /不同模型/);
  await assert.rejects(consult({ ...options, files: { secret: 'SENTINEL' } }), /共同/);
});

test('流式暂停等清理、取消排队、迟到结果不入账，恢复只补缺失成员', async () => {
  const stop = new AbortController();
  let begin!: () => void, finish!: () => void;
  const begun = new Promise<void>((resolve) => {
    begin = resolve;
  });
  const cleanup = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const { options, calls, progress } = group(async (member, stage, _, signal, charge) => {
    charge();
    if (member === 'B' && stage === 'proposal' && signal === stop.signal) {
      begin();
      await cleanup;
      return opinion('迟到');
    }
    return opinion(member);
  }, stop.signal);
  const late: string[] = [];
  options.archiveLate = (_, stage, member, raw) => late.push(`${stage}:${member}:${raw}`);
  const running = consult(options);
  await begun;
  stop.abort();
  assert.equal(calls.length, 2);
  assert.match(progress.at(-1)!, /进行中/);
  finish();
  await assert.rejects(running, /abort/i);
  assert.deepEqual(Object.keys(options.reports), ['proposal:A']);
  assert.deepEqual(late, [`proposal:B:${opinion('迟到')}`]);
  assert.match(progress.at(-1)!, /取消/);
  await consult({ ...options, signal: new AbortController().signal });
  assert.deepEqual(calls, ['proposal:A', 'proposal:B', 'proposal:B', 'challenge:A', 'challenge:B']);
  assert.equal(options.reports['proposal:B']?.proposal, 'B');
});

test('恢复 6/10 的提案失败：只重发 B 和两次质疑，宿主从共同材料还原准确引文', async () => {
  const path = 'shared/阶段计划.md';
  const line = '  目标：`query` 返回结果保持完整。';
  const { options, calls } = group(async (member, stage, prompt, _, charge) => {
    charge();
    assert.doesNotMatch(prompt, /SENTINEL/);
    assert.ok(prompt.includes(`F1:3 ${line}`));
    if (stage === 'challenge') assert.ok(prompt.includes(line));
    return JSON.stringify({ proposal: member, risk: '遗漏', verify: '对照', evidence: [{ ref: 'F1:3' }] });
  });
  options.files = { secret: 'SENTINEL', [path]: `标题\r\n\r\n${line}\r\n` };
  options.reports['proposal:A'] = {
    proposal: '保留',
    risk: '遗漏',
    verify: '对照',
    evidence: [{ path, quote: '标题' }],
  };
  assert.equal(panelMinimum(false, true, options.reports, false), 3);
  assert.equal(panelMinimum(false, true, options.reports, false, false, true, true), 5);
  await consult(options);
  assert.deepEqual(calls, ['proposal:B', 'challenge:A', 'challenge:B']);
  assert.deepEqual(options.reports['proposal:B']?.evidence, [{ path, quote: line }]);
});

test('引用不存在、空行或夹带伪造引文时不放行', async () => {
  for (const entry of [{ ref: 'F2:1' }, { ref: 'F1:2' }, { ref: 'F1:1', quote: '虚构' }]) {
    const { options, calls } = group(async (_, __, ___, ____, charge) => {
      charge();
      return JSON.stringify({ proposal: '提案', risk: '风险', verify: '核查', evidence: [entry] });
    });
    options.files.shared = 'rows\n  ';
    await assert.rejects(consult(options), /引用|结构化/);
    assert.deepEqual(calls, ['proposal:A']);
    assert.deepEqual(options.reports, {});
  }
});

test('成员异常、伪造引用均不释放后续请求', async () => {
  for (const fail of [true, false]) {
    const { options, progress, calls } = group(async (_, __, ___, ____, charge) => {
      charge();
      if (fail) throw Error('断开');
      return opinion('猜测', '虚构');
    });
    await assert.rejects(consult(options), fail ? /断开/ : /引用/);
    assert.deepEqual(calls, ['proposal:A']);
    assert.match(progress.at(-1)!, /失败/);
  }
});

test('配置仓 6/8 差额在传输前阻止，恢复后只补缺失，统一账本保护终审', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'factory-panel-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  mkdirSync(join(repo, '.pi'), { recursive: true });
  git(repo, 'init', '-q');
  writeFileSync(join(repo, 'shared'), 'rows');
  writeFileSync(join(repo, 'probe.mjs'), 'console.log(1)');
  writeFileSync(
    join(repo, '.pi/factory.json'),
    JSON.stringify({
      files: ['shared'],
      budget: 10,
      probes: [{ id: 'sum', script: 'probe.mjs', scenario: 'sum', before: 1, expected: 2 }],
    }),
  );
  git(repo, 'add', '.');
  git(
    repo,
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.invalid',
    '-c',
    'core.hooksPath=/dev/null',
    'commit',
    '-qm',
    'test: 基线',
  );
  const calls: string[] = [];
  const host: Host = {
    panel: {
      open: openFactoryTeam,
      async ask(member, stage, prompt, _, charge) {
        charge();
        calls.push(`${stage}:${member}`);
        assert.doesNotMatch(prompt, /probe.mjs/);
        if (calls.length === 2) throw Error('连接中断');
        return opinion(member);
      },
    },
    async ask(role, prompt, _, charge) {
      charge();
      calls.push(role);
      if (role === 'design') {
        assert.match(prompt, /challenge:B/);
        return JSON.stringify({
          subject: 'sum',
          behavior: 'sum',
          design: '按原文核实',
          questions: [],
          steps: [{ id: '1', files: ['shared'], dependsOn: [], goal: 'sum', done: '2', checks: ['sum'] }],
        });
      }
      return '{"omissions":[],"questions":[]}';
    },
    confirm: async () => true,
    progress() {},
  };
  const open = (budget: number, id?: string) =>
    new Factory(root, repo, 'test/a', host, t.signal, id, {
      scope: fullScope,
      panel,
      budget,
      base: head(repo),
    });
  const f = open(6);
  await assert.rejects(f.design('sum'), /8.*6/);
  assert.equal(calls.length, 0);
  await assert.rejects(open(10, f.task.id).design('sum'), /连接中断/);
  const resumed = open(10, f.task.id);
  const rev = await resumed.design('sum');
  assert.ok('plan' in rev);
  assert.equal(Object.keys(rev.experts!.reports).length, 4);
  assert.deepEqual(calls, [
    'proposal:A',
    'proposal:B',
    'proposal:B',
    'challenge:A',
    'challenge:B',
    'design',
    'challenge',
  ]);
  const race = await Promise.allSettled([1, 2, 3].map(() => resumed.ask('implement', 'edit')));
  assert.equal(race.filter((r) => r.status === 'fulfilled').length, 2);
  await resumed.ask('review', 'final');
  const disk = JSON.parse(readFileSync(join(f.dir, 'task.json'), 'utf8'));
  assert.equal(disk.used, 10);
  assert.equal(calls.length, disk.requests.length);
  assert.deepEqual(
    disk.requests.slice(0, 5).map((r: { model: string }) => r.model),
    ['test/a', 'test/b', 'test/b', 'test/a', 'test/b'],
  );
});
