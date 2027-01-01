import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Factory } from '../src/controller.ts';
import { git, head, fullScope } from '../src/git.ts';
import { baselineReader } from '../src/research.ts';

const goal = '规划性能与可靠性';
const targets = ['性能', '可靠性'];
const clean = { omissions: [], questions: [], evidenceRequests: [] };
const dispute = { ...clean, evidenceRequests: ['计量不足以证明产品慢，查实际入口'] };
const inspect = (...actions: object[]) => ({ kind: 'inspect', targets, question: '核查查询路径', actions });
const read = (path: string) => inspect({ kind: 'read', paths: [path] });
const initial = read('a/000.ts');
function candidate(ref = 'a/000.ts:1', summary = '先改计量') {
  const evidence = [ref];
  return {
    kind: 'finish', targets, ruledOut: [], invariants: ['保持只读'], mapping: [{ targets, metric: '排除等待后比较 p95' }],
    coverage: targets.map(target => ({ target, status: 'verified', finding: summary, evidence })),
    result: { kind: 'research', summary,
      candidates: [{ proposal: summary, evidence, tradeoff: '影响', verification: '对照' }],
      missingEvidence: [], nextActions: [] },
  };
}
function setup(t: TestContext, replies: unknown[], budget = 12) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'director-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'product');
  mkdirSync(join(repo, 'a'), { recursive: true });
  mkdirSync(join(repo, 'z'));
  for (let i = 0; i < 101; i++)
    writeFileSync(join(repo, 'a', `${String(i).padStart(3, '0')}.ts`), 'const timer = 1000');
  writeFileSync(join(repo, 'z/query.ts'), 'const indexed = true');
  git(repo, 'init', '-q');
  git(repo, 'add', '.');
  git(repo, '-c', 'user.name=Test', '-c', 'user.email=test@test', 'commit', '-qm', 'base');
  const base = head(repo);
  writeFileSync(join(repo, 'z/query.ts'), 'WORKSPACE_ONLY');
  const prompts: string[] = [];
  const roles: string[] = [];
  function open(scope = fullScope) {
    return new Factory(root, repo, 'openai-codex/a', {
      ask: async (role, prompt, _, charge) => {
        charge();
        prompts.push(prompt);
        roles.push(role);
        const r = replies.shift();
        if (r instanceof Error) throw r;
        assert.notEqual(r, undefined, '意外请求');
        return JSON.stringify(r);
      }, confirm: async () => assert.fail('研究不能触发开发'), progress() {},
    }, new AbortController().signal, '01234567-abc', { base, scope, budget, intent: 'research' });
  }
  const f = open();
  f.task.pending = { goal, director: { paths: [] } };
  return { f, open, prompts, roles, repo, base };
}

test('评测候选被反查否定后，主控可越过首批百项、改查产品反证并重排', async t => {
  const x = setup(t, [initial, candidate(), dispute,
    inspect({ kind: 'list', directory: 'z' }, { kind: 'search', directory: '.', needle: 'indexed' }),
    read('z/query.ts'), candidate('z/query.ts:1', '撤回新增索引建议'), clean], 7);
  const result = await x.f.design(goal);
  assert.ok('result' in result);
  assert.equal(result.result.summary, '撤回新增索引建议');
  assert.match(x.prompts[0], /"z\/"/);
  assert.match(x.prompts[3], /计量不足/);
  assert.match(x.prompts[4], /z\/query.ts/);
  assert.match(x.prompts[5], /indexed = true/);
  assert.doesNotMatch(x.prompts.join(''), /WORKSPACE_ONLY/);
  assert.deepEqual(x.roles, ['design', 'design', 'challenge', 'design', 'design', 'design', 'challenge']);
  assert.equal(x.f.task.phase, '研究完成');
  assert.equal(x.f.task.used, 7);
  assert.equal(x.f.task.version, 0);
  assert.equal(existsSync(x.f.task.site.work), false);
  const r = baselineReader(x.repo, x.base, fullScope);
  assert.equal(r.browse('a', 80).entries.length, 21);
  assert.equal(r.browse('.', 40, 'timer').next, 80);
});

test('超过四轮后仍可自主取证；专项任务直接读一次即交付', async t => {
  const x = setup(t, [inspect({ kind: 'list', directory: 'a' }),
    inspect({ kind: 'list', directory: 'a', offset: 40 }),
    inspect({ kind: 'list', directory: 'a', offset: 80 }), initial,
    read('z/query.ts'), candidate('z/query.ts:1'), clean], 7);
  await x.f.design(goal);
  assert.equal(x.f.task.used, 7);
  assert.match(x.prompts[5], /indexed = true/);
  const y = setup(t, [initial, candidate(), clean], 3);
  await y.f.design(goal);
  assert.equal(y.f.task.phase, '研究完成');
  assert.equal(y.f.task.used, 3);
  assert.doesNotMatch(y.prompts.join(''), /indexed = true/);
});

