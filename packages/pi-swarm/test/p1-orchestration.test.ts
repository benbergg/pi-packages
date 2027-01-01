import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { realpathSync } from 'node:fs';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { contact, listen } from '../src/protocol.ts';
import { DEFAULT_TASK_TIMEOUT_MS, resolveTaskTimeoutMs } from '../src/worker-lifecycle.ts';
import { registerTeam } from '../src/tools.ts';
import { describeReport, formatUsageSummary } from '../src/protocol.ts';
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
    hasUI: true,
    isIdle: () => true,
    ui: {
      confirm: async () => true,
      notify() {},
      setStatus() {},
      setWidget() {},
    },
  } as unknown as ExtensionContext;
}

test('P1-2: resolveTaskTimeoutMs defaults to 5 minutes and supports 0/off disable or custom ms', () => {
  const prev = process.env.PI_WARP_TASK_TIMEOUT_MS;
  try {
    delete process.env.PI_WARP_TASK_TIMEOUT_MS;
    assert.equal(resolveTaskTimeoutMs(), DEFAULT_TASK_TIMEOUT_MS);
    assert.equal(DEFAULT_TASK_TIMEOUT_MS, 300_000);

    process.env.PI_WARP_TASK_TIMEOUT_MS = '0';
    assert.equal(resolveTaskTimeoutMs(), 0);

    process.env.PI_WARP_TASK_TIMEOUT_MS = 'off';
    assert.equal(resolveTaskTimeoutMs(), 0);

    process.env.PI_WARP_TASK_TIMEOUT_MS = '45000';
    assert.equal(resolveTaskTimeoutMs(), 45_000);
  } finally {
    if (prev === undefined) delete process.env.PI_WARP_TASK_TIMEOUT_MS;
    else process.env.PI_WARP_TASK_TIMEOUT_MS = prev;
  }
});

test('P1-3: formatUsageSummary and describeReport render metrics only when LLM usage is present', () => {
  assert.equal(formatUsageSummary(undefined), '');
  assert.equal(formatUsageSummary({ durationMs: 1200 }), '');
  assert.equal(
    formatUsageSummary({ durationMs: 42_300, totalTokens: 12_400, cost: 0.18, toolCalls: 8 }),
    '[统计：耗时 42.3s ｜ 12.4k tokens ｜ $0.18 ｜ 8 次工具调用]',
  );

  const bare = describeReport({ status: '已回报', text: 'ok' });
  assert.equal(bare, '已回报 ok');

  const withUsage = describeReport({
    status: '已回报',
    text: 'done',
    progress: { state: 'completed' },
    usage: { durationMs: 10_000, totalTokens: 500, cost: 0.05, toolCalls: 2 },
  });
  assert.match(withUsage, /\[统计：耗时 10\.0s ｜ 500 tokens ｜ \$0\.05 ｜ 2 次工具调用\]/);
});

test('P1-2: agent_spawn barrier=true holds partial completions and wakes main once all members report', async (t) => {
  const { repo } = fixture(t);
  const fake = makeFakePi();
  const ctx = makeCtx(repo);
  const servers: Array<Awaited<ReturnType<typeof listen>>> = [];
  let capturedRoom = '';

  registerTeam(fake.pi, async (room, name, ws) => {
    capturedRoom = room;
    const srv = await listen(room, name, () => true, () => {}, {
      info: () => ({ directory: realpathSync(ws.directory), guarded: false, taskPolicy: true, pid: process.pid }),
      async assign() {},
      report() {},
    });
    servers.push(srv);
  });

  t.after(async () => {
    await fake.emitLifecycle('session_shutdown', {}, ctx);
    await Promise.all(servers.map(s => new Promise<void>(r => s.close(() => r()))));
  });

  const root = await fake.tools.get('agent_root')!.execute('root', { action: 'start', goal: '汇合', acceptance: '全部回报', estimate: '两位' }, undefined, undefined, ctx) as { details: {rootId: string} };
  const { rootId } = root.details;
  const spawnTool = fake.tools.get('agent_spawn')!;
  const r1 = (await spawnTool.execute('c1', { rootId, name: 'a1', task: 'task 1', barrier: true }, undefined, undefined, ctx)) as {
    content: Array<{ text: string }>;
    details: { taskId: string };
  };
  const r2 = (await spawnTool.execute('c2', { rootId, name: 'a2', task: 'task 2', barrier: true }, undefined, undefined, ctx)) as {
    content: Array<{ text: string }>;
    details: { taskId: string };
  };

  assert.match(r1.content[0].text, /已启用团队汇合屏障/);
  assert.match(r2.content[0].text, /已启用团队汇合屏障/);

  // First member finishes: delivered with triggerTurn=false and includes inline usage summary
  await contact(
    capturedRoom,
    'main',
    JSON.stringify({
      name: 'a1',
      taskId: r1.details.taskId,
      status: '已回报',
      text: 'result 1',
      progress: { state: 'completed' },
      usage: { totalTokens: 1200, cost: 0.04, toolCalls: 3 },
    }),
    '/report',
  );
  assert.equal(fake.messages.length, 1);
  assert.equal(fake.messages[0].triggerTurn, false, 'first barrier completion must not wake main');
  assert.match(fake.messages[0].content, /1\.2k tokens/);

  // Second member finishes: wakes main with barrier completion banner
  await contact(
    capturedRoom,
    'main',
    JSON.stringify({
      name: 'a2',
      taskId: r2.details.taskId,
      status: '已回报',
      text: 'result 2',
      progress: { state: 'completed' },
    }),
    '/report',
  );
  assert.equal(fake.messages.length, 2);
  assert.equal(fake.messages[1].triggerTurn, true, 'final barrier completion must wake main');
  assert.match(fake.messages[1].content, /\[团队汇合完成 2\/2\]/);
});
