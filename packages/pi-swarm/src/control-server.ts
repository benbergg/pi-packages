import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import {
  PI_EVENTS,
  PROTOCOL_VERSION,
  queryPlanSnapshot,
  type PlanSnapshot,
  type UiPromptAnswer,
  type UiPromptBridge,
  type UiPromptBridgeSlot,
  type UiPromptRequest,
  type UiPromptResolution,
  type WarpAbortedEvent,
  type WarpDispatchedEvent,
  type WarpReportedEvent,
} from '../../pi-protocol/index.ts';
import { evaluateTrace } from './control-eval.ts';
import {
  addUsageTotals,
  CONTROL_PROTOCOL_VERSION,
  controlRootDir,
  emptyUsageTotals,
  resolveControlSocketPath,
  validateSessionId,
  type ControlAutoPolicy,
  type ControlMessageSummary,
  type ControlSessionMeta,
  type ControlStatusResponse,
  type ControlTraceEvent,
  type ControlTraceEventType,
  type ControlUsageTotals,
  type PendingUiPrompt,
  type TeamControlHooks,
} from './control-types.ts';

const DEFAULT_PREFERRED_OPTIONS = ['并发专家会诊', '并发调研团', '批准', '确认', '允许', '继续'];
const REJECT_LIKE_OPTIONS = ['暂缓并退出', '取消', '拒绝', '否', '退出'];

function safePreview(text: string, maxLen = 300): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length > maxLen ? `${clean.slice(0, maxLen)}…` : clean;
}

function matchPattern(text: string, pattern: string): boolean {
  if (pattern.startsWith('/') && pattern.endsWith('/') && pattern.length > 2) {
    try {
      return new RegExp(pattern.slice(1, -1), 'i').test(text);
    } catch {
      return text.includes(pattern);
    }
  }
  return text.toLowerCase().includes(pattern.toLowerCase());
}

function pickAutoOption(options: string[], preferred?: string[]): string | undefined {
  if (!options.length) return undefined;
  const patterns = preferred?.length ? preferred : DEFAULT_PREFERRED_OPTIONS;
  for (const pat of patterns) {
    const found = options.find(opt => matchPattern(opt, pat));
    if (found) return found;
  }
  const nonReject = options.find(opt => !REJECT_LIKE_OPTIONS.some(r => opt.trim() === r));
  return nonReject ?? options[0];
}

function evaluateAutoPolicy(
  request: UiPromptRequest,
  policy: ControlAutoPolicy,
): UiPromptResolution | undefined {
  const isPermission = request.kind === 'permission' || request.kind === 'confirm';
  const matchesTitle = Boolean(
    policy.autoApprovePatterns?.some(pat => matchPattern(request.title, pat)),
  );
  if (!(isPermission && policy.autoApprovePermissions) && !matchesTitle) return undefined;

  if (request.kind === 'confirm') {
    return { status: 'submitted', confirmed: true };
  }
  const questions = request.questions ?? [];
  if (!questions.length) {
    return { status: 'submitted', confirmed: true };
  }
  const answers: UiPromptAnswer[] = [];
  for (const q of questions) {
    const chosen = pickAutoOption(q.options, policy.preferredOptionPatterns);
    if (!chosen) return undefined;
    answers.push({ selected: [chosen] });
  }
  return { status: 'submitted', answers, confirmed: true };
}

