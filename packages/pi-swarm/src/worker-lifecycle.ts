import { existsSync, unlinkSync } from 'node:fs';
import { basename } from 'node:path';
import { type ExtensionContext } from '@earendil-works/pi-coding-agent';
import { PI_EVENTS, PROTOCOL_VERSION, type WarpAbortedEvent } from 'pi-protocol';
import { requireModel } from './models.ts';
import { closeWorkerSurface, hasHeadlessWorker, launchWorker, resolveTargetTabId, resolveWorkerModelConfig, stopHeadlessWorker, updateWorkerSurfaceStatus, type LaunchOptions } from 'pi-runtime/launcher';
import { address, contact, describeWorkspace as describe, handshake, memberStatus } from './protocol.ts';
import { discoverWarpInstance, getActiveWarpTarget } from 'pi-runtime/warp-ipc';
import { createWorkspaceAsync, removeWorkspace } from './worktrees.ts';
import { type RoomState, mergeMemberActivity, persistState } from './room-state.ts';
import { refreshTracker, notify } from './tracker.ts';
import { hasPendingMembers, handleIncomingReport, cancelDependents } from './scheduler.ts';
import { access } from './review-gate.ts';
import { ensureMainTeam } from './worker-session.ts';

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function resolveWatchdogIntervalMs(): number {
  const raw = Number(process.env.PI_WARP_WATCHDOG_MS);
  return Number.isFinite(raw) && raw >= 50 ? raw : 5000;
}

export const DEFAULT_TASK_TIMEOUT_MS = 300_000;

export function resolveTaskTimeoutMs(): number {
  const env = process.env.PI_WARP_TASK_TIMEOUT_MS?.trim().toLowerCase();
  if (env === '0' || env === 'off' || env === 'false') return 0;
  if (env) {
    const raw = Number(env);
    if (Number.isFinite(raw) && raw > 0) return raw;
  }
  return DEFAULT_TASK_TIMEOUT_MS;
}

export function stopWatchdog(swarm: RoomState) {
  if (swarm.watchdogTimer) {
    clearInterval(swarm.watchdogTimer);
    swarm.watchdogTimer = undefined;
  }
}

export async function captureAnchorTabId(swarm: RoomState, options?: { force?: boolean }): Promise<string | undefined> {
  const envTab = resolveTargetTabId();
  if (envTab) return envTab;
  if (!options?.force && swarm.mainAnchorTabId) return swarm.mainAnchorTabId;
  if (swarm.launch !== launchWorker) return undefined;
  try {
    const found = await discoverWarpInstance({ timeoutMs: 1000 });
    if (!found) return swarm.mainAnchorTabId;
    const activeTarget = await getActiveWarpTarget(found.dir, found.instance, 1000);
    if (activeTarget?.tabId) {
      swarm.mainAnchorTabId = activeTarget.tabId;
      if (swarm.team?.name === 'main' && swarm.team.anchorTabId !== swarm.mainAnchorTabId) {
        swarm.team.anchorTabId = swarm.mainAnchorTabId;
        persistState(swarm);
      }
    }
    return swarm.mainAnchorTabId;
  } catch {
    return swarm.mainAnchorTabId;
  }
}

