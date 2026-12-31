import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import type { ThinkingLevel, UiPromptAnswer } from '../../pi-protocol/index.ts';
import {
  compareEvaluations,
  evaluateSessionDir,
  saveEvaluationReport,
} from './control-eval.ts';
import {
  controlRootDir,
  resolveControlSocketPath,
  validateSessionId,
  type ControlAutoPolicy,
  type ControlComparisonReport,
  type ControlEvaluationReport,
  type ControlLaunchMode,
  type ControlMessageSummary,
  type ControlSessionMeta,
  type ControlStatusResponse,
  type ControlTraceEvent,
} from './control-types.ts';
import { resolveTabLaunchConfig, resolveTargetTabId, resolveWorkerModelConfig } from './launcher.ts';
import { renderTabConfig } from './tabconfig.ts';
import {
  closeWarpPane,
  closeWarpTab,
  createWarpTab,
  discoverWarpInstance,
  getActiveWarpTarget,
  splitWarpPane,
  type WarpInstanceRecord,
  type WarpSplitDirection,
  type WarpSurfaceHandle,
  type WarpTargetSelector,
} from './warp-ipc.ts';

function compactWarpInstance(instance: WarpInstanceRecord): WarpInstanceRecord {
  return {
    protocol_version: instance.protocol_version,
    instance_id: instance.instance_id,
    pid: instance.pid,
    channel: instance.channel,
    ...(instance.endpoint ? { endpoint: instance.endpoint } : {}),
    ...(instance.credential_broker ? { credential_broker: instance.credential_broker } : {}),
  };
}

const execFileAsync = promisify(execFile);

export interface ControlClientOptions {
  controlDir?: string;
  timeoutMs?: number;
}

export interface StartControlSessionOptions extends ControlClientOptions {
  sessionId?: string;
  cwd?: string;
  mode?: ControlLaunchMode;
  model?: string;
  provider?: string;
  thinking?: ThinkingLevel;
  extensions?: string[];
  extraArgs?: string[];
  tabId?: string;
  splitDirection?: WarpSplitDirection;
  focus?: boolean;
  policy?: ControlAutoPolicy;
  tags?: string[];
  piBin?: string;
  discoveryDir?: string;
  disableIpc?: boolean;
  tabDir?: string;
  scheme?: string;
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export function resolveSessionDir(sessionId: string, controlDir?: string): string {
  const validId = validateSessionId(sessionId);
  return join(controlRootDir(controlDir), validId);
}

export function loadSessionMeta(sessionId: string, controlDir?: string): ControlSessionMeta {
  const dir = resolveSessionDir(sessionId, controlDir);
  const file = join(dir, 'meta.json');
  if (!existsSync(file)) throw new Error(`未找到控制会话：${sessionId}（${file}）`);
  return JSON.parse(readFileSync(file, 'utf8')) as ControlSessionMeta;
}

export async function controlRequest<T = Record<string, unknown>>(
  socketPath: string,
  method: 'GET' | 'POST',
  path: string,
  body?: unknown,
  timeoutMs = 5000,
): Promise<T> {
  const payload = body !== undefined ? JSON.stringify(body) : undefined;
  return new Promise<T>((resolvePromise, reject) => {
    const req = httpRequest(
      {
        socketPath,
        path,
        method,
        headers: payload !== undefined
          ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
          : undefined,
        agent: false,
      },
      res => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', chunk => { text += chunk; });
        res.on('end', () => {
          let parsed: unknown;
          try {
            parsed = text ? JSON.parse(text) : {};
          } catch {
            if ((res.statusCode ?? 0) >= 200 && (res.statusCode ?? 0) < 300) {
              return resolvePromise(text as T);
            }
            return reject(new Error(`HTTP ${res.statusCode}: ${text}`));
          }
          if ((res.statusCode ?? 0) >= 200 && (res.statusCode ?? 0) < 300) {
            return resolvePromise(parsed as T);
          }
          const errMsg = parsed && typeof parsed === 'object' && 'error' in parsed
            ? String((parsed as { error?: unknown }).error)
            : `HTTP ${res.statusCode}`;
          reject(new Error(errMsg));
        });
        res.on('error', reject);
      },
    );
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`控制面请求超时：${method} ${path}`)));
    req.on('error', reject);
    req.end(payload);
  });
}

