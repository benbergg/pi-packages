import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import * as c from '../core/client.ts';
import { brief, controlPanel } from './panel.ts';
import type { ControlLaunchMode, ControlSessionMeta, ControlStatusResponse } from '../types.ts';

export type TrackedState = 'starting' | 'working' | 'needs_approval' | 'done' | 'error' | 'stopped';
export interface MonitorOptions extends c.ClientOptions {
  /** Keep normally stopped sessions visible briefly before auto-pruning (ms). Set Infinity to disable. */
  stoppedGraceMs?: number;
  /** Periodic local PID liveness check interval while streaming (ms). */
  livenessPollMs?: number;
}
interface Delegation {
  sessionId: string;
  label?: string;
  lastDelegation?: string;
  delegatedAt?: number;
}
export interface TrackedSession extends Delegation {
  cwd: string;
  mode: ControlLaunchMode;
  state: TrackedState;
  status?: ControlStatusResponse;
  lastEventSeq: number;
  connected: boolean;
  disconnectReason?: string;
  notifiedPromptIds: Set<string>;
  lastNotifiedDoneSeq?: number;
  endedAt?: number;
  controller: AbortController;
}
const entryType = 'pi-control-tracked';
const DEFAULT_STOPPED_GRACE_MS = 15_000;
const DEFAULT_LIVENESS_POLL_MS = 1_500;
const refreshEvents = new Set([
  'agent_start',
  'agent_settled',
  'factory_phase_change',
  'plan_stage_change',
  'domain_phase_change',
  'swarm_dispatched',
  'warp_dispatched',
  'swarm_aborted',
  'warp_aborted',
  'swarm_reported',
  'warp_reported',
  'ui_prompt_open',
  'ui_prompt_resolved',
  'policy_updated',
  'busy_change',
]);

