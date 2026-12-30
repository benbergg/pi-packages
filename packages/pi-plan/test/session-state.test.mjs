import test from 'node:test';
import assert from 'node:assert/strict';
import { create } from '../src/state.ts';
import { PlanSessionState } from '../src/runtime/session-state.ts';

test('切换聚焦撤销执行及专项授权、交接和预览，不重置本轮锁止或成员取消', () => {
  const session = new PlanSessionState();
  const p = create('任务', '/repo', 'local');
  session.focus(p);
  session.authorize({ cwd: p.cwd, collaboration: true });
  session.pendingSessionSwitch = { planId: p.id };
  session.advisoryGrant = { members: new Map([['a', { status: 'dispatched' }], ['b', { status: 'reported' }]]) };
  assert.deepEqual(session.pendingAdvisoryMembers(), ['a']);
  session.previewed = session.closing = session.gateBlockedThisTurn = session.memberQuestionCancelled = true;
  session.previewOps = '已确认';
  session.focus(create('下一项', '/repo', 'local'));
  assert.equal(session.grant, undefined);
  assert.equal(session.executing, false);
  assert.equal(session.advisoryGrant, undefined);
  assert.equal(session.pendingSessionSwitch, undefined);
  assert.equal(session.previewOps, undefined);
  assert.equal(session.closing, false);
  assert.equal(session.gateBlockedThisTurn, true);
  session.resetTurnFlags();
  assert.equal(session.gateBlockedThisTurn, false);
  assert.equal(session.memberQuestionCancelled, true);
});

test('进入待验收暂停写入，同目录补修可保持执行，撤权后不可恢复', () => {
  const session = new PlanSessionState();
  const p = { ...create('任务', '/repo', 'local'), status: 'executing' };
  const grant = { cwd: p.cwd, collaboration: false };
  session.focus(p);
  session.authorize(grant);
  const pending = { ...p, status: 'acceptance_pending' };
  session.updateCurrent(pending, p.cwd);
  assert.equal(session.grant, grant);
  assert.equal(session.readModel(pending, p.cwd).execution.grant, undefined);
  session.executing = true;
  session.updateCurrent({ ...pending }, p.cwd);
  assert.equal(session.executing, true);
  session.updateCurrent({ ...pending }, '/other');
  assert.equal(session.executing, false);
  session.revokeExecution();
  session.updateCurrent(p, p.cwd);
  assert.equal(session.grant, undefined);
  assert.equal(session.executing, false);
});
