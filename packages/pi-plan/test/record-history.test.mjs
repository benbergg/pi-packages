import assert from 'node:assert/strict';
import test from 'node:test';
import { record } from '../src/record.ts';
import { create } from '../src/state.ts';

const ctx = { cwd: process.cwd() };
test('不传 toolRef 也不能用派工号作为集成通过证据', async () => {
  const p = create('联调', ctx.cwd, 'local');
  p.status = 'executing';
  p.decisionRevision = 1;
  p.dispatches = [{ taskId: 'old', dispatchedAtRevision: 0, status: 'stale_report' }];
  p.milestones = [{ name: '接口联调', integration: true }];
  const verify = evidence => record(p, { action: 'verify', index: 1, evidence, evidenceType: 'tool_output' }, ctx, true, () => {});
  for (const id of ['warp:old', 'old', ' warp:old ']) {
    await assert.rejects(verify(id), /stale_report/);
    assert.equal(p.milestones[0].evidence, undefined);
  }
  await verify('主控重跑 warp:old 涉及的测试，3 项通过');
  assert.equal(p.status, 'acceptance_pending');
});