function isPidAlive(pid: number | undefined): boolean {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export function registerControlMonitor(pi: ExtensionAPI, options: MonitorOptions = {}) {
  const tracked = new Map<string, TrackedSession>();
  const pruneTimers = new Map<string, NodeJS.Timeout>();
  const stoppedGraceMs = options.stoppedGraceMs ?? DEFAULT_STOPPED_GRACE_MS;
  const livenessPollMs = options.livenessPollMs ?? DEFAULT_LIVENESS_POLL_MS;
  let ctx: ExtensionContext;
  let render = () => {};

  function clearPrune(id: string) {
    const timer = pruneTimers.get(id);
    if (timer) {
      clearTimeout(timer);
      pruneTimers.delete(id);
    }
  }
  function save() {
    pi.appendEntry(
      entryType,
      [...tracked.values()]
        .filter((s) => s.state !== 'stopped')
        .map(({ sessionId, label, lastDelegation, delegatedAt }) => ({
          sessionId,
          label,
          lastDelegation,
          delegatedAt,
        })),
    );
  }
  function report(s: TrackedSession, content: string, seq: number) {
    if (tracked.get(s.sessionId) !== s) return;
    pi.sendMessage(
      {
        customType: 'pi-control-report',
        display: true,
        content,
        details: { sessionId: s.sessionId, label: s.label, seq, state: s.state },
      },
      { triggerTurn: true, deliverAs: 'followUp' },
    );
  }
  async function complete(s: TrackedSession, seq: number) {
    if (seq <= (s.lastNotifiedDoneSeq ?? -1)) return;
    s.lastNotifiedDoneSeq = seq;
    const title = `✓ [${s.sessionId}] 已完成`;
    ctx.ui.notify(title, 'info');
    const summary = await c.getControlMessages(s.sessionId, { latest: true, textOnly: true }, options).then(
      ({ messages }) => messages.map((m) => `${m.customType ?? m.role}: ${m.text.slice(-2000)}`).join('\n'),
      (e) => `读取摘要失败：${e}`,
    );
    report(s, [title, summary].filter(Boolean).join('\n'), seq);
  }
  function schedulePrune(s: TrackedSession) {
    clearPrune(s.sessionId);
    if (!Number.isFinite(stoppedGraceMs)) return;
    const delayMs = Math.max(0, stoppedGraceMs);
    const timer = setTimeout(() => {
      pruneTimers.delete(s.sessionId);
      if (tracked.get(s.sessionId) === s && s.state === 'stopped') {
        tracked.delete(s.sessionId);
        save();
        render();
      }
    }, delayMs).unref();
    pruneTimers.set(s.sessionId, timer);
  }
  function finish(s: TrackedSession, reason?: string) {
    const prevState = s.state;
    s.controller.abort();
    s.connected = false;
    s.disconnectReason = reason;
    s.state = reason ? 'error' : 'stopped';
    s.endedAt = Date.now();
    if (!reason) {
      save();
      schedulePrune(s);
      if (prevState !== 'stopped') ctx?.ui.notify(`■ [${s.sessionId}] 已关闭`, 'info');
    }
    render();
    if (reason) {
      const message = `✗ [${s.sessionId}] 异常退出：${reason}`;
      ctx.ui.notify(message, 'error');
      report(s, message, s.lastEventSeq);
    }
  }
  async function update(s: TrackedSession, status: ControlStatusResponse, settled = false) {
    if (s.controller.signal.aborted) return;
    const wasBusy = s.status?.busy;
    const active = s.state === 'working' || s.state === 'needs_approval';
    s.status = status;
    s.connected = true;
    s.disconnectReason = undefined;
    if (status.pendingPrompts.length) {
      s.state = 'needs_approval';
      for (const p of status.pendingPrompts) {
        if (s.notifiedPromptIds.has(p.id)) continue;
        s.notifiedPromptIds.add(p.id);
        ctx.ui.notify(`⚠ [${s.sessionId}] 待确认：${brief(p.title)}（运行 /ctl approve 处理）`, 'warning');
      }
    } else if (status.busy) s.state = 'working';
    else if (active || settled) s.state = 'done';
    if (s.state !== 'done') s.endedAt = undefined;
    else s.endedAt ??= Date.now();
    render();
    if (s.state === 'done' && (wasBusy || settled)) await complete(s, status.eventCount);
  }
  function watch(s: TrackedSession, meta: ControlSessionMeta, since?: number) {
    const { signal } = s.controller,
      id = s.sessionId;
    let retry = 0,
      legacy = false;
    function schedule(ms: number) {
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', cancel);
        void connect();
      }, ms).unref();
      const cancel = () => clearTimeout(timer);
      signal.addEventListener('abort', cancel, { once: true });
    }
    async function stream() {
      const attempt = new AbortController();
      const onParentAbort = () => attempt.abort();
      signal.addEventListener('abort', onParentAbort, { once: true });
      const liveness =
        livenessPollMs > 0
          ? setInterval(() => {
              const pid = s.status?.pid;
              if (s.connected && pid && !isPidAlive(pid)) attempt.abort();
            }, livenessPollMs).unref()
          : undefined;
      try {
        for await (const frame of c.controlStream(meta, attempt.signal, since)) {
          if (signal.aborted) return;
          if (frame.event === 'legacy') {
            legacy = true;
            return;
          }
          if (frame.event === 'snapshot') {
            await update(s, frame.data);
            since ??= frame.data.eventCount;
            s.lastEventSeq = since;
            continue;
          }
          const { seq, type, data } = frame.data;
          if (seq <= s.lastEventSeq) continue;
          if (type === 'session_shutdown') return finish(s);
          if (refreshEvents.has(type)) {
            // 首帧和 /status 可能已经覆盖后续多条 trace。仅补结算，不回放旧弹窗。
            const status = s.status!;
            const settled =
              type === 'agent_settled' ||
              (type === 'factory_phase_change' && data?.active === false && !!s.delegatedAt);
            if (seq > status.eventCount) await update(s, await c.getControlStatus(id, options), settled);
            else if (settled && seq > (s.lastNotifiedDoneSeq ?? 0)) await update(s, status, true);
          }
          since = s.lastEventSeq = seq;
          retry = 0;
        }
        if (!signal.aborted) throw Error('事件流断开');
      } finally {
        clearInterval(liveness);
        signal.removeEventListener('abort', onParentAbort);
      }
    }
    async function connect() {
      try {
        if (!legacy) await stream();
        if (signal.aborted) return;
        const status = await c.getControlStatus(id, options);
        const activity =
          status.commandSeq !== undefined &&
          status.eventCount > status.commandSeq &&
          (s.status?.commandSeq !== status.commandSeq || s.lastEventSeq === status.commandSeq);
        await update(s, status, activity && (!!s.status || since !== undefined));
        s.lastEventSeq = status.eventCount;
        retry = 0;
        if (!signal.aborted) schedule(1000);
      } catch (e) {
        if (signal.aborted) return;
        s.connected = false;
        s.disconnectReason = String(e);
        render();
        const alive = await c.getControlHealth(id, { ...options, timeoutMs: 1000 }).then(
          (h) => h.sessionId === id,
          () => false,
        );
        if (signal.aborted) return;
        if (alive) return schedule([500, 1000, 2000, 5000][Math.min(retry++, 3)]);
        const stopped =
          existsSync(join(meta.sessionDir, 'meta.json')) &&
          c.loadSessionMeta(id, options.controlDir).stoppedAt;
        finish(s, stopped ? undefined : s.disconnectReason);
      }
    }
    void connect();
  }
  function track(meta: ControlSessionMeta, data: Delegation, since?: number) {
    clearPrune(meta.sessionId);
    const s: TrackedSession = {
      ...data,
      cwd: meta.cwd,
      mode: meta.launchMode,
      state: 'starting',
      connected: false,
      lastEventSeq: since ?? 0,
      notifiedPromptIds: new Set(),
      controller: new AbortController(),
    };
    tracked.set(s.sessionId, s);
    if (meta.stoppedAt) finish(s);
    else watch(s, meta, since);
    return s;
  }
  function attach(meta: ControlSessionMeta, label?: string, since?: number) {
    const existing = tracked.get(meta.sessionId);
    const s =
      existing && existing.state !== 'stopped'
        ? existing
        : track(meta, { sessionId: meta.sessionId, label }, since);
    save();
    render();
    return s;
  }
  function delegated(id: string, message: string, seq: number, label?: string) {
    const s = tracked.get(id) ?? track(c.loadSessionMeta(id, options.controlDir), { sessionId: id }, seq);
    s.label = label ?? s.label;
    s.lastDelegation = brief(message);
    s.delegatedAt = Date.now();
    if (s.state === 'done' && (s.lastNotifiedDoneSeq ?? 0) < seq) {
      s.state = 'starting';
      s.endedAt = undefined;
    }
    save();
    render();
  }
  function detach(ids: string[]) {
    for (const id of ids) {
      clearPrune(id);
      tracked.get(id)?.controller.abort();
      tracked.delete(id);
    }
    save();
    render();
  }
  async function sync() {
    const pruned: string[] = [];
    const updated: string[] = [];
    for (const [id, s] of [...tracked.entries()]) {
      if (s.state === 'stopped') {
        clearPrune(id);
        s.controller.abort();
        tracked.delete(id);
        pruned.push(id);
        continue;
      }
      if (s.state === 'error') continue;
      const alive = await c.getControlHealth(id, { ...options, timeoutMs: 800 }).then(
        (h) => h.sessionId === id,
        () => false,
      );
      if (!alive && tracked.get(id) === s) {
        let stopped = false;
        try {
          stopped = Boolean(c.loadSessionMeta(id, options.controlDir).stoppedAt);
        } catch {
          stopped = true;
        }
        if (stopped) {
          clearPrune(id);
          s.controller.abort();
          tracked.delete(id);
          pruned.push(id);
        } else {
          finish(s, '进程已退出');
          updated.push(id);
        }
      }
    }
    const external = (await c.listControlSessions(options)).filter(
      (item) => item.meta.pid !== process.pid && !tracked.has(item.sessionId),
    );
    if (pruned.length || updated.length) save();
    render();
    return { pruned, updated, external };
  }
  function shutdown() {
    for (const id of [...pruneTimers.keys()]) clearPrune(id);
    for (const s of tracked.values()) s.controller.abort();
    tracked.clear();
    render();
  }
  function restore(_: unknown, context: ExtensionContext) {
    shutdown();
    ctx = context;
    render = controlPanel(ctx.ui, tracked);
    const entry = ctx.sessionManager
      .getBranch()
      .findLast((e) => e.type === 'custom' && e.customType === entryType);
    if (entry?.type !== 'custom') return;
    let skipped = false;
    for (const data of entry.data as Delegation[]) {
      try {
        const meta = c.loadSessionMeta(data.sessionId, options.controlDir);
        if (meta.stoppedAt || !existsSync(meta.socketPath)) {
          skipped = true;
          continue;
        }
        track(meta, data);
      } catch (e) {
        skipped = true;
        ctx.ui.notify(`无法恢复 ${data.sessionId}：${e}`, 'warning');
      }
    }
    if (skipped) save();
    render();
  }
  pi.on('session_start', restore);
  pi.on('session_tree', restore);
  pi.on('session_shutdown', shutdown);
  return {
    tracked,
    attach,
    delegated,
    detach,
    sync,
    stopped(id: string) {
      const s = tracked.get(id);
      if (s && s.state !== 'stopped') finish(s);
    },
  };
}
export type ControlMonitor = ReturnType<typeof registerControlMonitor>;
