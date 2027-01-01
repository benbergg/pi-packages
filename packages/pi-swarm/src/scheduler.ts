import { reviewable, type Dispatch } from './delegation.ts';
import { type ExtensionContext } from '@earendil-works/pi-coding-agent';
import { PI_EVENTS, PROTOCOL_VERSION, type WarpAbortedEvent, type WarpDispatchedEvent, type WarpReportedEvent, type WorkerUsageMetrics } from 'pi-protocol';
import { requireModel } from './models.ts';
import { reportView } from './team-view.ts';
import { updateWorkerSurfaceStatus, type WorkerSurfaceStatus } from 'pi-runtime/launcher';
import { contact, cycleWarning, describeReport, describeWorkspace as describe, handshake, memberStatus, Refused, type Job, type RecordItem, type Report } from './protocol.ts';
import { resolveCommit, resetWorkspaceAsync } from './worktrees.ts';
import { type RoomState, persistState } from './room-state.ts';
import { refreshTracker, notify } from './tracker.ts';
import { stopWatchdog, ensureWatchdog, open, close } from './worker-lifecycle.ts';
import { policy, access, checkRoot } from './review-gate.ts';

export function hasPendingMembers(swarm: RoomState, excludeTaskId?: string): boolean {
  // Queued jobs cannot report before the controller reviews their prerequisites.
  if (swarm.opening.size > 0) return true;
  for (const item of swarm.assignments.values()) {
    if (item.taskId === excludeTaskId) continue;
    if (!item.report && !item.retired && item.delivery !== '投递不确定' && swarm.members.has(item.name)) return true;
  }
  return false;
}

