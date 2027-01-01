import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import * as c from '../core/client.ts';
import { brief, controlPanel } from './panel.ts';
import type { ControlLaunchMode, ControlSessionMeta, ControlStatusResponse } from '../types.ts';

export type TrackedState = 'starting' | 'working' | 'needs_approval' | 'done' | 'error' | 'stopped';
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
const refreshEvents = new Set([
  'agent_start',
  'agent_settled',
  'factory_phase_change',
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
export function registerControlMonitor(pi: ExtensionAPI, options: c.ClientOptions = {}) {
  const tracked = new Map<string, TrackedSession>();
  let ctx: ExtensionContext;
  let render = () => {};
  function save() {
    pi.appendEntry(
      entryType,
      [...tracked.values()].map(({ sessionId, label, lastDelegation, delegatedAt }) => ({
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
  function finish(s: TrackedSession, reason?: string) {
    s.controller.abort();
    s.connected = false;
    s.disconnectReason = reason;
    s.state = reason ? 'error' : 'stopped';
    s.endedAt = Date.now();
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
      for await (const frame of c.controlStream(meta, signal, since)) {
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
    const s = tracked.get(meta.sessionId) ?? track(meta, { sessionId: meta.sessionId, label }, since);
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
      tracked.get(id)?.controller.abort();
      tracked.delete(id);
    }
    save();
    render();
  }
  function shutdown() {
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
    for (const data of entry.data as Delegation[]) {
      try {
        track(c.loadSessionMeta(data.sessionId, options.controlDir), data);
      } catch (e) {
        ctx.ui.notify(`无法恢复 ${data.sessionId}：${e}`, 'warning');
      }
    }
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
    stopped(id: string) {
      const s = tracked.get(id);
      if (s && s.state !== 'stopped') finish(s);
    },
  };
}
export type ControlMonitor = ReturnType<typeof registerControlMonitor>;
