import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openResearchTeam } from '../../pi-swarm/src/research-team.ts';
import { runAssignment, scopeAlignment, type Assignment, type Crew } from '../src/experts.ts';
import { fullScope, git, head } from '../src/git.ts';
import { runResearch, type DirectorState } from '../src/director.ts';
import { reservations } from '../src/assignments.ts';
import { setImmediate } from 'node:timers/promises';

const shared = { read: ['src'], send: ['src'] };
const read = { kind: 'inspect', actions: [{ kind: 'read', paths: ['src/a.ts'] }] };
const report = { kind: 'report' as const, conclusion: '已查证', evidence: ['src/a.ts:1'], limit: '未实测' };
function setup(t: TestContext, replies: object[]) {
  const repo = mkdtempSync(join(tmpdir(), 'member-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  mkdirSync(join(repo, 'src'));
  writeFileSync(join(repo, 'src/a.ts'), 'baseline');
  writeFileSync(join(repo, 'private.ts'), 'PRIVATE');
  writeFileSync(join(repo, 'src/b.ts'), 'HIDDEN\nneedle\n' + 'x'.repeat(100000));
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

const targets = ['规划'];
const finish = { kind: 'finish', targets, ruledOut: [], mapping: [], invariants: [],
  coverage: [{ target: '规划', status: 'limited', finding: '缺失', evidence: report.evidence }],
  result: { kind: 'research', summary: '需补证', candidates: [], missingEvidence: ['缺失'], nextActions: ['查证'] } };
const clean = { omissions: [], questions: [], evidenceRequests: [] };
const delegate = (...actions: object[]) => ({ kind: 'delegate', targets, actions });
const accept = (taskId: string) => ({ kind: 'accept', taskId, attempt: 1, handoff: `核实${taskId}` });
const assign = (question: string, maxRequests = 2) => ({ kind: 'assign', job: {
  mode: 'investigate', model: 'test/b', question, inputs: [], acceptance: '原文', maxRequests } });
function research(t: TestContext, budget: number) {
  const x = setup(t, []);
  const jobs: Assignment[] = [];
  const state: DirectorState = { paths: ['src/a.ts'], team: { required: false, distinct: false, jobs, shared: ['.'] } };
  const ledger: string[] = [];
  const run = (decide: (prompt: string) => Promise<object>) => runResearch({ ...x.input,
    state, goal: '规划', event() {}, save() {}, remaining: () => budget - ledger.length,
    ask: async (role, prompt) => { ledger.push(role); return JSON.stringify(await decide(prompt)); },
    host: { ...x.crew, primary: 'test/a', signal: x.control.signal, runId: 'test', charge: job => { ledger.push(job.taskId); } } });
  return { ...x, state, jobs, ledger, run };
}

test('三项并发乱序回报：主控决定期间新增两份报告，旧候选不发布，批量验收后才核验', async t => {
  const x = research(t, 14);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  x.crew.send = async (job, _, _signal, charge) => {
    charge();
    if (job.used === 1) return JSON.stringify(read);
    if (job.taskId !== 'T2') await gate;
    return JSON.stringify(report);
  };
  let turn = 0, deciding = false;
  await x.run(async prompt => {
    assert.equal(deciding, false);
    deciding = true;
    try {
      switch (++turn) {
        case 1: return delegate(assign('A'), assign('B'), assign('C'));
        case 2:
          assert.deepEqual(x.jobs.map(j => j.status), ['running', 'reported', 'running']);
          release(); await setImmediate();
          return finish;
        case 3:
          assert.equal(x.state.candidate, undefined);
          assert.equal(prompt.match(/"status":"reported"/g)?.length, 3);
          return delegate(accept('T1'), accept('T2'), accept('T3'));
        case 4: return finish;
        case 5: return clean;
        default: throw new Error('意外轮询');
      }
    } finally { deciding = false; }
  });
  assert.equal(x.ledger.length, 11);
  assert.equal(x.ledger.filter(r => r === 'challenge').length, 1);
});

test('业务待答期间无关成员完成回报，暂缓不扣账，恢复只裁决未验收报告', async t => {
  const x = research(t, 16);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  x.crew.send = async (job, _, _signal, charge) => {
    charge();
    if (job.used === 1) return JSON.stringify(read);
    if (job.taskId === 'T3') await gate;
    return JSON.stringify(report);
  };
  let turn = 0;
  await assert.rejects(x.run(async () => {
    if (++turn === 1) return delegate(assign('A'), assign('B'), assign('C'));
    if (turn === 2) return delegate(accept('T1'));
    setImmediate().then(release);
    return { kind: 'askUser', targets, related: ['T2'], question: '优先哪项？',
      options: [{ outcome: '吞吐', impact: '占用更多内存' }, { outcome: '内存', impact: '吞吐降低' }] };
  }), /优先哪项/);
  assert.deepEqual(x.jobs.map(j => j.status), ['accepted', 'reported', 'reported']);
  const used = x.ledger.length;
  await assert.rejects(x.run(async () => assert.fail('不能轮询')), /优先哪项/);
  assert.equal(x.ledger.length, used);
  x.state.answers = [{ question: x.state.awaiting!.question, answer: '吞吐', related: ['T2'] }];
  delete x.state.awaiting;
  const replies = [delegate(accept('T2'), accept('T3')), finish, clean];
  await x.run(async prompt => { assert.match(prompt, /"answer":"吞吐"/); return replies.shift()!; });
  assert.deepEqual(x.ledger.slice(used), ['design', 'design', 'challenge']);
});

test('14/20 只能派一个两次请求的成员；无余量不挪用验收与终审', async t => {
  const x = research(t, 6);
  x.crew.send = async (job, _, _signal, charge) => { charge(); return JSON.stringify(job.used === 1 ? read : report); };
  const replies = [delegate(assign('A'), assign('B')), delegate(accept('T1')), finish, clean];
  await x.run(async () => replies.shift()!);
  assert.deepEqual(x.ledger, ['design', 'T1', 'T1', 'design', 'design', 'challenge']);
  assert.equal(x.jobs.length, 1);
});

test('重启时 A 待验收，B 排队；只在 A 通过后启动 B，拒绝则取消 B', async t => {
  for (const pass of [true, false]) {
    const x = research(t, 6);
    x.jobs.push({ ...x.job, status: 'reported', report }, { ...x.job, taskId: 'T2', status: 'queued', dependsOn: [{ taskId: 'T1', attempt: 1 }] });
    x.crew.send = async (job, prompt, _signal, charge) => {
      assert.match(prompt, /核实T1/);
      charge(); return JSON.stringify(job.used === 1 ? read : report);
    };
    const replies = pass ? [delegate(accept('T1')), delegate(accept('T2')), finish, clean] :
      [delegate({ kind: 'reject', taskId: 'T1', attempt: 1, reason: '部分成立' }), finish, clean];
    await x.run(async () => replies.shift()!);
    assert.equal(x.ledger.includes('T1'), false);
    assert.equal(x.ledger.filter(r => r === 'T2').length, pass ? 2 : 0);
    assert.equal(x.jobs[1].status, pass ? 'accepted' : 'cancelled');
  }
});

test('余三次拒绝并要求补派：先保存反例和证伪台账，不消费收尾额度', async t => {
  const x = research(t, 3);
  x.jobs.push({ ...x.job, status: 'reported', report });
  const ruledOut = [{ route: '原方向', reason: '反例成立', evidence: report.evidence }];
  const reject = { kind: 'reject', taskId: 'T1', attempt: 1, reason: '补证前不能采纳' };
  const retry = assign('补证');
  await assert.rejects(x.run(async () => ({ ...delegate(reject, { ...retry, job: { ...retry.job, retry: 'T1' } }), ruledOut })), /额度不足/);
  assert.deepEqual(x.ledger, ['design']);
  assert.deepEqual(x.state.ruledOut, ruledOut);
  assert.equal(x.jobs[0].reason, reject.reason);
  assert.equal(x.jobs.length, 1);
  assert.equal(x.state.candidate, undefined);
});

test('同批派工在验收前不发送依赖任务，验收后只传已核实交接', async t => {
  const x = research(t, 9);
  x.crew.send = async (job, prompt, _signal, charge) => {
    if (job.taskId === 'T2') {
      assert.equal(x.jobs[0].status, 'accepted');
      assert.match(prompt, /核实T1/);
    }
    charge(); return JSON.stringify(job.used === 1 ? read : report);
  };
  const second = assign('B');
  const replies = [delegate(assign('A'), { ...second, job: { ...second.job, dependsOn: [{ taskId: 'T1', attempt: 1 }] } }),
    delegate(accept('T1')), delegate(accept('T2')), finish, clean];
  await x.run(async () => replies.shift()!);
  assert.deepEqual(x.ledger, ['design', 'T1', 'T1', 'design', 'T2', 'T2', 'design', 'design', 'challenge']);
});

test('重启不重发已扣费在途尝试，不放行依赖中断前置的任务', async t => {
  const x = research(t, 2);
  x.jobs.push({ ...x.job, used: 1 }, { ...x.job, taskId: 'T2', status: 'queued', dependsOn: [{ taskId: 'T1', attempt: 1 }] });
  const replies = [finish, clean];
  await x.run(async () => replies.shift()!);
  assert.deepEqual(x.jobs.map(j => j.status), ['interrupted', 'cancelled']);
  assert.deepEqual(x.ledger, ['design', 'challenge']);
});

test('撤销并行在途任务释放未用额度，迟到结果不覆盖撤销', async t => {
  const x = research(t, 11);
  x.crew.send = async (job, _, signal, charge) => {
    charge();
    if (job.taskId === 'T2') await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
    return JSON.stringify(job.used === 1 ? read : report);
  };
  const replies = [delegate(assign('A', 3), assign('B', 4)),
    delegate(accept('T1'), { kind: 'cancel', taskId: 'T2', attempt: 1, reason: '方向已排除' }), finish, clean];
  await x.run(async () => replies.shift()!);
  assert.equal(x.jobs[1].status, 'cancelled');
  assert.equal(x.jobs[1].report, undefined);
  assert.equal(x.jobs[1].used, 1);
  assert.deepEqual(reservations(x.jobs), { members: 0, verdicts: 0 });
});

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

test('成员分段取证只向主控交接引用行，异构复核按原始行号核实', async t => {
  const x = research(t, 10);
  const path = 'src/b.ts';
  const evidence = [`${path}:2`];
  const part = { kind: 'inspect', actions: [{ kind: 'range', path, start: 2, end: 2 }] };
  x.crew.send = async (job, prompt, _, charge) => {
    charge();
    assert.doesNotMatch(prompt, /HIDDEN/);
    if (job.mode === 'challenge') assert.match(prompt, /"src\/b.ts:2":"needle"/);
    else if (job.used === 1) return JSON.stringify(part);
    return JSON.stringify({ ...report, evidence });
  };
  const actions = [delegate(assign('入口')), delegate(accept('T1'), { kind: 'assign', job: {
    mode: 'challenge', model: 'test/b', question: '核实', inputs: [], acceptance: '反例', maxRequests: 1 } }),
    delegate(accept('T2')), finish, clean];
  await x.run(async prompt => {
    assert.doesNotMatch(prompt, /HIDDEN/);
    return actions.shift()!;
  });
  assert.deepEqual(x.jobs.map(j => j.status), ['accepted', 'accepted']);
  assert.deepEqual(x.state.ranges, [{ path, start: 2, end: 2 }]);
  const y = setup(t, [part, { ...report, evidence: [`${path}:1`] }]);
  await assert.rejects(runAssignment(y.input), /未读/);
});

test('成员同块多份 JSON 不截取、不重试', async t => {
  const x = setup(t, []);
  x.crew.send = async (_, _prompt, _signal, charge) => { charge(); return JSON.stringify(read).repeat(2); };
  await assert.rejects(runAssignment(x.input), SyntaxError);
  assert.equal(x.job.used, 1);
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
