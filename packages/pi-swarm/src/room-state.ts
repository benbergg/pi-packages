import { type Dispatch } from './delegation.ts';
import { existsSync, realpathSync, unlinkSync } from 'node:fs';
import { type ExtensionAPI, type ExtensionContext } from '@earendil-works/pi-coding-agent';
import { type ReviewVerdict, type WorkerUsageMetrics, type QueryModels } from 'pi-protocol';
import { attachWorker, getWorkerSurface, launchWorker, restoreWorkerSurface } from 'pi-runtime/launcher';
import { address, contact, listen, type Activity, type Job, type MemberStatus, type Outcome, type Progress, type RecordItem } from './protocol.ts';
import { join } from 'node:path';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import type { LaunchMode } from 'pi-protocol';
import { type WarpSurfaceHandle } from 'pi-runtime/warp-ipc';
import { type Workspace } from './worktrees.ts';
import { refreshTracker } from './tracker.ts';
import { captureAnchorTabId, ensureWatchdog } from './worker-lifecycle.ts';
import { joinTeam } from './worker-session.ts';

export class RoomState {
  readonly pi: ExtensionAPI;
  readonly launch: typeof launchWorker;
  readonly attach: typeof attachWorker;

  constructor(pi: ExtensionAPI, launch: typeof launchWorker, attach: typeof attachWorker) {
    this.pi = pi;
    this.launch = launch;
    this.attach = attach;
  }
  readonly assignments = new Map<string, RecordItem>();
  readonly members = new Map<string, Workspace>();
  readonly memberMeta = new Map<string, MemberMeta>();
  readonly opening = new Set<string>();
  mainUiCtx: ExtensionContext | undefined;
  trackerTimer: ReturnType<typeof setInterval> | undefined;
  watchdogTimer: ReturnType<typeof setInterval> | undefined;
  watchdogRunning = false;
  active: {
    id: string;
    mode?: Workspace['mode'];
    writeScope?: Job['writeScope'];
    allowedTools?: string[];
    phase: 'waiting' | 'collecting' | 'frozen';
    activity?: Activity;
    result?: Outcome;
    structured?: { text: string; progress: Progress };
    reviewVerdict?: ReviewVerdict;
    usage?: WorkerUsageMetrics;
  } | undefined;
  team: { room: string; name: string; server: Awaited<ReturnType<typeof listen>>; cwd: string; anchorTabId?: string } | undefined;
  mainAnchorTabId: string | undefined;
  joining: Promise<NonNullable<RoomState['team']>> | undefined;
  barrierQueuedCount = 0;

  readonly deferredJobs = new Map<string, Dispatch>();
  readonly stopped = new Map<string, [Dispatch, string]>();
  planRoot: { grant: object; scope?: string; revision?: number; id: string } | undefined;
  localRoot: { id: string; cwd: string; scope: string; development: boolean } | undefined;
  readonly managed = process.env.PI_WARP_MANAGED === '1';
  managedTeam = this.managed;
  query: QueryModels | undefined;
}

export function mergeMemberActivity(item: RecordItem, status: MemberStatus) {
  if (!item.report && item.taskId === status.taskId && status.activity && status.activity.at >= item.activity.at) {
    item.activity = status.activity;
  }
}

export function persistState(swarm: RoomState) {
  if (swarm.team?.name !== 'main') return;
  const surfaces: [string, WarpSurfaceHandle][] = [];
  for (const memberName of swarm.members.keys()) {
    const surface = getWorkerSurface(swarm.team.room, memberName);
    if (surface) surfaces.push([memberName, surface]);
  }
  saveRoomSnapshot(swarm.team.room, {
    version: 3,
    queue: [...swarm.deferredJobs.values()],
    stopped: [...swarm.stopped.values()],
    cwd: swarm.team.cwd,
    updatedAt: Date.now(),
    ...(swarm.team.anchorTabId ? { anchorTabId: swarm.team.anchorTabId } : {}),
    members: [...swarm.members.entries()],
    assignments: [...swarm.assignments.values()],
    memberMeta: [...swarm.memberMeta.entries()],
    ...(surfaces.length ? { surfaces } : {}),
    ...(swarm.barrierQueuedCount > 0 ? { barrierQueuedCount: swarm.barrierQueuedCount } : {}),
  });
}