export function handleIncomingReport(swarm: RoomState, report: Report, abortReason?: WarpAbortedEvent['reason']) {
  if (!swarm.team || swarm.team.name !== 'main') throw new Error('回报与派工不匹配');
  const item = swarm.assignments.get(report.taskId);
  if (!item || item.name !== report.name) throw new Error('回报与派工不匹配');
  if (item.report) return;
  const latest = [...swarm.assignments.values()].findLast(a => a.name === item.name);
  const old = latest !== item;
  if (latest && old && item.rootId) item.retired ??= `已由 ${latest.taskId} 接替`;
  const { usage: reportUsage, reviewVerdict, ...baseReport } = report;
  const durationMs = item.startedAt !== undefined ? Math.max(0, Date.now() - item.startedAt) : undefined;
  const hasLlmUsage = Boolean(
    reportUsage &&
      ((typeof reportUsage.totalTokens === 'number' && reportUsage.totalTokens > 0) ||
        (typeof reportUsage.cost === 'number' && reportUsage.cost > 0) ||
        (typeof reportUsage.toolCalls === 'number' && reportUsage.toolCalls > 0)),
  );
  const mergedUsage: WorkerUsageMetrics | undefined = reportUsage || durationMs !== undefined
    ? { ...(reportUsage ?? {}), ...(durationMs !== undefined ? { durationMs } : {}) }
    : undefined;
  const storedReport: Report = hasLlmUsage && mergedUsage ? { ...baseReport, usage: mergedUsage } : baseReport;
  item.report = storedReport;
  item.delivery = 'submitted';
  item.finishedAt = Date.now();
  item.activity = { at: item.finishedAt, event: abortReason ? `看门狗回收（${abortReason}）` : '收到回报' };
  persistState(swarm);
  refreshTracker(swarm);
  if (!hasPendingMembers(swarm)) stopWatchdog(swarm);
  const surfaceStatus: WorkerSurfaceStatus = storedReport.status === '已中止'
    ? 'aborted'
    : storedReport.status === '失败'
      ? 'error'
      : storedReport.progress?.state === 'completed'
        ? 'done'
        : storedReport.progress?.state === 'blocked' || storedReport.progress?.state === 'needs_help'
          ? 'blocked'
          : 'idle';
  const shouldAutoClose = !old && Boolean(swarm.memberMeta.get(storedReport.name)?.autoClose);
  if (!shouldAutoClose) void updateWorkerSurfaceStatus(swarm.team.room, storedReport.name, surfaceStatus);
  const cycle = storedReport.progress?.state === 'blocked' && waitCycles(swarm.assignments.values()).find(c => c.includes(storedReport.name));
  const warning = cycle ? cycleWarning(cycle) : '';
  if (abortReason) {
    const abortEvt: WarpAbortedEvent = {
      protocolVersion: PROTOCOL_VERSION,
      name: storedReport.name,
      taskId: storedReport.taskId,
      reason: abortReason,
    };
    swarm.pi.events?.emit(PI_EVENTS.SWARM_ABORTED, abortEvt);
    swarm.pi.events?.emit(PI_EVENTS.WARP_ABORTED, abortEvt);
  }
  const reportEvt: WarpReportedEvent = {
    protocolVersion: PROTOCOL_VERSION,
    name: storedReport.name,
    taskId: storedReport.taskId,
    status: storedReport.status,
    progress: storedReport.progress,
    text: storedReport.text,
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(mergedUsage ? { usage: mergedUsage } : {}),
    ...(reviewVerdict ? { reviewVerdict } : {}),
  };
  swarm.pi.events?.emit(PI_EVENTS.SWARM_REPORTED, reportEvt);
  swarm.pi.events?.emit(PI_EVENTS.WARP_REPORTED, reportEvt);
  const currentPolicy = policy(swarm);
  const isNormalComplete = storedReport.status === '已回报' && (!storedReport.progress || storedReport.progress.state === 'completed');
  const stillPending = hasPendingMembers(swarm, storedReport.taskId);
  const holdForBarrier = Boolean(currentPolicy.barrier || item.barrier) && isNormalComplete && stillPending;
  if (holdForBarrier) {
    swarm.barrierQueuedCount += 1;
    persistState(swarm);
  }
  let barrierBanner = '';
  if (!holdForBarrier && !isNormalComplete) {
    if (swarm.barrierQueuedCount > 0) {
      barrierBanner = `\n\n[团队汇合提前唤醒] 成员 ${storedReport.name} 异常结束，已解除其余 ${swarm.barrierQueuedCount} 份已入队回报的等待。`;
    }
    swarm.barrierQueuedCount = 0;
    persistState(swarm);
  } else if (!holdForBarrier && swarm.barrierQueuedCount > 0 && !stillPending) {
    const totalBatch = swarm.barrierQueuedCount + 1;
    barrierBanner = `\n\n[团队汇合完成 ${totalBatch}/${totalBatch}] 全部成员已回报，请一次性核实证据、去重归并并更新文档。`;
    swarm.barrierQueuedCount = 0;
    persistState(swarm);
  }
  notify(swarm,
    `[派工回报 ${storedReport.name} ${storedReport.taskId}] ${describeReport(storedReport)}${warning ? `\n${warning}` : ''}${barrierBanner}`,
    { summary: reportView(storedReport.name, item.task, storedReport, old, warning) },
    !holdForBarrier,
  );
  if (shouldAutoClose) {
    void close(swarm, storedReport.name, swarm.mainUiCtx).catch(() => {});
  }
  if (!isNormalComplete || item.retired) cancelDependents(swarm, storedReport.taskId, item.retired ?? '前置任务未正常完成');
}

export function cancelDependents(swarm: RoomState, id: string, reason: string) {
  for (const job of swarm.deferredJobs.values()) {
    if (job.dependsOn.includes(id)) stopQueued(swarm, job, `${id}：${reason}`);
  }
}

export function stopQueued(swarm: RoomState, job: Dispatch, reason: string) {
  swarm.deferredJobs.delete(job.taskId);
  swarm.stopped.set(job.taskId, [job, reason]);
  persistState(swarm);
  refreshTracker(swarm);
  notify(swarm, `[任务图取消 ${job.name} ${job.taskId}] ${reason}`, undefined, true);
  cancelDependents(swarm, job.taskId, '前置派工已停止');
}

