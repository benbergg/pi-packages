import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { createConnection } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const WARP_IPC_PROTOCOL_VERSION = 1;

export interface WarpControlEndpoint {
  host: string;
  port: number;
}

export interface WarpInstanceRecord {
  protocol_version: number;
  instance_id: string;
  pid: number;
  channel: string;
  endpoint?: WarpControlEndpoint | null;
  credential_broker?: { socket_path: string } | null;
}

export type WarpTargetRef = { type: 'id'; id: string } | { type: 'active' };

export interface WarpTargetSelector {
  window?: WarpTargetRef;
  tab?: WarpTargetRef;
  pane?: WarpTargetRef;
}

export type WarpSplitDirection = 'left' | 'right' | 'up' | 'down';

export interface WarpSplitPaneParams {
  direction: WarpSplitDirection;
  cwd?: string;
  commands?: string[];
  env?: Record<string, string>;
  focus?: boolean;
  title?: string;
  target?: WarpTargetSelector;
}

export interface WarpCreateTabParams {
  cwd?: string;
  commands?: string[];
  env?: Record<string, string>;
  focus?: boolean;
  title?: string;
  color?: string;
  target?: WarpTargetSelector;
}

export interface WarpSurfaceHandle {
  kind: 'pane' | 'tab';
  instance: WarpInstanceRecord;
  discoveryDir: string;
  tabId?: string;
  paneId?: string;
}

export interface WarpIpcOptions {
  discoveryDir?: string;
  channel?: string;
  timeoutMs?: number;
}

export class WarpIpcError extends Error {
  readonly code: string;
  readonly details?: string;

  constructor(code: string, message: string, details?: string) {
    super(details ? `${code}: ${message} (${details})` : `${code}: ${message}`);
    this.name = 'WarpIpcError';
    this.code = code;
    this.details = details;
  }
}

export function warpDiscoveryDir(override?: string): string {
  if (override) return override;
  if (process.env.WARP_LOCAL_CONTROL_DISCOVERY_DIR) return process.env.WARP_LOCAL_CONTROL_DISCOVERY_DIR;
  if (process.env.XDG_RUNTIME_DIR) return join(process.env.XDG_RUNTIME_DIR, 'warp', 'local-control');
  return join(homedir(), '.warp', 'local-control');
}

export function validateInstanceAuthority(record: WarpInstanceRecord): boolean {
  if (record.protocol_version !== WARP_IPC_PROTOCOL_VERSION) return false;
  if (!record.instance_id || typeof record.instance_id !== 'string') return false;
  if (!record.endpoint || !record.credential_broker) return false;
  if (record.endpoint.host !== '127.0.0.1' || !Number.isInteger(record.endpoint.port) || record.endpoint.port <= 0) {
    return false;
  }
  return record.credential_broker.socket_path === `${record.instance_id}.broker.sock`;
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export function listCandidateInstances(options?: WarpIpcOptions): { dir: string; records: WarpInstanceRecord[] } {
  const dir = warpDiscoveryDir(options?.discoveryDir);
  if (!existsSync(dir)) return { dir, records: [] };
  const channelFilter = options?.channel ?? process.env.WARP_LOCAL_CONTROL_CHANNEL;
  const records: WarpInstanceRecord[] = [];
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return { dir, records: [] };
  }
  for (const entry of entries) {
    if (!entry.endsWith('.json') || entry.endsWith('.json.tmp')) continue;
    try {
      const raw = readFileSync(join(dir, entry), 'utf8');
      const record = JSON.parse(raw) as WarpInstanceRecord;
      if (!validateInstanceAuthority(record)) continue;
      if (channelFilter && record.channel !== channelFilter) continue;
      if (!isPidAlive(record.pid)) continue;
      records.push(record);
    } catch {
      /* ignore malformed or stale record */
    }
  }
  return { dir, records };
}

