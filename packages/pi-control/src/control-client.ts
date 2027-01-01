import { get, type IncomingMessage } from 'node:http';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { controlRequest } from '../../pi-swarm/src/control-client.ts';
import {
  validateSessionId,
  controlRootDir,
  resolveControlSocketPath,
  type Config,
  type ControlSessionMeta,
  type ControlAutoPolicy,
  type ControlLaunchMode,
  type ControlStatusResponse,
  type ControlTraceEvent,
  type Reply,
  type WaitUntil,
  type ControlMessageSummary,
  type ControlEvaluationReport,
} from './types.ts';
import { openSurface, closeSurface, type LaunchOptions } from './warp-surface.ts';
import { evaluateSessionDir, saveEvaluationReport, compareEvaluations } from './eval.ts';
export interface ClientOptions {
  controlDir?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}
export interface StartOptions extends LaunchOptions, ClientOptions {
  sessionId?: string;
  cwd?: string;
  mode?: ControlLaunchMode;
  policy?: ControlAutoPolicy;
}
export function loadSessionMeta(id: string, dir?: string): ControlSessionMeta {
  const sessionDir = join(controlRootDir(dir), validateSessionId(id));
  const m = JSON.parse(readFileSync(join(sessionDir, 'meta.json'), 'utf8'));
  if (existsSync(join(sessionDir, 'surface.json')))
    m.surface = JSON.parse(readFileSync(join(sessionDir, 'surface.json'), 'utf8'));
  return m;
}
export async function startControlSession(opts: StartOptions = {}) {
  const sessionId = validateSessionId(opts.sessionId ?? `ctl-${randomUUID().slice(0, 8)}`),
    root = controlRootDir(opts.controlDir),
    sessionDir = join(root, sessionId),
    mode = opts.mode ?? 'tab';
  if (!['tab', 'split', 'headless'].includes(mode)) throw Error('无效启动模式');
  mkdirSync(root, { recursive: true, mode: 0o700 });
  mkdirSync(sessionDir, { mode: 0o700 });
  const socketPath = resolveControlSocketPath(sessionDir, sessionId),
    meta: ControlSessionMeta = {
      version: 1,
      sessionId,
      sessionDir,
      cwd: resolve(opts.cwd ?? process.cwd()),
      launchMode: mode,
      createdAt: Date.now(),
      eventsPath: join(sessionDir, 'events.jsonl'),
      socketPath,
      policy: opts.policy,
    };
  writeFileSync(join(sessionDir, 'meta.json'), JSON.stringify(meta), { mode: 0o600 });
  const launch = await openSurface(meta, opts);
  try {
    if (launch.surface)
      writeFileSync(join(sessionDir, 'surface.json'), JSON.stringify(launch.surface), { mode: 0o600 });
    const end = Date.now() + (opts.timeoutMs ?? 30000);
    while (Date.now() < end) {
      if (launch.child?.exitCode != null || launch.child?.signalCode)
        throw Error(`子进程提前退出：${sessionDir}/pi.log`);
      if (existsSync(socketPath)) {
        const health = await controlRequest(socketPath, 'GET', '/health');
        if (health.sessionId !== sessionId) throw Error('控制会话不匹配');
        if (
          opts.profile === 'factory' &&
          !(await getControlStatus(sessionId, { controlDir: root })).factory.available
        )
          throw Error('Factory profile 未加载，未发送任务');
        return { meta: loadSessionMeta(sessionId, root), health };
      }
      await delay(50, undefined, { signal: opts.signal });
    }
    throw Error(`会话 ${sessionId} 启动超时。请检查 Warp 信任提示或 ${sessionDir}/pi.log`);
  } catch (e) {
    launch.child?.kill();
    if (launch.surface) await closeSurface(launch.surface);
    throw e;
  } finally {
    launch.cleanup?.();
  }
}
function req<T>(id: string, path: string, opts: ClientOptions = {}, data?: unknown) {
  return controlRequest<T>(
    loadSessionMeta(id, opts.controlDir).socketPath,
    data === undefined ? 'GET' : 'POST',
    path,
    data,
    opts.timeoutMs,
  );
}
export async function listControlSessions(opts: ClientOptions & { includeStopped?: boolean } = {}) {
  const root = controlRootDir(opts.controlDir);
  if (!existsSync(root)) return [];
  const sessions = [];
  for (const id of readdirSync(root)) {
    if (!existsSync(join(root, id, 'meta.json'))) continue;
    const meta = loadSessionMeta(id, root);
    const alive =
      existsSync(meta.socketPath) &&
      (await controlRequest(meta.socketPath, 'GET', '/health', undefined, 800).then(
        (h) => h.sessionId === id,
        () => false,
      ));
    if (alive || opts.includeStopped) sessions.push({ sessionId: id, meta, alive });
  }
  return sessions;
}
export const getControlHealth = (id: string, o?: ClientOptions) =>
  req<{ sessionId: string }>(id, '/health', o);