export async function assign(swarm: RoomState, request: Dispatch, task: string, auth: ReturnType<typeof access>, signal?: AbortSignal) {
  const { name, base, barrier, requiredBaseSha } = request;
  if (swarm.team?.name !== 'main') throw new Error('仅 main 可派工');
  if (!task.trim()) throw new Error('任务不能为空');
  let workspace = swarm.members.get(name);
  if (!workspace) throw new Error('成员未绑定');
  const { room } = swarm.team;
  if (!request.launchOptions) {
    const hs = await handshake(room, name, auth.guarded, workspace);
    if (swarm.query) {
      const bound = swarm.memberMeta.get(name)?.model;
      if (!hs.model || (bound && bound !== hs.model)) throw new Error('成员实际模型已变更，不能复用旧会话');
      await requireModel(swarm.query, hs.model);
    }
    if (hs.pid) {
      const meta = swarm.memberMeta.get(name);
      if (meta) meta.pid = hs.pid;
    }
    if (base !== undefined) {
      const status = await memberStatus(room, name);
      if (status.state !== 'idle') throw new Error('成员非空闲，无法切换基线');
      auth.check();
      workspace = await resetWorkspaceAsync(swarm.team.cwd, workspace, base);
      swarm.members.set(name, workspace);
      persistState(swarm);
    }
  }
  if (requiredBaseSha && (workspace.mode !== 'worktree' || await resolveCommit(workspace.directory, 'HEAD') !== requiredBaseSha)) throw new Error('工作树基线不匹配');
  signal?.throwIfAborted();
  const now = Date.now();
  const authorityBrief = auth.memberBriefs?.[name];
  auth.check();
  const job: Job = {
    name,
    task,
    taskId: request.taskId,
    requiredBaseSha,
    workspace,
    scope: auth.scope,
    rootId: auth.rootId,
    writeScope: auth.writeScope,
    previousTaskId: request.previousTaskId,
    inputs: request.inputs,
    acceptance: request.acceptance ?? auth.acceptance,
    dependsOn: request.dependsOn,
    ...(auth.allowedTools?.length ? { allowedTools: auth.allowedTools } : {}),
    ...(authorityBrief ? { authorityBrief } : {}),
  };
  const useBarrier = Boolean(barrier || auth.barrier);
  const item: RecordItem = {
    ...job,
    delivery: '待确认',
    startedAt: now,
    activity: { at: now, event: '发起派工' },
    ...(useBarrier ? { barrier: true } : {}),
  };
  const unresolved = [...swarm.assignments.values()].findLast(a => a.name === name && !a.report && !a.retired);
  swarm.assignments.set(job.taskId, item);
  persistState(swarm);
  refreshTracker(swarm);
  try {
    await contact(room, name, JSON.stringify(job), '/assign');
    item.delivery = 'submitted';
    if (unresolved && !unresolved.report) {
      unresolved.retired = `已由 ${job.taskId} 接替`;
      cancelDependents(swarm, unresolved.taskId, unresolved.retired);
    }
    void updateWorkerSurfaceStatus(room, name, 'busy');
    const dispatchEvt: WarpDispatchedEvent = {
      protocolVersion: PROTOCOL_VERSION,
      name,
      taskId: job.taskId,
      mode: workspace.mode,
    };
    swarm.pi.events?.emit(PI_EVENTS.SWARM_DISPATCHED, dispatchEvt);
    swarm.pi.events?.emit(PI_EVENTS.WARP_DISPATCHED, dispatchEvt);
    ensureWatchdog(swarm);
  } catch (error) {
    if (!item.report) {
      if (error instanceof Refused) { swarm.assignments.delete(job.taskId); persistState(swarm); refreshTracker(swarm); throw error; }
      item.delivery = '投递不确定';
    }
  }
  persistState(swarm);
  refreshTracker(swarm);
  const status = item.report?.status ?? item.delivery;
  const barrierHint = useBarrier ? '（已启用团队汇合屏障，等待全员回报后一次性唤醒）' : '';
  const text = `${name} ${job.taskId}: ${status}；${describe(workspace)}${barrierHint}`;
  return { content: [{ type: 'text' as const, text }], details: { name, taskId: job.taskId, rootId: auth.rootId, status, workspace } };
}

