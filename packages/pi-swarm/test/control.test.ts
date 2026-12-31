import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import {
  PI_EVENTS,
  PROTOCOL_VERSION,
  queryUiPromptBridge,
  type PlanSnapshot,
  type WarpDispatchedEvent,
  type WarpReportedEvent,
} from '../../pi-protocol/index.ts';
import {
  abortControlSession,
  closeControlMember,
  compareControlSessions,
  ControlWaitTimeoutError,
  evalControlSession,
  getControlEvents,
  getControlMessages,
  getControlStatus,
  listControlSessions,
  respondControlPrompt,
  sendControlCommand,
  stopControlSession,
  updateControlPolicy,
  waitForControl,
} from '../src/control-client.ts';
import { evaluateTrace, formatComparisonMarkdown, formatEvaluationMarkdown } from '../src/control-eval.ts';
import { registerControlServer } from '../src/control-server.ts';
import type { TeamControlHooks } from '../src/control-types.ts';

function createFakeHarness(cwd: string) {
  const events = new EventEmitter();
  const handlers = new Map<string, Array<(...args: unknown[]) => unknown>>();
  const commands = new Map<string, { handler: (args: string, ctx: ExtensionContext) => Promise<void> | void }>();
  const sentUserMessages: Array<{ content: unknown; options: unknown }> = [];
  const statuses = new Map<string, string | undefined>();
  const notifications: Array<{ msg: string; type?: string }> = [];
  let idle = true;
  let aborted = false;
  let shutdownCalled = false;
  const sessionEntries: unknown[] = [
    { type: 'message', message: { role: 'user', content: '/plan consult 测试', timestamp: Date.now() - 2000 } },
    { type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: '正在组建专家团…' }], stopReason: 'stop', timestamp: Date.now() - 1000 } },
  ];

  const pi = {
    events,
    on(name: string, fn: (...args: unknown[]) => unknown) {
      handlers.set(name, [...(handlers.get(name) ?? []), fn]);
    },
    registerCommand(name: string, def: { handler: (args: string, ctx: ExtensionContext) => Promise<void> | void }) {
      commands.set(name, def);
    },
    sendUserMessage(content: unknown, options: unknown) {
      sentUserMessages.push({ content, options });
    },
  } as unknown as ExtensionAPI;

  const ctx = {
    cwd,
    mode: 'tui',
    hasUI: true,
    model: { provider: 'test-provider', id: 'test-model' },
    thinkingLevel: 'medium',
    isIdle: () => idle,
    hasPendingMessages: () => false,
    abort: () => { aborted = true; },
    shutdown: () => { shutdownCalled = true; },
    getContextUsage: () => ({ tokens: 1200, contextWindow: 100_000, percent: 1.2 }),
    sessionManager: { getEntries: () => sessionEntries },
    ui: {
      setStatus: (k: string, v: string | undefined) => { statuses.set(k, v); },
      notify: (msg: string, type?: string) => { notifications.push({ msg, type }); },
    },
  } as unknown as ExtensionContext;

  async function emitLifecycle(name: string, event: Record<string, unknown> = {}) {
    for (const fn of handlers.get(name) ?? []) {
      await fn(event, ctx);
    }
  }

  return {
    pi,
    ctx,
    events,
    commands,
    sentUserMessages,
    statuses,
    notifications,
    emitLifecycle,
    setIdle: (v: boolean) => { idle = v; },
    wasAborted: () => aborted,
    wasShutdown: () => shutdownCalled,
  };
}