function extractMessageText(message: unknown): string {
  if (!message || typeof message !== 'object') return '';
  const content = (message as { content?: unknown }).content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map(part => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object' && 'type' in part && (part as { type?: unknown }).type === 'text') {
          return String((part as { text?: unknown }).text ?? '');
        }
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

function extractMessageToolCalls(message: unknown): string[] {
  if (!message || typeof message !== 'object') return [];
  const content = (message as { content?: unknown }).content;
  if (!Array.isArray(content)) return [];
  const names: string[] = [];
  for (const part of content) {
    if (!part || typeof part !== 'object') continue;
    const rec = part as { type?: unknown; name?: unknown; toolName?: unknown };
    if (rec.type === 'toolCall' || rec.type === 'tool_use') {
      const name = typeof rec.name === 'string' ? rec.name : typeof rec.toolName === 'string' ? rec.toolName : undefined;
      if (name) names.push(name);
    }
  }
  return names;
}

function resolveWikiRootDir(): string | undefined {
  const cfgPath = process.env.PI_WIKI_CONFIG
    ? resolve(process.env.PI_WIKI_CONFIG)
    : join(homedir(), '.pi', 'agent', 'pi-wiki.json');
  try {
    if (existsSync(cfgPath)) {
      const parsed = JSON.parse(readFileSync(cfgPath, 'utf8')) as { globalRoot?: unknown };
      if (typeof parsed.globalRoot === 'string' && parsed.globalRoot.trim()) {
        return resolve(parsed.globalRoot.trim());
      }
    }
  } catch { /* ignore */ }
  const fallback = join(homedir(), 'workspace', 'Knowledge-Library', 'pi-wiki');
  return existsSync(fallback) ? fallback : undefined;
}

function resolveDocumentPaths(plan: PlanSnapshot): Record<string, string> | undefined {
  const docs = plan.active ? plan.plan?.documents : undefined;
  if (!docs || !Object.keys(docs).length) return undefined;
  const wikiRoot = plan.plan?.storage === 'wiki' ? resolveWikiRootDir() : undefined;
  const out: Record<string, string> = {};
  for (const [kind, rel] of Object.entries(docs)) {
    if (typeof rel !== 'string' || !rel.trim()) continue;
    if (isAbsolute(rel)) {
      out[kind] = rel;
    } else if (wikiRoot) {
      out[kind] = join(wikiRoot, rel);
    }
  }
  return Object.keys(out).length ? out : undefined;
}

function concisePromptTitle(title: string): string {
  const firstLine = title.split(/\r?\n/).map(s => s.trim()).find(Boolean) ?? title.trim();
  return firstLine.length > 120 ? `${firstLine.slice(0, 119)}…` : firstLine;
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  let raw = '';
  req.setEncoding('utf8');
  for await (const chunk of req) raw += chunk;
  if (!raw.trim()) return {};
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('请求体必须为 JSON 对象');
  }
  return parsed as Record<string, unknown>;
}

