import { saveSessionFile } from './session-store.ts';
import { randomUUID } from 'node:crypto';
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,

} from 'node:fs';
import { once } from 'node:events';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import {
  PI_EVENTS,
  THINKING_LEVELS,
  type ThinkingLevel,
  type UiPromptBridgeSlot,
  type WarpReportedEvent,
  type WarpDispatchedEvent,
  type WarpAbortedEvent,
} from 'pi-protocol';
import {
  controlRootDir,
  validateSessionId,
  resolveControlSocketPath,
  addUsageTotals,
  emptyUsageTotals,
  type ControlStatusResponse,
  type ControlAutoPolicy,
  type ControlSessionMeta,
  type ControlTraceEvent,
  type ControlMessageSummary,
  type TeamControlHooks,
} from '../types.ts';
import { installUiProxy } from '../ui/ui-proxy.ts';
import { sessionDomains, statusAliases } from './domains.ts';
import { evaluateSessionDir, readTrace } from '../eval/eval.ts';

import { readJsonBody as body } from 'pi-runtime/uds';
export function readPolicy(value: unknown): ControlAutoPolicy {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('无效 policy');
  for (const [k, v] of Object.entries(value)) {
    if (['remoteEditor', 'autoApprovePermissions', 'autoReadPages'].includes(k) && typeof v === 'boolean')
      continue;
    if (
      ['autoApprovePatterns', 'preferredOptionPatterns'].includes(k) &&
      Array.isArray(v) &&
      v.every((p) => typeof p === 'string')
    ) {
      for (const p of v) if (p.startsWith('/') && p.endsWith('/') && p.length > 2) new RegExp(p.slice(1, -1));
      continue;
    }
    throw Error(`无效策略字段：${k}`);
  }
  return value as ControlAutoPolicy;
}
function messages(ctx: ExtensionContext): ControlMessageSummary[] {
  const result: ControlMessageSummary[] = [];
  for (const e of ctx.sessionManager.getEntries()) {
    if (e.type === 'custom' && e.customType === 'factory-milestone')
      result.push({ index: result.length, role: 'custom', customType: e.customType, text: String(e.data) });
    if (e.type !== 'message' || e.message.role === 'toolResult') continue;
    const m = e.message;
    if (!('content' in m)) continue;
    const text =
      typeof m.content === 'string'
        ? m.content
        : m.content.flatMap((p) => (p.type === 'text' ? [p.text] : [])).join('\n');
    result.push({ index: result.length, role: m.role, text, timestamp: m.timestamp });
  }
  return result;
}
export function registerControlServer(pi: ExtensionAPI) {
  let running: ReturnType<typeof runtime> | undefined;
  function runtime(ctx: ExtensionContext, meta: ControlSessionMeta) {
    let commandSeq: number | undefined;
    let seq = 0,
      usage = emptyUsageTotals(),
      workerUsage = emptyUsageTotals(),
      lastEventAt = Date.now();
    const team: { hooks?: TeamControlHooks } = {};
    pi.events.emit(PI_EVENTS.TEAM_CONTROL, team);
    const persist = () => saveSessionFile(meta.sessionDir, 'meta.json', meta);
    const streams = new Set<ServerResponse>();
    const frame = (event: string, data: unknown) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    function log(type: string, data?: Record<string, unknown>) {
      const evt: ControlTraceEvent = { type, seq: ++seq, at: (lastEventAt = Date.now()), data };
      appendFileSync(meta.eventsPath, JSON.stringify(evt) + '\n', { mode: 0o600 });
      if (streams.size) {
        const trace = frame('trace', evt);
        for (const stream of streams) stream.write(trace);
      }
      return evt.seq;
    }
    const { observe, observers, matchWait } = sessionDomains(pi.events, meta, persist, log);
    const ui = installUiProxy(ctx.ui, () => meta.policy ?? {}, log, ctx.mode === 'tui');
    let lastBusy = false;
    function activity() {
      const domains = observe(),
        idle = ctx.isIdle(),
        hasPendingMessages = ctx.hasPendingMessages(),
        teamSnapshot = team.hooks?.snapshot();
      const busy =
        !idle || hasPendingMessages || (teamSnapshot?.pendingAssignments ?? 0) > 0 || Object.values(domains).some(d => d.busy ?? d.active);
      if (streams.size && lastBusy !== busy) log('busy_change', { busy });
      lastBusy = busy;
      return { domains, ...statusAliases(domains), idle, hasPendingMessages, team: teamSnapshot, busy };
    }
    function status(): ControlStatusResponse {
      const current = activity();
      return {
        protocolVersion: 2,
        sessionId: meta.sessionId,
        alive: true,
        pid: process.pid,
        cwd: ctx.cwd,
        mode: ctx.mode,
        ...current,
        tags: meta.tags,
        model: ctx.model && { provider: ctx.model.provider, id: ctx.model.id },
        thinkingLevel: ctx.thinkingLevel,
        contextUsage: ctx.getContextUsage(),
        uiSnapshot: ui.snapshot,
        pendingPrompts: ui.prompts(),
        policy: meta.policy ?? {},
        usage,
        workerUsage,
        commandSeq,
        eventCount: seq,
        lastEventAt,
        startedAt: meta.startedAt!,
        uptimeMs: Date.now() - meta.startedAt!,
      };
    }
    function subscribe(req: IncomingMessage, res: ServerResponse, since: string | null) {
      const snapshot = status();
      const replay = since !== null && Number(since) < seq ? readTrace(meta.eventsPath) : [];
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      res.write(frame('snapshot', snapshot));
      for (const evt of replay) if (evt.seq > Number(since)) res.write(frame('trace', evt));
      streams.add(res);
      const ping = setInterval(() => res.write(': ping\n\n'), 15000).unref();
      req.once('close', () => {
        clearInterval(ping);
        streams.delete(res);
      });
    }
    async function route(req: IncomingMessage, { pathname, searchParams: q }: URL) {
      switch (`${req.method} ${pathname}`) {
        case 'GET /health':
          return { ok: true, protocolVersion: 2, sessionId: meta.sessionId, pid: process.pid };
        case 'GET /screen':
        case 'GET /status': {
          const snapshot = status();
          const until = q.get('until');
          if (until !== null) snapshot.waitMatched = matchWait(until, snapshot.domains, snapshot.pendingPrompts.length > 0);
          return snapshot;
        }
        case 'GET /events': {
          const types = q.get('types')?.split(','),
            since = Number(q.get('since') ?? 0);
          const events = readTrace(meta.eventsPath)
            .filter((e) => e.seq > since && (!types || types.includes(e.type)))
            .slice(0, Number(q.get('limit') ?? 200));
          return { events, lastSeq: events.at(-1)?.seq ?? since };
        }
        case 'GET /messages': {
          const all = messages(ctx).filter((m) => q.get('textOnly') !== '1' || m.text);
          if (q.get('latest') === '1')
            return {
              messages: [
                all.findLast((m) => m.role === 'assistant'),
                all.findLast((m) => m.customType === 'factory-milestone'),
              ].filter(Boolean),
            };
          return { messages: all.slice(-Number(q.get('limit') ?? 30)) };
        }
        case 'GET /eval':
          observe();
          return evaluateSessionDir(meta.sessionDir, observers.values());
        case 'POST /send': {
          const b = await body(req);
          if (typeof b.message !== 'string' || !b.message.trim()) throw Error('需要 message');
          const deliverAs = b.deliverAs === 'steer' || b.deliverAs === 'followUp' ? b.deliverAs : undefined;
          if (!ctx.isIdle() && !deliverAs) throw Error('运行中请指定 steer 或 followUp');
          const seq = (commandSeq = log('command_sent', { message: b.message }));
          pi.sendUserMessage(b.message, { expandPromptTemplates: b.expandCommands !== false, deliverAs });
          return { accepted: true, seq };
        }
        case 'POST /respond':
          return { ...ui.respond(await body(req)), seq };
        case 'POST /policy': {
          const b = await body(req);
          meta.policy = readPolicy(b.policy ?? b);
          persist();
          log('policy_updated', { policy: meta.policy });
          ui.applyPolicy();
          return { ok: true, policy: meta.policy };
        }
        case 'POST /config': {
          const b = await body(req);
          if (b.thinkingLevel !== undefined && !THINKING_LEVELS.includes(b.thinkingLevel as ThinkingLevel))
            throw Error('无效 thinkingLevel');
          if (b.provider && !b.model) throw Error('指定 provider 需要 model');
          if (b.model) {
            const model = ctx.modelRegistry
              .getAvailable()
              .find((m) => m.id === b.model && m.provider === (b.provider ?? ctx.model?.provider));
            if (!model || !(await pi.setModel(model))) throw Error('模型不可用');
            meta.model = model.id;
            meta.provider = model.provider;
          }
          if (b.thinkingLevel !== undefined) {
            pi.setThinkingLevel(b.thinkingLevel as ThinkingLevel);
            meta.thinking = pi.getThinkingLevel();
          }
          persist();
          return { model: meta.model, provider: meta.provider, thinkingLevel: ctx.thinkingLevel };
        }
        case 'POST /abort':
          ctx.abort();
          return { ok: true };
        case 'POST /team/abort':
        case 'POST /team/close': {
          const b = await body(req);
          if (!team.hooks || typeof b.name !== 'string') throw Error('需要团队及成员名');
          return pathname.endsWith('/abort')
            ? team.hooks.abortMember(b.name)
            : team.hooks.closeMember(b.name, {
                force: b.force === true,
                removeWorktree: b.removeWorktree === true,
              });
        }
        case 'POST /shutdown':
          setImmediate(() => {
            for (const p of ui.prompts()) if (!p.localOnly) ui.respond({ promptId: p.id, cancel: true });
            ctx.shutdown();
          });
          return { ok: true };
        default:
          throw Error('未知端点');
      }
    }
    const server: Server = createServer(async (req, res) => {
      try {
        const url = new URL(req.url ?? '/', 'http://localhost');
        if (req.method === 'GET' && url.pathname === '/stream')
          return subscribe(req, res, url.searchParams.get('since'));
        const result = await route(req, url);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(result));
      } catch (e) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: String(e) }));
      }
    });
    let timer: NodeJS.Timeout | undefined;
    return {
      meta,
      ui,
      log,
      observe,
      addUsage: (u: Partial<typeof usage>, worker = false) => {
        if (worker) workerUsage = addUsageTotals(workerUsage, u);
        else usage = addUsageTotals(usage, u);
      },
      async start() {
        try {
          server.listen(meta.socketPath);
          await once(server, 'listening');
          chmodSync(meta.socketPath, 0o600);
          persist();
          log('session_start');
          ctx.ui.setStatus('pi-ctl', `ctl: ${meta.sessionId}`);
          timer = setInterval(() => (streams.size ? activity() : observe()), 1000);
          timer.unref();
        } catch (e) {
          ui.restore();
          if (server.listening) server.close();
          throw e;
        }
      },
      async stop() {
        clearInterval(timer);
        observe();
        ui.restore();
        ctx.ui.setStatus('pi-ctl', undefined);
        meta.stoppedAt = Date.now();
        log('session_shutdown');
        for (const stream of streams) stream.end();
        persist();
        await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
      },
    };
  }
  async function start(
    ctx: ExtensionContext,
    id: string,
    dir?: string,
    socket?: string,
    policy?: ControlAutoPolicy,
  ) {
    if (running) throw Error('控制面已运行');
    const sessionId = validateSessionId(id);
    const sessionDir = dir ?? join(controlRootDir(), sessionId);
    mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
    const file = join(sessionDir, 'meta.json');
    const seed = dir && existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
    if (existsSync(join(sessionDir, 'events.jsonl'))) throw Error('会话名已使用，请指定新名称');
    const meta: ControlSessionMeta = {
      ...seed,
      version: 1,
      sessionId,
      sessionDir,
      cwd: ctx.cwd,
      socketPath: socket ?? resolveControlSocketPath(sessionDir, id),
      eventsPath: join(sessionDir, 'events.jsonl'),
      startedAt: Date.now(),
      createdAt: seed.createdAt ?? Date.now(),
      launchMode: seed.launchMode ?? (ctx.mode === 'tui' ? 'tab' : 'headless'),
      pid: process.pid,
      model: ctx.model?.id,
      provider: ctx.model?.provider,
      thinking: ctx.thinkingLevel,
      policy,
    };
    const next = runtime(ctx, meta);
    await next.start();
    running = next;
  }
  pi.events.on(PI_EVENTS.UI_PROMPT_BRIDGE, (data) => {
    if (running) (data as UiPromptBridgeSlot).bridge = running.ui.bridge;
  });
  pi.on('session_start', async (e, ctx) => {
    const env = process.env,
      id = env.PI_CONTROL_SESSION;
    if (!id || e.reason !== 'startup') return;
    const { PI_CONTROL_DIR: dir, PI_CONTROL_SOCKET: socket, PI_CONTROL_POLICY: policy } = env;
    for (const k of ['SESSION', 'DIR', 'SOCKET', 'POLICY']) delete env['PI_CONTROL_' + k];
    await start(ctx, id, dir, socket, policy ? readPolicy(JSON.parse(policy)) : {});
  });
  async function stop() {
    const r = running;
    running = undefined;
    await r?.stop();
  }
  pi.on('session_shutdown', stop);
  pi.registerCommand('pi-ctl', {
    description: '本会话控制面：start [name] | status | stop',
    async handler(args, ctx) {
      const [op, id] = args.trim().split(/\s+/);
      if (op === 'start') await start(ctx, id ?? `ctl-${randomUUID().slice(0, 8)}`);
      if (op === 'stop') await stop();
      ctx.ui.notify(running ? `控制面：${running.meta.sessionId}` : '未启用控制面');
    },
  });
  pi.on('agent_start', () => {
    running?.log('agent_start');
  });
  pi.on('agent_settled', (e) => {
    running?.log('agent_settled', { aborted: e.aborted });
    running?.observe();
  });
  pi.on('turn_start', () => {
    running?.log('turn_start');
  });
  pi.on('turn_end', ({ message: m }) => {
    if (!running || m.role !== 'assistant') return;
    const u = m.usage;
    const totals = {
      turns: 1,
      inputTokens: u.input,
      outputTokens: u.output,
      cacheReadTokens: u.cacheRead,
      cacheWriteTokens: u.cacheWrite,
      totalTokens: u.totalTokens,
      cost: u.cost.total,
    };
    running.addUsage(totals);
    running.log('turn_end', { ...totals, stopReason: m.stopReason, errorMessage: m.errorMessage });
  });
  pi.on('tool_call', (e) => {
    running?.log('tool_call', { toolName: e.toolName, toolCallId: e.toolCallId });
    running?.addUsage({ toolCalls: 1 });
  });
  pi.on('tool_result', (e) => {
    running?.log('tool_result', { toolName: e.toolName, toolCallId: e.toolCallId, isError: e.isError });
  });
  pi.events.on(PI_EVENTS.SWARM_DISPATCHED, (d) =>
    running?.log('swarm_dispatched', { ...(d as WarpDispatchedEvent) }),
  );
  pi.events.on(PI_EVENTS.SWARM_ABORTED, (d) => running?.log('swarm_aborted', { ...(d as WarpAbortedEvent) }));
  pi.events.on(PI_EVENTS.SWARM_REPORTED, (d) => {
    const e = d as WarpReportedEvent;
    if (e.usage) running?.addUsage(e.usage, true);
    running?.log('swarm_reported', { ...e });
  });
  return { stop };
}