test('control-server + control-client: lifecycle, send, plan snapshot, team hooks, and trace', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-warp-ctl-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const harness = createFakeHarness(dir);
  let planStatus = '规划中';
  harness.events.on(PI_EVENTS.PLAN_SNAPSHOT, (snap: PlanSnapshot) => {
    snap.protocolVersion = PROTOCOL_VERSION;
    snap.active = true;
    snap.plan = {
      id: '11111111-1111-1111-1111-111111111111',
      goal: '优化专家团协作',
      status: planStatus,
      depth: '标准',
      storage: 'local',
      documents: {},
      milestoneCount: 2,
      completedMilestones: 0,
      openQuestions: 1,
      decisionCount: 2,
    };
    snap.grants = {
      advisory: {
        mode: 'advisory',
        scope: '只读专家会诊',
        barrier: true,
        tools: [],
        members: [{ name: 'architect', role: '架构专家', status: 'dispatched', taskId: 't-1' }],
      },
    };
  });

  const abortedMembers: string[] = [];
  const closedMembers: string[] = [];
  const teamHooks: TeamControlHooks = {
    snapshot: () => ({
      room: '/tmp/pi-team-abc123',
      name: 'main',
      memberCount: 1,
      members: [{ name: 'architect', mode: 'shared', directory: dir, launchMode: 'split', latestTaskId: 't-1', latestDelivery: 'submitted' }],
      assignmentCount: 1,
      pendingAssignments: 1,
      deferredCount: 0,
      barrierQueuedCount: 0,
    }),
    abortMember: async (name) => {
      abortedMembers.push(name);
      return { text: `已中止 ${name}`, details: { name, aborted: true } };
    },
    closeMember: async (name) => {
      closedMembers.push(name);
      return { text: `已关闭 ${name}`, details: { name } };
    },
  };

  const controller = registerControlServer(harness.pi, teamHooks);
  const controlDir = join(dir, 'ctl-root');
  const sessionId = 'exp-consult-1';
  const sessionDir = join(controlDir, sessionId);

  process.env.PI_WARP_CONTROL_SESSION = sessionId;
  process.env.PI_WARP_CONTROL_DIR = sessionDir;
  await harness.emitLifecycle('session_start', { reason: 'startup' });
  t.after(async () => { await controller.getActiveHandle()?.stop(); });

  // Env vars must be scrubbed so spawned workers never inherit them.
  assert.equal(process.env.PI_WARP_CONTROL_SESSION, undefined);
  assert.equal(process.env.PI_WARP_CONTROL_DIR, undefined);
  assert.equal(harness.statuses.get('warp-ctl'), `ctl: ${sessionId}`);

  // List sessions
  const listed = await listControlSessions({ controlDir });
  assert.equal(listed.length, 1);
  assert.equal(listed[0].sessionId, sessionId);
  assert.equal(listed[0].alive, true);

  // Send slash command
  const sent = await sendControlCommand(sessionId, { message: '/plan consult 评估架构' }, { controlDir });
  assert.equal(sent.accepted, true);
  assert.equal(harness.sentUserMessages.length, 1);
  assert.deepEqual(harness.sentUserMessages[0], {
    content: '/plan consult 评估架构',
    options: { expandPromptTemplates: true },
  });

  // Simulate agent activity, tool call, turn end, worker dispatch & report
  await harness.emitLifecycle('agent_start');
  await harness.emitLifecycle('turn_start');
  await harness.emitLifecycle('tool_call', { toolName: 'agent_spawn', toolCallId: 'c1', input: { name: 'architect' } });
  await harness.emitLifecycle('tool_result', { toolName: 'agent_spawn', toolCallId: 'c1', isError: false });
  const dispatchEvt: WarpDispatchedEvent = { protocolVersion: PROTOCOL_VERSION, name: 'architect', taskId: 't-1', mode: 'shared' };
  harness.events.emit(PI_EVENTS.WARP_DISPATCHED, dispatchEvt);
  const reportEvt: WarpReportedEvent = {
    protocolVersion: PROTOCOL_VERSION,
    name: 'architect',
    taskId: 't-1',
    status: '已回报',
    progress: { state: 'completed' },
    text: '建议优先优化屏障汇合与摘要抽取。',
    durationMs: 4200,
    usage: { inputTokens: 800, outputTokens: 200, totalTokens: 1000, cost: 0.012, turns: 2, toolCalls: 3, durationMs: 4200 },
  };
  harness.events.emit(PI_EVENTS.WARP_REPORTED, reportEvt);
  planStatus = '技术方案待确认';
  await harness.emitLifecycle('turn_end', {
    message: {
      role: 'assistant',
      stopReason: 'stop',
      content: [{ type: 'text', text: '专家团已完成会诊并汇总。' }],
      usage: { input: 1500, output: 500, cacheRead: 300, totalTokens: 2000, cost: { total: 0.025 } },
    },
  });
  await harness.emitLifecycle('agent_settled', { aborted: false });

  // Check status
  const status = await getControlStatus(sessionId, { controlDir });
  assert.equal(status.sessionId, sessionId);
  assert.equal(status.plan.active, true);
  assert.equal(status.plan.plan?.status, '技术方案待确认');
  assert.equal(status.team?.memberCount, 1);
  assert.equal(status.usage.turns, 1);
  assert.equal(status.usage.totalTokens, 2000);
  assert.equal(status.workerUsage.totalTokens, 1000);

  // Check events & messages
  const evts = await getControlEvents(sessionId, { since: 0, limit: 100 }, { controlDir });
  assert.ok(evts.events.some(e => e.type === 'warp_dispatched'));
  assert.ok(evts.events.some(e => e.type === 'warp_reported'));
  assert.ok(evts.events.some(e => e.type === 'plan_stage_change'));

  const msgs = await getControlMessages(sessionId, { limit: 10 }, { controlDir });
  assert.equal(msgs.messages.length, 2);

  // Team abort & close + main abort
  await abortControlSession(sessionId, { controlDir, member: 'architect' });
  assert.deepEqual(abortedMembers, ['architect']);
  await closeControlMember(sessionId, 'architect', { controlDir });
  assert.deepEqual(closedMembers, ['architect']);
  await abortControlSession(sessionId, { controlDir });
  assert.equal(harness.wasAborted(), true);

  // Evaluate & save
  const { report, savedPath } = await evalControlSession(sessionId, { controlDir, save: true });
  assert.ok(savedPath && existsSync(savedPath));
  assert.equal(report.usage.main.totalTokens, 2000);
  assert.equal(report.usage.workers.totalTokens, 1000);
  assert.equal(report.usage.combined.totalTokens, 3000);
  assert.equal(report.workers.dispatched, 1);
  assert.equal(report.workers.completed, 1);
  assert.equal(report.workers.failedOrAborted, 0);
  assert.equal(report.anomalies.length, 0);
  const md = formatEvaluationMarkdown(report);
  assert.ok(md.includes('Pi-Warp 会话评估报告'));
  assert.ok(md.includes('architect'));

  // Shutdown
  await stopControlSession(sessionId, { controlDir });
  await new Promise(r => setImmediate(r));
  assert.equal(harness.wasShutdown(), true);
});

