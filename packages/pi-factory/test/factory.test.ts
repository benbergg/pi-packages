import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Factory, type Host } from '../src/controller.ts';
import { apply, git, head, prepare, readBase, stage } from '../src/git.ts';
import { draft, order, type Contract, type Plan } from '../src/plan.ts';
import { compare, schedule } from '../src/vortex.ts';
import { claim, summary } from '../extensions/factory.ts';

const contract: Contract = {
  budget: 20,
  files: ['value.json'],
  probes: [{ id: 'rows', script: 'check.mjs', scenario: '只返回两行', before: [1, 2, 3], expected: [1, 2] }],
};
const step = {
  id: 'one',
  goal: '只返回所选数据',
  files: ['value.json'],
  dependsOn: [],
  checks: ['rows'],
  done: '仅 1,2',
};
const plan: Plan = {
  subject: '只导出勾选项',
  behavior: '选 2/120 只导出 2',
  design: '按已选 ID 查询',
  questions: [],
  steps: [step],
};
const edit = (oldText: string, newText: string) => ({ path: 'value.json', oldText, newText });
function fixture(t: TestContext, c = contract) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'pi-factory-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  mkdirSync(join(repo, '.pi'), { recursive: true });
  git(repo, 'init', '-q');
  git(repo, 'config', 'user.name', 'Test');
  git(repo, 'config', 'user.email', 'test@example.invalid');
  writeFileSync(join(repo, 'value.json'), '[1,2,3]');
  writeFileSync(
    join(repo, 'check.mjs'),
    `import { readFileSync } from 'node:fs';console.log(readFileSync('value.json','utf8'))`,
  );
  writeFileSync(
    join(repo, 'exists.mjs'),
    `import {existsSync} from 'node:fs';console.log(existsSync('extra.json'))`,
  );
  if (c.vortex)
    writeFileSync(
      join(repo, 'trial.mjs'),
      `import {execFileSync} from 'node:child_process';
    const {order,operations}=JSON.parse(process.argv[2]);
    console.log(JSON.stringify(order.map(({trees})=>trees.map(tree=>{
      const value=Number(execFileSync('git',['show',tree+':speed.txt']));
      return {tree,instance:'browser'+tree,build:'build'+tree,reset:true,observed:${JSON.stringify(c.vortex.expected)},
        ...(operations?{loadedTree:tree,entry:'/build/'+tree+'/'+operations.entry,page:operations.page,operations:value}:{ms:value})};
    }))));`,
    );
  if (c.vortex) writeFileSync(join(repo, 'speed.txt'), '100');
  writeFileSync(join(repo, '.pi/factory.json'), JSON.stringify(c));
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'test: 初始化');
  const base = head(repo);
  const calls: string[] = [];
  const host: Host = {
    async ask(role, prompt, signal, charge) {
      charge();
      calls.push(role);
      return JSON.stringify(
        {
          design: plan,
          challenge: { omissions: [], questions: [] },
          implement: { edits: [edit('[1,2,3]', '[1,2]')] },
          review: { findings: [] },
        }[role],
      );
    },
    async confirm() {
      return true;
    },
    progress() {},
  };
  const open = (id?: string) => new Factory(root, repo, 'test', host, new AbortController().signal, id);
  const f = open();
  return { root, repo, host, calls, base, open, f };
}

const experiment = {
  script: 'trial.mjs',
  pairs: 4,
  warmup: 1,
  rounds: 2,
  expected: { refs: 1, ax: 2, marked: 41, click: 'target', readback: 'ok' },
};

test('配对差而非分位数相减；保留慢样、排除预热，实例混用与样本不足不可采信', () => {
  const raw = schedule(experiment, 'a', 'b').map(({ trees }, i) =>
    trees.map((tree) => ({
      tree,
      build: tree,
      instance: tree,
      reset: true,
      observed: experiment.expected,
      ms: (tree === 'a' ? [1, 10, 20, 30, 40] : [200, 19, 9, 39, 29])[i],
    })),
  );
  const check = () => compare(experiment, 'a', 'b', raw);
  assert.deepEqual(check(), { status: 'rejected', reason: '未达双降', p50: -11, p95: 9 });
  raw[1][0].instance = 'b';
  assert.equal(check().status, 'unverified');
  raw.pop();
  assert.equal(check().status, 'unverified');
});