test('反查最后一次提出异议不冒充完成，也不追加请求', async t => {
  const { f } = setup(t, [initial, candidate(), dispute], 3);
  await f.design(goal);
  assert.equal(f.task.phase, '阶段建议');
  assert.equal(JSON.parse(readFileSync(join(f.dir, f.task.currentResearch!), 'utf8')).result.handoff, undefined);
  assert.match(f.task.reason!, /异议/);
  assert.equal(f.task.used, 3);
});

test('交接不能省略台账，正文与台账不符时依据反查修订并保留历史', async t => {
  const { ruledOut: _, ...missing } = candidate();
  const x = setup(t, [initial, missing], 3);
  await assert.rejects(x.f.design(goal), /结构化结果无效/);
  assert.equal(x.f.task.currentResearch, undefined);
  const prior = { route: '直接推算耗时', reason: '计时含等待', evidence: ['a/000.ts:1'] };
  const deferred = { route: '新增索引', reason: '现有测量无法定位瓶颈', evidence: ['a/000.ts:1'] };
  const draft = { ...candidate(), result: { ...candidate().result, summary: '暂缓新增索引' } };
  const y = setup(t, [initial, { ...draft, ruledOut: [prior] }, { ...clean, omissions: ['暂缓新增索引漏记'] },
    { ...draft, ruledOut: [deferred] }, clean], 5);
  const report = await y.f.design(goal);
  assert.ok('result' in report);
  assert.match(y.prompts[2], /对照正文和累计 ruledOut/);
  assert.match(y.prompts[3], /暂缓新增索引漏记/);
  assert.deepEqual(report.result.handoff?.ruledOut, [prior, deferred]);
});

test('中期核验中断后仅恢复核验，证伪台账进入终审及落盘交接', async t => {
  const ruledOut = [{ route: '重复索引', reason: '已建索引', evidence: ['z/query.ts:1'] }];
  const x = setup(t, [initial, { kind: 'critique', ranking: '先加索引', targets },
    new Error('中断'), dispute, read('z/query.ts'), { ...candidate(), ruledOut }, clean], 7);
  await assert.rejects(x.f.design(goal), /中断/);
  const f = x.open();
  await f.design(goal);
  assert.deepEqual(x.roles, ['design', 'design', 'challenge', 'challenge', 'design', 'design', 'challenge']);
  assert.match(x.prompts[4], /计量不足/);
  assert.match(x.prompts[6], /重复索引/);
  const { result } = JSON.parse(readFileSync(join(f.dir, f.task.currentResearch!), 'utf8'));
  assert.deepEqual(result.handoff, {
    decisions: [{ proposal: '先改计量', targets, evidence: ['a/000.ts:1'] }],
    invariants: ['保持只读'], ruledOut,
    verificationSpecs: [{ proposal: '先改计量', method: '对照', metric: '排除等待后比较 p95' }],
  });
});

test('中期核验不能侵占收尾，证伪及目标映射不能伪造', async t => {
  const x = setup(t, [initial, { kind: 'critique', targets, ranking: '先加索引' }, candidate(), clean], 4);
  await x.f.design(goal);
  assert.deepEqual(x.roles, ['design', 'design', 'design', 'challenge']);
  assert.match(x.prompts[2], /中期核验仅一次/);
  const y = setup(t, [initial, { ...candidate(), ruledOut: [{ route: '路线', reason: '理由', evidence: ['z/query.ts:1'] }] },
    { ...candidate(), mapping: [] }]);
  await assert.rejects(y.f.design(goal), /mapping/);
  assert.match(y.prompts[2], /排除路线必须引用/);
});

test('候选先落盘，反查中断需显式恢复，不重新调查或综合', async t => {
  const x = setup(t, [initial, candidate(), new Error('断开'), clean], 4);
  await assert.rejects(x.f.design(goal), /断开/);
  assert.equal(x.f.task.used, 3);
  const restored = x.open();
  await restored.design(goal);
  assert.deepEqual(x.roles, ['design', 'design', 'challenge', 'challenge']);
  assert.equal(restored.task.phase, '研究完成');
});

test('权限收窄后清除旧候选、报告、线索及正文，越权读取在本地拒绝', async t => {
  const x = setup(t, [read('z/query.ts'), candidate('z/query.ts:1', 'PRIVATE'), new Error('中断'),
    initial, candidate(), clean]);
  await assert.rejects(x.f.design(goal), /中断/);
  const scope = { read: ['a'], send: ['a'] };
  const f = x.open(scope);
  await f.design(goal);
  assert.doesNotMatch(x.prompts.slice(3).join(''), /PRIVATE|indexed|z\//);
  assert.throws(() => baselineReader(x.repo, x.base, scope).read(['z/query.ts']), /未授权/);
});

test('拒绝未读证据、越界行号和静默删除目标，连续错误不继续扣费', async t => {
  const x = setup(t, [initial, candidate('z/query.ts:1'), candidate('a/000.ts:2')]);
  await assert.rejects(x.f.design(goal), /有效行号/);
  assert.equal(x.f.task.used, 3);
  const y = setup(t, [initial, { ...candidate(), targets: ['性能'] }], 3);
  await assert.rejects(y.f.design(goal), /不得删除/);
  assert.equal(y.f.task.currentResearch, undefined);
});