test('UI prompt bridge: remote response aborts local TUI cleanly & auto-policy resolves automatically', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-warp-ctl-ui-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const harness = createFakeHarness(dir);
  const controller = registerControlServer(harness.pi);
  const controlDir = join(dir, 'ctl-root');
  const sessionId = 'ui-bridge-1';
  process.env.PI_WARP_CONTROL_SESSION = sessionId;
  process.env.PI_WARP_CONTROL_DIR = join(controlDir, sessionId);
  await harness.emitLifecycle('session_start', { reason: 'startup' });
  t.after(async () => { await controller.getActiveHandle()?.stop(); });

  const bridge = queryUiPromptBridge(harness.events);
  assert.ok(bridge, 'UI prompt bridge should be registered when control server is active');

  // 1. Remote response races against local TUI dialog and aborts local signal cleanly
  let localAborted = false;
  const promptPromise = bridge.wrap<string | undefined>(
    {
      kind: 'permission',
      title: '是否批准专家团并发只读会诊？',
      questions: [{
        question: '是否批准专家团并发只读会诊？',
        options: ['并发专家会诊（Warp 只读成员，3 位）', '单会话多视角分析'],
        allowOther: false,
      }],
    },
    (sig) => new Promise((resolve) => {
      sig.addEventListener('abort', () => {
        localAborted = true;
        resolve(undefined);
      }, { once: true });
    }),
    (res) => (res.status === 'submitted' ? res.answers?.[0]?.selected[0] : undefined),
  );

  const statusWithPrompt = await getControlStatus(sessionId, { controlDir });
  assert.equal(statusWithPrompt.pendingPrompts.length, 1);
  const promptId = statusWithPrompt.pendingPrompts[0].id;

  await respondControlPrompt(sessionId, { promptId, index: [1] }, { controlDir });
  const chosen = await promptPromise;
  assert.equal(chosen, '并发专家会诊（Warp 只读成员，3 位）');
  assert.equal(localAborted, true);

  // 2. Auto-policy resolves permission prompts immediately without opening local TUI
  await updateControlPolicy(sessionId, { autoApprovePermissions: true }, { controlDir });
  let localCalled = false;
  const autoChosen = await bridge.wrap<string | undefined>(
    {
      kind: 'permission',
      title: '是否批准并发调研团？',
      questions: [{
        question: '是否批准并发调研团？',
        options: ['暂缓并退出', '并发调研团（Warp 只读成员，4 位）'],
        allowOther: false,
      }],
    },
    async () => {
      localCalled = true;
      return undefined;
    },
    (res) => (res.status === 'submitted' ? res.answers?.[0]?.selected[0] : undefined),
  );
  assert.equal(localCalled, false);
  assert.equal(autoChosen, '并发调研团（Warp 只读成员，4 位）');

  // 3. Offline evaluation & comparison works even after server stops
  await controller.getActiveHandle()?.stop();
  const eval1 = await evalControlSession(sessionId, { controlDir });
  assert.equal(eval1.report.prompts.total, 2);
  assert.equal(eval1.report.prompts.bySource.remote, 1);
  assert.equal(eval1.report.prompts.bySource.policy, 1);

  const comparison = await compareControlSessions([sessionId, sessionId], { controlDir });
  assert.equal(comparison.sessions.length, 2);
  const cmpMd = formatComparisonMarkdown(comparison);
  assert.ok(cmpMd.includes('Pi-Warp 多会话对比报告'));
});

