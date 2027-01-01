import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { openSync, closeSync, unlinkSync, writeFileSync, mkdirSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { buildPiArgs, resolveTargetTabId, resolveTabLaunchConfig } from '../../pi-swarm/src/launcher.ts';
import { renderTabConfig } from '../../pi-swarm/src/tabconfig.ts';
import {
  discoverWarpInstance,
  getActiveWarpTarget,
  splitWarpPane,
  createWarpTab,
  closeWarpPane,
  closeWarpTab,
  type WarpSurfaceHandle,
  type WarpSplitDirection,
} from '../../pi-swarm/src/warp-ipc.ts';
import type { ThinkingLevel } from '../../pi-protocol/index.ts';
import type { ControlSessionMeta } from './types.ts';
const exec = promisify(execFile);
const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;
export interface LaunchOptions {
  profile?: 'factory';
  extensions?: string[];
  model?: string;
  provider?: string;
  thinking?: ThinkingLevel;
  tabId?: string;
  splitDirection?: WarpSplitDirection;
  focus?: boolean;
  piBin?: string;
  extraArgs?: string[];
}
export async function openSurface(meta: ControlSessionMeta, opts: LaunchOptions) {
  const { cwd, sessionId, sessionDir, launchMode: mode } = meta;
  const env = {
    PI_CONTROL_SESSION: sessionId,
    PI_CONTROL_DIR: sessionDir,
    PI_CONTROL_SOCKET: meta.socketPath,
    PI_CONTROL_POLICY: JSON.stringify(meta.policy ?? {}),
  };
  const bin = opts.piBin ?? 'pi';
  const args = buildPiArgs(sessionId, mode, opts);
  if (opts.profile && opts.profile !== 'factory') throw Error('未知 profile');
  const ext = [
    '../index.ts',
    ...(opts.profile === 'factory'
      ? ['../../pi-factory/extensions/factory.ts', '../../pi-swarm/index.ts']
      : []),
  ].map((p) => fileURLToPath(new URL(p, import.meta.url)));
  for (const path of new Set([...ext, ...(opts.extensions ?? []).map((p) => resolve(p))]))
    args.push('-e', path);
  args.push(...(opts.extraArgs ?? []));
  if (mode === 'headless') {
    // RPC exits on stdin EOF. The child owns both ends of an unlinked FIFO;
    // it survives the short-lived CLI without a helper process or a pipe to the parent.
    const fifo = join(sessionDir, 'rpc-input');
    await exec('mkfifo', ['-m', '600', fifo]);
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
  const commands = [[bin, ...args].map(quote).join(' ')];
  const params = { cwd, env, commands, focus: opts.focus ?? false, title: `ctl:${sessionId}` };
  const found = await discoverWarpInstance();
  if (found) {
    const tab =
      mode === 'split'
        ? (resolveTargetTabId(opts.tabId) ?? (await getActiveWarpTarget(found.dir, found.instance))?.tabId)
        : undefined;
    const result =
      mode === 'split'
        ? await splitWarpPane(found.dir, found.instance, {
            ...params,
            direction: opts.splitDirection ?? 'right',
            target: tab ? { tab: { type: 'id', id: tab } } : undefined,
          })
        : await createWarpTab(found.dir, found.instance, { ...params, color: 'cyan' });
    const surface: WarpSurfaceHandle = {
      kind: mode === 'split' ? 'pane' : 'tab',
      discoveryDir: found.dir,
      instance: found.instance,
      tabId: result.tabId ?? tab,
      paneId: result.paneId,
    };
    return { surface };
  }
  if (mode === 'split') throw Error('Split 需要 Warp Local Control');
  const { tabDir, scheme } = resolveTabLaunchConfig();
  mkdirSync(tabDir, { recursive: true });
  const id = `pi-ctl-${randomUUID()}`,
    file = join(tabDir, id + '.toml');
  const prefix = Object.entries(env)
    .map(([k, v]) => `${k}=${quote(v)}`)
    .join(' ');
  writeFileSync(
    file,
    renderTabConfig({
      name: id,
      title: params.title,
      panes: [{ id: 'main', type: 'terminal', directory: cwd, commands: [`${prefix} ${commands[0]}`] }],
    }),
    { flag: 'wx', mode: 0o600 },
  );
  try {
    await exec('open', [`${scheme}://tab_config/${id}`]);
  } catch (e) {
    unlinkSync(file);
    throw e;
  }
  return { cleanup: () => unlinkSync(file) };
}
export async function closeSurface(s: WarpSurfaceHandle) {
  if (s.kind === 'pane' && s.paneId) await closeWarpPane(s.discoveryDir, s.instance, s.paneId, s.tabId);
  else if (s.kind === 'tab' && s.tabId) await closeWarpTab(s.discoveryDir, s.instance, s.tabId);
  else throw Error('Warp 未提供目标 ID');
}