test('固定样本模拟实验：100→80→90 只交付 80，最终重新对比 100', async (t) => {
  const { f, host, base, repo } = fixture(t, {
    ...contract,
    files: ['speed.txt'],
    vortex: experiment,
    probes: [{ ...contract.probes[0], expected: contract.probes[0].before }],
  });
  const ask = host.ask;
  let count = 0;
  host.ask = async (role, ...args) => {
    if (role === 'design') return JSON.stringify({ ...plan, steps: [{ ...step, files: ['speed.txt'] }] });
    if (role === 'implement')
      return JSON.stringify({
        edits: [{ path: 'speed.txt', oldText: count ? '80' : '100', newText: count++ ? '90' : '80' }],
      });
    return ask(role, ...args);
  };
  await f.design('优化耗时');
  await f.approve(1, 'deliver');
  assert.equal(git(f.task.site.work, 'show', 'HEAD:speed.txt'), '80');
  const request = JSON.parse(readFileSync(join(f.task.evidence!, 'request.json'), 'utf8'));
  assert.equal(request.control, git(repo, 'rev-parse', `${base}^{tree}`).trim());
  assert.equal(request.candidate, git(f.task.site.work, 'rev-parse', 'HEAD^{tree}').trim());
  assert.equal(count, 2);
});

for (const reach of [true, false])
  test(`逐轮保留与独立终验：100→90${reach ? '→80 达标即停' : ' 未达标不提交'}`, async (t) => {
    const { f, host, base } = fixture(t, {
      ...contract,
      files: ['speed.txt'],
      vortex: {
        ...experiment,
        rounds: reach ? 3 : 1,
        operations: { minSaved: 2, targetPercent: 20, page: 'http://127.0.0.1/', entry: 'mcp.js' },
        expected: { pages: [['1'], ['2']], staleBlocked: true, retries: 1 },
      },
      probes: [{ ...contract.probes[0], expected: contract.probes[0].before }],
    });
    const ask = host.ask;
    let current = 100;
    host.ask = async (role, ...args) => {
      if (role === 'design') return JSON.stringify({ ...plan, steps: [{ ...step, files: ['speed.txt'] }] });
      if (role === 'implement') {
        const oldText = String(current);
        current -= 10;
        return JSON.stringify({ edits: [{ path: 'speed.txt', oldText, newText: String(current) }] });
      }
      return ask(role, ...args);
    };
    await f.design('减少操作');
    if (reach) {
      await f.approve(1, 'deliver');
      assert.equal(git(f.task.site.work, 'show', 'HEAD:speed.txt'), '80');
    } else {
      await assert.rejects(f.approve(1, 'deliver'), /未达到最终降幅/);
      assert.equal(head(f.task.site.work), base);
      assert.equal(f.task.delivery, undefined);
    }
    assert.equal(f.task.experiment?.round, reach ? 2 : 1);
    assert.equal(JSON.parse(readFileSync(join(f.task.evidence!, 'request.json'), 'utf8')).final, true);
  });

test('实验退化不改交付工作树，不生成优化提交', async (t) => {
  const { f, host, base } = fixture(t, {
    ...contract,
    files: ['speed.txt'],
    vortex: { ...experiment, rounds: 1 },
    probes: [{ ...contract.probes[0], expected: contract.probes[0].before }],
  });
  const ask = host.ask;
  host.ask = async (role, ...args) => {
    if (role === 'design') return JSON.stringify({ ...plan, steps: [{ ...step, files: ['speed.txt'] }] });
    if (role === 'implement')
      return JSON.stringify({ edits: [{ path: 'speed.txt', oldText: '100', newText: '120' }] });
    return ask(role, ...args);
  };
  await f.design('优化耗时');
  await assert.rejects(f.approve(1, 'deliver'), /未达标/);
  assert.equal(head(f.task.site.work), base);
  assert.equal(git(f.task.site.work, 'status', '--porcelain'), '');
  assert.equal(f.task.delivery, undefined);
});