export async function runWatchdogSweep(swarm: RoomState) {
  if (swarm.watchdogRunning || swarm.team?.name !== 'main') return;
  const room = swarm.team.room;
  const pending = [...swarm.assignments.values()].filter(
    item => !item.report && !item.retired && item.delivery === 'submitted' && swarm.members.has(item.name) && !swarm.opening.has(item.name),
  );
  if (!pending.length) {
    if (!hasPendingMembers(swarm)) stopWatchdog(swarm);
    return;
  }
  swarm.watchdogRunning = true;
  try {
    const timeoutMs = resolveTaskTimeoutMs();
    const now = Date.now();
    for (const item of pending) {
      if (item.report || swarm.team?.name !== 'main') continue;
      const meta = swarm.memberMeta.get(item.name);
      const headlessDead = meta?.launchMode === 'headless' && !hasHeadlessWorker(room, item.name);
      const pidDead = typeof meta?.pid === 'number' && !isPidAlive(meta.pid);
      const status = await memberStatus(room, item.name);
      if (item.report || swarm.team?.name !== 'main') continue;
      if (status.state === 'offline' || (headlessDead && status.state !== 'busy') || pidDead) {
        handleIncomingReport(swarm, {
          name: item.name,
          taskId: item.taskId,
          status: '失败',
          text: `成员 ${item.name} 已离线或进程意外退出（Watchdog 自动回收，防止屏障死锁）`,
        }, 'crashed');
        continue;
      }
      mergeMemberActivity(item, status);
      if (timeoutMs > 0 && now - item.activity.at >= timeoutMs) {
        void contact(room, item.name, '', '/abort').catch(() => {});
        handleIncomingReport(swarm, {
          name: item.name,
          taskId: item.taskId,
          status: '失败',
          text: `成员 ${item.name} 超过 ${Math.floor((now - item.activity.at) / 1000)}s 无进展（Watchdog 超时回收），最后活动：${item.activity.event}`,
        }, 'timeout');
      }
    }
  } finally {
    swarm.watchdogRunning = false;
  }
}

export function ensureWatchdog(swarm: RoomState) {
  if (swarm.team?.name !== 'main' || swarm.watchdogTimer) return;
  if (!hasPendingMembers(swarm)) return;
  swarm.watchdogTimer = setInterval(runWatchdogSweep.bind(null, swarm), resolveWatchdogIntervalMs());
  swarm.watchdogTimer.unref?.();
}

export async function send(swarm: RoomState, to: string, message: string, auth = access(swarm)) {
  if (!swarm.team) throw new Error('请先使用 /warp-team open <成员名>');
  if (to === swarm.team.name || !message.trim()) throw new Error('请指定其他成员及非空消息');
  if (swarm.team.name === 'main' && !auth.memberBriefs) {
    const prior = [...swarm.assignments.values()].findLast(a => a.name === to);
    if (prior && (!auth.rootId || prior.rootId !== auth.rootId)) throw new Error('根任务授权已失效');
  }
  if (auth.guarded) await handshake(swarm.team.room, to, true, swarm.members.get(to));
  auth.check();
  return contact(swarm.team.room, to, `[团队消息 ${swarm.team.name} → ${to}] ${message}`);
}