export async function dispatch(swarm: RoomState, job: Dispatch, ctx: ExtensionContext, signal?: AbortSignal) {
  const auth = access(swarm);
  checkRoot(swarm, auth, ctx, job.rootId);
  const { name, taskId, previousTaskId, base, launchOptions } = job;
  if (auth.memberBriefs && (!auth.memberBriefs[name] || previousTaskId || job.dependsOn.length || job.inputs || job.acceptance || job.requiredBaseSha)) throw new Error('超出专项授权范围');
  job.rootId = auth.rootId;
  if (previousTaskId) {
    const previous = swarm.assignments.get(previousTaskId);
    if (!previous?.report || previous.retired || previous.rootId !== job.rootId) throw new Error('原尝试未结束或不属于当前根任务');
    if (reviewable(previous) && !previous.decision) throw new Error('请先验收或否决原尝试');
  }
  if (!launchOptions) {
    const prior = [...swarm.assignments.values()].findLast(a => a.name === name);
    if (prior && prior.rootId !== job.rootId) throw new Error('不能跨根任务复用成员会话');
  }
  if (auth.local && !auth.local.development && (base !== undefined || swarm.members.get(name)?.mode === 'worktree')) throw new Error('根任务仅授权只读');
  for (const id of job.dependsOn) {
    const prior = swarm.assignments.get(id);
    if (prior && prior.rootId === job.rootId && prior.scope !== auth.scope) throw new Error('前置授权范围已失效');
  }
  const task = dependencyInput(job, swarm.assignments, swarm.deferredJobs);
  if (task === undefined) {
    swarm.deferredJobs.set(taskId, job);
    persistState(swarm);
    refreshTracker(swarm);
    return { content: [{ type: 'text' as const, text: `${name} ${taskId}: queued（等待前置验收）` }], details: { name, taskId, status: 'queued', dependsOn: job.dependsOn } };
  }
  swarm.deferredJobs.delete(taskId);
  if (job.requiredBaseSha) {
    const current = swarm.members.get(name);
    const actual = base !== undefined ? await resolveCommit(ctx.cwd, base) : current?.mode === 'worktree' ? await resolveCommit(current.directory, 'HEAD') : undefined;
    if (actual !== job.requiredBaseSha) throw new Error('工作树基线不匹配，请补齐输入');
    auth.check();
  }
  if (launchOptions) await open(swarm, name, ctx, auth, signal, base, launchOptions);
  return assign(swarm, job, task, auth, signal);
}

export function waitCycles(history: Iterable<RecordItem>): string[][] {
  const edges = new Map<string, { taskId: string; dependsOn: string }>();
  const replaced = new Set<string>();
  for (const item of history) {
    if (item.previousTaskId && item.delivery === 'submitted') replaced.add(item.previousTaskId);
    const progress = item.report?.progress;
    if (!item.retired && progress?.state === 'blocked' && progress.dependsOn) {
      edges.set(item.name, { taskId: item.taskId, dependsOn: progress.dependsOn });
    } else edges.delete(item.name);
  }
  for (const [name, edge] of edges) if (replaced.has(edge.taskId)) edges.delete(name);
  const cycles: string[][] = [];
  const visited = new Set<string>();
  for (const start of edges.keys()) {
    const path = new Map<string, number>();
    let name: string | undefined = start;
    while (name && !visited.has(name)) {
      path.set(name, path.size);
      visited.add(name);
      name = edges.get(name)?.dependsOn;
    }
    if (name && path.has(name)) cycles.push([...path.keys()].slice(path.get(name)));
  }
  return cycles;
}

function dependencyInput(job: Dispatch, history: Map<string, RecordItem>, queue: Map<string, Dispatch>) {
  const accepted: string[] = [];
  for (const id of job.dependsOn) {
    const item = history.get(id);
    const dep = item ?? queue.get(id);
    if (!dep) throw new Error(`依赖任务不存在：${id}`);
    if (!job.rootId || dep.rootId !== job.rootId) throw new Error(`依赖不属于当前根任务：${id}`);
    if (!item) continue;
    if (item.retired || item.decision?.decision === 'reject' || (item.report && !reviewable(item))) {
      throw new Error(`依赖任务 ${id} 已失败或未通过验收`);
    }
    if (!item.decision) continue;
    const { handoff, evidence } = item.decision;
    if (!handoff && !job.inputs) throw new Error(`缺少 ${id} 的交接材料，请在 inputs 补充来源与限制`);
    accepted.push(`前置 ${id}：${handoff ?? job.inputs}\n核实依据：${evidence}`);
  }
  if (accepted.length !== job.dependsOn.length) return undefined;
  return [...accepted, job.task].join('\n\n');
}
