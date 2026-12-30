import assert from 'node:assert/strict';
import test from 'node:test';
import { create, projectTaskReadModel } from '../src/state.ts';
import { instructions } from '../src/policy.ts';

for (const status of ['ready', 'approval_pending']) {
  test(`${status} 已有正式计划时提示核对范围，不重复编写或提交`, () => {
    const p = create('恢复计划', process.cwd(), 'local');
    p.status = status;
    p.documents.plan = 'plan.md';
    p.milestones = [{ name: '验证' }];
    const task = projectTaskReadModel(p);
    assert.equal(task.next, 'request_execution');
    const prompt = instructions(p, false, task);
    assert.match(prompt, /request_execution/);
    assert.doesNotMatch(prompt, /propose|独立保存 plan|组织可验证的实施计划/);
    if (status === 'approval_pending') assert.doesNotMatch(prompt, /计划已批准/);
  });
}

test('全部证据沿用的正式待审计划只需确认，不再申请写权限', () => {
  const p = create('沿用验证', process.cwd(), 'local');
  p.status = 'approval_pending';
  p.documents.plan = 'plan.md';
  p.milestones = [{ name: '验证', evidence: '已通过' }];
  assert.equal(projectTaskReadModel(p).next, 'confirm_plan');
  const prompt = instructions(p, false);
  assert.match(prompt, /仅确认.*不授予写权限/);
  assert.doesNotMatch(prompt, /propose/);
});
