import assert from 'node:assert/strict';
import { existsSync, mkdtempSync } from 'node:fs';
import { test } from 'node:test';
import { EventEmitter } from 'node:events';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { PI_EVENTS, type WarpPolicySnapshot, type WarpReportedEvent } from 'pi-protocol';
import { contact, listen, type MemberStatus } from '../src/protocol.ts';
import { registerTeam } from '../src/tools.ts';
import { fixture } from './fixture.ts';

function testPi() {
  const handlers = new EventEmitter();
  const events = new EventEmitter();
  const grant = {};
  events.on(PI_EVENTS.WARP_POLICY, (policy: WarpPolicySnapshot) => {
    Object.assign(policy, { ready: true, taskPolicy: true, grant, scope: 'audit', barrier: true });
  });
  const tools = new Map<string, { execute: (...args: unknown[]) => Promise<{ details: { taskId: string } }> }>();
  const wakes: string[] = [];
  const pi = {
    events, on: handlers.on.bind(handlers), registerCommand() {}, registerMessageRenderer() {},
    registerTool(tool: { name: string } & Parameters<typeof tools.set>[1]) { tools.set(tool.name, tool); },
    sendMessage(msg: { content: string }, options: { triggerTurn: boolean }) {
      if (options.triggerTurn) wakes.push(msg.content);
    },
  } as unknown as ExtensionAPI;
  async function emit(name: string, data: unknown, ctx: ExtensionContext) {
    for (const fn of handlers.listeners(name)) await fn(data, ctx);
  }
  return { pi, emit, tools, wakes, events };
}

for (const scenario of ['start', 'return', 'status', 'old-task']) {
  test(`team: watchdog activity from ${scenario}`, async t => {
    const { repo } = fixture(t);
    const ctx = { cwd: repo, hasUI: false, isIdle: () => true, ui: { setStatus() {}, setWidget() {}, notify() {} } } as unknown as ExtensionContext;
    const main = testPi();
    const worker = testPi();
    const reports: WarpReportedEvent[] = [];
    main.events.on(PI_EVENTS.WARP_REPORTED, event => reports.push(event));
    const start = Date.now();
    let now = start;
    t.mock.method(Date, 'now', () => now);
    let sweep: () => Promise<void>;
    const interval = globalThis.setInterval;
    t.mock.method(globalThis, 'setInterval', (fn: () => Promise<void>, ms: number) => {
      if (ms !== 5000) return interval(fn, ms);
      sweep = fn;
      return interval(() => {}, 600_000);
    });
    let room = '';
    let server: Awaited<ReturnType<typeof listen>> | undefined;
    const current: Pick<MemberStatus, 'taskId' | 'activity'> = {};
    const env = { ...process.env };
    delete process.env.PI_WARP_TASK_TIMEOUT_MS;
    delete process.env.PI_WARP_WATCHDOG_MS;
    t.after(async () => {
      for (const key of ['PI_WARP_TASK_TIMEOUT_MS', 'PI_WARP_WATCHDOG_MS', 'PI_WARP_MEMBER', 'PI_WARP_MANAGED']) {
        if (env[key] === undefined) delete process.env[key]; else process.env[key] = env[key];
      }
      if (server) await server[Symbol.asyncDispose]();
      await worker.emit('session_shutdown', {}, ctx);
      await main.emit('session_shutdown', {}, ctx);
    });
    registerTeam(main.pi, async (dir, name) => {
      room = dir;
      if (scenario === 'status' || scenario === 'old-task') {
        server = await listen(room, name, () => !current.taskId, () => {}, {
          info: () => ({ directory: repo, guarded: true, taskPolicy: true }),
          current: () => current,
          async assign(job) { current.taskId = job.taskId; }, report() {},
        });
      } else {
        process.env.PI_WARP_MEMBER = `${room}/${name}`;
        registerTeam(worker.pi);
        await worker.emit('session_start', { reason: 'startup' }, ctx);
      }
    });
    const name = 'audit';
    const { details: { taskId } } = await main.tools.get('agent_spawn')!.execute('id', { name, task: 'audit' }, undefined, undefined, ctx);
    if (server) {
      current.activity = { at: start + 60_000, event: 'status only' };
      if (scenario === 'old-task') current.taskId = 'old';
    } else {
      await worker.emit('message_start', { message: { role: 'custom', customType: 'warp-assignment', details: { taskId } } }, ctx);
      now += 60_000;
      await worker.emit('tool_execution_start', { toolName: 'codegraph' }, ctx);
    }
    now = start + 300_000;
    await sweep!();
    if (scenario !== 'old-task') {
      assert.equal(reports.length, 0);
      if (scenario === 'return') await worker.emit('tool_result', { toolName: 'codegraph' }, ctx);
      now += 60_000;
      await sweep!();
      if (scenario === 'return') {
        assert.equal(reports.length, 0);
        now += 240_000;
        await sweep!();
      }
    }
    assert.equal(reports.length, 1);
    assert.match(main.wakes[0], /300s 无进展/);
    if (scenario === 'start') assert.match(main.wakes[0], /工具开始 codegraph/);
    if (scenario === 'return') assert.match(main.wakes[0], /工具返回 codegraph/);
    if (scenario === 'status') assert.match(main.wakes[0], /status only/);
    await contact(room, 'main', JSON.stringify({ name, taskId, status: '已回报', text: 'late' }), '/report');
    assert.deepEqual(reports.map(r => r.status), ['失败']);
    assert.equal(main.wakes.length, 1);
  });
}

test('team: bidirectional delivery, busy acknowledgement and disconnect', async () => {
  const room = mkdtempSync('/tmp/pi-team-');
  const messages: string[] = [];
  const main = await listen(room, 'main', () => true, text => messages.push(`main:${text}`));
  const api = await listen(room, 'api', () => false, text => messages.push(`api:${text}`));
  try {
    assert.equal(await contact(room, 'api'), 'busy');
    assert.equal(await contact(room, 'api', '接口\n  v1'), 'followUp');
    assert.equal(await contact(room, 'main', '完成'), 'submitted');
    assert.deepEqual(messages, ['api:接口\n  v1', 'main:完成']);
    await assert.rejects(contact(room, '../other'), /成员名/);
    await api[Symbol.asyncDispose]();
    await assert.rejects(contact(room, 'api', 'late'), { code: 'ENOENT' });
    assert.equal(await contact(room, 'main'), 'idle');
  } finally {
    if (api.listening) await api[Symbol.asyncDispose]();
    await main[Symbol.asyncDispose]();
  }
  assert.equal(existsSync(room), false);
});