test('control-server captures ctx.ui.notify events and waitForControl supports workers-done', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-warp-ctl-notify-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const harness = createFakeHarness(dir);
  let pendingAssignments = 1;
  const teamHooks: TeamControlHooks = {
    snapshot: () => ({
      room: '/tmp/pi-team-w1',
      name: 'main',
      memberCount: pendingAssignments,
      members: [],
      assignmentCount: 1,
      pendingAssignments,
      deferredCount: 0,
      barrierQueuedCount: 0,
    }),
    abortMember: async (name) => ({ text: name, details: {} }),
    closeMember: async (name) => ({ text: name, details: {} }),
  };

  const controller = registerControlServer(harness.pi, teamHooks);
  const controlDir = join(dir, 'ctl-root');
  const sessionId = 'notify-wait-1';
  process.env.PI_WARP_CONTROL_SESSION = sessionId;
  process.env.PI_WARP_CONTROL_DIR = join(controlDir, sessionId);
  await harness.emitLifecycle('session_start', { reason: 'startup' });
  t.after(async () => { await controller.getActiveHandle()?.stop(); });

  harness.ctx.ui.notify('请先使用 /plan 选择规划', 'warning');
  const st = await getControlStatus(sessionId, { controlDir });
  assert.equal(st.lastNotification?.type, 'warning');
  assert.equal(st.lastNotification?.message, '请先使用 /plan 选择规划');
  const evts = await getControlEvents(sessionId, { types: ['notify'] }, { controlDir });
  assert.equal(evts.events.length, 1);

  setTimeout(() => { pendingAssignments = 0; }, 120);
  const waited = await waitForControl(sessionId, { controlDir, until: 'workers-done', pollMs: 30, timeoutMs: 2000 });
  assert.equal(waited.reason, 'workers-done');
  assert.equal(waited.status.team?.pendingAssignments, 0);
});

