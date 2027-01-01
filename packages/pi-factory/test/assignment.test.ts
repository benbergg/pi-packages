import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openResearchTeam } from '../../pi-swarm/src/research-team.ts';
import { runAssignment, scopeAlignment, type Assignment, type Crew } from '../src/experts.ts';
import { fullScope, git, head } from '../src/git.ts';
import { runResearch, type DirectorState } from '../src/director.ts';

const shared = { read: ['src'], send: ['src'] };
const read = { kind: 'inspect', actions: [{ kind: 'read', paths: ['src/a.ts'] }] };
const report = { kind: 'report' as const, conclusion: '已查证', evidence: ['src/a.ts:1'], limit: '未实测' };
function setup(t: TestContext, replies: object[]) {
  const repo = mkdtempSync(join(tmpdir(), 'member-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  mkdirSync(join(repo, 'src'));
  writeFileSync(join(repo, 'src/a.ts'), 'baseline');
  writeFileSync(join(repo, 'private.ts'), 'PRIVATE');
  git(repo, 'init', '-q');
  git(repo, 'add', '.');
  git(repo, '-c', 'user.name=Test', '-c', 'user.email=test@test', 'commit', '-qm', 'base');
  writeFileSync(join(repo, 'src/a.ts'), 'DIRTY');
  const job: Assignment = { mode: 'investigate', model: 'test/b', taskId: 'T1', attempt: 1, used: 0,
    question: 'PRIVATE', acceptance: 'PRIVATE', inputs: ['PRIVATE'], maxRequests: 2, status: 'running' };
  const prompts: string[] = [];
  const crew: Crew = { open: openResearchTeam, scopes: { 'test/b': fullScope },
    candidates: async () => [{ provider: 'test', model: 'b', quota: 'available', windows: [], contextWindow: 128000 }],
    send: async (_, prompt, _signal, charge) => {
      charge(); prompts.push(prompt);
      return JSON.stringify(replies.shift());
    } };
  const control = new AbortController();
  const input: Parameters<typeof runAssignment>[0] = { repo, base: head(repo), primary: 'test/a', scope: fullScope, crew, job,
    signal: control.signal, handoff: [], remaining: () => 5 - job.used, charge() {} };
  return { input, prompts, control, job, crew };
}

test('派工自由文本、交接及反向报告按来源域拦截，不发送不扣费', async t => {
  const { input, prompts, crew, job } = setup(t, []);
  crew.scopes[job.model] = shared;
  input.handoff = [{ finding: 'PRIVATE', lines: { 'private.ts:1': 'PRIVATE' } }];
  assert.equal(scopeAlignment(['src/a.ts', 'private.ts'], shared), 'narrower');
  assert.equal(scopeAlignment(['private.ts'], shared), 'disjoint');
  await assert.rejects(runAssignment(input), /派工上下文/);
  input.scope = shared;
  crew.scopes[job.model] = fullScope;
  await assert.rejects(runAssignment(input), /成员回报来源/);
  assert.equal(prompts.length, 0);
  assert.equal(job.used, 0);
});

test('固定提交取证，末次仅能汇报，伪造引用和越过子预算均被拒绝', async t => {
  const x = setup(t, [read, read]);
  await assert.rejects(runAssignment(x.input), /结构化结果无效/);
  assert.equal(x.job.used, 2);
  assert.match(x.prompts[1], /最后一次/);
  assert.match(x.prompts[1], /baseline/);
  assert.doesNotMatch(x.prompts[1], /DIRTY/);
  const y = setup(t, [read, { ...report, evidence: ['private.ts:1'] }]);
  await assert.rejects(runAssignment(y.input), /未读/);
  const z = setup(t, [read, report]);
  z.input.remaining = () => 3;
  await assert.rejects(runAssignment(z.input), /预留|保留/);
  assert.equal(z.job.used, 0);
});

test('续次调用重新核实模型额度；撤销后的迟到响应不入报告', async t => {
  const x = setup(t, [read, report]);
  const available = x.crew.candidates;
  x.crew.candidates = async () => x.job.used ? [] : available();
  await assert.rejects(runAssignment(x.input), /额度已耗尽/);
  assert.equal(x.job.used, 1);
  const y = setup(t, []);
  y.crew.send = async (_job, _prompt, _signal, charge) => {
    charge(); y.control.abort(); return JSON.stringify(report);
  };
  await assert.rejects(runAssignment(y.input), { name: 'AbortError' });
  assert.equal(y.job.used, 1);
  assert.equal(y.job.report, undefined);
});

test('单次对抗复核必须异构且有已验收证据，不能临时取证', async t => {
  const { input, prompts, job } = setup(t, [report]);
  job.mode = 'challenge'; job.maxRequests = 1;
  await assert.rejects(runAssignment(input), /已验收证据/);
  input.handoff = [{ finding: '核实', lines: { 'src/a.ts:1': 'baseline' } }];
  await assert.rejects(runAssignment({ ...input, primary: job.model }), /不同模型/);
  await assert.rejects(runAssignment({ ...input, handoff: [{ finding: '核实', lines: { 'src/a.ts:1': '伪造' } }] }), /固定基线/);
  assert.deepEqual(await runAssignment(input), report);
  assert.equal(prompts.length, 1);
  assert.doesNotMatch(prompts[0], /private.ts|"kind":"inspect"/);
});

test('待验收重启只剩两次不请求；三次可裁决和收尾，拒绝后不得冒充协作完成', async t => {
  for (const verdict of ['accept', 'reject'] as const) {
    const { input, crew, job, prompts } = setup(t, []);
    const state: DirectorState = { paths: ['src/a.ts'], team: { required: true, distinct: true, shared: ['.'],
      jobs: [{ ...job, status: 'reported', report }] } };
    const targets = ['规划'];
    const replies = [{ kind: 'delegate', targets, action: { kind: verdict, taskId: 'T1', attempt: 1,
      ...(verdict === 'accept' ? { handoff: '核实' } : { reason: '证据不足' }) } },
      { kind: 'finish', targets, ruledOut: [], mapping: [], invariants: [],
        coverage: [{ target: '规划', status: 'limited', finding: '缺失', evidence: report.evidence }],
        result: { kind: 'research', summary: '需补证', candidates: [], missingEvidence: ['缺失'], nextActions: ['查证'] } },
      { omissions: [], questions: [], evidenceRequests: [] }];
    let left = 2;
    const run = () => runResearch({ ...input, goal: '规划', state, remaining: () => left,
      ask: async () => { left--; return JSON.stringify(replies.shift()); }, event() {}, save() {},
      host: { ...crew, primary: input.primary, signal: input.signal, runId: 'test', charge() {} } });
    await assert.rejects(run(), /额度不足/);
    assert.equal(left, 2);
    left = 3;
    if (verdict === 'accept') { await run(); assert.equal(left, 0); }
    else {
      await assert.rejects(run(), /协作/);
      assert.equal(state.team?.jobs[0].reason, '证据不足');
      assert.equal(left, 2);
    }
    assert.equal(prompts.length, 0);
  }
});
