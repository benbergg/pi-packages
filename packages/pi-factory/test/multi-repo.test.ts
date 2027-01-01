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
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Factory, type Host } from '../src/controller.ts';
import { git, head } from '../src/git.ts';
import { groupPlan, runGroup, Group, unitReview } from '../src/group.ts';

function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'factory-group-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  async function unit(name: string, condition = 'true') {
    const repo = join(root, name);
    mkdirSync(join(repo, '.pi'), { recursive: true });
    git(repo, 'init', '-q');
    git(repo, 'config', 'user.name', 'Fixture');
    git(repo, 'config', 'user.email', 'fixture@example.invalid');
    git(repo, 'config', 'core.hooksPath', join(repo, '.git/hooks'));
    writeFileSync(join(repo, 'value'), 'old');
    writeFileSync(
      join(repo, 'probe.mjs'),
      `import {readFileSync} from 'node:fs';console.log(JSON.stringify(readFileSync('value','utf8').startsWith('new')))`,
    );
    writeFileSync(
      join(repo, 'joint.mjs'),
      `import {readFileSync,appendFileSync} from 'node:fs';const deps=JSON.parse(process.argv[2]);const inputs=deps.map(d=>readFileSync(d.dir+'/value','utf8'));appendFileSync(${JSON.stringify(join(root, name + '.log'))},inputs.join(',')+'\\n');console.log(JSON.stringify(${condition}));`,
    );
    writeFileSync(
      join(repo, '.pi/factory.json'),
      JSON.stringify({
        files: ['value'],
        budget: 18,
        probes: [{ id: 'value', script: 'probe.mjs', scenario: 'new', before: false, expected: true }],
      }),
    );
    git(repo, 'add', '.');
    git(repo, 'commit', '-qm', 'test: 单元基线');
    const calls: string[] = [];
    const prompts: string[] = [];
    const host: Host = {
      async ask(role, prompt, __, charge) {
        prompts.push(prompt);
        charge();
        calls.push(role);
        return JSON.stringify(
          {
            design: {
              subject: '更新值',
              behavior: 'old 到 new',
              design: '替换值',
              questions: [],
              steps: [
                { id: 'one', goal: '更新', files: ['value'], checks: ['value'], done: 'new', dependsOn: [] },
              ],
            },
            challenge: { omissions: [], questions: [] },
            implement: { edits: [{ path: 'value', oldText: 'old', newText: 'new' }] },
            review: { findings: [] },
          }[role],
        );
      },
      confirm: async () => true,
      progress() {},
    };
    const open = (id?: string) => new Factory(root, repo, 'test/a', host, t.signal, id);
    const f = open();
    await f.design(name);
    return { f, id: f.task.id, repo, calls, prompts, reopen: () => open(f.task.id) };
  }
  return {
    root,
    unit,
    log: (name: string) =>
      readFileSync(join(root, name + '.log'), 'utf8')
        .trim()
        .split('\n'),
  };
}
function hook(repo: string, body: string) {
  writeFileSync(join(repo, '.git/hooks/pre-commit'), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
}
function run(root: string, g: Group, units: Factory[], mode: 'deliver' | 'verify' = 'deliver') {
  return runGroup(root, g, new Map(units.map((f) => [f.task.id, f])), mode, () => {});
}

test('研究中和报告落盘后均拒绝旧批准；同域交接只用于新设计，旧组单失效', async t => {
  const { root, unit } = fixture(t);
  const a = await unit('A'), b = await unit('B');
  const group = new Group(root, `${a.id} @${b.id}`);
  const { f, prompts } = a;
  const version = f.task.version;
  await f.approve(version, 'design');
  f.task.intent = 'research';
  f.task.pending = { goal: '规划更新', director: { paths: [] } };
  const check = async () => {
    await assert.rejects(f.approve(version, 'deliver'), /过期/);
    assert.throws(() => unitReview(group.units[0], f), /尚未完成设计/);
    assert.equal(existsSync(f.task.site.work), false);
  };
  f.save('设计与反查');
  await check();
  delete f.task.pending;
  f.task.currentResearch = 'research.json';
  const path = join(f.dir, f.task.currentResearch);
  const scope = { read: ['.'], send: ['.'] };
  const handoff = { invariants: ['保持接口'], decisions: [], ruledOut: [{ route: '重复索引' }], verificationSpecs: [{ metric: '对照指标' }] };
  for (const [source, visible] of [[{ scope, result: { handoff } }, true],
    [{ scope: { read: ['value'], send: ['value'] }, result: { handoff } }, false],
    [{ scope, result: {} }, false]] as const) {
    f.task.currentResearch = 'research.json';
    writeFileSync(path, JSON.stringify({ base: f.task.site.base, ...source }));
    f.save('研究完成');
    if (visible) await check();
    f.task.intent = 'delivery';
    const start = prompts.length;
    await f.design('更新');
    for (const prompt of prompts.slice(start))
      for (const text of ['保持接口', '重复索引', '对照指标']) assert.equal(prompt.includes(text), visible);
    assert.throws(() => unitReview(group.units[0], f), /变化/);
  }
  await f.approve(f.task.version, 'deliver');
  assert.equal(f.task.phase, '已交付');
});

test('拓扑排序拒绝循环、重名、遗漏与非任务输入', () => {
  const a = 'aaaaaaaa-aaa',
    b = 'bbbbbbbb-bbb';
  assert.deepEqual(
    groupPlan(`${b}:${a} ${a}`).map((x) => x.id),
    [a, b],
  );
  for (const invalid of [`${a}:${b} ${b}:${a}`, `${a} ${a}`, `${a} ${b}:cccccccc-ccc`, `${a} ../work`])
    assert.throws(() => groupPlan(invalid));
});

test('A→A′ 复核提交并重验 A′+B，独立单元只验一次；只读依赖不建分支', async (t) => {
  const { root, unit, log } = fixture(t);
  const a = await unit('A'),
    b = await unit('B'),
    c = await unit('C'),
    r = await unit('R');
  hook(a.repo, 'printf new-prime >value && git add value');
  const g = new Group(root, `${b.id}:${a.id} ${a.id} @${r.id} ${c.id}:${r.id}`);
  await run(root, g, [a.f, b.f, c.f, r.f]);
  assert.equal(g.phase, '已交付');
  assert.deepEqual(log('B'), ['new', 'new-prime']);
  assert.deepEqual(log('C'), ['old']);
  assert.equal(a.calls.filter((x) => x === 'review').length, 2);
  assert.equal(c.calls.filter((x) => x === 'review').length, 1);
  assert.equal(existsSync(r.f.task.site.work), false);
  assert.equal(git(r.repo, 'branch', '--list', 'fix/*'), '');
  assert.equal(git(a.repo, 'status', '--porcelain'), '');
  assert.ok(existsSync(join(root, g.id, 'receipt.json')));
});

test('只批准组合验证不产生提交；任务方案变化后旧组单不能交付', async (t) => {
  const { root, unit } = fixture(t);
  const a = await unit('A'),
    b = await unit('B');
  const g = new Group(root, `@${a.id} ${b.id}:${a.id}`);
  await run(root, g, [a.f, b.f], 'verify');
  assert.equal(g.phase, '组合验证通过，未新增提交');
  assert.equal(head(b.f.task.site.work), b.f.task.site.base);
  assert.equal(existsSync(join(root, g.id, 'receipt.json')), false);
  await b.f.design('新版本');
  await assert.rejects(run(root, Group.resume(root, g.id), [a.reopen(), b.reopen()]), /重新组单/);
  assert.equal(head(b.f.task.site.work), b.f.task.site.base);
});

test('下游失败保留上游；重启对账后不重复提交或请求上游模型', async (t) => {
  const { root, unit, log } = fixture(t);
  const a = await unit('A'),
    b = await unit('B');
  hook(b.repo, 'exit 1');
  const g = new Group(root, `${a.id} ${b.id}:${a.id}`);
  await assert.rejects(run(root, g, [a.f, b.f]));
  assert.equal(g.phase, '部分完成');
  assert.ok(!existsSync(join(root, g.id, 'receipt.json')));
  const commit = head(a.f.task.site.work),
    count = a.calls.length;
  hook(b.repo, 'exit 0');
  const restored = Group.resume(root, g.id);
  await run(root, restored, [a.reopen(), b.reopen()]);
  assert.equal(restored.phase, '已交付');
  assert.equal(a.calls.length, count);
  assert.equal(head(a.f.task.site.work), commit);
  assert.equal(git(b.f.task.site.work, 'rev-list', '--count', 'HEAD'), '2\n');
  assert.ok(log('B').every((x) => x === 'new'));
});

test('钩子改变组合且复验失败，不提交下游；环境缺失仅报告独立验证', async (t) => {
  const { root, unit } = fixture(t);
  const a = await unit('A'),
    b = await unit('B', `inputs[0]==='new'`);
  const g = new Group(root, `${a.id} ${b.id}:${a.id}`);
  hook(a.repo, 'printf new-prime >value && git add value');
  await assert.rejects(run(root, g, [a.f, b.f]), /组合检查失败/);
  assert.equal(g.phase, '部分完成');
  assert.equal(head(b.f.task.site.work), b.f.task.site.base);
  const missing = new Group(root, `${a.id} ${b.id}:${a.id}=absent.mjs`);
  await assert.rejects(run(root, missing, [a.reopen(), b.reopen()], 'verify'), /未验证/);
  assert.notEqual(missing.phase, '已交付');
  assert.equal(head(b.f.task.site.work), b.f.task.site.base);
});