test('pendingPrompts deduplicates multiline title and waitForControl timeout includes live status', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-warp-ctl-dedup-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const harness = createFakeHarness(dir);
  const controller = registerControlServer(harness.pi);
  const controlDir = join(dir, 'ctl-root');
  const sessionId = 'dedup-timeout-1';
  process.env.PI_WARP_CONTROL_SESSION = sessionId;
  process.env.PI_WARP_CONTROL_DIR = join(controlDir, sessionId);
  await harness.emitLifecycle('session_start', { reason: 'startup' });
  t.after(async () => { await controller.getActiveHandle()?.stop(); });

  const bridge = queryUiPromptBridge(harness.events)!;
  const fullBody = '验收并结项 · 示例任务\n第二行详细内容\n第三行风险说明';
  const pending = bridge.wrap<string | undefined>(
    {
      kind: 'permission',
      title: fullBody,
      questions: [{ question: fullBody, options: ['确认', '取消'], allowOther: false }],
    },
    (sig) => new Promise((resolve) => sig.addEventListener('abort', () => resolve(undefined), { once: true })),
    () => '确认',
  );

  const st = await getControlStatus(sessionId, { controlDir });
  assert.equal(st.pendingPrompts.length, 1);
  assert.equal(st.pendingPrompts[0].title, '验收并结项 · 示例任务');
  assert.equal(st.pendingPrompts[0].questions?.[0]?.question, fullBody);

  await respondControlPrompt(sessionId, { promptId: st.pendingPrompts[0].id, index: [1] }, { controlDir });
  await pending;

  // waitForControl timeout throws ControlWaitTimeoutError carrying live status
  let caught: unknown;
  try {
    await waitForControl(sessionId, { controlDir, until: 'prompt', pollMs: 25, timeoutMs: 80 });
  } catch (err) {
    caught = err;
  }
  assert.ok(caught instanceof ControlWaitTimeoutError);
  assert.equal(caught.sessionId, sessionId);
  assert.equal(caught.status?.sessionId, sessionId);
  assert.equal(caught.status?.alive, true);
});

test('evaluateTrace excludes UI prompt wait from tool duration and flags bounces, duplicate prompts, and long-tail workers', () => {
  const meta = {
    version: 1 as const,
    sessionId: 'eval-anomalies',
    cwd: '/tmp/repo',
    socketPath: '/tmp/s.sock',
    sessionDir: '/tmp/s',
    eventsPath: '/tmp/s/events.jsonl',
    launchMode: 'tab' as const,
    createdAt: 1000,
    startedAt: 1000,
  };
  const events = [
    { seq: 1, at: 1000, type: 'session_start' as const },
    { seq: 2, at: 2000, type: 'plan_stage_change' as const, data: { status: '技术方案待确认' } },
    { seq: 3, at: 3000, type: 'tool_call' as const, data: { toolName: 'plan_record', toolCallId: 'c1' } },
    { seq: 4, at: 3100, type: 'ui_prompt_open' as const, data: { promptId: 'p1', title: '目标冲突：dup.md\n详情' } },
    { seq: 5, at: 13100, type: 'ui_prompt_resolved' as const, data: { promptId: 'p1', source: 'remote' } },
    { seq: 6, at: 13200, type: 'tool_result' as const, data: { toolName: 'plan_record', toolCallId: 'c1', isError: false } },
    { seq: 7, at: 14000, type: 'plan_stage_change' as const, data: { status: '待确认' } },
    { seq: 8, at: 15000, type: 'plan_stage_change' as const, data: { status: '技术方案待确认' } },
    { seq: 9, at: 16000, type: 'ui_prompt_open' as const, data: { promptId: 'p2', title: '目标冲突：dup.md\n详情' } },
    { seq: 10, at: 17000, type: 'ui_prompt_resolved' as const, data: { promptId: 'p2', source: 'remote' } },
    { seq: 11, at: 20000, type: 'warp_reported' as const, data: { taskId: 'w1', name: 'a', status: '已回报', durationMs: 30000 } },
    { seq: 12, at: 21000, type: 'warp_reported' as const, data: { taskId: 'w2', name: 'b', status: '已回报', durationMs: 35000 } },
    { seq: 13, at: 22000, type: 'warp_reported' as const, data: { taskId: 'w3', name: 'slow-one', status: '已回报', durationMs: 120000 } },
  ];

  const report = evaluateTrace(meta, events);
  const planRecordTool = report.tools.byTool.find(t => t.name === 'plan_record');
  assert.ok(planRecordTool);
  assert.equal(planRecordTool.maxDurationMs, 200, 'should subtract 10s UI wait from 10.2s tool span');
  assert.ok(report.anomalies.some(a => a.includes('计划阶段发生回退震荡：技术方案待确认')));
  assert.ok(report.anomalies.some(a => a.includes('同类 UI 弹窗重复触发 2 次：目标冲突：dup.md')));
  assert.ok(report.anomalies.some(a => a.includes('长尾成员耗时显著偏高：slow-one')));
});
