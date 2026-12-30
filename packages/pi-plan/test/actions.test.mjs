import test from 'node:test';
import assert from 'node:assert/strict';
import { create, projectTaskReadModel } from '../src/state.ts';
import { acceptance, acceptanceFacts, designConfirmation, directCompletion, executionAuthorization } from '../src/actions.ts';

test('投影不回写历史记录，历史状态、提示文本和非当前授权不产生执行权', () => {
  const p = { ...create('目标', '/repo', 'local'), status: 'executing', next: '已授权', scope: '修改代码',
    decisions: ['当前约定'], supersededDecisions: ['历史'], milestones: [{ name: '修改' }] };
  const before = structuredClone(p);
  const session = { current: p, cwd: p.cwd, executing: true, grant: { cwd: p.cwd, collaboration: false } };
  for (const context of [undefined, { ...session, current: { id: 'other' } }, { ...session, cwd: '/other' }, { ...session, executing: false }]) {
    const task = projectTaskReadModel(p, context);
    assert.equal(task.deliverableKind, 'implementation');
    assert.equal(task.commitment.decisionRevision, 0);
    assert.deepEqual(task.commitment.decisions, ['当前约定']);
    assert.equal(task.execution.grant, undefined);
    assert.equal(task.next, 'request_execution');
  }
  assert.equal(projectTaskReadModel(p, session).execution.scope, p.scope);
  assert.equal(projectTaskReadModel(p, session).next, 'execute');
  assert.deepEqual(p, before);
});

test('设计、执行范围、L3 和无剩余工作分别判定', () => {
  const p = create('目标', '/repo', 'local');
  assert.equal(projectTaskReadModel(p).deliverableKind, 'research');
  p.documents.design = 'design.md';
  p.status = 'design_pending';
  assert.equal(projectTaskReadModel(p).deliverableKind, 'design');
  assert.equal(designConfirmation(projectTaskReadModel(p)).allowed, true);
  p.questions.push('待决');
  assert.equal(designConfirmation(projectTaskReadModel(p)).next, 'resolve_questions');
  p.questions = [];
  p.status = 'approval_pending';
  p.milestones = [{ name: '实现' }];
  const check = (scope, grant) => executionAuthorization(projectTaskReadModel(p), scope, grant);
  assert.equal(check('仅审阅计划，不执行').next, 'provide_scope');
  assert.equal(check('实现', { writeGlobs: ['auth/**'] }).next, 'draft_plan');
  p.documents.plan = 'plan.md';
  assert.equal(projectTaskReadModel(p).deliverableKind, 'plan');
  assert.equal(check('实现').allowed, true);
  p.milestones[0].evidence = '观察';
  assert.equal(check('实现').next, 'accept');
});

test('结项保持子项、未验证与接受遗留门禁', () => {
  const p = { ...create('目标', '/repo', 'local'), status: 'acceptance_pending', milestones: [{ name: '联调' }] };
  const children = { lines: [], pending: [], gaps: [] };
  const check = notes => acceptance(acceptanceFacts(projectTaskReadModel(p), children), notes);
  assert.equal(directCompletion(projectTaskReadModel(p), () => false).next, 'accept');
  assert.equal(check().next, 'verify');
  p.milestones[0].outcome = 'failed';
  assert.equal(check().next, 'explain_gaps');
  assert.equal(check({ 联调: '环境未就绪，稍后补验' }).allowed, true);
  children.pending.push('子项');
  assert.equal(check().next, 'accept_children');
});
