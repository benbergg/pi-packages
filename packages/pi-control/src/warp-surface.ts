import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchSurface, buildPiArgs } from 'pi-runtime/launcher';
export { closeSurface } from 'pi-runtime/launcher';
import type { WarpSplitDirection } from 'pi-runtime/warp-ipc';
import type { ThinkingLevel } from 'pi-protocol';
import type { ControlSessionMeta } from './types.ts';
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
    fileURLToPath(new URL('../index.ts', import.meta.url)),
    ...(opts.profile === 'factory'
      ? ['pi-factory', 'pi-swarm'].map((name) => fileURLToPath(import.meta.resolve(name)))
      : []),
  ];
  for (const path of new Set([...ext, ...(opts.extensions ?? []).map((p) => resolve(p))]))
    args.push('-e', path);
  args.push(...(opts.extraArgs ?? []));
  return launchSurface({ lifecycle: 'detached-fifo', cwd, sessionId, sessionDir, mode, bin, args, env, options: opts });
}