async function requestCredential(
  dir: string,
  instance: WarpInstanceRecord,
  action: string,
  timeoutMs = 3000,
): Promise<string> {
  if (!validateInstanceAuthority(instance) || !instance.credential_broker) {
    throw new WarpIpcError('unauthorized_local_client', 'Warp local-control discovery record authority is invalid');
  }
  const brokerPath = join(dir, instance.credential_broker.socket_path);
  const payload = JSON.stringify({
    protocol_version: WARP_IPC_PROTOCOL_VERSION,
    request_id: randomUUID(),
    action,
  });

  const raw = await new Promise<string>((resolve, reject) => {
    const socket = createConnection(brokerPath);
    let response = '';
    const timer = setTimeout(() => {
      socket.destroy(new WarpIpcError('transport_unavailable', `broker socket timeout: ${brokerPath}`));
    }, timeoutMs);
    timer.unref();
    socket.setEncoding('utf8');
    socket.on('data', chunk => { response += chunk; });
    socket.on('error', error => {
      clearTimeout(timer);
      reject(error instanceof WarpIpcError ? error : new WarpIpcError('transport_unavailable', error.message));
    });
    socket.on('end', () => {
      clearTimeout(timer);
      resolve(response);
    });
    socket.on('connect', () => {
      socket.end(payload);
    });
  });

  let parsed: { bearer_token?: unknown; error?: { code?: string; message?: string; details?: string } };
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new WarpIpcError('transport_unavailable', 'credential broker returned invalid JSON', raw);
  }
  if (typeof parsed.bearer_token === 'string' && parsed.bearer_token) {
    return parsed.bearer_token;
  }
  if (parsed.error) {
    throw new WarpIpcError(
      parsed.error.code ?? 'internal',
      parsed.error.message ?? 'credential broker rejected request',
      parsed.error.details,
    );
  }
  throw new WarpIpcError('transport_unavailable', 'credential broker returned unexpected payload');
}

export async function sendWarpControlRequest(
  dir: string,
  instance: WarpInstanceRecord,
  kind: string,
  params: Record<string, unknown> = {},
  target: WarpTargetSelector = {},
  timeoutMs = 5000,
): Promise<Record<string, unknown>> {
  if (!validateInstanceAuthority(instance) || !instance.endpoint) {
    throw new WarpIpcError('local_control_disabled', 'Warp local-control endpoint is unavailable');
  }
  const token = await requestCredential(dir, instance, kind, timeoutMs);
  const body = JSON.stringify({
    protocol_version: WARP_IPC_PROTOCOL_VERSION,
    request_id: randomUUID(),
    target,
    action: { kind, params },
  });

  const { statusCode, text } = await new Promise<{ statusCode: number; text: string }>((resolve, reject) => {
    const req = httpRequest(
      {
        host: instance.endpoint!.host,
        port: instance.endpoint!.port,
        path: '/v1/control',
        method: 'POST',
        headers: {
          Host: `${instance.endpoint!.host}:${instance.endpoint!.port}`,
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
        },
        agent: false,
      },
      res => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', chunk => { data += chunk; });
        res.on('end', () => resolve({ statusCode: res.statusCode ?? 0, text: data }));
        res.on('error', reject);
      },
    );
    req.setTimeout(timeoutMs, () => req.destroy(new WarpIpcError('transport_unavailable', 'Warp local-control HTTP timeout')));
    req.on('error', error => {
      reject(error instanceof WarpIpcError ? error : new WarpIpcError('transport_unavailable', error.message));
    });
    req.end(body);
  });

  let parsed: {
    response?: { status?: string; data?: Record<string, unknown>; error?: { code?: string; message?: string; details?: string } };
    error?: { code?: string; message?: string; details?: string };
  };
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new WarpIpcError('transport_unavailable', `Warp local-control HTTP ${statusCode}`, text);
  }
  if (parsed.response?.status === 'ok') {
    return parsed.response.data ?? {};
  }
  const err = parsed.response?.error ?? parsed.error;
  if (err) {
    throw new WarpIpcError(err.code ?? 'internal', err.message ?? 'Warp local-control error', err.details);
  }
  throw new WarpIpcError('transport_unavailable', `Warp local-control HTTP ${statusCode}`, text);
}

export async function discoverWarpInstance(
  options?: WarpIpcOptions,
): Promise<{ dir: string; instance: WarpInstanceRecord } | undefined> {
  const { dir, records } = listCandidateInstances(options);
  for (const record of records) {
    try {
      const data = await sendWarpControlRequest(dir, record, 'app.ping', {}, {}, options?.timeoutMs ?? 2000);
      if (data.instance_id === record.instance_id) {
        return { dir, instance: record };
      }
    } catch {
      /* try next candidate */
    }
  }
  return undefined;
}

