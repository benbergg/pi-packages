import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createWriteStream, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { renderTabConfig } from './tabconfig.ts';
import {
  closeWarpPane,
  closeWarpTab,
  createWarpTab,
  discoverWarpInstance,
  getActiveWarpTarget,
  renameWarpPane,
  setWarpTabMeta,
  splitWarpPane,
  type WarpSplitDirection,
  type WarpSurfaceHandle,
  type WarpTargetSelector,
} from './warp-ipc.ts';
import {
  THINKING_LEVELS,
  type LaunchMode,
  type ThinkingLevel,
} from 'pi-protocol';
import type { Workspace } from 'pi-protocol';
import { once } from 'node:events';
import { openSync, closeSync } from 'node:fs';
import { resolveSocketPath } from './uds.ts';

const execFileAsync = promisify(execFile);

export type { LaunchMode, ThinkingLevel };
export { THINKING_LEVELS };

export type WorkerSurfaceStatus = 'idle' | 'busy' | 'blocked' | 'done' | 'error' | 'aborted';

export interface LaunchOptions {
  mode?: LaunchMode;
  strictMode?: boolean;
  onFallback?: (actualMode: LaunchMode, reason: string) => void;
  model?: string;
  provider?: string;
  thinking?: ThinkingLevel;
  splitDirection?: WarpSplitDirection;
  tabId?: string;
  focus?: boolean;
  discoveryDir?: string;
  disableIpc?: boolean;
  command?: string;
  args?: string[];
  tabDir?: string;
  scheme?: string;
  timeoutMs?: number;
}

export interface AttachOptions {
  tabDir?: string;
  scheme?: string;
  openUrl?: (url: string) => Promise<void>;
  cleanupDelayMs?: number;
  discoveryDir?: string;
  disableIpc?: boolean;
  splitDirection?: WarpSplitDirection;
  tabId?: string;
}

const headlessProcesses = new Map<string, ChildProcess>();
const workerSurfaces = new Map<string, WarpSurfaceHandle>();

function processKey(room: string, name: string): string {
  return `${room}/${name}`;
}

export function workerLogPath(room: string, name: string): string {
  return join(room, `${name}.log`);
}

export function resolveTargetTabId(override?: string): string | undefined {
  if (override !== undefined) {
    const trimmed = override.trim();
    if (!trimmed) throw new Error('tabId 不能为空');
    return trimmed;
  }
  const envTab = process.env.PI_WARP_SPLIT_TAB_ID?.trim();
  return envTab || undefined;
}

export function resolveLaunchMode(override?: LaunchMode): LaunchMode {
  if (override) return override;
  const envMode = process.env.PI_WARP_LAUNCH_MODE;
  if (envMode === 'headless' || envMode === 'split' || envMode === 'tab') return envMode;
  return 'tab';
}

