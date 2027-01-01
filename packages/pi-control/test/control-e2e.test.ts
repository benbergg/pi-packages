import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, statSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { ExtensionContext, ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { registerObserver } from 'pi-factory/observer';
import { PI_EVENTS, type DomainObserverRegistrySlot } from 'pi-protocol';
import { registerControlServer } from '../src/core/server.ts';
import { toolAction } from '../src/tool/control-tool.ts';
import * as ctl from '../src/core/client.ts';
test('Unix Socket 全链路：聚合忙碌、里程碑、配置、原生工具响应与离线评测', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'control-e2e-')),
    id = 'controlled',
    dir = join(root, id),
    factory = join(root, 'factory'),
    taskId = 'f0000000-000';
  mkdirSync(join(factory, taskId), { recursive: true });
  const task = { id: taskId, phase: '研究中', used: 2, budget: 8 };
  const save = () => writeFileSync(join(factory, taskId, 'task.json'), JSON.stringify(task));
  save();
  const events = new EventEmitter(),
    hooks = new Map<string, (e: unknown, ctx: ExtensionContext) => Promise<void>>();
  let active = true,
    pending = 1,
    aborted = false,
    thinking = 'low',
    model = { provider: 'local', id: 'one' };
  const input: string[] = [];
  registerObserver(events);
  const document = join(root, 'design.md');
  writeFileSync(document, 'plan');
  events.on(PI_EVENTS.PLAN_SNAPSHOT, snapshot => Object.assign(snapshot, {
    active: true, plan: { id: 'p1', status: 'review', goal: 'test', documents: { design: document } },
  }));
  events.on(PI_EVENTS.DOMAIN_OBSERVERS, (slot: DomainObserverRegistrySlot) => slot.register({
    domain: 'sample',
    observe: () => ({ snapshot: { domain: 'sample', available: true, active: false, phase: 'ready' } }),
    matchWait: (condition, snapshot) => condition === 'sample-ready' ? snapshot.phase === 'ready' : undefined,
    collectMeta: () => ({ count: 2 }),
    evaluate: meta => ({ result: { count: meta.count }, activeMs: 12, anomalies: ['sample warning'] }),
  }));
  events.on(PI_EVENTS.FACTORY_SNAPSHOT, (s) =>
    Object.assign(s, {
      available: true,
      active,
      rootDir: factory,
      task: { ...task, kind: 'intake' },
      lastTaskId: taskId,
    }),
  );
  events.on(
    PI_EVENTS.TEAM_CONTROL,
    (s) =>
      (s.hooks = {
        snapshot: () => ({ pendingAssignments: pending }),
        abortMember: async (name: string) => ({ name }),
      }),
  );
  const pi = {
    events,
    on: (n: string, f: typeof hooks extends Map<string, infer F> ? F : never) => hooks.set(n, f),
    registerCommand() {},
    sendUserMessage(m: string) {
      input.push(m);
    },
    setModel: async (m: typeof model) => {
      model = m;
      return true;
    },
    setThinkingLevel: (s: string) => {
      thinking = s;
    },
    getThinkingLevel: () => thinking,
  } as unknown as ExtensionAPI;
  const ctx = {
    cwd: root,
    mode: 'rpc',
    isIdle: () => true,
    hasPendingMessages: () => false,
    getContextUsage: () => undefined,
    get model() {
      return model;
    },
    modelRegistry: { getAvailable: () => [{ provider: 'local', id: 'two' }] },
    get thinkingLevel() {
      return thinking;
    },
    abort: () => {
      aborted = true;
    },
    ui: { select: async () => undefined, notify() {}, setStatus() {}, setTitle() {}, setWidget() {} },
    sessionManager: {
      getEntries: () => [
        { type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: 'ready' }] } },
        { type: 'custom', customType: 'factory-milestone', data: '研究完成' },
      ],
    },
  } as unknown as ExtensionContext;
  const server = registerControlServer(pi),
    o = { controlDir: root };
  t.after(async () => {
    await server.stop();
    rmSync(root, { recursive: true, force: true });
  });
  process.env.PI_CONTROL_SESSION = id;
  process.env.PI_CONTROL_DIR = dir;
  await hooks.get('session_start')!({ reason: 'startup' }, ctx);
  assert.equal(process.env.PI_CONTROL_SESSION, undefined);
  assert.equal(statSync(ctl.loadSessionMeta(id, root).socketPath).mode & 0o777, 0o600);
  await ctl.sendControlCommand(id, { message: '/factory example' }, o);
  assert.deepEqual(input, ['/factory example']);
  ctx.ui.setWidget('factory', ['Factory · 研究']);
  assert.equal((await ctl.getControlStatus(id, o)).busy, true);
  pending = 0;
  assert.equal((await ctl.getControlStatus(id, o)).busy, true);
  await assert.rejects(
    ctl.waitForControl(id, { ...o, until: 'idle', timeoutMs: 50, pollMs: 5 }),
    ctl.ControlWaitTimeoutError,
  );
  const p = ctx.ui.input('提供预期', '业务理由');
  const screen = await toolAction({ action: 'screen', sessionId: id }, o);
  assert.match(JSON.stringify(screen), /研究完成/);
  assert.match(JSON.stringify(screen), /业务理由/);
  assert.equal((await ctl.waitForControl(id, o)).reason, 'prompt');
  await toolAction({ action: 'respond', sessionId: id, text: '' }, o);
  assert.equal(await p, '');
  task.phase = '待决策';
  save();
  assert.equal(
    (await ctl.waitForControl(id, { ...o, until: 'factory-phase:待决策' })).status.factory.task?.phase,
    '待决策',
  );
  active = false;
  assert.equal((await ctl.waitForControl(id, { ...o, until: 'factory-done' })).reason, 'factory-done');
  pending = 1;
  assert.equal((await ctl.getControlStatus(id, o)).busy, true);
  pending = 0;
  assert.equal((await ctl.waitForControl(id, { ...o, until: 'workers-done' })).reason, 'workers-done');
  assert.equal((await ctl.waitForControl(id, o)).reason, 'idle');
  await ctl.configControlSession(id, { model: 'two', provider: 'local', thinkingLevel: 'high' }, o);
  assert.equal(model.id, 'two');
  assert.equal(thinking, 'high');
  await ctl.abortControlSession(id, o);
  assert.equal(aborted, true);
  const chunk = await ctl.getControlEvents(id, { types: ['factory_phase_change'], limit: 1 }, o);
  assert.equal(chunk.events.length, 1);
  assert.ok(
    (await ctl.getControlEvents(id, { since: chunk.lastSeq }, o)).events.every((e) => e.seq > chunk.lastSeq),
  );
  const plan = await ctl.waitForControl(id, { ...o, until: 'plan-status:review' });
  assert.equal(plan.status.domains.plan.phase, 'review');
  assert.equal(plan.status.plan?.plan?.id, 'p1');
  assert.equal((await ctl.waitForControl(id, { ...o, until: 'sample-ready' })).reason, 'sample-ready');
  await assert.rejects(ctl.waitForControl(id, { ...o, until: 'unknown' }), /未知等待条件/);
  const live = (await ctl.evalControlSession(id, o)).report;
  assert.equal(live.domains.sample.count, 2);
  assert.equal(live.timeline.domainActiveMs.sample, 12);
  assert.ok(live.anomalies.includes('sample warning'));
  assert.equal((await ctl.getControlEvents(id, { types: ['plan_stage_change'] }, o)).events.length, 1);
  await server.stop();
  assert.deepEqual(ctl.loadSessionMeta(id, root).factoryTaskIds, [taskId]);
  const { report, savedPath } = await ctl.evalControlSession(id, { ...o, save: true });
  assert.equal(report.version, 2);
  assert.equal(report.plan?.finalStatus, 'review');
  assert.equal(report.plan?.documents[0].bytes, 4);
  assert.equal(report.factory?.finalPhase, '待决策');
  assert.equal(report.prompts.bySource.remote, 1);
  assert.equal(JSON.parse(readFileSync(savedPath!, 'utf8')).factory.utilization, 0.25);
});