export async function recover(swarm: RoomState, ctx: ExtensionContext, targetRoom?: string) {
  if (swarm.team) throw new Error(`当前已在团队 ${swarm.team.room}（${swarm.team.name}），无需重连`);
  const cwd = realpathSync(ctx.cwd);
  const candidates = findRecoverableSnapshots(cwd, targetRoom);
  let chosen: (typeof candidates)[number] | undefined;
  for (const candidate of candidates) {
    const mainSock = address(candidate.room, 'main');
    if (existsSync(mainSock)) {
      const alive = await contact(candidate.room, 'main').then(() => true, () => false);
      if (alive) {
        if (targetRoom) throw new Error(`团队 ${candidate.room} 的主控仍在运行`);
        continue;
      }
      try { unlinkSync(mainSock); } catch { /* ignore */ }
    }
    chosen = candidate;
    break;
  }
  if (!chosen) throw new Error('未找到可恢复的团队状态');
  const anchorTabId = chosen.snapshot.anchorTabId ?? await captureAnchorTabId(swarm);
  await joinTeam(swarm, chosen.room, 'main', ctx, anchorTabId);
  for (const [memberName, workspace] of chosen.snapshot.members) swarm.members.set(memberName, workspace);
  for (const item of chosen.snapshot.assignments) swarm.assignments.set(item.taskId, item);
  for (const entry of chosen.snapshot.stopped ?? []) swarm.stopped.set(entry[0].taskId, entry);
  for (const job of chosen.snapshot.queue ?? []) swarm.stopped.set(job.taskId, [job, '重启后未恢复授权，请核实现场再重新派工']);
  if (chosen.snapshot.memberMeta) {
    for (const [memberName, meta] of chosen.snapshot.memberMeta) swarm.memberMeta.set(memberName, meta);
  }
  if (chosen.snapshot.surfaces) {
    for (const [memberName, surface] of chosen.snapshot.surfaces) restoreWorkerSurface(chosen.room, memberName, surface);
  }
  swarm.barrierQueuedCount = chosen.snapshot.barrierQueuedCount ?? 0;
  persistState(swarm);
  refreshTracker(swarm);
  ensureWatchdog(swarm);
  const text = `已重连团队 ${chosen.room}：恢复 ${swarm.members.size} 名成员、${swarm.assignments.size} 条派工记录`;
  return { text, details: { room: chosen.room, members: [...swarm.members.keys()], assignments: swarm.assignments.size } };
}

export interface MemberMeta {
  launchMode?: LaunchMode;
  model?: string;
  openedAt: number;
  autoClose?: boolean;
  pid?: number;
}

export interface RoomSnapshot {
  version: 1 | 2 | 3;
  queue?: Dispatch[];
  stopped?: [Dispatch, string][];
  cwd: string;
  updatedAt: number;
  anchorTabId?: string;
  members: [string, Workspace][];
  assignments: RecordItem[];
  memberMeta?: [string, MemberMeta][];
  surfaces?: [string, WarpSurfaceHandle][];
  barrierQueuedCount?: number;
}

export function roomsBaseDir(): string {
  const configured = process.env.PI_WARP_ROOMS_DIR?.trim();
  if (configured) {
    mkdirSync(configured, { recursive: true });
    return configured;
  }
  return '/tmp';
}

export function createRoomDir(): string {
  const base = roomsBaseDir();
  return mkdtempSync(join(base, 'pi-team-'));
}

export function isValidRoomPath(room: string): boolean {
  const base = roomsBaseDir().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return (
    /^\/tmp\/pi-team-[a-zA-Z0-9]{6}$/.test(room) ||
    new RegExp(`^${base}/pi-team-[a-zA-Z0-9]{6}$`).test(room)
  );
}

export function isValidMemberEnv(member: string): boolean {
  const split = member.lastIndexOf('/');
  if (split <= 0) return false;
  const room = member.slice(0, split);
  const name = member.slice(split + 1);
  return isValidRoomPath(room) && /^[a-zA-Z0-9_-]{1,32}$/.test(name);
}

export function saveRoomSnapshot(room: string, snapshot: RoomSnapshot): void {
  try {
    writeFileSync(join(room, 'state.json'), JSON.stringify(snapshot));
  } catch { /* best-effort persistence */ }
}

export function cleanupRoomSnapshotIfEmpty(room: string, members: Iterable<string>): void {
  // Long room paths place member sockets outside the room directory.
  for (const member of members) if (existsSync(address(room, member))) return;
  try {
    const remaining = readdirSync(room).filter(f => f.endsWith('.sock') && f !== 'main.sock');
    if (remaining.length === 0) unlinkSync(join(room, 'state.json'));
  } catch { /* ignore */ }
}

export function findRecoverableSnapshots(cwd: string, targetRoom?: string): Array<{ room: string; snapshot: RoomSnapshot }> {
  const candidates: Array<{ room: string; snapshot: RoomSnapshot }> = [];
  if (targetRoom) {
    if (!isValidRoomPath(targetRoom)) throw new Error('无效的团队目录地址');
    const file = join(targetRoom, 'state.json');
    if (!existsSync(file)) throw new Error(`未找到可恢复的团队状态：${file}`);
    const snapshot = JSON.parse(readFileSync(file, 'utf8')) as RoomSnapshot;
    if (snapshot.cwd !== cwd || ![1, 2, 3].includes(snapshot.version)) throw new Error('团队目录或快照版本不匹配');
    candidates.push({ room: targetRoom, snapshot });
    return candidates;
  }
  const searchDirs = new Set<string>(['/tmp', roomsBaseDir()]);
  for (const dir of searchDirs) {
    if (!existsSync(dir)) continue;
    let entries: string[];
    try { entries = readdirSync(dir); } catch { continue; }
    for (const entry of entries) {
      if (!/^pi-team-[a-zA-Z0-9]{6}$/.test(entry)) continue;
      const room = join(dir, entry);
      const file = join(room, 'state.json');
      if (!existsSync(file)) continue;
      try {
        const snapshot = JSON.parse(readFileSync(file, 'utf8')) as RoomSnapshot;
        if ([1, 2, 3].includes(snapshot.version) && snapshot.cwd === cwd) {
          candidates.push({ room, snapshot });
        }
      } catch { /* skip corrupt snapshot */ }
    }
  }
  candidates.sort((a, b) => b.snapshot.updatedAt - a.snapshot.updatedAt);
  return candidates;
}