export function resolveTabLaunchConfig(options?: Pick<LaunchOptions, 'tabDir' | 'scheme'>) {
  return {
    tabDir: options?.tabDir ?? process.env.PI_WARP_TAB_DIR ?? join(homedir(), '.warp-oss', 'tab_configs'),
    scheme: options?.scheme ?? process.env.PI_WARP_URL_SCHEME ?? 'warposs',
  };
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export function resolveWorkerModelConfig(options?: Pick<LaunchOptions, 'model' | 'provider' | 'thinking'>): {
  model?: string;
  provider?: string;
  thinking?: ThinkingLevel;
} {
  const rawModel = options?.model !== undefined ? options.model : process.env.PI_WARP_WORKER_MODEL;
  const rawProvider = options?.provider !== undefined ? options.provider : process.env.PI_WARP_WORKER_PROVIDER;
  const rawThinking = options?.thinking !== undefined ? options.thinking : process.env.PI_WARP_WORKER_THINKING;
  const model = rawModel?.trim();
  const provider = rawProvider?.trim();
  const thinking = rawThinking?.trim();
  if (options?.model !== undefined && !model) throw new Error('model 不能为空');
  if (options?.provider !== undefined && !provider) throw new Error('provider 不能为空');
  if (model && /[\u0000-\u001f\u007f]/.test(model)) throw new Error('model 包含非法控制字符');
  if (provider && /[\u0000-\u001f\u007f]/.test(provider)) throw new Error('provider 包含非法控制字符');
  if (provider && !model) throw new Error('指定 provider 时必须同时指定 model');
  if (thinking !== undefined && thinking !== '' && !(THINKING_LEVELS as readonly string[]).includes(thinking)) {
    throw new Error(`无效的 thinking 级别：${thinking}（可选：${THINKING_LEVELS.join(', ')}）`);
  }
  return {
    ...(model ? { model } : {}),
    ...(provider ? { provider } : {}),
    ...(thinking ? { thinking: thinking as ThinkingLevel } : {}),
  };
}

export function buildPiArgs(name: string, mode: LaunchMode, options?: Pick<LaunchOptions, 'model' | 'provider' | 'thinking'>): string[] {
  const { model, provider, thinking } = resolveWorkerModelConfig(options);
  const args = mode === 'headless' ? ['--mode', 'rpc', '--name', name] : ['--name', name];
  if (provider) args.push('--provider', provider);
  if (model) args.push('--model', model);
  if (thinking) args.push('--thinking', thinking);
  return args;
}

export function hasHeadlessWorker(room: string, name: string): boolean {
  const proc = headlessProcesses.get(processKey(room, name));
  return Boolean(proc && proc.exitCode === null && !proc.killed);
}

export function stopHeadlessWorker(room: string, name: string): boolean {
  const key = processKey(room, name);
  const proc = headlessProcesses.get(key);
  if (!proc) return false;
  headlessProcesses.delete(key);
  try { proc.stdin?.end(); } catch { /* ignore */ }
  if (proc.exitCode === null && !proc.killed) {
    try { proc.kill('SIGTERM'); } catch { /* ignore */ }
    const timer = setTimeout(() => {
      if (proc.exitCode === null && !proc.killed) {
        try { proc.kill('SIGKILL'); } catch { /* ignore */ }
      }
    }, 1500);
    timer.unref();
  }
  return true;
}

export function stopRoomHeadlessWorkers(room: string): number {
  const prefix = `${room}/`;
  let count = 0;
  for (const key of [...headlessProcesses.keys()]) {
    if (key.startsWith(prefix)) {
      if (stopHeadlessWorker(room, key.slice(prefix.length))) count++;
    }
  }
  return count;
}

function readLogTail(logPath: string, maxChars = 600): string {
  try {
    const content = readFileSync(logPath, 'utf8').trim();
    if (!content) return '';
    return content.length > maxChars ? content.slice(-maxChars) : content;
  } catch {
    return '';
  }
}

export async function launchHeadlessWorker(
  room: string,
  name: string,
  workspace: Workspace,
  guarded: boolean,
  signal?: AbortSignal,
  options?: LaunchOptions,
): Promise<void> {
  const socket = resolveSocketPath(room, name, 'pi-team');
  const logPath = workerLogPath(room, name);
  const logStream = createWriteStream(logPath, { flags: 'a' });
  const command = options?.command ?? process.env.PI_WARP_PI_BIN ?? 'pi';
  const args = options?.args ?? buildPiArgs(name, 'headless', options);
  const child = spawn(command, args, {
    cwd: workspace.directory,
    env: {
      ...process.env,
      PI_WARP_MEMBER: `${room}/${name}`,
      PI_WARP_MANAGED: guarded ? '1' : '0',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const key = processKey(room, name);
  headlessProcesses.set(key, child);
  child.stdout?.pipe(logStream, { end: false });
  child.stderr?.pipe(logStream, { end: false });

  let exited: string | undefined;
  let spawnError: Error | undefined;
  child.once('error', error => {
    spawnError = error;
    if (headlessProcesses.get(key) === child) headlessProcesses.delete(key);
    logStream.end();
  });
  child.once('exit', (code, sig) => {
    exited = sig ? `signal ${sig}` : `code ${code ?? 'unknown'}`;
    if (headlessProcesses.get(key) === child) headlessProcesses.delete(key);
    logStream.end();
  });

  const deadline = Date.now() + (options?.timeoutMs ?? 30_000);
  try {
    while (Date.now() < deadline) {
      if (existsSync(socket)) return;
      if (spawnError) throw new Error(`启动无头成员进程失败：${spawnError.message}`);
      if (exited) {
        const tail = readLogTail(logPath);
        throw new Error(`无头成员提前退出（${exited}），日志：${logPath}${tail ? `\n${tail}` : ''}`);
      }
      await delay(50, undefined, { signal });
    }
    throw new Error(`等待无头成员 ${socket} 超时，日志：${logPath}`);
  } catch (error) {
    stopHeadlessWorker(room, name);
    throw error;
  }
}

export function getWorkerSurface(room: string, name: string): WarpSurfaceHandle | undefined {
  return workerSurfaces.get(processKey(room, name));
}

export function restoreWorkerSurface(room: string, name: string, surface: WarpSurfaceHandle): void {
  workerSurfaces.set(processKey(room, name), surface);
}

export async function closeWorkerSurface(room: string, name: string): Promise<boolean> {
  const key = processKey(room, name);
  const surface = workerSurfaces.get(key);
  if (!surface) return false;
  workerSurfaces.delete(key);
  try {
    await closeSurface(surface);
    return true;
  } catch {
    return false;
  }
}

const SURFACE_STATUS_META: Record<WorkerSurfaceStatus, { label: string; color: string }> = {
  idle: { label: 'idle', color: 'cyan' },
  busy: { label: 'busy', color: 'blue' },
  blocked: { label: 'blocked', color: 'yellow' },
  done: { label: 'done', color: 'green' },
  error: { label: 'error', color: 'red' },
  aborted: { label: 'aborted', color: 'red' },
};

export async function updateWorkerSurfaceStatus(
  room: string,
  name: string,
  status: WorkerSurfaceStatus,
): Promise<boolean> {
  const surface = workerSurfaces.get(processKey(room, name));
  if (!surface) return false;
  const meta = SURFACE_STATUS_META[status];
  const title = `${name} · ${meta.label}`;
  try {
    if (surface.kind === 'pane' && surface.paneId) {
      await renameWarpPane(surface.discoveryDir, surface.instance, surface.paneId, title, surface.tabId);
      return true;
    }
    if (surface.kind === 'tab' && surface.tabId) {
      await setWarpTabMeta(surface.discoveryDir, surface.instance, surface.tabId, { title, color: meta.color });
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

type InteractiveOptions = Pick<LaunchOptions, 'tabId' | 'splitDirection' | 'focus' | 'discoveryDir' | 'tabDir' | 'scheme' | 'disableIpc'>;

async function openInteractive(mode: 'tab' | 'split', params: {
  cwd: string; env: Record<string, string>; commands: string[]; title: string;
}, opts: InteractiveOptions, worker: boolean) {
  const useIpc = mode === 'split' || !(opts.disableIpc || opts.tabDir || opts.scheme);
  const found = useIpc && await discoverWarpInstance({ discoveryDir: opts.discoveryDir });
  if (!found) {
    if (mode === 'tab') return;
    if (worker) throw new Error('未检测到运行中的 Warp local-control 实例，无法以 split 模式启动（请在 Warp 设置中启用 Scripting / Local Control，或改用 headless / tab 模式）');
    throw Error('Split 需要 Warp Local Control');
  }
  const base = { ...params, focus: opts.focus ?? false };
  let tab: string | undefined;
  if (mode === 'split') {
    tab = resolveTargetTabId(opts.tabId);
    if (!tab) {
      const target = getActiveWarpTarget(found.dir, found.instance);
      tab = (await (worker ? target.catch(() => undefined) : target))?.tabId;
    }
  }
  const result = mode === 'split'
    ? await splitWarpPane(found.dir, found.instance, {
        ...base, direction: opts.splitDirection ?? 'right',
        target: tab ? { tab: { type: 'id', id: tab } } : undefined,
      })
    : await createWarpTab(found.dir, found.instance, { ...base, color: 'cyan' });
  return {
    kind: mode === 'split' ? 'pane' : 'tab', discoveryDir: found.dir, instance: found.instance,
    tabId: result.tabId ?? tab, paneId: result.paneId,
  } satisfies WarpSurfaceHandle;
}

async function openTabConfig(prefix: string, title: string, directory: string, command: string, options?: InteractiveOptions) {
  const { tabDir, scheme } = resolveTabLaunchConfig(options);
  mkdirSync(tabDir, { recursive: true });
  const id = `${prefix}-${randomUUID()}`;
  const file = join(tabDir, `${id}.toml`);
  writeFileSync(file, renderTabConfig({
    name: id, title,
    panes: [{ id: 'main', type: 'terminal', directory, commands: [command], isFocused: options ? true : undefined }],
  }), { flag: 'wx', mode: 0o600 });
  try {
    await execFileAsync('open', [`${scheme}://tab_config/${id}`]);
  } catch (error) {
    unlinkSync(file);
    throw error;
  }
  return () => unlinkSync(file);
}

export async function launchSplitWorker(
  room: string,
  name: string,
  workspace: Workspace,
  guarded: boolean,
  signal?: AbortSignal,
  options?: LaunchOptions,
): Promise<void> {
  return launchInteractiveWorker('split', room, name, workspace, guarded, signal, options);
}

export async function launchTabWorker(
  room: string,
  name: string,
  workspace: Workspace,
  guarded: boolean,
  signal?: AbortSignal,
  options?: LaunchOptions,
): Promise<void> {
  return launchInteractiveWorker('tab', room, name, workspace, guarded, signal, options);
}

async function launchInteractiveWorker(
  mode: 'split' | 'tab', room: string, name: string, workspace: Workspace,
  guarded: boolean, signal?: AbortSignal, options: LaunchOptions = {},
) {
  const socket = resolveSocketPath(room, name, 'pi-team');
  const directory = workspace.directory;
  const check = workspace.mode === 'worktree' ? `test "$(git symbolic-ref HEAD)" = 'refs/heads/${workspace.branch}' && ` : '';
  const bin = options.command ?? process.env.PI_WARP_PI_BIN ?? 'pi';
  const flags = buildPiArgs(name, mode, options).map((arg, i) => i % 2 ? shellQuote(arg) : arg).join(' ');
  const handle = await openInteractive(mode, {
    cwd: directory, title: `${name} · starting`, commands: [`${check}${shellQuote(bin)} ${flags}`],
    env: { PI_WARP_MEMBER: `${room}/${name}`, PI_WARP_MANAGED: guarded ? '1' : '0' },
  }, options, true);
  if (handle) {
    workerSurfaces.set(processKey(room, name), handle);
    const deadline = Date.now() + (options.timeoutMs ?? 30_000);
    try {
      while (Date.now() < deadline) {
        if (existsSync(socket)) {
          await updateWorkerSurfaceStatus(room, name, 'idle');
          return;
        }
        await delay(50, undefined, { signal });
      }
      throw new Error(`等待${mode === 'split' ? '分屏' : ' Warp Tab '}成员 ${socket} 超时`);
    } catch (error) {
      await closeWorkerSurface(room, name);
      throw error;
    }
  }
  if (/\{\{[^{}]+\}\}/.test(directory)) throw new Error('目录含 Warp 模板变量，无法生成固定入口');
  const quoted = shellQuote(directory);
  const command = `cd -- ${quoted} && ${check}PI_WARP_MEMBER=${shellQuote(`${room}/${name}`)} PI_WARP_MANAGED=${guarded ? 1 : 0} pi ${flags}`;
  const cleanup = await openTabConfig('pi-team', name, directory, command, options);
  const maxChecks = Math.max(1, Math.ceil((options?.timeoutMs ?? 30_000) / 250));
  try {
    for (let i = 0; i < maxChecks; i++) {
      await delay(250, undefined, { signal });
      if (existsSync(socket)) return;
    }
    throw new Error(`等待 ${socket} 超时，请查看 Warp Tab的启动或信任提示`);
  } finally {
    try { cleanup(); } catch { /* ignore */ }
  }
}

export async function launchWorker(
  room: string,
  name: string,
  workspace: Workspace,
  guarded: boolean,
  signal?: AbortSignal,
  options?: LaunchOptions,
): Promise<void> {
  return launchSurface({ lifecycle: 'managed', room, name, workspace, guarded, signal, options });
}

async function launchManaged(
  room: string,
  name: string,
  workspace: Workspace,
  guarded: boolean,
  signal?: AbortSignal,
  options?: LaunchOptions,
): Promise<void> {
  const mode = resolveLaunchMode(options?.mode);
  if (mode === 'headless') {
    return launchHeadlessWorker(room, name, workspace, guarded, signal, options);
  }
  if (mode === 'split') {
    try {
      return await launchSplitWorker(room, name, workspace, guarded, signal, options);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (!options?.strictMode && /local-control|transport_unavailable|local_control_disabled/i.test(msg)) {
        options?.onFallback?.('headless', msg);
        return launchHeadlessWorker(room, name, workspace, guarded, signal, { ...options, mode: 'headless' });
      }
      throw error;
    }
  }
  return launchTabWorker(room, name, workspace, guarded, signal, options);
}

export async function attachWorker(
  room: string,
  name: string,
  workspace: Workspace,
  options?: AttachOptions,
): Promise<{ tabTitle: string; directory: string; logPath?: string; paneId?: string }> {
  const directory = workspace.directory;
  if (/\{\{[^{}]+\}\}/.test(directory)) throw new Error('目录含 Warp 模板变量，无法生成固定入口');
  const logPath = workerLogPath(room, name);
  const hasLog = existsSync(logPath);
  const quotedDir = `'${directory.replaceAll("'", "'\\''")}'`;
  const quotedLog = `'${logPath.replaceAll("'", "'\\''")}'`;
  const commands = hasLog
    ? [`cd -- ${quotedDir} && printf '=== %s 日志 (%s) ===\\n' '${name}' ${quotedLog} && tail -n 30 ${quotedLog}`]
    : [`cd -- ${quotedDir}`];
  const tabTitle = `attach:${name}`;

  const canTryIpc = !options?.disableIpc && !options?.openUrl && !options?.tabDir && !options?.scheme;
  if (canTryIpc) {
    const found = await discoverWarpInstance({ discoveryDir: options?.discoveryDir });
    if (found) {
      const explicitTabId = resolveTargetTabId(options?.tabId);
      const resolvedTabId = explicitTabId
        ?? (await getActiveWarpTarget(found.dir, found.instance).catch(() => undefined))?.tabId;
      const target: WarpTargetSelector | undefined = resolvedTabId
        ? { tab: { type: 'id', id: resolvedTabId } }
        : undefined;
      const created = await splitWarpPane(found.dir, found.instance, {
        direction: options?.splitDirection ?? 'right',
        cwd: directory,
        commands,
        focus: true,
        title: tabTitle,
        ...(target ? { target } : {}),
      });
      return { tabTitle, directory, ...(hasLog ? { logPath } : {}), ...(created.paneId ? { paneId: created.paneId } : {}) };
    }
  }

  const { tabDir, scheme } = resolveTabLaunchConfig(options);
  mkdirSync(tabDir, { recursive: true });
  const id = `pi-attach-${randomUUID()}`;
  const file = join(tabDir, `${id}.toml`);
  writeFileSync(file, renderTabConfig({
    name: id,
    title: tabTitle,
    panes: [{ id: 'main', type: 'terminal', directory, commands, isFocused: true }],
  }), { flag: 'wx' });
  try {
    const url = `${scheme}://tab_config/${id}`;
    if (options?.openUrl) {
      await options.openUrl(url);
    } else {
      await execFileAsync('open', [url]);
    }
    const waitMs = options?.cleanupDelayMs ?? 500;
    if (waitMs > 0) await delay(waitMs);
  } finally {
    try { unlinkSync(file); } catch { /* ignore */ }
  }
  return { tabTitle, directory, ...(hasLog ? { logPath } : {}) };
}

interface DetachedSpec {
  lifecycle: 'detached-fifo';
  cwd: string;
  sessionId: string;
  sessionDir: string;
  mode: LaunchMode;
  bin: string;
  args: string[];
  env: Record<string, string>;
  options: Pick<LaunchOptions, 'tabId' | 'splitDirection' | 'focus'>;
}
interface ManagedSpec {
  lifecycle: 'managed';
  room: string;
  name: string;
  workspace: Workspace;
  guarded: boolean;
  signal?: AbortSignal;
  options?: LaunchOptions;
}

interface SurfaceResult { child?: ChildProcess; surface?: WarpSurfaceHandle; cleanup?: () => void }
export function launchSurface(spec: ManagedSpec): Promise<void>;
export function launchSurface(spec: DetachedSpec): Promise<SurfaceResult>;
export async function launchSurface(spec: ManagedSpec | DetachedSpec): Promise<void | SurfaceResult> {
  if (spec.lifecycle === 'managed') {
    return launchManaged(spec.room, spec.name, spec.workspace, spec.guarded, spec.signal, spec.options);
  }
  const { cwd, sessionId, sessionDir, mode, bin, args, env, options: opts } = spec;
  if (mode === 'headless') {
    // RPC exits on stdin EOF. The child owns both ends of an unlinked FIFO;
    // it survives the short-lived CLI without a helper process or a pipe to the parent.
    const fifo = join(sessionDir, 'rpc-input');
    await execFileAsync('mkfifo', ['-m', '600', fifo]);
    const input = openSync(fifo, 'r+');
    unlinkSync(fifo);
    try {
      const output = openSync(join(sessionDir, 'pi.log'), 'a', 0o600);
      try {
        const child = spawn(bin, args, {
          cwd,
          env: { ...process.env, ...env },
          detached: true,
          stdio: [input, output, output],
        });
        await once(child, 'spawn');
        child.unref();
        return { child };
      } finally {
        closeSync(output);
      }
    } finally {
      closeSync(input);
    }
  }
  const commands = [[bin, ...args].map(shellQuote).join(' ')];
  const title = `ctl:${sessionId}`;
  const surface = await openInteractive(mode, { cwd, env, commands, title }, opts, false);
  if (surface) return { surface };
  const prefix = Object.entries(env)
    .map(([k, v]) => `${k}=${shellQuote(v)}`)
    .join(' ');
  return { cleanup: await openTabConfig('pi-ctl', title, cwd, `${prefix} ${commands[0]}`) };
}
export async function closeSurface(s: WarpSurfaceHandle) {
  if (s.kind === 'pane' && s.paneId) await closeWarpPane(s.discoveryDir, s.instance, s.paneId, s.tabId);
  else if (s.kind === 'tab' && s.tabId) await closeWarpTab(s.discoveryDir, s.instance, s.tabId);
  else throw Error('Warp 未提供目标 ID');
}