test('准备中断仅遗留本任务基线分支时重用，无恢复意图不接管', (t) => {
  const { f, repo, base } = fixture(t);
  const site = f.task.site;
  git(repo, 'branch', site.branch, base);
  assert.throws(() => prepare(site, false), /不能接管/);
  prepare(site, true);
  assert.equal(head(site.work), base);
});

test('独立反查发现遗漏，重拟后仍有业务歧义不得代选', async () => {
  let n = 0;
  const result = await draft(
    async (role) =>
      role === 'design'
        ? JSON.stringify(plan)
        : JSON.stringify({
            omissions: n++ ? [] : ['遗漏空集合 400'],
            questions: ['同页换筛选，隐藏选择是否清空？'],
          }),
    '导出',
    '',
    contract,
  );
  assert.equal(n, 2);
  assert.match(result.plan.questions[0], /筛选/);
});

test('计划准入拒绝循环、漏验及虚构的验证入口', (t) => {
  assert.throws(() => order({ ...plan, steps: [{ ...step, dependsOn: ['one'] }] }, contract), /循环/);
  assert.throws(() => order({ ...plan, steps: [{ ...step, checks: [] }] }, contract), /漏验/);
  const { repo, base } = fixture(t, {
    ...contract,
    probes: [{ ...contract.probes[0], script: 'missing.mjs' }],
  });
  assert.match(readBase(repo, base).blockers[0], /missing/);
});

test('只确认或旧版批准不创建分支；用户未跟踪文件不会被静默接续', async (t) => {
  const { f, repo, open } = fixture(t, { ...contract, files: ['value.json', 'new.ts'] });
  writeFileSync(join(repo, 'new.ts'), 'user');
  const first = await f.design('接着做');
  assert.ok('plan' in first);
  assert.match(summary(f, first), /new.ts/);
  await assert.rejects(f.approve(1, 'deliver'), /缺少/);
  await f.approve(1, 'design');
  const stale = open(f.task.id);
  await f.design('只做设计');
  await assert.rejects(stale.approve(1, 'deliver'), /过期/);
  assert.equal(existsSync(f.task.site.work), false);
  assert.equal(git(repo, 'branch', '--list', f.task.site.branch), '');
});

test('文件边界：拒绝绝对路径、同仓越界、外链与新文件链接祖先', (t) => {
  const { root, repo } = fixture(t);
  symlinkSync(repo, join(root, 'linked'));
  for (const path of [
    'linked/value.json',
    'linked/new.txt',
    '../other',
    join(repo, 'value.json'),
    '.git/config',
  ]) {
    assert.throws(() => apply(root, { ...contract, files: [path] }, [{ path, oldText: '', newText: 'bad' }]));
  }
  assert.throws(() => apply(repo, contract, [{ path: 'check.mjs', oldText: '', newText: 'bad' }]), /未授权/);
  assert.equal(readFileSync(join(repo, 'value.json'), 'utf8'), '[1,2,3]');
});

test('授权一次 → 基线 → 真实进程观察 → 独立审核 → 单提交；回执前恢复不重复提交', async (t) => {
  const { f, repo, base, calls, open } = fixture(t);
  await f.design('修复');
  await f.approve(1, 'deliver');
  assert.equal(f.task.phase, '已交付');
  assert.deepEqual(calls, ['design', 'challenge', 'implement', 'review']);
  assert.equal(head(repo), base);
  assert.equal(git(repo, 'status', '--porcelain'), '');
  const { work } = f.task.site;
  const commit = head(work);
  assert.equal(git(work, 'show', 'HEAD:value.json'), '[1,2]');
  assert.equal(git(work, 'rev-parse', 'HEAD^').trim(), base);
  delete f.task.delivery!.commit;
  f.save('提交');
  const restored = open(f.task.id);
  await restored.approve(1, 'deliver');
  assert.equal(restored.task.delivery?.commit, commit);
  assert.equal(head(work), commit);
});

