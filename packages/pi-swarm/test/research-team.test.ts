import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { openResearchTeam } from '../src/in-memory-teams.ts';

const a = { taskId: 'a', attempt: 1, dependsOn: [] };
const b = { taskId: 'b', attempt: 1, dependsOn: [{ taskId: 'a', attempt: 1 }] };

test('待验收不放行，拒绝取消旧依赖，续派通过后只放行新绑定', async () => {
  const ran: string[] = [], notified: string[] = [];
  const team = openResearchTeam('test', {
    async run(j) { ran.push(j.taskId + j.attempt); return 'reported'; },
    notify(j, outcome) { notified.push(j.taskId + j.attempt + '/' + outcome); },
  });
  assert.throws(() => team.enqueue(b), /缺少前置/);
  team.enqueue(a); team.enqueue(b);
  await setImmediate();
  assert.deepEqual(ran, ['a1']);
  team.decide(a, 'reject');
  assert.ok(notified.includes('b1/cancelled'));
  const retry = { ...a, attempt: 2 };
  team.enqueue(retry);
  assert.throws(() => team.decide(a, 'accept'), /失效/);
  team.enqueue({ ...b, attempt: 2, dependsOn: [retry] });
  await setImmediate();
  team.decide(retry, 'accept');
  await team.close();
  assert.deepEqual(ran, ['a1', 'a2', 'b2']);
});

test('关闭时等待在途成员退出，迟到回报不能覆盖取消', async () => {
  const outcomes: string[] = [];
  let exited = false;
  const team = openResearchTeam('test', {
    async run(_, signal) {
      await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
      exited = true;
      return 'reported';
    },
    notify(_, status) { outcomes.push(status); },
  });
  team.enqueue(a);
  await team.close();
  assert.ok(exited);
  assert.deepEqual(outcomes, ['cancelled']);
  assert.throws(() => team.enqueue(b));
});