export async function open(
  swarm: RoomState,
  name: string,
  ctx: ExtensionContext,
  auth: ReturnType<typeof access>,
  signal?: AbortSignal,
  base?: string,
  launchOptions?: Pick<LaunchOptions, 'mode' | 'model' | 'provider' | 'thinking' | 'tabId' | 'strictMode'> & { autoClose?: boolean },
) {
  if (name === 'main') throw new Error('main 是主控保留名');
  const config = resolveWorkerModelConfig(launchOptions);
  if (swarm.query && config.model) {
    const bound = await requireModel(swarm.query, config.model, config.provider);
    launchOptions = { ...launchOptions, model: bound.model, provider: bound.provider };
  }
  if (launchOptions) {
    if (launchOptions.tabId !== undefined) resolveTargetTabId(launchOptions.tabId);
  }
  swarm.mainUiCtx = ctx;
  const current = await ensureMainTeam(swarm, ctx);
  if (current.name !== 'main') throw new Error('仅 main 可创建成员 Tab');
  const { room } = current;
  if (swarm.opening.has(name) || swarm.members.has(name) || existsSync(address(room, name))) throw new Error(`${name} 已存在，请续派`);
  swarm.opening.add(name);
  const modelLabel = launchOptions?.model
    ? (launchOptions.provider ? `${launchOptions.provider}/${launchOptions.model}` : launchOptions.model)
    : undefined;
  swarm.memberMeta.set(name, {
    launchMode: launchOptions?.mode ?? 'tab',
    model: modelLabel,
    openedAt: Date.now(),
    autoClose: launchOptions?.autoClose,
  });
  refreshTracker(swarm);
  try {
    auth.check();
    const workspace = await createWorkspaceAsync(ctx.cwd, basename(room), name, base);
    swarm.members.set(name, workspace);
    persistState(swarm);
    try {
      auth.check();
      const effectiveTabId = launchOptions?.tabId ?? (launchOptions?.mode === 'split' ? current.anchorTabId : undefined);
      const mergedOptions = launchOptions || effectiveTabId
        ? { ...launchOptions, ...(effectiveTabId ? { tabId: effectiveTabId } : {}) }
        : undefined;
      const hasLaunchOpts = mergedOptions && Object.values(mergedOptions).some(v => v !== undefined);
      await swarm.launch(room, name, workspace, auth.guarded, signal, hasLaunchOpts ? mergedOptions : undefined);
      if (launchOptions?.mode === 'split' && hasHeadlessWorker(room, name)) {
        const meta = swarm.memberMeta.get(name);
        if (meta) meta.launchMode = 'headless';
      }
      signal?.throwIfAborted();
      auth.check();
      const hs = await handshake(room, name, auth.guarded, workspace);
      if (swarm.query) {
        if (!hs.model || (modelLabel && hs.model !== modelLabel)) throw new Error('成员实际模型与派工不符，未发送正文');
        await requireModel(swarm.query, hs.model);
        swarm.memberMeta.get(name)!.model = hs.model;
      }
      if (hs.pid) {
        const meta = swarm.memberMeta.get(name);
        if (meta) meta.pid = hs.pid;
        persistState(swarm);
      }
      auth.check();
    } catch (error) {
      if (workspace.mode === 'shared' && !existsSync(address(room, name))) {
        swarm.members.delete(name);
        swarm.memberMeta.delete(name);
        persistState(swarm);
      }
      throw new Error(`启动 Tab 或握手失败：${String(error).trim()}；${describe(workspace)}`);
    }
  } finally {
    swarm.opening.delete(name);
    refreshTracker(swarm);
  }
}