export interface WarpActiveTarget {
  windowId?: string;
  tabId?: string;
  paneId?: string;
}

export async function getActiveWarpTarget(
  dir: string,
  instance: WarpInstanceRecord,
  timeoutMs?: number,
): Promise<WarpActiveTarget | undefined> {
  const data = await sendWarpControlRequest(dir, instance, 'app.active', {}, {}, timeoutMs);
  const active = data.active as { window_id?: unknown; tab_id?: unknown; pane_id?: unknown } | undefined;
  if (!active || typeof active !== 'object') return undefined;
  return {
    ...(typeof active.window_id === 'string' && active.window_id ? { windowId: active.window_id } : {}),
    ...(typeof active.tab_id === 'string' && active.tab_id ? { tabId: active.tab_id } : {}),
    ...(typeof active.pane_id === 'string' && active.pane_id ? { paneId: active.pane_id } : {}),
  };
}

export async function splitWarpPane(
  dir: string,
  instance: WarpInstanceRecord,
  params: WarpSplitPaneParams,
  timeoutMs?: number,
): Promise<{ tabId?: string; paneId?: string }> {
  const { target, ...body } = params;
  const data = await sendWarpControlRequest(dir, instance, 'pane.split', body, target ?? {}, timeoutMs);
  const tab = data.tab as { id?: string } | undefined;
  const pane = data.pane as { id?: string } | undefined;
  return {
    ...(tab?.id ? { tabId: tab.id } : {}),
    ...(pane?.id ? { paneId: pane.id } : {}),
  };
}

export async function createWarpTab(
  dir: string,
  instance: WarpInstanceRecord,
  params: WarpCreateTabParams,
  timeoutMs?: number,
): Promise<{ tabId: string; paneId?: string }> {
  const { target, ...body } = params;
  const data = await sendWarpControlRequest(dir, instance, 'tab.create', body, target ?? {}, timeoutMs);
  const tab = data.tab as { id?: string } | undefined;
  const pane = data.pane as { id?: string } | undefined;
  if (!tab?.id) throw new WarpIpcError('internal', 'tab.create did not return tab.id');
  return {
    tabId: tab.id,
    ...(pane?.id ? { paneId: pane.id } : {}),
  };
}

export async function closeWarpPane(
  dir: string,
  instance: WarpInstanceRecord,
  paneId: string,
  tabId?: string,
  timeoutMs?: number,
): Promise<void> {
  const target: WarpTargetSelector = {
    ...(tabId ? { tab: { type: 'id', id: tabId } } : {}),
    pane: { type: 'id', id: paneId },
  };
  await sendWarpControlRequest(dir, instance, 'pane.close', {}, target, timeoutMs);
}

export async function closeWarpTab(
  dir: string,
  instance: WarpInstanceRecord,
  tabId: string,
  timeoutMs?: number,
): Promise<void> {
  await sendWarpControlRequest(dir, instance, 'tab.close', { mode: 'target' }, { tab: { type: 'id', id: tabId } }, timeoutMs);
}

export async function renameWarpPane(
  dir: string,
  instance: WarpInstanceRecord,
  paneId: string,
  title: string,
  tabId?: string,
  timeoutMs?: number,
): Promise<void> {
  const target: WarpTargetSelector = {
    ...(tabId ? { tab: { type: 'id', id: tabId } } : {}),
    pane: { type: 'id', id: paneId },
  };
  await sendWarpControlRequest(dir, instance, 'pane.rename', { title }, target, timeoutMs);
}

export async function setWarpTabMeta(
  dir: string,
  instance: WarpInstanceRecord,
  tabId: string,
  meta: { title?: string; color?: string },
  timeoutMs?: number,
): Promise<void> {
  const target: WarpTargetSelector = { tab: { type: 'id', id: tabId } };
  if (meta.title !== undefined) {
    await sendWarpControlRequest(dir, instance, 'tab.rename', { title: meta.title }, target, timeoutMs);
  }
  if (meta.color !== undefined) {
    await sendWarpControlRequest(dir, instance, 'tab.color.set', { color: meta.color }, target, timeoutMs);
  }
}