function buildPiCommandParts(
  sessionId: string,
  mode: ControlLaunchMode,
  options: StartControlSessionOptions,
): { bin: string; args: string[]; shellCommand: string } {
  const bin = options.piBin ?? process.env.PI_WARP_PI_BIN ?? 'pi';
  const { model, provider, thinking } = resolveWorkerModelConfig(options);
  const args: string[] = [];
  if (mode === 'headless') args.push('--mode', 'rpc');
  args.push('--name', sessionId);
  if (provider) args.push('--provider', provider);
  if (model) args.push('--model', model);
  if (thinking) args.push('--thinking', thinking);
  for (const ext of options.extensions ?? []) {
    if (ext.trim()) args.push('-e', resolve(ext.trim()));
  }
  for (const extra of options.extraArgs ?? []) {
    args.push(extra);
  }
  const shellCommand = [bin, ...args].map(shellQuote).join(' ');
  return { bin, args, shellCommand };
}

export async function startControlSession(
  options: StartControlSessionOptions = {},
): Promise<{ meta: ControlSessionMeta; health: Record<string, unknown> }> {
  const sessionId = validateSessionId(options.sessionId ?? `ctl-${randomUUID().slice(0, 8)}`);
  const cwd = resolve(options.cwd ?? process.cwd());
  if (!existsSync(cwd)) throw new Error(`工作目录不存在：${cwd}`);
  const mode: ControlLaunchMode = options.mode ?? 'tab';
  const sessionDir = resolveSessionDir(sessionId, options.controlDir);
  mkdirSync(sessionDir, { recursive: true });
  const socketPath = resolveControlSocketPath(sessionDir, sessionId);

  if (existsSync(socketPath)) {
    const alive = await controlRequest(socketPath, 'GET', '/health', undefined, 800).then(() => true, () => false);
    if (alive) throw new Error(`控制会话 ${sessionId} 已在运行`);
    try { unlinkSync(socketPath); } catch { /* ignore */ }
  }

  const envVars: Record<string, string> = {
    PI_WARP_CONTROL_SESSION: sessionId,
    PI_WARP_CONTROL_DIR: sessionDir,
    PI_WARP_CONTROL_SOCKET: socketPath,
    ...(options.policy ? { PI_WARP_CONTROL_POLICY: JSON.stringify(options.policy) } : {}),
  };

  const { bin, args, shellCommand } = buildPiCommandParts(sessionId, mode, options);
  let surface: WarpSurfaceHandle | undefined;

  if (mode === 'headless') {
    const logPath = join(sessionDir, 'pi.log');
    const logStream = createWriteStream(logPath, { flags: 'a' });
    const child = spawn(bin, args, {
      cwd,
      env: { ...process.env, ...envVars },
      detached: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    child.stdout?.pipe(logStream);
    child.stderr?.pipe(logStream);
    child.unref();
  } else if (mode === 'split') {
    const found = await discoverWarpInstance({ discoveryDir: options.discoveryDir });
    if (!found) {
      throw new Error('未检测到运行中的 Warp Local Control 实例，无法以 split 模式启动（请检查 Warp Local Control 设置，或改用 --mode tab / --mode headless）');
    }
    const explicitTabId = options.tabId ? resolveTargetTabId(options.tabId) : undefined;
    const resolvedTabId = explicitTabId
      ?? (await getActiveWarpTarget(found.dir, found.instance).catch(() => undefined))?.tabId;
    const target: WarpTargetSelector | undefined = resolvedTabId
      ? { tab: { type: 'id', id: resolvedTabId } }
      : undefined;
    const created = await splitWarpPane(found.dir, found.instance, {
      direction: options.splitDirection ?? 'right',
      cwd,
      env: envVars,
      commands: [shellCommand],
      focus: options.focus ?? false,
      title: `ctl:${sessionId}`,
      ...(target ? { target } : {}),
    });
    surface = {
      kind: 'pane',
      instance: compactWarpInstance(found.instance),
      discoveryDir: found.dir,
      tabId: created.tabId ?? resolvedTabId,
      paneId: created.paneId,
    };
  } else {
    // mode === 'tab'
    const canTryIpc = !options.disableIpc && !options.tabDir && !options.scheme;
    const found = canTryIpc ? await discoverWarpInstance({ discoveryDir: options.discoveryDir }) : undefined;
    if (found) {
      const created = await createWarpTab(found.dir, found.instance, {
        cwd,
        env: envVars,
        commands: [shellCommand],
        focus: options.focus ?? false,
        title: `ctl:${sessionId}`,
        color: 'cyan',
      });
      surface = {
        kind: 'tab',
        instance: compactWarpInstance(found.instance),
        discoveryDir: found.dir,
        tabId: created.tabId,
        paneId: created.paneId,
      };
    } else {
      const { tabDir, scheme } = resolveTabLaunchConfig(options);
      mkdirSync(tabDir, { recursive: true });
      const id = `pi-ctl-${randomUUID()}`;
      const file = join(tabDir, `${id}.toml`);
      const envPrefix = Object.entries(envVars).map(([k, v]) => `${k}=${shellQuote(v)}`).join(' ');
      const fullCmd = `cd -- ${shellQuote(cwd)} && ${envPrefix} ${shellCommand}`;
      writeFileSync(file, renderTabConfig({
        name: id,
        title: `ctl:${sessionId}`,
        panes: [{ id: 'main', type: 'terminal', directory: cwd, commands: [fullCmd], isFocused: true }],
      }), { flag: 'wx' });
      try {
        await execFileAsync('open', [`${scheme}://tab_config/${id}`]);
      } finally {
        setTimeout(() => { try { unlinkSync(file); } catch { /* ignore */ } }, 3000).unref();
      }
    }
  }

  const preMeta: ControlSessionMeta = {
    version: 1,
    sessionId,
    cwd,
    socketPath,
    sessionDir,
    eventsPath: join(sessionDir, 'events.jsonl'),
    launchMode: mode,
    createdAt: Date.now(),
    ...(options.model ? { model: options.model } : {}),
    ...(options.provider ? { provider: options.provider } : {}),
    ...(options.thinking ? { thinking: options.thinking } : {}),
    ...(surface ? { surface } : {}),
    ...(options.policy ? { policy: options.policy } : {}),
    ...(options.tags?.length ? { tags: options.tags } : {}),
  };
  writeFileSync(join(sessionDir, 'meta.json'), JSON.stringify(preMeta, null, 2));

  const deadline = Date.now() + (options.timeoutMs ?? 30_000);
  while (Date.now() < deadline) {
    if (existsSync(socketPath)) {
      try {
        const health = await controlRequest<Record<string, unknown>>(socketPath, 'GET', '/health', undefined, 1500);
        if (health.ok === true) {
          const updatedMeta = loadSessionMeta(sessionId, options.controlDir);
          return { meta: updatedMeta, health };
        }
      } catch {
        /* keep waiting until listening */
      }
    }
    await delay(100);
  }
  throw new Error(`等待控制会话 ${sessionId} 启动超时（${socketPath}），请检查 Warp 窗口或 pi 启动日志`);
}

export interface ListedControlSession {
  sessionId: string;
  alive: boolean;
  meta: ControlSessionMeta;
}

export async function listControlSessions(
  options?: ControlClientOptions & { includeStopped?: boolean },
): Promise<ListedControlSession[]> {
  const root = controlRootDir(options?.controlDir);
  if (!existsSync(root)) return [];
  const entries = readdirSync(root);
  const results: ListedControlSession[] = [];
  for (const entry of entries) {
    const metaFile = join(root, entry, 'meta.json');
    if (!existsSync(metaFile)) continue;
    try {
      const meta = JSON.parse(readFileSync(metaFile, 'utf8')) as ControlSessionMeta;
      const alive = existsSync(meta.socketPath)
        ? await controlRequest(meta.socketPath, 'GET', '/health', undefined, 800).then(() => true, () => false)
        : false;
      if (alive || options?.includeStopped) {
        results.push({ sessionId: meta.sessionId, alive, meta });
      }
    } catch {
      /* skip corrupt entry */
    }
  }
  results.sort((a, b) => (b.meta.startedAt ?? b.meta.createdAt) - (a.meta.startedAt ?? a.meta.createdAt));
  return results;
}

export async function getControlStatus(
  sessionId: string,
  options?: ControlClientOptions,
): Promise<ControlStatusResponse> {
  const meta = loadSessionMeta(sessionId, options?.controlDir);
  return controlRequest<ControlStatusResponse>(meta.socketPath, 'GET', '/status', undefined, options?.timeoutMs);
}

export async function sendControlCommand(
  sessionId: string,
  payload: { message: string; expandCommands?: boolean; deliverAs?: 'steer' | 'followUp' },
  options?: ControlClientOptions,
): Promise<{ accepted: boolean; seq: number }> {
  const meta = loadSessionMeta(sessionId, options?.controlDir);
  return controlRequest<{ accepted: boolean; seq: number }>(meta.socketPath, 'POST', '/send', payload, options?.timeoutMs);
}

export class ControlWaitTimeoutError extends Error {
  readonly sessionId: string;
  readonly until: string;
  readonly status?: ControlStatusResponse;

  constructor(sessionId: string, until: string, status?: ControlStatusResponse) {
    super(`等待会话 ${sessionId} 达到 ${until} 状态超时`);
    this.name = 'ControlWaitTimeoutError';
    this.sessionId = sessionId;
    this.until = until;
    this.status = status;
  }
}

export async function waitForControl(
  sessionId: string,
  options: ControlClientOptions & {
    until?: 'settled' | 'idle' | 'prompt' | 'workers-done' | 'plan-status';
    planStatus?: string;
    sinceSeq?: number;
    pollMs?: number;
  } = {},
): Promise<{ reason: 'idle' | 'prompt' | 'workers-done' | 'plan-status'; status: ControlStatusResponse }> {
  const until = options.until ?? 'settled';
  const pollMs = options.pollMs ?? 250;
  const deadline = Date.now() + (options.timeoutMs ?? 120_000);
  let sawActivity = until !== 'settled';
  let sawWorkers = false;
  const startEventCount = options.sinceSeq;
  let lastStatus: ControlStatusResponse | undefined;

  while (Date.now() < deadline) {
    const status = await getControlStatus(sessionId, { controlDir: options.controlDir, timeoutMs: 3000 });
    lastStatus = status;
    const pendingWorkers = status.team?.pendingAssignments ?? 0;
    if (pendingWorkers > 0) sawWorkers = true;
    if (status.pendingPrompts.length > 0 && (until === 'prompt' || until === 'settled')) {
      return { reason: 'prompt', status };
    }
    if (until === 'plan-status' && options.planStatus && status.plan.active && status.plan.plan?.status === options.planStatus) {
      return { reason: 'plan-status', status };
    }
    if (until === 'workers-done' && pendingWorkers === 0 && (sawWorkers || (startEventCount !== undefined && status.eventCount > startEventCount))) {
      return { reason: 'workers-done', status };
    }
    if (!status.idle || status.hasPendingMessages || pendingWorkers > 0 || (startEventCount !== undefined && status.eventCount > startEventCount)) {
      sawActivity = true;
    }
    if (status.idle && !status.hasPendingMessages && pendingWorkers === 0) {
      if (until === 'idle') return { reason: 'idle', status };
      if (until === 'settled' && sawActivity) {
        return { reason: 'idle', status };
      }
    }
    await delay(pollMs);
  }
  throw new ControlWaitTimeoutError(sessionId, until, lastStatus);
}

export async function respondControlPrompt(
  sessionId: string,
  payload: {
    promptId?: string;
    selected?: string[];
    index?: number[];
    text?: string;
    confirmed?: boolean;
    cancel?: boolean;
    answers?: UiPromptAnswer[];
  },
  options?: ControlClientOptions,
): Promise<{ ok: boolean; promptId: string; status: string }> {
  const meta = loadSessionMeta(sessionId, options?.controlDir);
  return controlRequest(meta.socketPath, 'POST', '/respond', payload, options?.timeoutMs);
}

export async function updateControlPolicy(
  sessionId: string,
  policy: ControlAutoPolicy,
  options?: ControlClientOptions,
): Promise<{ ok: boolean; policy: ControlAutoPolicy }> {
  const meta = loadSessionMeta(sessionId, options?.controlDir);
  return controlRequest(meta.socketPath, 'POST', '/policy', { policy }, options?.timeoutMs);
}

export async function getControlEvents(
  sessionId: string,
  query: { since?: number; limit?: number; types?: string[] } = {},
  options?: ControlClientOptions,
): Promise<{ events: ControlTraceEvent[]; lastSeq: number }> {
  const meta = loadSessionMeta(sessionId, options?.controlDir);
  const params = new URLSearchParams();
  if (query.since !== undefined) params.set('since', String(query.since));
  if (query.limit !== undefined) params.set('limit', String(query.limit));
  if (query.types?.length) params.set('types', query.types.join(','));
  const qs = params.toString();
  return controlRequest(meta.socketPath, 'GET', `/events${qs ? `?${qs}` : ''}`, undefined, options?.timeoutMs);
}

export async function getControlMessages(
  sessionId: string,
  query: { limit?: number; textOnly?: boolean } = {},
  options?: ControlClientOptions,
): Promise<{ messages: ControlMessageSummary[] }> {
  const meta = loadSessionMeta(sessionId, options?.controlDir);
  const params = new URLSearchParams();
  if (query.limit !== undefined) params.set('limit', String(query.limit));
  if (query.textOnly) params.set('textOnly', '1');
  const qs = params.toString();
  return controlRequest(meta.socketPath, 'GET', `/messages${qs ? `?${qs}` : ''}`, undefined, options?.timeoutMs);
}

export async function abortControlSession(
  sessionId: string,
  opts?: ControlClientOptions & { member?: string },
): Promise<Record<string, unknown>> {
  const meta = loadSessionMeta(sessionId, opts?.controlDir);
  if (opts?.member) {
    return controlRequest(meta.socketPath, 'POST', '/team/abort', { name: opts.member }, opts?.timeoutMs);
  }
  return controlRequest(meta.socketPath, 'POST', '/abort', {}, opts?.timeoutMs);
}

export async function closeControlMember(
  sessionId: string,
  member: string,
  opts?: ControlClientOptions & { removeWorktree?: boolean; force?: boolean },
): Promise<Record<string, unknown>> {
  const meta = loadSessionMeta(sessionId, opts?.controlDir);
  return controlRequest(
    meta.socketPath,
    'POST',
    '/team/close',
    { name: member, removeWorktree: opts?.removeWorktree === true, force: opts?.force === true },
    opts?.timeoutMs,
  );
}

export async function stopControlSession(
  sessionId: string,
  opts?: ControlClientOptions & { closeSurface?: boolean },
): Promise<{ ok: boolean; closedSurface: boolean }> {
  const meta = loadSessionMeta(sessionId, opts?.controlDir);
  try {
    await controlRequest(meta.socketPath, 'POST', '/shutdown', {}, 3000);
  } catch {
    /* session may already be closed or exit immediately */
  }
  let closedSurface = false;
  if (opts?.closeSurface && meta.surface) {
    try {
      if (meta.surface.kind === 'pane' && meta.surface.paneId) {
        await closeWarpPane(meta.surface.discoveryDir, meta.surface.instance, meta.surface.paneId, meta.surface.tabId);
        closedSurface = true;
      } else if (meta.surface.kind === 'tab' && meta.surface.tabId) {
        await closeWarpTab(meta.surface.discoveryDir, meta.surface.instance, meta.surface.tabId);
        closedSurface = true;
      }
    } catch {
      /* ignore surface close failure */
    }
  }
  return { ok: true, closedSurface };
}

export async function evalControlSession(
  sessionId: string,
  opts?: ControlClientOptions & { save?: boolean },
): Promise<{ report: ControlEvaluationReport; savedPath?: string }> {
  const meta = loadSessionMeta(sessionId, opts?.controlDir);
  let report: ControlEvaluationReport;
  if (existsSync(meta.socketPath)) {
    try {
      report = await controlRequest<ControlEvaluationReport>(meta.socketPath, 'GET', '/eval', undefined, opts?.timeoutMs);
    } catch {
      report = evaluateSessionDir(meta.sessionDir);
    }
  } else {
    report = evaluateSessionDir(meta.sessionDir);
  }
  const savedPath = opts?.save ? saveEvaluationReport(meta.sessionDir, report) : undefined;
  return { report, ...(savedPath ? { savedPath } : {}) };
}

export async function compareControlSessions(
  sessionIds: string[],
  opts?: ControlClientOptions,
): Promise<ControlComparisonReport> {
  const reports: ControlEvaluationReport[] = [];
  for (const id of sessionIds) {
    const { report } = await evalControlSession(id, opts);
    reports.push(report);
  }
  return compareEvaluations(reports);
}