export async function close(swarm: RoomState, name: string, ctx?: ExtensionContext, options?: { removeWorktree?: boolean; force?: boolean }) {
  if (name === 'main') throw new Error('不能关闭主控 main');
  if (swarm.team?.name !== 'main') throw new Error('仅 main 可关闭成员');
  if (swarm.opening.has(name)) throw new Error(`${name} 正在启动，暂不可关闭`);
  const workspace = swarm.members.get(name);
  const socket = address(swarm.team.room, name);
  if (!workspace && !existsSync(socket)) throw new Error(`未找到成员：${name}`);
  const disconnected = await contact(swarm.team.room, name, '', '/shutdown').then(() => true, () => false);
  const stoppedProcess = stopHeadlessWorker(swarm.team.room, name);
  const closedSurface = await closeWorkerSurface(swarm.team.room, name);
  if (existsSync(socket)) {
    try { unlinkSync(socket); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  let removedWorktree = false;
  let removedBranch = false;
  if (options?.removeWorktree && workspace?.mode === 'worktree') {
    ({ removedWorktree, removedBranch } = await removeWorkspace(ctx?.cwd ?? swarm.team.cwd, workspace, { force: options.force }));
  }
  const pendingItem = [...swarm.assignments.values()].findLast(job => job.name === name && !job.report);
  swarm.members.delete(name);
  swarm.memberMeta.delete(name);
  const reason = '成员已关闭';
  if (pendingItem) pendingItem.retired = reason;
  persistState(swarm);
  refreshTracker(swarm);
  if (!hasPendingMembers(swarm)) stopWatchdog(swarm);
  if (pendingItem) {
    cancelDependents(swarm, pendingItem.taskId, reason);
    const abortEvt: WarpAbortedEvent = {
      protocolVersion: PROTOCOL_VERSION,
      name,
      taskId: pendingItem.taskId,
      reason: 'closed',
    };
    swarm.pi.events?.emit(PI_EVENTS.SWARM_ABORTED, abortEvt);
    swarm.pi.events?.emit(PI_EVENTS.WARP_ABORTED, abortEvt);
    if (swarm.barrierQueuedCount > 0 && !hasPendingMembers(swarm)) {
      const flushed = swarm.barrierQueuedCount;
      swarm.barrierQueuedCount = 0;
      persistState(swarm);
      notify(swarm, `[团队汇合完成] 成员 ${name} 已关闭，其余 ${flushed} 份已入队回报现可一次性核实与归并。`, undefined, true);
    }
  }
  const parts = [`已关闭成员 ${name}（${disconnected ? '已断开连接' : stoppedProcess ? '已终止后台进程' : '原已离线'}）`];
  if (closedSurface) parts.push('已关闭 Warp 界面');
  if (workspace?.mode === 'worktree') {
    parts.push(removedWorktree ? `已移除工作树 ${workspace.directory}` : `已保留工作树 ${workspace.directory}`);
    if (removedBranch) parts.push(`已删除分支 ${workspace.branch}`);
  }
  return {
    text: parts.join('；'),
    details: {
      name,
      disconnected,
      removedWorktree,
      removedBranch,
      ...(stoppedProcess ? { stoppedProcess: true } : {}),
      ...(closedSurface ? { closedSurface: true } : {}),
    },
  };
}

export async function attachMember(swarm: RoomState, name: string, tabId?: string) {
  if (name === 'main') throw new Error('不能附着主控 main');
  if (swarm.team?.name !== 'main') throw new Error('仅 main 可附着成员终端');
  const workspace = swarm.members.get(name);
  if (!workspace) throw new Error(`未找到成员：${name}`);
  const resolvedTabId = tabId !== undefined ? resolveTargetTabId(tabId) : swarm.team.anchorTabId;
  const info = resolvedTabId
    ? await swarm.attach(swarm.team.room, name, workspace, { tabId: resolvedTabId })
    : await swarm.attach(swarm.team.room, name, workspace);
  const text = `已在 Warp 打开成员 ${name} 终端（${info.directory}${info.logPath ? `，日志：${info.logPath}` : ''}）`;
  return { text, details: { name, ...info } };
}

export async function abortMember(swarm: RoomState, name: string) {
  if (name === 'main') throw new Error('不能中止主控 main');
  if (swarm.team?.name !== 'main') throw new Error('仅 main 可中止成员任务');
  const socket = address(swarm.team.room, name);
  if (!swarm.members.has(name) && !existsSync(socket)) throw new Error(`未找到成员：${name}`);
  const raw = await contact(swarm.team.room, name, '', '/abort');
  const result = JSON.parse(raw) as { aborted: boolean; taskId?: string };
  if (result.aborted) {
    const item = (result.taskId ? swarm.assignments.get(result.taskId) : undefined)
      ?? [...swarm.assignments.values()].findLast(job => job.name === name && !job.report);
    if (item && !item.report) item.activity = { at: Date.now(), event: '主控已请求中止' };
    void updateWorkerSurfaceStatus(swarm.team.room, name, 'aborted');
    const abortEvt: WarpAbortedEvent = {
      protocolVersion: PROTOCOL_VERSION,
      name,
      taskId: item?.taskId ?? result.taskId,
      reason: 'manual',
    };
    swarm.pi.events?.emit(PI_EVENTS.SWARM_ABORTED, abortEvt);
    swarm.pi.events?.emit(PI_EVENTS.WARP_ABORTED, abortEvt);
  }
  const text = result.aborted
    ? `已向成员 ${name} 发送中止请求${result.taskId ? `（任务 ${result.taskId}）` : ''}`
    : `成员 ${name} 当前空闲，无需中止`;
  return { text, details: { name, ...result } };
}
