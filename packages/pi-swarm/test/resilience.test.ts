import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { PI_EVENTS, queryWarpCapabilities, type WarpAbortedEvent, type WarpPolicySnapshot } from 'pi-protocol';
import { launchWorker, stopHeadlessWorker } from 'pi-runtime/launcher';
import { contact, listen } from '../src/protocol.ts';
import { registerTeam } from '../src/tools.ts';
import { cleanupRoomSnapshotIfEmpty } from '../src/room-state.ts';

test('长路径 Room 使用外置 UDS 时仍能联络成员并保留恢复快照', async t => {
  const room = mkdtempSync(join(tmpdir(), '长'.repeat(35)));
  t.after(() => rmSync(room, { recursive: true, force: true }));
  const file = join(room, 'state.json');
  writeFileSync(file, '{}');
  const server = await listen(room, 'worker', () => true, () => {});
  try {
    assert.equal(await contact(room, 'worker'), 'idle');
    cleanupRoomSnapshotIfEmpty(room, ['worker']);
    assert.ok(existsSync(file));
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
  cleanupRoomSnapshotIfEmpty(room, ['worker']);
  assert.equal(existsSync(file), false);
});
import { fixture } from './fixture.ts';

function makeFakePi() {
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

  async function emitLifecycle(name: string, payload: unknown, ctx: ExtensionContext) {
    for (const fn of handlers.get(name) ?? []) {
      await fn(payload, ctx);
    }
  }

  return { pi, events, tools, messages, emitLifecycle };
}

function makeCtx(cwd: string): ExtensionContext {
  return {
    cwd,
    hasUI: false,
    isIdle: () => true,
    ui: {
      notify() {},
      setStatus() {},
      setWidget() {},
    },
  } as unknown as ExtensionContext;
}

test('resilience: launchWorker auto-falls back from split to headless when Warp local-control is unavailable', async (t) => {
  const room = mkdtempSync('/tmp/pi-team-');
  const emptyDiscovery = mkdtempSync(join(tmpdir(), 'pi-warp-empty-disc-'));
  t.after(() => {
    stopHeadlessWorker(room, 'scout');
    rmSync(room, { recursive: true, force: true });
    rmSync(emptyDiscovery, { recursive: true, force: true });
  });

  let fallbackMode: string | undefined;
  const fakeScript = `
    const net = require('node:net');
    const [room, name] = process.env.PI_WARP_MEMBER.split('/').reduce((acc, part, idx, arr) =>
      idx === arr.length - 1 ? [arr.slice(0, -1).join('/'), part] : acc, ['', '']);
    const srv = net.createServer();
    srv.listen(room + '/' + name + '.sock');
    setInterval(() => {}, 1000);
  `;

  await launchWorker(
    room,
    'scout',
    { mode: 'shared', directory: process.cwd() },
    false,
    undefined,
    {
      mode: 'split',
      discoveryDir: emptyDiscovery,
      command: process.execPath,
      args: ['-e', fakeScript],
      timeoutMs: 5000,
      onFallback(actualMode) {
        fallbackMode = actualMode;
      },
    },
  );

  assert.equal(fallbackMode, 'headless');
  assert.equal(existsSync(join(room, 'scout.sock')), true);
});

test('resilience: watchdog detects crashed member, unblocks barrier, and emits aborted event', async (t) => {
  const { repo } = fixture(t);
  const prevWatchdog = process.env.PI_WARP_WATCHDOG_MS;
  process.env.PI_WARP_WATCHDOG_MS = '60';
  t.after(() => {
    if (prevWatchdog === undefined) delete process.env.PI_WARP_WATCHDOG_MS;
    else process.env.PI_WARP_WATCHDOG_MS = prevWatchdog;
  });

  const { pi, events, tools, messages, emitLifecycle } = makeFakePi();
  const grant = {};
  events.on(PI_EVENTS.WARP_POLICY, (state: WarpPolicySnapshot) => {
    state.ready = true;
    state.taskPolicy = true;
    state.grant = grant;
    state.scope = 'read-only research';
    state.barrier = true;
  });

  const abortedEvents: WarpAbortedEvent[] = [];
  events.on(PI_EVENTS.WARP_ABORTED, (evt: WarpAbortedEvent) => abortedEvents.push(evt));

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
  const ctx = makeCtx(repo);
  t.after(async () => {
    for (const srv of servers.values()) {
      if (srv.listening) await new Promise<void>(r => srv.close(() => r()));
    }
    await emitLifecycle('session_shutdown', {}, ctx);
  });

  const caps = queryWarpCapabilities(events);
  assert.equal(caps.available, true);
  assert.equal(caps.supportsAutoFallback, true);
  assert.equal(caps.supportsWatchdog, true);

  const spawnTool = tools.get('agent_spawn')!;
  const resA = await spawnTool.execute('1', { name: 'alpha', task: 'check A' }, undefined, undefined, ctx) as { details: { taskId: string } };
  await spawnTool.execute('2', { name: 'beta', task: 'check B' }, undefined, undefined, ctx);

  // Alpha finishes normally — held by barrier because beta is still pending
  await contact(capturedRoom, 'main', JSON.stringify({
    name: 'alpha',
    taskId: resA.details.taskId,
    status: '已回报',
    text: 'done A',
    progress: { state: 'completed' },
  }), '/report');

  assert.equal(messages.length, 1);
  assert.equal(messages[0].triggerTurn, false);

  // Snapshot preserves memberMeta and barrierQueuedCount
  const snap = JSON.parse(readFileSync(join(capturedRoom, 'state.json'), 'utf8'));
  assert.equal(snap.version, 3);
  assert.equal(snap.barrierQueuedCount, 1);
  assert.ok(Array.isArray(snap.memberMeta) && snap.memberMeta.length === 2);

  // Beta crashes silently (socket closed without reporting)
  const betaSrv = servers.get('beta')!;
  await new Promise<void>(r => betaSrv.close(() => r()));

  // Watchdog should detect beta offline and unblock barrier
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline && messages.length < 2) {
    await delay(40);
  }

  assert.equal(messages.length, 2);
  assert.equal(messages[1].triggerTurn, true);
  assert.match(messages[1].content, /Watchdog 自动回收/);
  assert.match(messages[1].content, /团队汇合提前唤醒/);
  assert.equal(abortedEvents.length, 1);
  assert.equal(abortedEvents[0].name, 'beta');
  assert.equal(abortedEvents[0].reason, 'crashed');
});