function writeJson(res: ServerResponse, statusCode: number, data: unknown): void {
  res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

interface PendingPromptEntry {
  prompt: PendingUiPrompt;
  remoteAbort: AbortController;
  resolveRemote: (resolution: UiPromptResolution) => void;
}

export interface ControlServerHandle {
  sessionId: string;
  sessionDir: string;
  socketPath: string;
  stop(): Promise<void>;
}

export function registerControlServer(
  pi: ExtensionAPI,
  teamHooks?: TeamControlHooks,
): { getActiveHandle(): ControlServerHandle | undefined } {
  let runtimeCtx: ExtensionContext | undefined;
  let server: Server | undefined;
  let meta: ControlSessionMeta | undefined;
  let policy: ControlAutoPolicy = {};
  let eventSeq = 0;
  const recentEvents: ControlTraceEvent[] = [];
  const pendingPrompts = new Map<string, PendingPromptEntry>();
  let mainUsage: ControlUsageTotals = emptyUsageTotals();
  let workerUsage: ControlUsageTotals = emptyUsageTotals();
  let lastPlanStage: string | undefined;
  let lastPlanId: string | undefined;
  let startedAt = 0;
  let lastNotification: { at: number; type: string; message: string } | undefined;
  let originalNotify: ExtensionContext['ui']['notify'] | undefined;
  let wrappedUi: ExtensionContext['ui'] | undefined;

  function persistMeta() {
    if (!meta) return;
    try {
      mkdirSync(meta.sessionDir, { recursive: true });
      writeFileSync(join(meta.sessionDir, 'meta.json'), JSON.stringify(meta, null, 2));
    } catch { /* best-effort */ }
  }

  function recordEvent(type: ControlTraceEventType, data?: Record<string, unknown>): ControlTraceEvent {
    const evt: ControlTraceEvent = {
      seq: ++eventSeq,
      at: Date.now(),
      type,
      ...(data ? { data } : {}),
    };
    recentEvents.push(evt);
    if (recentEvents.length > 2000) recentEvents.splice(0, recentEvents.length - 2000);
    if (meta) {
      try {
        appendFileSync(meta.eventsPath, `${JSON.stringify(evt)}\n`, 'utf8');
      } catch { /* best-effort */ }
    }
    return evt;
  }

  function checkPlanStageTransition(): PlanSnapshot {
    const snap = queryPlanSnapshot(pi.events);
    if (!meta) return snap;
    const status = snap.active ? snap.plan?.status : undefined;
    const planId = snap.active ? snap.plan?.id : undefined;
    if (status && (status !== lastPlanStage || planId !== lastPlanId)) {
      lastPlanStage = status;
      lastPlanId = planId;
      recordEvent('plan_stage_change', {
        planId,
        goal: snap.plan?.goal,
        status,
        documents: snap.plan?.documents ?? {},
      });
    }
    return snap;
  }

  function buildStatus(): ControlStatusResponse {
    const ctx = runtimeCtx;
    const plan = checkPlanStageTransition();
    const model = ctx?.model ? { provider: ctx.model.provider, id: ctx.model.id } : undefined;
    const contextUsage = ctx?.getContextUsage?.();
    const teamSnap = teamHooks?.snapshot();
    const documentPaths = resolveDocumentPaths(plan);
    return {
      protocolVersion: CONTROL_PROTOCOL_VERSION,
      sessionId: meta?.sessionId ?? '',
      alive: Boolean(server),
      pid: process.pid,
      cwd: ctx ? realpathSync(ctx.cwd) : meta?.cwd ?? process.cwd(),
      mode: ctx?.mode ?? 'unknown',
      idle: ctx ? ctx.isIdle() : true,
      hasPendingMessages: ctx ? ctx.hasPendingMessages() : false,
      ...(model ? { model } : {}),
      ...(ctx?.thinkingLevel ? { thinkingLevel: ctx.thinkingLevel } : {}),
      ...(contextUsage ? { contextUsage } : {}),
      pendingPrompts: [...pendingPrompts.values()].map(entry => entry.prompt),
      policy: { ...policy },
      plan,
      ...(documentPaths ? { documentPaths } : {}),
      ...(teamSnap ? { team: teamSnap } : {}),
      usage: { ...mainUsage },
      workerUsage: { ...workerUsage },
      eventCount: eventSeq,
      startedAt,
      uptimeMs: startedAt ? Math.max(0, Date.now() - startedAt) : 0,
      ...(recentEvents.length ? { lastEventAt: recentEvents[recentEvents.length - 1].at } : {}),
      ...(lastNotification ? { lastNotification } : {}),
    };
  }

  function buildMessages(limit = 30, options?: { textOnly?: boolean }): ControlMessageSummary[] {
    const entries = runtimeCtx?.sessionManager?.getEntries?.() ?? [];
    const results: ControlMessageSummary[] = [];
    let index = 0;
    for (const entry of entries) {
      if (!entry || typeof entry !== 'object' || !('type' in entry)) continue;
      if (entry.type === 'message' && 'message' in entry) {
        const msg = (entry as { message: Record<string, unknown> }).message;
        const role = typeof msg.role === 'string' ? msg.role : 'unknown';
        if (role === 'toolResult') continue;
        const text = extractMessageText(msg);
        const toolCalls = extractMessageToolCalls(msg);
        const msgIndex = index++;
        if (options?.textOnly && !text.trim()) continue;
        results.push({
          index: msgIndex,
          role,
          ...(typeof msg.customType === 'string' ? { customType: msg.customType } : {}),
          text,
          ...(toolCalls.length ? { toolCalls } : {}),
          ...(typeof msg.stopReason === 'string' ? { stopReason: msg.stopReason } : {}),
          ...(typeof msg.timestamp === 'number' ? { timestamp: msg.timestamp } : {}),
        });
      }
    }
    return limit > 0 && results.length > limit ? results.slice(-limit) : results;
  }

  function buildUiPromptBridge(): UiPromptBridge {
    return {
      async wrap<T>(
        request: UiPromptRequest,
        runLocal: (signal: AbortSignal) => Promise<T>,
        mapRemote: (resolution: UiPromptResolution) => T,
        parentSignal?: AbortSignal,
      ): Promise<T> {
        const promptId = `p-${randomUUID().slice(0, 8)}`;
        const duplicatesQuestion =
          request.questions?.length === 1 && request.questions[0].question === request.title;
        const prompt: PendingUiPrompt = {
          id: promptId,
          kind: request.kind,
          title: duplicatesQuestion ? concisePromptTitle(request.title) : request.title,
          ...(request.details ? { details: request.details } : {}),
          ...(request.questions ? { questions: request.questions } : {}),
          createdAt: Date.now(),
        };
        recordEvent('ui_prompt_open', {
          promptId,
          kind: request.kind,
          title: safePreview(request.title, 200),
          optionCount: request.questions?.[0]?.options.length ?? 0,
        });

        const auto = evaluateAutoPolicy(request, policy);
        if (auto) {
          recordEvent('ui_prompt_resolved', {
            promptId,
            source: 'policy',
            status: auto.status,
            ...(auto.status === 'submitted' ? { answers: auto.answers, confirmed: auto.confirmed } : {}),
          });
          return mapRemote(auto);
        }

        const remoteAbort = new AbortController();
        let resolveRemote!: (resolution: UiPromptResolution) => void;
        const remotePromise = new Promise<UiPromptResolution>(resolve => {
          resolveRemote = resolve;
        });

        pendingPrompts.set(promptId, { prompt, remoteAbort, resolveRemote });

        const combinedSignal = parentSignal
          ? AbortSignal.any([parentSignal, remoteAbort.signal])
          : remoteAbort.signal;

        let winner: 'local' | 'remote' | undefined;
        const localPromise = runLocal(combinedSignal).then(
          value => ({ ok: true as const, value }),
          error => ({ ok: false as const, error }),
        );

        try {
          const raced = await Promise.race([
            localPromise.then(res => ({ source: 'local' as const, res })),
            remotePromise.then(resolution => ({ source: 'remote' as const, resolution })),
          ]);

          winner = raced.source;
          pendingPrompts.delete(promptId);

          if (raced.source === 'remote') {
            remoteAbort.abort();
            // Swallow local settlement after aborting the TUI overlay.
            void localPromise.catch(() => {});
            recordEvent('ui_prompt_resolved', {
              promptId,
              source: 'remote',
              status: raced.resolution.status,
              ...(raced.resolution.status === 'submitted'
                ? { answers: raced.resolution.answers, confirmed: raced.resolution.confirmed, text: raced.resolution.text }
                : {}),
            });
            return mapRemote(raced.resolution);
          }

          if (!raced.res.ok) {
            recordEvent('ui_prompt_resolved', {
              promptId,
              source: 'human',
              status: 'error',
              error: String(raced.res.error),
            });
            throw raced.res.error;
          }
          recordEvent('ui_prompt_resolved', {
            promptId,
            source: 'human',
            status: raced.res.value === undefined ? 'cancelled' : 'submitted',
          });
          return raced.res.value;
        } finally {
          if (!winner) pendingPrompts.delete(promptId);
        }
      },
    };
  }

  function resolvePendingPrompt(body: Record<string, unknown>): { promptId: string; status: string } {
    const promptId = typeof body.promptId === 'string' && body.promptId.trim()
      ? body.promptId.trim()
      : pendingPrompts.size === 1
        ? [...pendingPrompts.keys()][0]
        : '';
    if (!promptId) {
      throw new Error(pendingPrompts.size === 0 ? '当前没有待响应的 UI 弹窗' : '存在多个待响应弹窗，请显式指定 promptId');
    }
    const entry = pendingPrompts.get(promptId);
    if (!entry) throw new Error(`未找到待响应弹窗：${promptId}`);

    if (body.cancel === true) {
      entry.resolveRemote({ status: 'cancelled' });
      return { promptId, status: 'cancelled' };
    }

    if (Array.isArray(body.answers)) {
      const answers = body.answers as UiPromptAnswer[];
      entry.resolveRemote({ status: 'submitted', answers, confirmed: true });
      return { promptId, status: 'submitted' };
    }

    if (typeof body.confirmed === 'boolean') {
      const q = entry.prompt.questions?.[0];
      const chosen = body.confirmed
        ? pickAutoOption(q?.options ?? ['确认'], ['确认', '批准']) ?? '确认'
        : '取消';
      entry.resolveRemote({
        status: 'submitted',
        confirmed: body.confirmed,
        ...(q ? { answers: [{ selected: [chosen] }] } : {}),
      });
      return { promptId, status: 'submitted' };
    }

    const q = entry.prompt.questions?.[0];
    const selected: string[] = [];
    if (Array.isArray(body.selected)) {
      for (const item of body.selected) {
        if (typeof item === 'string' && item.trim()) selected.push(item.trim());
      }
    }
    if (Array.isArray(body.index) && q) {
      for (const idx of body.index) {
        if (typeof idx === 'number' && Number.isInteger(idx) && idx >= 1 && idx <= q.options.length) {
          selected.push(q.options[idx - 1]);
        }
      }
    }
    const text = typeof body.text === 'string' && body.text.trim() ? body.text.trim() : undefined;
    if (!selected.length && !text) {
      throw new Error('请提供 selected、index、text、confirmed 或 cancel');
    }
    entry.resolveRemote({
      status: 'submitted',
      answers: [{ selected, ...(text ? { text } : {}) }],
      ...(text ? { text } : {}),
      confirmed: true,
    });
    return { promptId, status: 'submitted' };
  }

  async function handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const pathname = url.pathname;
    try {
      if (req.method === 'GET' && pathname === '/health') {
        return writeJson(res, 200, {
          ok: true,
          protocolVersion: CONTROL_PROTOCOL_VERSION,
          sessionId: meta?.sessionId,
          pid: process.pid,
          cwd: runtimeCtx ? realpathSync(runtimeCtx.cwd) : meta?.cwd,
          mode: runtimeCtx?.mode ?? 'unknown',
        });
      }
      if (req.method === 'GET' && pathname === '/status') {
        return writeJson(res, 200, buildStatus());
      }
      if (req.method === 'GET' && pathname === '/events') {
        const since = Number(url.searchParams.get('since') ?? '0');
        const limit = Number(url.searchParams.get('limit') ?? '200');
        const typesParam = url.searchParams.get('types');
        const typeFilter = typesParam ? new Set(typesParam.split(',').map(s => s.trim()).filter(Boolean)) : undefined;
        let filtered = recentEvents.filter(e => e.seq > (Number.isFinite(since) ? since : 0));
        if (typeFilter?.size) filtered = filtered.filter(e => typeFilter.has(e.type));
        if (Number.isFinite(limit) && limit > 0 && filtered.length > limit) {
          filtered = filtered.slice(-limit);
        }
        return writeJson(res, 200, { events: filtered, lastSeq: eventSeq });
      }
      if (req.method === 'GET' && pathname === '/messages') {
        const limit = Number(url.searchParams.get('limit') ?? '30');
        const textOnly = url.searchParams.get('textOnly') === '1' || url.searchParams.get('textOnly') === 'true';
        return writeJson(res, 200, { messages: buildMessages(Number.isFinite(limit) ? limit : 30, { textOnly }) });
      }
      if (req.method === 'GET' && pathname === '/eval') {
        if (!meta) return writeJson(res, 500, { error: '控制会话未初始化' });
        const plan = checkPlanStageTransition();
        const report = evaluateTrace(meta, recentEvents, plan);
        return writeJson(res, 200, report);
      }
      if (req.method === 'POST' && pathname === '/send') {
        const body = await readJsonBody(req);
        const message = typeof body.message === 'string' ? body.message : '';
        if (!message.trim()) return writeJson(res, 400, { error: 'message 不能为空' });
        const expandPromptTemplates = body.expandCommands !== false;
        const deliverAs = body.deliverAs === 'steer' || body.deliverAs === 'followUp'
          ? body.deliverAs
          : undefined;
        const evt = recordEvent('command_sent', {
          message: safePreview(message, 400),
          expandCommands: expandPromptTemplates,
          ...(deliverAs ? { deliverAs } : {}),
        });
        pi.sendUserMessage(message, {
          expandPromptTemplates,
          ...(deliverAs ? { deliverAs } : {}),
        });
        return writeJson(res, 200, { accepted: true, seq: evt.seq });
      }
      if (req.method === 'POST' && pathname === '/respond') {
        const body = await readJsonBody(req);
        const result = resolvePendingPrompt(body);
        return writeJson(res, 200, { ok: true, ...result });
      }
      if (req.method === 'POST' && pathname === '/policy') {
        const body = await readJsonBody(req);
        const nextPolicy = (body.policy && typeof body.policy === 'object' ? body.policy : body) as ControlAutoPolicy;
        policy = {
          ...(nextPolicy.autoApprovePermissions ? { autoApprovePermissions: true } : {}),
          ...(Array.isArray(nextPolicy.autoApprovePatterns) ? { autoApprovePatterns: nextPolicy.autoApprovePatterns.map(String) } : {}),
          ...(Array.isArray(nextPolicy.preferredOptionPatterns) ? { preferredOptionPatterns: nextPolicy.preferredOptionPatterns.map(String) } : {}),
        };
        if (meta) {
          meta.policy = { ...policy };
          persistMeta();
        }
        recordEvent('policy_updated', { policy });
        return writeJson(res, 200, { ok: true, policy });
      }
      if (req.method === 'POST' && pathname === '/abort') {
        runtimeCtx?.abort?.();
        return writeJson(res, 200, { ok: true, aborted: true });
      }
      if (req.method === 'POST' && pathname === '/team/abort') {
        if (!teamHooks) return writeJson(res, 400, { error: '当前会话未注册团队控制钩子' });
        const body = await readJsonBody(req);
        const name = typeof body.name === 'string' ? body.name.trim() : '';
        if (!name) return writeJson(res, 400, { error: '请指定成员 name' });
        const result = await teamHooks.abortMember(name);
        return writeJson(res, 200, { ok: true, ...result });
      }
      if (req.method === 'POST' && pathname === '/team/close') {
        if (!teamHooks) return writeJson(res, 400, { error: '当前会话未注册团队控制钩子' });
        const body = await readJsonBody(req);
        const name = typeof body.name === 'string' ? body.name.trim() : '';
        if (!name) return writeJson(res, 400, { error: '请指定成员 name' });
        const result = await teamHooks.closeMember(name, {
          removeWorktree: body.removeWorktree === true,
          force: body.force === true,
        });
        return writeJson(res, 200, { ok: true, ...result });
      }
      if (req.method === 'POST' && pathname === '/shutdown') {
        writeJson(res, 200, { ok: true, shuttingDown: true });
        setImmediate(() => {
          runtimeCtx?.shutdown?.();
        });
        return;
      }
      writeJson(res, 404, { error: `未知控制端点：${req.method} ${pathname}` });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      recordEvent('error', { endpoint: `${req.method} ${pathname}`, message: msg });
      writeJson(res, 400, { error: msg });
    }
  }

  async function startControl(
    ctx: ExtensionContext,
    opts?: { sessionId?: string; sessionDir?: string; socketPath?: string; initialPolicy?: ControlAutoPolicy },
  ): Promise<ControlServerHandle> {
    if (server && meta) {
      return {
        sessionId: meta.sessionId,
        sessionDir: meta.sessionDir,
        socketPath: meta.socketPath,
        stop: stopControl,
      };
    }
    runtimeCtx = ctx;
    const sessionId = validateSessionId(opts?.sessionId ?? `s-${randomUUID().slice(0, 8)}`);
    const sessionDir = opts?.sessionDir ?? join(controlRootDir(), sessionId);
    mkdirSync(sessionDir, { recursive: true });
    const socketPath = opts?.socketPath ?? resolveControlSocketPath(sessionDir, sessionId);
    mkdirSync(dirname(socketPath), { recursive: true });
    if (existsSync(socketPath)) {
      try { unlinkSync(socketPath); } catch { /* ignore */ }
    }

    const metaPath = join(sessionDir, 'meta.json');
    let existingMeta: Partial<ControlSessionMeta> | undefined;
    if (existsSync(metaPath)) {
      try { existingMeta = JSON.parse(readFileSync(metaPath, 'utf8')) as Partial<ControlSessionMeta>; } catch { /* ignore */ }
    }

    startedAt = Date.now();
    policy = opts?.initialPolicy ?? existingMeta?.policy ?? {};
    meta = {
      version: 1,
      sessionId,
      cwd: realpathSync(ctx.cwd),
      socketPath,
      sessionDir,
      eventsPath: join(sessionDir, 'events.jsonl'),
      launchMode: existingMeta?.launchMode ?? (ctx.mode === 'tui' ? 'tab' : 'headless'),
      createdAt: existingMeta?.createdAt ?? startedAt,
      startedAt,
      pid: process.pid,
      ...(ctx.model ? { model: ctx.model.id, provider: ctx.model.provider } : {}),
      ...(existingMeta?.surface ? { surface: existingMeta.surface } : {}),
      ...(existingMeta?.tags ? { tags: existingMeta.tags } : {}),
      policy: { ...policy },
    };
    persistMeta();

    const srv = createServer((req, res) => {
      void handleHttpRequest(req, res);
    });
    srv.listen(socketPath);
    await once(srv, 'listening');
    server = srv;

    recordEvent('session_start', {
      sessionId,
      pid: process.pid,
      cwd: meta.cwd,
      mode: ctx.mode,
      model: ctx.model?.id,
      provider: ctx.model?.provider,
    });
    if (ctx.ui && typeof ctx.ui.notify === 'function' && !originalNotify) {
      originalNotify = ctx.ui.notify.bind(ctx.ui);
      wrappedUi = ctx.ui;
      ctx.ui.notify = (message: string, type?: 'info' | 'warning' | 'error') => {
        const level = type ?? 'info';
        lastNotification = { at: Date.now(), type: level, message };
        recordEvent('notify', { type: level, message: safePreview(message, 400) });
        originalNotify?.(message, type);
      };
    }
    ctx.ui.setStatus('warp-ctl', `ctl: ${sessionId}`);

    return {
      sessionId,
      sessionDir,
      socketPath,
      stop: stopControl,
    };
  }

  async function stopControl(): Promise<void> {
    if (!server) return;
    const srv = server;
    server = undefined;
    for (const [id, entry] of pendingPrompts.entries()) {
      entry.resolveRemote({ status: 'cancelled' });
      pendingPrompts.delete(id);
    }
    if (meta) {
      meta.stoppedAt = Date.now();
      persistMeta();
      recordEvent('session_shutdown', { sessionId: meta.sessionId });
      try {
        if (existsSync(meta.socketPath)) unlinkSync(meta.socketPath);
      } catch { /* ignore */ }
    }
    if (wrappedUi && originalNotify) {
      wrappedUi.notify = originalNotify;
      originalNotify = undefined;
      wrappedUi = undefined;
    }
    runtimeCtx?.ui.setStatus('warp-ctl', undefined);
    await new Promise<void>(resolve => srv.close(() => resolve()));
  }

  // Expose UI prompt bridge only while control server is active.
  pi.events?.on(PI_EVENTS.UI_PROMPT_BRIDGE, data => {
    if (!server) return;
    const slot = data as UiPromptBridgeSlot;
    slot.protocolVersion = PROTOCOL_VERSION;
    slot.bridge = buildUiPromptBridge();
  });

  // Auto-start when launched by pi-warp-ctl.
  pi.on('session_start', async (event, ctx) => {
    runtimeCtx = ctx;
    const envSession = process.env.PI_WARP_CONTROL_SESSION?.trim();
    if (!envSession || event.reason !== 'startup') return;
    const envDir = process.env.PI_WARP_CONTROL_DIR?.trim();
    const envSocket = process.env.PI_WARP_CONTROL_SOCKET?.trim();
    const envPolicyRaw = process.env.PI_WARP_CONTROL_POLICY?.trim();
    // Clear env vars so spawned pi-warp team workers never inherit the main control socket!
    delete process.env.PI_WARP_CONTROL_SESSION;
    delete process.env.PI_WARP_CONTROL_DIR;
    delete process.env.PI_WARP_CONTROL_SOCKET;
    delete process.env.PI_WARP_CONTROL_POLICY;
    let initialPolicy: ControlAutoPolicy | undefined;
    if (envPolicyRaw) {
      try { initialPolicy = JSON.parse(envPolicyRaw) as ControlAutoPolicy; } catch { /* ignore */ }
    }
    await startControl(ctx, {
      sessionId: envSession,
      ...(envDir ? { sessionDir: envDir } : {}),
      ...(envSocket ? { socketPath: envSocket } : {}),
      ...(initialPolicy ? { initialPolicy } : {}),
    });
  });

  // Lifecycle trace hooks.
  pi.on('agent_start', () => {
    if (!server) return;
    recordEvent('agent_start');
    checkPlanStageTransition();
  });

  pi.on('agent_settled', (event) => {
    if (!server) return;
    recordEvent('agent_settled', { aborted: Boolean(event.aborted) });
    checkPlanStageTransition();
  });

  pi.on('turn_start', () => {
    if (!server) return;
    recordEvent('turn_start');
  });

  pi.on('tool_call', (event) => {
    if (!server) return;
    const toolName = event.toolName;
    const toolCallId = (event as { toolCallId?: string }).toolCallId;
    const input = event.input && typeof event.input === 'object' ? event.input as Record<string, unknown> : undefined;
    const action = typeof input?.action === 'string' ? input.action : undefined;
    recordEvent('tool_call', {
      toolName,
      ...(toolCallId ? { toolCallId } : {}),
      ...(action ? { action } : {}),
    });
    mainUsage = addUsageTotals(mainUsage, { toolCalls: 1 });
  });

  pi.on('tool_result', (event) => {
    if (!server) return;
    const toolCallId = (event as { toolCallId?: string }).toolCallId;
    recordEvent('tool_result', {
      toolName: event.toolName,
      ...(toolCallId ? { toolCallId } : {}),
      isError: Boolean(event.isError),
    });
    checkPlanStageTransition();
  });

  pi.on('turn_end', ({ message }) => {
    if (!server || message.role !== 'assistant') return;
    const msgUsage = (message as {
      usage?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; totalTokens?: number; cost?: { total?: number } };
      errorMessage?: string;
    }).usage;
    const inputTokens = typeof msgUsage?.input === 'number' ? msgUsage.input : 0;
    const outputTokens = typeof msgUsage?.output === 'number' ? msgUsage.output : 0;
    const cacheReadTokens = typeof msgUsage?.cacheRead === 'number' ? msgUsage.cacheRead : 0;
    const cacheWriteTokens = typeof msgUsage?.cacheWrite === 'number' ? msgUsage.cacheWrite : 0;
    const totalTokens = typeof msgUsage?.totalTokens === 'number' ? msgUsage.totalTokens : inputTokens + outputTokens;
    const cost = typeof msgUsage?.cost?.total === 'number' ? msgUsage.cost.total : 0;
    mainUsage = addUsageTotals(mainUsage, {
      turns: 1,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      totalTokens,
      cost,
    });
    const text = extractMessageText(message);
    recordEvent('turn_end', {
      stopReason: message.stopReason,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      totalTokens,
      cost,
      ...(text ? { textPreview: safePreview(text, 240) } : {}),
      ...((message as { errorMessage?: string }).errorMessage ? { errorMessage: (message as { errorMessage?: string }).errorMessage } : {}),
    });
    checkPlanStageTransition();
  });

  pi.events?.on(PI_EVENTS.WARP_DISPATCHED, data => {
    if (!server) return;
    const d = data as Partial<WarpDispatchedEvent>;
    recordEvent('warp_dispatched', {
      name: d.name,
      taskId: d.taskId,
      mode: d.mode,
    });
  });

  pi.events?.on(PI_EVENTS.WARP_REPORTED, data => {
    if (!server) return;
    const d = data as Partial<WarpReportedEvent>;
    if (d.usage) {
      workerUsage = addUsageTotals(workerUsage, {
        turns: d.usage.turns ?? 0,
        toolCalls: d.usage.toolCalls ?? 0,
        inputTokens: d.usage.inputTokens ?? 0,
        outputTokens: d.usage.outputTokens ?? 0,
        cacheReadTokens: d.usage.cacheReadTokens ?? 0,
        cacheWriteTokens: d.usage.cacheWriteTokens ?? 0,
        totalTokens: d.usage.totalTokens ?? 0,
        cost: d.usage.cost ?? 0,
      });
    }
    recordEvent('warp_reported', {
      name: d.name,
      taskId: d.taskId,
      status: d.status,
      ...(d.progress ? { progress: d.progress } : {}),
      ...(d.durationMs !== undefined ? { durationMs: d.durationMs } : {}),
      ...(d.usage ? { usage: d.usage } : {}),
      ...(d.text ? { textPreview: safePreview(d.text, 280) } : {}),
    });
    checkPlanStageTransition();
  });

  pi.events?.on(PI_EVENTS.WARP_ABORTED, data => {
    if (!server) return;
    const d = data as Partial<WarpAbortedEvent>;
    recordEvent('warp_aborted', {
      name: d.name,
      taskId: d.taskId,
      reason: d.reason,
    });
  });

  pi.on('session_shutdown', async () => {
    await stopControl();
  });

  // Opt-in command for attaching agy control to any already-running interactive Pi session.
  pi.registerCommand('warp-ctl', {
    description: '旧版外部控制面：/warp-ctl start [sessionId] | status | stop；新会话可用 pi-control 的 /pi-ctl',
    async handler(args, ctx) {
      const [sub = 'status', idArg] = args.trim().split(/\s+/).filter(Boolean);
      if (sub === 'start') {
        const handle = await startControl(ctx, idArg ? { sessionId: idArg } : undefined);
        ctx.ui.notify(`已启动 pi-warp 控制面：${handle.sessionId}\nSocket: ${handle.socketPath}`, 'info');
        return;
      }
      if (sub === 'stop') {
        if (!server) return ctx.ui.notify('当前未启用 pi-warp 控制面。', 'info');
        await stopControl();
        ctx.ui.notify('已关闭 pi-warp 控制面。', 'info');
        return;
      }
      if (sub === 'status') {
        if (!server || !meta) return ctx.ui.notify('当前未启用 pi-warp 控制面，可用 /warp-ctl start 开启。', 'info');
        ctx.ui.notify(`控制会话：${meta.sessionId}\nSocket：${meta.socketPath}\n待响应弹窗：${pendingPrompts.size}\n事件数：${eventSeq}`, 'info');
        return;
      }
      ctx.ui.notify('用法：/warp-ctl start [sessionId] | status | stop', 'info');
    },
  });

  return {
    getActiveHandle() {
      if (!server || !meta) return undefined;
      return {
        sessionId: meta.sessionId,
        sessionDir: meta.sessionDir,
        socketPath: meta.socketPath,
        stop: stopControl,
      };
    },
  };
}