test('提交钩子改写已验文件时不得直接报交付', async (t) => {
  const { f, repo } = fixture(t);
  writeFileSync(
    join(repo, '.git/hooks/pre-commit'),
    '#!/bin/sh\necho "[3,2,1]" > value.json\ngit add value.json\n',
    { mode: 0o755 },
  );
  await f.design('修复');
  await assert.rejects(f.approve(1, 'deliver'), /最终候选/);
  assert.ok(f.task.delivery?.commit);
  assert.notEqual(f.task.phase, '已交付');
});

test('额度只剩一次时，阻止后续模型请求和旧版批准', async (t) => {
  const { f } = fixture(t, { ...contract, budget: 3 });
  await f.design('修复');
  assert.equal(f.task.used, 2);
  await assert.rejects(f.design('改预期'), /额度/);
  assert.equal(f.task.used, 3);
  await assert.rejects(f.approve(1, 'deliver'), /过期/);
  assert.equal(existsSync(f.task.site.work), false);
});

test('已知缺检查入口不允许全量开工', async (t) => {
  const { f } = fixture(t, {
    ...contract,
    probes: [{ ...contract.probes[0], script: 'browser-unavailable.mjs' }],
  });
  const rev = await f.design('导出');
  assert.ok('plan' in rev);
  assert.match(summary(f, rev), /基线缺少 browser/);
  await assert.rejects(f.approve(1, 'deliver'), /缺少开工前提/);
  await f.approve(1, 'design');
  assert.equal(existsSync(f.task.site.work), false);
});

test('检查进程成功但观察值错误：不解锁后继，独立项可完成，禁止整单提交', async (t) => {
  const { f, host, base } = fixture(t, {
    ...contract,
    files: ['value.json', 'extra.json'],
    probes: [
      ...contract.probes,
      { id: 'exists', script: 'exists.mjs', scenario: '产物存在', before: false, expected: true },
    ],
  });
  const ask = host.ask;
  let attempts = 0;
  host.ask = async (role, ...args) => {
    if (role === 'design')
      return JSON.stringify({
        ...plan,
        steps: [
          step,
          { ...step, id: 'dependent', dependsOn: ['one'] },
          { ...step, id: 'independent', files: ['extra.json'], checks: ['exists'] },
        ],
      });
    if (role !== 'implement') return ask(role, ...args);
    attempts++;
    if (args[0].includes('"id":"independent"'))
      return JSON.stringify({ edits: [{ path: 'extra.json', oldText: '', newText: 'true' }] });
    return JSON.stringify({ edits: [edit('[1,2,3]', ' [1,2,3]')] });
  };
  await f.design('修复');
  await assert.rejects(f.approve(1, 'deliver'), /未完成：one、dependent/);
  assert.deepEqual(f.task.done, ['independent']);
  assert.equal(attempts, 3);
  assert.equal(head(f.task.site.work), base);
});

test('两步交付剩 3 次时首步失败不能用下一步或终审的额度补修', async (t) => {
  const { host, f } = fixture(t);
  f.task.intent = 'delivery';
  f.task.budget = 5;
  const ask = host.ask;
  let patches = 0;
  host.ask = async (role, prompt, signal, charge) => {
    if (role === 'design') {
      charge();
      return JSON.stringify({ ...plan, steps: [step, { ...step, id: 'two', dependsOn: ['one'] }] });
    }
    if (role === 'implement') {
      charge();
      patches++;
      return JSON.stringify({ edits: [edit('[1,2,3]', ' [1,2,3]')] });
    }
    return ask(role, prompt, signal, charge);
  };
  await f.design('修复');
  await assert.rejects(f.approve(1, 'deliver'), /补修额度不足/);
  assert.equal(patches, 1);
  assert.equal(f.task.used, 3);
});