export async function* controlStream(meta: ControlSessionMeta, signal: AbortSignal, since?: number) {
  const path = since === undefined ? '/stream' : `/stream?since=${since}`;
  const res = await new Promise<IncomingMessage>((resolve, reject) => {
    const req = get({ socketPath: meta.socketPath, path, signal, agent: false }, resolve);
    req.on('error', reject);
    req.setTimeout(35000, () => req.destroy(Error('控制事件流心跳超时')));
  });
  try {
    if (res.statusCode === 400) {
      yield { event: 'legacy' } as const;
      return;
    }
    if (res.statusCode !== 200) throw Error(`事件流 HTTP ${res.statusCode}`);
    let buffer = '';
    res.setEncoding('utf8');
    for await (const chunk of res) {
      const frames = (buffer + chunk).split('\n\n');
      buffer = frames.pop()!;
      for (const frame of frames) {
        const [event, line] = frame.split('\n');
        if (!line?.startsWith('data:')) continue;
        const data = JSON.parse(line.slice(5));
        if (event === 'event: snapshot')
          yield { event: 'snapshot', data: data as ControlStatusResponse } as const;
        if (event === 'event: trace') yield { event: 'trace', data: data as ControlTraceEvent } as const;
      }
    }
  } finally {
    res.destroy();
  }
}
export const getControlStatus = (id: string, o?: ClientOptions) =>
  req<ControlStatusResponse>(id, '/status', o);
export const getControlScreen = (id: string, o?: ClientOptions) =>
  req<ControlStatusResponse>(id, '/screen', o);
export const sendControlCommand = (
  id: string,
  b: { message: string; expandCommands?: boolean; deliverAs?: 'steer' | 'followUp' },
  o?: ClientOptions,
) => req<{ accepted: boolean; seq: number }>(id, '/send', o, b);
export const respondControlPrompt = (id: string, b: Reply, o?: ClientOptions) =>
  req<{ ok: boolean; promptId: string; seq: number }>(id, '/respond', o, b);
export const updateControlPolicy = (id: string, b: ControlAutoPolicy, o?: ClientOptions) =>
  req(id, '/policy', o, { policy: b });
export const configControlSession = (id: string, b: Config, o?: ClientOptions) => req(id, '/config', o, b);
export const abortControlSession = (id: string, o?: ClientOptions & { member?: string }) =>
  req(id, o?.member ? '/team/abort' : '/abort', o, { name: o?.member });
export const closeControlMember = (
  id: string,
  member: string,
  o?: ClientOptions & { force?: boolean; removeWorktree?: boolean },
) => req(id, '/team/close', o, { name: member, force: o?.force, removeWorktree: o?.removeWorktree });
export function getControlEvents(
  id: string,
  q: { since?: number; limit?: number; types?: string[] } = {},
  o?: ClientOptions,
) {
  const p = new URLSearchParams();
  if (q.since !== undefined) p.set('since', String(q.since));
  if (q.limit !== undefined) p.set('limit', String(q.limit));
  if (q.types?.length) p.set('types', q.types.join(','));
  return req<{ events: ControlTraceEvent[]; lastSeq: number }>(id, '/events?' + p, o);
}
export const getControlMessages = (
  id: string,
  q: { limit?: number; textOnly?: boolean; latest?: boolean } = {},
  o?: ClientOptions,
) =>
  req<{ messages: ControlMessageSummary[] }>(
    id,
    `/messages?limit=${q.limit ?? 30}&textOnly=${q.textOnly ? 1 : 0}&latest=${q.latest ? 1 : 0}`,
    o,
  );
