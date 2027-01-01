import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';

import { test } from 'node:test';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { PI_EVENTS, type WarpPolicySnapshot } from 'pi-protocol';
import type { launchWorker } from 'pi-runtime/launcher';
import type { Job } from '../src/protocol.ts';
import { contact, listen } from '../src/protocol.ts';
import { registerTeam } from '../src/tools.ts';
import { fixture } from './fixture.ts';

function makeHarness(cwd: string) {
  const events = new EventEmitter();
  const tools = new Map<string, { execute: (...args: unknown[]) => Promise<unknown> }>();
  const handlers = new Map<string, Array<(...args: unknown[]) => unknown>>();
  const messages: Array<{ content: string; triggerTurn?: boolean }> = [];
  const pi = {
    events,
    on(event: string, fn: (...args: unknown[]) => unknown) {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
    },
    registerTool(tool: { name: string; execute: (...args: unknown[]) => Promise<unknown> }) {
      tools.set(tool.name, tool);
    },
    registerCommand() {},
    registerMessageRenderer() {},
    sendMessage(msg: { content: string }, opts?: { triggerTurn?: boolean }) {
      messages.push({ content: msg.content, triggerTurn: opts?.triggerTurn });
    },
  } as unknown as ExtensionAPI;

  const grant = {};
  events.on(PI_EVENTS.WARP_POLICY, (state: WarpPolicySnapshot) => {
    state.ready = true;
    state.taskPolicy = true;
    state.grant = grant;
    state.scope = 'task graph execution';
  });

  const ctx = {
    cwd,
    hasUI: false,
    isIdle: () => true,
    ui: { notify() {}, setStatus() {}, setWidget() {} },
  } as unknown as ExtensionContext;

  async function shutdown() {
    for (const fn of handlers.get('session_shutdown') ?? []) await fn({}, ctx);
  }

  return { pi, events, tools, messages, ctx, shutdown };
}

test('p2: dependsOn queues downstream worker until upstream tasks complete and injects upstream summary', async (t) => {
  const { repo } = fixture(t);
  const { pi, tools, ctx, shutdown } = makeHarness(repo);
  const servers = new Map<string, Awaited<ReturnType<typeof listen>>>();
  const receivedJobs = new Map<string, Job[]>();
  let capturedRoom = '';

  const fakeLaunch = async (room: string, name: string) => {
    capturedRoom = room;
    const srv = await listen(room, name, () => true, () => {}, {
      info: () => ({ directory: repo, guarded: true, taskPolicy: true }),
      async assign(job: Job) {
        const list = receivedJobs.get(name) ?? [];
        list.push(job);
        receivedJobs.set(name, list);
      },
      report() {},
    });
    servers.set(name, srv);
  };

  registerTeam(pi, fakeLaunch as unknown as typeof launchWorker);
  t.after(async () => {
    for (const srv of servers.values()) {
      if (srv.listening) await new Promise<void>(r => srv.close(() => r()));
    }
    await shutdown();
  });

  const spawn = tools.get('agent_spawn')!;
  const a = await spawn.execute('1', { name: 'a', task: 'analyze API' }, undefined, undefined, ctx) as { details: { taskId: string } };
  const b = await spawn.execute('2', { name: 'b', task: 'analyze DB' }, undefined, undefined, ctx) as { details: { taskId: string } };
  const c = await spawn.execute('3', { name: 'c', task: 'synthesize report', dependsOn: [a.details.taskId, b.details.taskId] }, undefined, undefined, ctx) as { details: { status: string; taskId: string } };

  assert.equal(c.details.status, 'queued');
  assert.equal(servers.has('c'), false);

  await contact(capturedRoom, 'main', JSON.stringify({
    name: 'a',
    taskId: a.details.taskId,
    status: '已回报',
    text: 'API latency is 120ms',
    progress: { state: 'completed' },
  }), '/report');

  assert.equal(servers.has('c'), false);

  await contact(capturedRoom, 'main', JSON.stringify({
    name: 'b',
    taskId: b.details.taskId,
    status: '已回报',
    text: 'DB index missing on orders.user_id' + ' '.repeat(1200) + '仅旧版',
  }), '/report');

  assert.equal(servers.has('c'), false);
  const accept = (taskId: string, handoff: string) => tools.get('agent_accept')!.execute('accept', { taskId, decision: 'accept', evidence: '已核对 trace:42', handoff }, undefined, undefined, ctx);
  await accept(a.details.taskId, 'API latency is 120ms');
  assert.equal(servers.has('c'), false);
  await accept(b.details.taskId, 'DB index missing on orders.user_id，仅旧版');
  await assert.rejects(accept(b.details.taskId, '重复'), /验收/);

  const cJobs = receivedJobs.get('c') ?? [];
  assert.equal(cJobs.length, 1);
  assert.equal(cJobs[0].taskId, c.details.taskId);
  assert.match(cJobs[0].task, /trace:42/);
  assert.match(cJobs[0].task, /仅旧版/);
  assert.match(cJobs[0].task, /API latency is 120ms/);
  assert.match(cJobs[0].task, /DB index missing on orders\.user_id/);
  assert.match(cJobs[0].task, /synthesize report/);
});

test('p2: dependsOn cancels queued downstream worker when an upstream dependency fails', async (t) => {
  const { repo } = fixture(t);
  const { pi, tools, messages, ctx, shutdown } = makeHarness(repo);
  const servers = new Map<string, Awaited<ReturnType<typeof listen>>>();
  let capturedRoom = '';

  const fakeLaunch = async (room: string, name: string) => {
    capturedRoom = room;
    const srv = await listen(room, name, () => true, () => {}, {
      info: () => ({ directory: repo, guarded: true, taskPolicy: true }),
      async assign() {},
      report() {},
    });
    servers.set(name, srv);
  };

  registerTeam(pi, fakeLaunch as unknown as typeof launchWorker);
  t.after(async () => {
    for (const srv of servers.values()) {
      if (srv.listening) await new Promise<void>(r => srv.close(() => r()));
    }
    await shutdown();
  });

  const spawn = tools.get('agent_spawn')!;
  const a = await spawn.execute('1', { name: 'a', task: 'step 1' }, undefined, undefined, ctx) as { details: { taskId: string } };
  await spawn.execute('2', { name: 'b', task: 'step 2', dependsOn: [a.details.taskId] }, undefined, undefined, ctx);

  await contact(capturedRoom, 'main', JSON.stringify({
    name: 'a',
    taskId: a.details.taskId,
    status: '失败',
    text: 'upstream error',
  }), '/report');

  assert.equal(servers.has('b'), false);
  assert.ok(messages.some(m => /任务图取消 b/.test(m.content)));
});