test('工作树额外文件不能混入候选', (t) => {
  const { f } = fixture(t);
  prepare(f.task.site, false);
  writeFileSync(join(f.task.site.work, 'extra.txt'), 'unapproved');
  assert.throws(() => stage(f.task.site, contract), /未授权/);
});

test('阶段停止不提交；修改预期并重批后复用现场、重验并自动交付', async (t) => {
  const { f, base, calls, host } = fixture(t);
  await f.design('修复');
  await f.approve(1, 'verify');
  assert.equal(head(f.task.site.work), base);
  const old = f.task.evidence;
  const ask = host.ask;
  host.ask = async (role, ...args) =>
    role === 'implement' ? JSON.stringify({ edits: [edit('[1,2]', '[2,1]')] }) : ask(role, ...args);
  await f.design('改为降序', [[2, 1]]);
  await assert.rejects(f.approve(1, 'deliver'), /过期/);
  await f.approve(2, 'deliver');
  assert.notEqual(f.task.evidence, old);
  assert.equal(git(f.task.site.work, 'show', 'HEAD:value.json'), '[2,1]');
  assert.equal(calls.filter((c) => c === 'review').length, 2);
  assert.equal(f.task.phase, '已交付');
});

test('无效审核与未核实反例不能放行', async (t) => {
  for (const result of [
    '{}',
    JSON.stringify({ findings: [{ check: 'rows', trigger: 'A', consequence: 'B' }] }),
  ]) {
    const { f, host, base } = fixture(t);
    const ask = host.ask;
    host.ask = async (role, ...args) => (role === 'review' ? result : ask(role, ...args));
    await f.design('修复');
    await assert.rejects(f.approve(1, 'deliver'));
    assert.equal(head(f.task.site.work), base);
  }
});

test('同一任务由一个会话独占，结束后允许重新恢复', async (t) => {
  const { root, f } = fixture(t);
  const release = claim(root, f.task.id);
  try {
    await f.design('修复');
    assert.throws(() => claim(root, f.task.id), /另一会话/);
  } finally {
    release();
  }
  claim(root, f.task.id)();
});

test('根据本版预期重新判断有无差异', async (t) => {
  const p = contract.probes[0];
  const { f } = fixture(t);
  const same = await f.design('无变化', [p.before]);
  assert.ok('plan' in same);
  assert.match(same.blockers.join(), /差异/);
  await assert.rejects(f.approve(1, 'deliver'), /缺少/);
  const unchanged = fixture(t, { ...contract, probes: [{ ...p, expected: p.before }] }).f;
  const changed = await unchanged.design('有变化', [p.expected]);
  assert.ok('plan' in changed);
  assert.deepEqual(changed.blockers, []);
});

test('多一行即失败；自动补修写入后中止验证，恢复先验现有修复，不额外请求改写', async (t) => {
  const { f, host, open } = fixture(t, { ...contract, manual: ['布局'] });
  const stop = new AbortController();
  f.signal = stop.signal;
  host.progress = () => {
    if (edits === 2 && f.task.phase === '验证') stop.abort();
  };
  let edits = 0,
    approvals = 0;
  const ask = host.ask;
  host.ask = async (role, ...args) =>
    role === 'implement'
      ? JSON.stringify({ edits: [edits++ ? edit('[1,2,4]', '[1,2]') : edit('[1,2,3]', '[1,2,4]')] })
      : ask(role, ...args);
  host.confirm = async () => {
    approvals++;
    assert.equal(edits, 2);
    return true;
  };
  await f.design('修复');
  await assert.rejects(f.approve(1, 'deliver'), /abort/i);
  assert.equal(f.task.attempt, 1);
  assert.equal(approvals, 0);
  const resumed = open(f.task.id);
  await resumed.approve(1, 'deliver');
  assert.equal(edits, 2);
  assert.equal(approvals, 1);
});