export class ControlWaitTimeoutError extends Error {
  status?: ControlStatusResponse;
  constructor(until: string, s?: ControlStatusResponse) {
    super(`等待 ${until} 超时`);
    this.status = s;
  }
}
export async function waitForControl(
  id: string,
  o: ClientOptions & { until?: WaitUntil; sinceSeq?: number; pollMs?: number } = {},
) {
  const until = o.until ?? 'settled',
    deadline = Date.now() + (o.timeoutMs ?? 120000);
  if (
    !['settled', 'idle', 'prompt', 'workers-done', 'factory-done'].includes(until) &&
    !/^factory-phase:.+/.test(until)
  )
    throw Error('未知等待条件：' + until);
  let baseline = o.sinceSeq;
  let activity = false,
    last: ControlStatusResponse | undefined;
  while (Date.now() < deadline) {
    o.signal?.throwIfAborted();
    let s: ControlStatusResponse;
    try {
      s = last = await getControlStatus(id, { ...o, timeoutMs: Math.max(1, deadline - Date.now()) });
    } catch (e) {
      if (!o.signal?.aborted && Date.now() >= deadline) throw new ControlWaitTimeoutError(until, last);
      throw e;
    }
    const pending = s.pendingPrompts.length > 0;
    if (pending && (until === 'settled' || until === 'prompt')) return { reason: 'prompt', status: s };
    baseline ??= s.commandSeq ?? s.eventCount;
    activity ||= s.busy || s.eventCount > baseline;
    if (!s.busy && !pending && (until === 'idle' || (until === 'settled' && activity)))
      return { reason: 'idle', status: s };
    if (until === 'factory-done' && s.factory.available && s.factory.task && !s.factory.active && !pending)
      return { reason: until, status: s };
    if (until.startsWith('factory-phase:') && s.factory.task?.phase === until.slice(14))
      return { reason: until, status: s };
    if (until === 'workers-done' && (s.team?.pendingAssignments ?? 0) === 0)
      return { reason: until, status: s };
    await delay(Math.min(o.pollMs ?? 150, Math.max(0, deadline - Date.now())), undefined, {
      signal: o.signal,
    });
  }
  throw new ControlWaitTimeoutError(until, last);
}
export async function stopControlSession(id: string, o: ClientOptions & { closeSurface?: boolean } = {}) {
  const m = loadSessionMeta(id, o.controlDir);
  if (existsSync(m.socketPath)) {
    await req(id, '/shutdown', o, {});
    const deadline = Date.now() + (o.timeoutMs ?? 30000);
    while (existsSync(m.socketPath)) {
      if (Date.now() >= deadline) throw Error('Pi 尚未退出；请检查运行中任务或调用 abort');
      await delay(50, undefined, { signal: o.signal });
    }
  }
  if (o.closeSurface && m.surface) await closeSurface(m.surface);
  return { ok: true, closedSurface: !!(o.closeSurface && m.surface) };
}
export async function evalControlSession(id: string, o: ClientOptions & { save?: boolean } = {}) {
  const m = loadSessionMeta(id, o.controlDir);
  let report: ControlEvaluationReport;
  try {
    report = await req<ControlEvaluationReport>(id, '/eval', o);
  } catch (e) {
    if (!['ENOENT', 'ECONNREFUSED'].includes((e as NodeJS.ErrnoException).code ?? '')) throw e;
    report = evaluateSessionDir(m.sessionDir);
  }
  return { report, savedPath: o.save ? saveEvaluationReport(m.sessionDir, report) : undefined };
}
export async function compareControlSessions(ids: string[], o?: ClientOptions) {
  return compareEvaluations(
    await Promise.all(
      ids.map(async (id) => {
        const m = loadSessionMeta(id, o?.controlDir),
          saved = join(m.sessionDir, 'eval.json');
        return existsSync(saved)
          ? (JSON.parse(readFileSync(saved, 'utf8')) as ControlEvaluationReport)
          : (await evalControlSession(id, o)).report;
      }),
    ),
  );
}
