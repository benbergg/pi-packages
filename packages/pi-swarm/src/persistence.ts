import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { LaunchMode } from '../../pi-protocol/index.ts';
import type { WarpSurfaceHandle } from './warp-ipc.ts';
import type { Workspace } from './worktrees.ts';
import type { Dispatch } from './delegation.ts';
import type { RecordItem } from './protocol.ts';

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

export function cleanupRoomSnapshotIfEmpty(room: string): void {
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
