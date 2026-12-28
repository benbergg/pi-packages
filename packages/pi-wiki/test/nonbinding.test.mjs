import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createWikiRuntime } from '../src/runtime.mjs';

test('independent writes require explicit routing and preserve the Wiki binding', (t) => {
  const globalRoot = mkdtempSync(join(tmpdir(), 'wiki-independent-'));
  t.after(() => rmSync(globalRoot, { recursive: true, force: true }));
  const entries = [], statuses = [];
  const { handlers, state } = createWikiRuntime({ appendEntry: (...args) => entries.push(args) }, { globalRoot });
  const ctx = { cwd: globalRoot, ui: { setStatus: (...args) => statuses.push(args) } };
  const write = params => handlers.tools.wiki_task_write({ docType: 'design', content: '方案', ...params }, ctx).details;
  const independent = { bindSession: false, forceNew: true, taskName: '独立规划' };
  const b = write(independent);
  assert.ok(b.ok, b.error);
  assert.equal(state.activeTaskId, null);
  assert.equal(entries.length, 0);
  const a = write({ taskName: '原任务' });
  assert.equal(state.activeTaskId, a.taskId);
  const before = readFileSync(join(globalRoot, a.docPath), 'utf8');
  const counts = [entries.length, statuses.length];
  for (const params of [{}, {taskName:'原任务'}, {taskId:' '}, {taskId:'missing'}]) {
    assert.equal(write({ ...params, bindSession: false }).ok, false);
  }
  const updated = write({ taskId: b.taskId, bindSession: false, docType: 'plan' });
  assert.equal(updated.taskId, b.taskId);
  assert.equal(updated.previousActiveTaskId, null);
  const c = write(independent);
  assert.ok(c.ok);
  assert.notEqual(c.taskId, b.taskId);
  assert.deepEqual([entries.length, statuses.length], counts);
  assert.equal(state.activeTaskId, a.taskId);
  assert.equal(readFileSync(join(globalRoot, a.docPath), 'utf8'), before);
  assert.equal(write({}).taskId, a.taskId);
  write({ taskId: b.taskId, bindSession: true });
  assert.equal(state.activeTaskId, b.taskId);
});
