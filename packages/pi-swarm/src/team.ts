import { contextFields, decisionParams, dependencyInput, parseDecision, reviewable, rootParams, verdict, type Dispatch } from './delegation.ts';
import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, realpathSync, unlinkSync } from 'node:fs';
import { basename, relative, resolve, sep } from 'node:path';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { Text } from '@earendil-works/pi-tui';
import {
  PI_EVENTS,
  PROTOCOL_VERSION,
  queryWarpPolicy,
  type CloseAdvisoryEvent,
  type ReviewVerdict,
  type WarpAbortedEvent,
  type WarpAssignmentState,
  type WarpCapabilities,
  type WarpDispatchedEvent,
  type WarpReportedEvent,
  type WorkerUsageMetrics,
} from '../../pi-protocol/index.ts';
import { openResearchTeam } from './research-team.ts';
import type { OpenFactoryTeam, OpenResearchTeam, QueryModels } from '../../pi-protocol/index.ts';
import { modelQuery, requireModel } from './models.ts';
import { factoryProgress, createLiveTrackerWidget, format, liveStatusBar, memberView, overview, progressLabels, registerMessages, reportView, type AssignmentView, type LiveMemberEntry } from './team-view.ts';
import { applyChanges, inspectChanges, inspectMemberCommits, previewChanges, type ApplyOptions } from './changes.ts';
import {
  attachWorker,
  closeWorkerSurface,
  getWorkerSurface,
  hasHeadlessWorker,
  launchWorker,
  resolveTargetTabId,
  resolveWorkerModelConfig,
  restoreWorkerSurface,
  stopHeadlessWorker,
  updateWorkerSurfaceStatus,
  type LaunchMode,
  type LaunchOptions,
  type ThinkingLevel,
  type WorkerSurfaceStatus,
} from './launcher.ts';
import {
  address,
  contact,
  cycleWarning,
  describeReport,
  describeWorkspace as describe,
  handshake,
  listen,
  memberPattern,
  memberStatus,
  progressPrompt,
  recent,
  Refused,
  reported,
  waitCycles,
  type Activity,
  type Job,
  type MemberStatus,
  type Outcome,
  type Progress,
  type RecordItem,
  type Report,
} from './protocol.ts';
import {
  cleanupRoomSnapshotIfEmpty,
  createRoomDir,
  findRecoverableSnapshots,
  isValidMemberEnv,
  saveRoomSnapshot,
  type MemberMeta,
} from './persistence.ts';
import { discoverWarpInstance, getActiveWarpTarget, type WarpSurfaceHandle } from './warp-ipc.ts';
import { createWorkspaceAsync, resolveCommit, removeWorkspace, resetWorkspaceAsync, verifyWorkspace, type Workspace } from './worktrees.ts';
import type { TeamControlHooks, TeamControlSnapshot, TeamMemberSnapshot } from './control-types.ts';

export { contact, listen, type MemberStatus, type Outcome, type RecordItem };

const unknownResult: Outcome = { status: '需核实', text: '无可归属的文本结果' };
const aborted: Outcome = { status: '已中止', text: '' };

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

function mergeMemberActivity(item: RecordItem, status: MemberStatus) {
  if (!item.report && item.taskId === status.taskId && status.activity && status.activity.at >= item.activity.at) {
    item.activity = status.activity;
  }
}

// SDK members have no room, socket or PID. Only verified stage completions release the next stage.
export const openFactoryTeam: OpenFactoryTeam = (task, attempt, progress) => {
  const done = new Set<string>();
  let active: string | undefined;
  let closed = false;
  return {
    start(member, stage) {
      const key = `${stage}:${member}`;
      if (closed || active || done.has(key)) throw new Error('专家尝试不再可调度');
      if (stage === 'challenge' && !(done.has('proposal:A') && done.has('proposal:B')))
        throw new Error('专家提案依赖尚未汇合');
      active = key;
      progress(factoryProgress(task, member, stage, 'running', done.size));
    },
    finish(id, member, stage, outcome) {
      if (id !== attempt || active !== `${stage}:${member}`) throw new Error('专家尝试不匹配');
      if (outcome === 'completed') done.add(active);
      else closed = true;
      active = undefined;
      progress(factoryProgress(task, member, stage, outcome, done.size));
    },
  };
};

export function registerTeam(pi: ExtensionAPI, launch = launchWorker, attach = attachWorker) {
  const assignments = new Map<string, RecordItem>();
  const members = new Map<string, Workspace>();
  const memberMeta = new Map<string, MemberMeta>();
  const opening = new Set<string>();
  let mainUiCtx: ExtensionContext | undefined;
  let trackerTimer: ReturnType<typeof setInterval> | undefined;
  let watchdogTimer: ReturnType<typeof setInterval> | undefined;
  let watchdogRunning = false;
  let active: {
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
  let team: { room: string; name: string; server: Awaited<ReturnType<typeof listen>>; cwd: string; anchorTabId?: string } | undefined;
  let mainAnchorTabId: string | undefined;
  let joining: Promise<NonNullable<typeof team>> | undefined;
  let barrierQueuedCount = 0;

  const deferredJobs = new Map<string, Dispatch>();
  const stopped = new Map<string, [Dispatch, string]>();
  let planRoot: { grant: object; scope?: string; revision?: number; id: string } | undefined;
  let localRoot: { id: string; cwd: string; scope: string; development: boolean } | undefined;

  function hasPendingMembers(excludeTaskId?: string): boolean {
    // Queued jobs cannot report before the controller reviews their prerequisites.
    if (opening.size > 0) return true;
    for (const item of assignments.values()) {
      if (item.taskId === excludeTaskId) continue;
      if (!item.report && !item.retired && item.delivery !== '投递不确定' && members.has(item.name)) return true;
    }
    return false;
  }

  function stopTrackerTimer() {
    if (trackerTimer) {
      clearInterval(trackerTimer);
      trackerTimer = undefined;
    }
  }

  function stopWatchdog() {
    if (watchdogTimer) {
      clearInterval(watchdogTimer);
      watchdogTimer = undefined;
    }
  }

  function buildLiveEntries(): LiveMemberEntry[] {
    const names = new Set([...opening, ...members.keys()]);
    const history = [...assignments.values()];
    const entries: LiveMemberEntry[] = [];
    for (const memberName of names) {
      const meta = memberMeta.get(memberName);
      const latest = history.findLast(item => item.name === memberName);
      if (opening.has(memberName)) {
        entries.push({
          name: memberName,
          phase: 'starting',
          launchMode: meta?.launchMode,
          model: meta?.model,
          startedAt: meta?.openedAt ?? Date.now(),
          activityEvent: '正在启动并握手',
        });
        continue;
      }
      if (!latest) {
        entries.push({
          name: memberName,
          phase: 'idle',
          launchMode: meta?.launchMode,
          model: meta?.model,
          startedAt: meta?.openedAt ?? Date.now(),
          finishedAt: meta?.openedAt ?? Date.now(),
        });
        continue;
      }
      const phase: LiveMemberEntry['phase'] = !latest.report
        ? 'running'
        : latest.report.status === '已中止'
          ? 'aborted'
          : latest.report.status === '失败'
            ? 'error'
            : 'done';
      entries.push({
        name: memberName,
        phase,
        launchMode: meta?.launchMode,
        model: meta?.model,
        startedAt: latest.startedAt ?? meta?.openedAt ?? latest.activity.at,
        finishedAt: latest.finishedAt ?? (latest.report ? latest.activity.at : undefined),
        activityEvent: latest.activity.event,
        task: latest.task,
      });
    }
    return entries;
  }

  function refreshTracker() {
    const ctx = mainUiCtx;
    if (!ctx?.hasUI || team?.name !== 'main') {
      stopTrackerTimer();
      return;
    }
    const entries = buildLiveEntries();
    if (!entries.length) {
      stopTrackerTimer();
      ctx.ui.setWidget?.('warp-team', undefined);
      ctx.ui.setStatus('warp-team', 'team: main');
      return;
    }
    const now = Date.now();
    ctx.ui.setWidget?.('warp-team', (_tui, theme) => createLiveTrackerWidget(entries, now, theme));
    ctx.ui.setStatus('warp-team', liveStatusBar(entries, now));
    const hasRunning = entries.some(e => e.phase === 'starting' || e.phase === 'running');
    if (hasRunning && !trackerTimer) {
      trackerTimer = setInterval(() => refreshTracker(), 1000);
      trackerTimer.unref?.();
    } else if (!hasRunning) {
      stopTrackerTimer();
    }
  }

  async function captureAnchorTabId(options?: { force?: boolean }): Promise<string | undefined> {
    const envTab = resolveTargetTabId();
    if (envTab) return envTab;
    if (!options?.force && mainAnchorTabId) return mainAnchorTabId;
    if (launch !== launchWorker) return undefined;
    try {
      const found = await discoverWarpInstance({ timeoutMs: 1000 });
      if (!found) return mainAnchorTabId;
      const activeTarget = await getActiveWarpTarget(found.dir, found.instance, 1000);
      if (activeTarget?.tabId) {
        mainAnchorTabId = activeTarget.tabId;
        if (team?.name === 'main' && team.anchorTabId !== mainAnchorTabId) {
          team.anchorTabId = mainAnchorTabId;
          persistState();
        }
      }
      return mainAnchorTabId;
    } catch {
      return mainAnchorTabId;
    }
  }

  const managed = process.env.PI_WARP_MANAGED === '1';
  let managedTeam = managed;

  function persistState() {
    if (team?.name !== 'main') return;
    const surfaces: [string, WarpSurfaceHandle][] = [];
    for (const memberName of members.keys()) {
      const surface = getWorkerSurface(team.room, memberName);
      if (surface) surfaces.push([memberName, surface]);
    }
    saveRoomSnapshot(team.room, {
      version: 3,
      queue: [...deferredJobs.values()],
      stopped: [...stopped.values()],
      cwd: team.cwd,
      updatedAt: Date.now(),
      ...(team.anchorTabId ? { anchorTabId: team.anchorTabId } : {}),
      members: [...members.entries()],
      assignments: [...assignments.values()],
      memberMeta: [...memberMeta.entries()],
      ...(surfaces.length ? { surfaces } : {}),
      ...(barrierQueuedCount > 0 ? { barrierQueuedCount } : {}),
    });
  }

  function pushActivity(event: string) {
    if (!active) return;
    const activity: Activity = { at: Date.now(), event };
    active.activity = activity;
    if (team && team.name !== 'main') {
      contact(team.room, 'main', JSON.stringify({ name: team.name, taskId: active.id, activity }), '/activity').catch(() => {});
    }
  }

  function policy() {
    return queryWarpPolicy(pi.events);
  }

  function access(manual = false) {
    const initial = policy();
    const local = !initial.ready && !managedTeam ? localRoot : undefined;
    let rootId = local?.id;
    if (initial.grant && !initial.memberBriefs) {
      if (planRoot?.grant !== initial.grant || planRoot.revision !== initial.revision) {
        planRoot = { grant: initial.grant, scope: initial.scope, revision: initial.revision, id: randomUUID() };
      }
      rootId = planRoot.id;
    }
    managedTeam ||= initial.ready;
    const guarded = managedTeam;
    const task = managed ? active : undefined;
    function check() {
      if (local && (local !== localRoot || policy().ready)) throw new Error('根任务授权已失效');
      if (!guarded || (manual && !initial.grant)) return;
      const now = policy();
      const valid = managed ? task && active === task && task.phase === 'collecting' && task.mode :
        initial.grant && initial.grant === now.grant && initial.revision === now.revision && initial.scope?.trim() && initial.scope === now.scope;
      if (!now.taskPolicy || !valid) throw new Error('协作授权已失效，未发送正文');
    }
    check();
    const allowedTools = initial.grant && Array.isArray(initial.allowedTools)
      ? initial.allowedTools.filter((t): t is string => typeof t === 'string' && Boolean(t.trim()))
      : undefined;
    const memberBriefs = initial.grant && initial.memberBriefs && typeof initial.memberBriefs === 'object'
      ? { ...initial.memberBriefs }
      : undefined;
    return {
      guarded,
      check,
      rootId,
      local,
      writeScope: initial.writeScope,
      checkIntegration: initial.checkIntegration,
      acceptance: initial.acceptance,
      scope: initial.grant ? [initial.goal, initial.scope].filter(Boolean).join('\n') : local?.scope,
      ...(allowedTools?.length ? { allowedTools } : {}),
      ...(memberBriefs ? { memberBriefs } : {}),
      ...(initial.grant && initial.barrier ? { barrier: true } : {}),
    };
  }

  async function retireRoot(id: string) {
    for (const job of deferredJobs.values()) {
      if (job.rootId === id) stopQueued(job, '根任务授权已结束');
    }
    const running = new Set<string>();
    for (const item of assignments.values()) {
      if (item.rootId !== id || item.decision || item.retired) continue;
      item.retired = '根任务授权已结束';
      if (!item.report && members.has(item.name)) running.add(item.name);
    }
    persistState();
    await Promise.all([...running].map(abortMember));
  }

  pi.on('before_agent_start', async () => {
    if (team?.name !== 'main') return;
    const current = policy();
    if (localRoot && current.ready) {
      const id = localRoot.id;
      localRoot = undefined;
      await retireRoot(id);
    }
    if (planRoot && (current.grant !== planRoot.grant || current.revision !== planRoot.revision || current.scope !== planRoot.scope)) {
      const id = planRoot.id;
      planRoot = undefined;
      await retireRoot(id);
    }
  });

  pi.registerTool({
    name: 'agent_root', label: '协作根任务', executionMode: 'sequential',
    description: '非规划任务首次委派前用 start，必填 goal（用户目标）、acceptance（验收点）、estimate（预计人数和模型），补充 constraints；开发须声明 development。后续派工传返回的 rootId。结束或取消用 end 和 rootId。已有计划走原协作授权。',
    parameters: rootParams,
    async execute(_id, request, signal, _update, ctx) {
      if (managed || (team && team.name !== 'main') || policy().ready) throw new Error('仅非规划主控可管理独立根任务');
      if (request.action === 'end') {
        if (!localRoot || localRoot.id !== request.rootId) throw new Error('根任务授权已失效');
        localRoot = undefined;
        await retireRoot(request.rootId);
        return { content: [{ type: 'text', text: '已结束根任务授权' }], details: { rootId: request.rootId } };
      }
      if (localRoot) throw new Error('请先结束当前根任务');
      if (!request.goal || !request.acceptance || !request.estimate) throw new Error('首次授权须提供 goal、acceptance 和 estimate');
      const scope = [request.goal, request.constraints, `验收：${request.acceptance}`].filter(Boolean).join('\n');
      const mode = request.development ? '允许独立工作树开发、Shell 和预览后集成' : '仅共享只读';
      if (!ctx.hasUI || !await ctx.ui.confirm('允许本任务内成员协作？', `${scope}\n${ctx.cwd} · ${mode}\n${request.estimate}；成员会产生额外模型费用。`)) throw new Error('协作未批准，不自动重试');
      signal?.throwIfAborted();
      if (policy().ready || localRoot) throw new Error('授权环境已变更');
      const id = randomUUID();
      managedTeam = false;
      localRoot = { id, cwd: realpathSync(ctx.cwd), scope, development: request.development === true };
      return { content: [{ type: 'text', text: `根任务已授权 rootId=${id}` }], details: { rootId: id } };
    },
  });

  pi.on('tool_call', event => {
    if (!team || team.name === 'main') return;
    const tool = event.toolName;
    if (['agent_spawn', 'agent_assign', 'agent_root', 'agent_accept', 'agent_apply'].includes(tool)) return { block: true, reason: '成员不可二次派工、验收或集成' };
    if (tool === 'bash' && active?.writeScope?.allowBash === false) return { block: true, reason: '当前任务未授权 Shell' };
    if ((tool === 'write' || tool === 'edit') && active?.mode === 'worktree' && typeof event.input.path === 'string') {
      const path = relative(team.cwd, resolve(team.cwd, event.input.path));
      if (path === '..' || path.startsWith(`..${sep}`)) return { block: true, reason: '写入路径不在成员工作树内' };
    }
    if (managed) return; // pi-plan enforces the managed assignment policy.
    if (['read', 'ls', 'grep', 'find'].includes(tool)) return;
    if (active?.phase === 'collecting' && !event.parentToolCallId) {
      if (['agent_send', 'agent_report'].includes(tool)) return;
      if (active.mode === 'worktree' && ['edit', 'write', 'bash'].includes(tool)) return;
    }
    return { block: true, reason: '成员仅允许当前派工范围内的工具' };
  });

  let query: QueryModels | undefined;
  if (!managed && !process.env.PI_WARP_MEMBER) {
    pi.events?.on(PI_EVENTS.RESEARCH_TEAM, data => {
      (data as { openResearch?: OpenResearchTeam }).openResearch = openResearchTeam;
    });
    pi.events?.on(PI_EVENTS.MODEL_QUERY, data => {
      (data as { query?: QueryModels }).query = query;
    });
    pi.registerTool({
      name: 'agent_models', label: '派工模型',
      description: '派工前查询本会话可用模型、能力档及额度窗口。共享池不可累加，未知不代表可用。只读，不发模型请求。',
      parameters: Type.Object({
        minTier: Type.Optional(Type.Union([Type.Literal('low'), Type.Literal('medium'), Type.Literal('high')])),
        minContext: Type.Optional(Type.Integer({ minimum: 0 })),
        minRemainingPct: Type.Optional(Type.Number({ minimum: 0, maximum: 100 })),
      }),
      async execute(_id, need, _signal, _update, ctx) {
        const details = await modelQuery(ctx, pi.events)(need);
        return { content: [{ type: 'text', text: JSON.stringify(details) }], details };
      },
    });
  }
  if (!managed) pi.events?.on(PI_EVENTS.FACTORY_TEAM, data => {
    (data as { open?: OpenFactoryTeam }).open = openFactoryTeam;
  });
  pi.events?.on(PI_EVENTS.WARP_CAPABILITIES, (data) => {
    const caps = data as WarpCapabilities;
    caps.protocolVersion = PROTOCOL_VERSION;
    caps.available = true;
    caps.launchModes = ['tab', 'split', 'headless'];
    caps.supportsAutoFallback = true;
    caps.supportsWatchdog = true;
  });

  pi.events?.on(PI_EVENTS.CLOSE_ADVISORY, (data) => {
    if (team?.name !== 'main') return;
    const payload = data as Partial<CloseAdvisoryEvent> | undefined;
    const names = Array.isArray(payload?.names)
      ? payload.names.filter((n): n is string => typeof n === 'string')
      : [];
    for (const memberName of names) {
      const ws = members.get(memberName);
      if (ws?.mode === 'shared' && !opening.has(memberName)) {
        void close(memberName, mainUiCtx).catch(() => {});
      }
    }
  });

  if (managed) pi.events.on(PI_EVENTS.WARP_ASSIGNMENT, data => {
    if (active?.phase === 'collecting') {
      const target = data as WarpAssignmentState;
      target.protocolVersion = PROTOCOL_VERSION;
      target.mode = active.mode;
      if (active.writeScope) target.writeScope = active.writeScope;
      if (active.allowedTools?.length) target.allowedTools = [...active.allowedTools];
    }
  });

  registerMessages(pi);

  function notify(
    content: string,
    details?: { taskId: string; assignment: AssignmentView } | { summary: ReturnType<typeof reportView> },
    triggerTurn = true,
  ) {
    pi.sendMessage({
      customType: details && 'taskId' in details ? 'warp-assignment' : 'warp-team',
      content,
      display: true,
      details,
    }, { triggerTurn, deliverAs: 'followUp' });
  }

  function handleIncomingReport(report: Report, abortReason?: WarpAbortedEvent['reason']) {
    if (!team || team.name !== 'main') throw new Error('回报与派工不匹配');
    const item = assignments.get(report.taskId);
    if (!item || item.name !== report.name) throw new Error('回报与派工不匹配');
    if (item.report) return;
    const latest = [...assignments.values()].findLast(a => a.name === item.name);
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
    persistState();
    refreshTracker();
    if (!hasPendingMembers()) stopWatchdog();
    const surfaceStatus: WorkerSurfaceStatus = storedReport.status === '已中止'
      ? 'aborted'
      : storedReport.status === '失败'
        ? 'error'
        : storedReport.progress?.state === 'completed'
          ? 'done'
          : storedReport.progress?.state === 'blocked' || storedReport.progress?.state === 'needs_help'
            ? 'blocked'
            : 'idle';
    const shouldAutoClose = !old && Boolean(memberMeta.get(storedReport.name)?.autoClose);
    if (!shouldAutoClose) void updateWorkerSurfaceStatus(team.room, storedReport.name, surfaceStatus);
    const cycle = storedReport.progress?.state === 'blocked' && waitCycles(assignments.values()).find(c => c.includes(storedReport.name));
    const warning = cycle ? cycleWarning(cycle) : '';
    if (abortReason) {
      const abortEvt: WarpAbortedEvent = {
        protocolVersion: PROTOCOL_VERSION,
        name: storedReport.name,
        taskId: storedReport.taskId,
        reason: abortReason,
      };
      pi.events?.emit(PI_EVENTS.WARP_ABORTED, abortEvt);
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
    pi.events?.emit(PI_EVENTS.WARP_REPORTED, reportEvt);
    const currentPolicy = policy();
    const isNormalComplete = storedReport.status === '已回报' && (!storedReport.progress || storedReport.progress.state === 'completed');
    const stillPending = hasPendingMembers(storedReport.taskId);
    const holdForBarrier = Boolean(currentPolicy.barrier || item.barrier) && isNormalComplete && stillPending;
    if (holdForBarrier) {
      barrierQueuedCount += 1;
      persistState();
    }
    let barrierBanner = '';
    if (!holdForBarrier && !isNormalComplete) {
      if (barrierQueuedCount > 0) {
        barrierBanner = `\n\n[团队汇合提前唤醒] 成员 ${storedReport.name} 异常结束，已解除其余 ${barrierQueuedCount} 份已入队回报的等待。`;
      }
      barrierQueuedCount = 0;
      persistState();
    } else if (!holdForBarrier && barrierQueuedCount > 0 && !stillPending) {
      const totalBatch = barrierQueuedCount + 1;
      barrierBanner = `\n\n[团队汇合完成 ${totalBatch}/${totalBatch}] 全部成员已回报，请一次性核实证据、去重归并并更新文档。`;
      barrierQueuedCount = 0;
      persistState();
    }
    notify(
      `[派工回报 ${storedReport.name} ${storedReport.taskId}] ${describeReport(storedReport)}${warning ? `\n${warning}` : ''}${barrierBanner}`,
      { summary: reportView(storedReport.name, item.task, storedReport, old, warning) },
      !holdForBarrier,
    );
    if (shouldAutoClose) {
      void close(storedReport.name, mainUiCtx).catch(() => {});
    }
    if (!isNormalComplete || item.retired) cancelDependents(storedReport.taskId, item.retired ?? '前置任务未正常完成');
  }

  function cancelDependents(id: string, reason: string) {
    for (const job of deferredJobs.values()) {
      if (job.dependsOn.includes(id)) stopQueued(job, `${id}：${reason}`);
    }
  }

  function stopQueued(job: Dispatch, reason: string) {
    deferredJobs.delete(job.taskId);
    stopped.set(job.taskId, [job, reason]);
    persistState();
    notify(`[任务图取消 ${job.name} ${job.taskId}] ${reason}`, undefined, true);
    cancelDependents(job.taskId, '前置派工已停止');
  }

  async function runWatchdogSweep() {
    if (watchdogRunning || team?.name !== 'main') return;
    const room = team.room;
    const pending = [...assignments.values()].filter(
      item => !item.report && !item.retired && item.delivery === 'submitted' && members.has(item.name) && !opening.has(item.name),
    );
    if (!pending.length) {
      if (!hasPendingMembers()) stopWatchdog();
      return;
    }
    watchdogRunning = true;
    try {
      const timeoutMs = resolveTaskTimeoutMs();
      const now = Date.now();
      for (const item of pending) {
        if (item.report || team?.name !== 'main') continue;
        const meta = memberMeta.get(item.name);
        const headlessDead = meta?.launchMode === 'headless' && !hasHeadlessWorker(room, item.name);
        const pidDead = typeof meta?.pid === 'number' && !isPidAlive(meta.pid);
        const status = await memberStatus(room, item.name);
        if (item.report || team?.name !== 'main') continue;
        if (status.state === 'offline' || (headlessDead && status.state !== 'busy') || pidDead) {
          handleIncomingReport({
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
          handleIncomingReport({
            name: item.name,
            taskId: item.taskId,
            status: '失败',
            text: `成员 ${item.name} 超过 ${Math.floor((now - item.activity.at) / 1000)}s 无进展（Watchdog 超时回收），最后活动：${item.activity.event}`,
          }, 'timeout');
        }
      }
    } finally {
      watchdogRunning = false;
    }
  }

  function ensureWatchdog() {
    if (team?.name !== 'main' || watchdogTimer) return;
    if (!hasPendingMembers()) return;
    watchdogTimer = setInterval(runWatchdogSweep, resolveWatchdogIntervalMs());
    watchdogTimer.unref?.();
  }

  async function joinTeam(room: string, name: string, ctx: ExtensionContext, anchorTabId?: string) {
    const idle = () => !active && ctx.isIdle();
    const server = await listen(room, name, idle, text => notify(text), {
      current: () => ({ taskId: active?.id, activity: active?.activity }),
      info: () => {
        const state = policy();
        return { directory: realpathSync(ctx.cwd), guarded: state.ready, taskPolicy: state.taskPolicy, pid: process.pid,
          model: ctx.model && `${ctx.model.provider}/${ctx.model.id}` };
      },
      async assign(job) {
        if (name === 'main' || job.name !== name || !job.taskId || !job.task.trim()) throw new Error('派工目标或任务无效');
        if (!idle()) throw new Error('成员忙，未受理');
        await verifyWorkspace(ctx.cwd, job.workspace);
        if (!idle()) throw new Error('成员忙，未受理');
        const mode = job.scope?.trim() ? job.workspace.mode : undefined;
        const allowedTools = Array.isArray(job.allowedTools)
          ? job.allowedTools.filter((t): t is string => typeof t === 'string' && Boolean(t.trim()))
          : undefined;
        active = { id: job.taskId, mode, writeScope: job.writeScope, ...(allowedTools?.length ? { allowedTools } : {}), phase: 'waiting' };
        const extraTools = mode && allowedTools?.length ? `；额外允许只读工具：${allowedTools.join('、')}` : '';
        const scope = mode ? `主控授权范围：${job.scope}\n${mode === 'worktree' ? '仅在本工作树内开发和验证' : `仅只读分析和沟通，不使用 Shell${extraTools}`}。超出范围、外发或额外费用先报主控。\n` : '';
        try {
          const header = `[主控派工 ${job.taskId}] 你是 ${name}，`;
          const limits = `${header}${describe(job.workspace)}。${scope}仅处理指定范围，不自动提交、合并或删除工作树。最终答复自动回传，无需重复发送。`;
          const prefix = `${limits}${progressPrompt}\n`;
          const body = job.authorityBrief?.trim()
            ? `${job.authorityBrief.trim()}\n\n## 主控补充指令\n${job.task}`
            : job.task;
          const context = [job.previousTaskId && `续派自 ${job.previousTaskId}`, job.inputs && `输入：${job.inputs}`, job.acceptance && `交付与验收：${job.acceptance}`].filter(Boolean);
          notify(prefix + [...context, body].join('\n'), { taskId: job.taskId, assignment: {
            name, mode: job.workspace.mode, scopeStart: header.length, rulesStart: limits.length, taskStart: prefix.length,
          } });
        } catch (error) { active = undefined; throw error; }
      },
      report(report) {
        handleIncomingReport(report);
      },
      activity(update) {
        if (name !== 'main') return;
        const item = assignments.get(update.taskId);
        if (!item || item.name !== update.name || item.report) return;
        if (update.activity && typeof update.activity.at === 'number' && update.activity.at >= item.activity.at && typeof update.activity.event === 'string') {
          item.activity = update.activity;
          refreshTracker();
        }
      },
      abort() {
        if (name === 'main') throw new Error('不能中止主控');
        if (!active && ctx.isIdle()) return { aborted: false };
        const taskId = active?.id;
        if (active) active.activity = { at: Date.now(), event: '主控已请求中止' };
        ctx.abort?.();
        return { aborted: true, taskId };
      },
      shutdown() {
        if (name === 'main') throw new Error('不能关闭主控');
        active = undefined;
        if (team?.server === server) {
          team = undefined;
          ctx.ui.setStatus('warp-team', undefined);
          server.close();
        }
        ctx.shutdown?.();
      },
    });
    const joined = { room, name, server, cwd: realpathSync(ctx.cwd), ...(anchorTabId ? { anchorTabId } : {}) };
    team = joined;
    if (name === 'main') mainUiCtx = ctx;
    ctx.ui.setStatus('warp-team', `team: ${name}`);
    return joined;
  }

  async function ensureMainTeam(ctx: ExtensionContext) {
    if (team) return team;
    if (!joining) {
      joining = (async () => {
        const anchorTabId = await captureAnchorTabId();
        return await joinTeam(createRoomDir(), 'main', ctx, anchorTabId);
      })().finally(() => { joining = undefined; });
    }
    return joining;
  }

  pi.on('session_start', async (event, ctx) => {
    const member = process.env.PI_WARP_MEMBER;
    if (!member) {
      query = modelQuery(ctx, pi.events);
      void captureAnchorTabId();
      return;
    }
    if (event.reason !== 'startup') return;
    delete process.env.PI_WARP_MEMBER;
    delete process.env.PI_WARP_MANAGED;
    if (!isValidMemberEnv(member)) throw new Error('无效的团队地址');
    const split = member.lastIndexOf('/');
    await joinTeam(member.slice(0, split), member.slice(split + 1), ctx);
  });

  pi.on('input', (event) => {
    if (event.source !== 'interactive') return;
    if (process.env.PI_WARP_MEMBER || (team && team.name !== 'main')) return;
    void captureAnchorTabId({ force: true });
  });

  pi.on('message_start', ({ message }) => {
    if (!active) return;
    if (message.role === 'custom' && message.customType === 'warp-assignment' &&
        (message.details as { taskId?: string })?.taskId === active.id) {
      if (active.phase === 'waiting') {
        active.phase = 'collecting';
        pushActivity('任务开始');
      }
    } else if (active.phase === 'collecting' && (message.role === 'user' ||
        (message.role === 'custom' && message.customType === 'warp-team'))) active.phase = 'frozen';
  });

  pi.on('tool_execution_start', ({ toolName }) => {
    if (active?.phase === 'collecting') pushActivity(`工具开始 ${toolName}`);
  });

  pi.on('tool_result', ({ toolName }) => {
    if (active?.phase === 'collecting') {
      active.usage = { ...(active.usage ?? {}), toolCalls: (active.usage?.toolCalls ?? 0) + 1 };
      pushActivity(`工具返回 ${toolName}`);
    }
  });

  pi.on('turn_end', ({ message, toolResults }) => {
    if (active?.phase !== 'collecting' || message.role !== 'assistant') return;
    const msgUsage = (message as { usage?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; totalTokens?: number; cost?: { total?: number } } }).usage;
    const prev = active.usage ?? {};
    const inputTokens = (prev.inputTokens ?? 0) + (typeof msgUsage?.input === 'number' ? msgUsage.input : 0);
    const outputTokens = (prev.outputTokens ?? 0) + (typeof msgUsage?.output === 'number' ? msgUsage.output : 0);
    const cacheReadTokens = (prev.cacheReadTokens ?? 0) + (typeof msgUsage?.cacheRead === 'number' ? msgUsage.cacheRead : 0);
    const cacheWriteTokens = (prev.cacheWriteTokens ?? 0) + (typeof msgUsage?.cacheWrite === 'number' ? msgUsage.cacheWrite : 0);
    const totalTokens = (prev.totalTokens ?? 0) + (typeof msgUsage?.totalTokens === 'number'
      ? msgUsage.totalTokens
      : (typeof msgUsage?.input === 'number' ? msgUsage.input : 0) + (typeof msgUsage?.output === 'number' ? msgUsage.output : 0));
    const cost = (prev.cost ?? 0) + (typeof msgUsage?.cost?.total === 'number' ? msgUsage.cost.total : 0);
    active.usage = {
      ...prev,
      turns: (prev.turns ?? 0) + 1,
      ...(inputTokens > 0 ? { inputTokens } : {}),
      ...(outputTokens > 0 ? { outputTokens } : {}),
      ...(cacheReadTokens > 0 ? { cacheReadTokens } : {}),
      ...(cacheWriteTokens > 0 ? { cacheWriteTokens } : {}),
      ...(totalTokens > 0 ? { totalTokens } : {}),
      ...(cost > 0 ? { cost } : {}),
    };
    const text = message.content.filter(c => c.type === 'text').map(c => c.text).join('\n').trim();
    if (message.stopReason === 'error') {
      active.result = { status: '失败', text: '模型调用失败，请查看成员 Tab' };
    } else if (message.stopReason === 'aborted') {
      active.result = aborted;
    } else if (toolResults.length || message.stopReason === 'toolUse' || !text) {
      if (!active.structured) active.result = unknownResult;
    } else if (active.structured) {
      const parsed = reported(text);
      active.result = {
        status: '已回报',
        text: parsed.text || active.structured.text,
        progress: parsed.progress ?? active.structured.progress,
      };
    } else {
      active.result = reported(text);
    }
  });

  pi.on('agent_settled', async (event, ctx) => {
    if (!team || !active) return;
    const result = event.aborted && active.phase !== 'frozen' ? aborted : active.result ?? unknownResult;
    const usage = active.usage;
    const reviewVerdict = active.reviewVerdict;
    const report = {
      name: team.name,
      taskId: active.id,
      ...result,
      ...(usage ? { usage } : {}),
      ...(reviewVerdict ? { reviewVerdict } : {}),
    };
    active = undefined;
    try { await contact(team.room, 'main', JSON.stringify(report), '/report'); }
    catch (error) { ctx.ui.notify(`任务 ${report.taskId} 回报失败：${error}`, 'error'); }
  });

  pi.on('session_shutdown', async () => {
    query = undefined;
    stopTrackerTimer();
    stopWatchdog();
    if (mainUiCtx?.hasUI) {
      mainUiCtx.ui.setWidget?.('warp-team', undefined);
      mainUiCtx.ui.setStatus('warp-team', undefined);
    }
    mainUiCtx = undefined;
    active = undefined;
    joining = undefined;
    managedTeam = managed;
    planRoot = undefined;
    barrierQueuedCount = 0;
    const preserve = deferredJobs.size > 0 || stopped.size > 0 || [...assignments.values()].some(a =>
      a.rootId && !a.retired && !a.decision && (!a.report || reviewable(a)));
    localRoot = undefined;
    deferredJobs.clear();
    stopped.clear();
    assignments.clear();
    members.clear();
    memberMeta.clear();
    opening.clear();
    if (!team) return;
    const { room, name, server } = team;
    team = undefined;
    if (name === 'main' && !preserve) cleanupRoomSnapshotIfEmpty(room);
    await new Promise<void>(resolve => server.close(() => resolve()));
  });

  async function send(to: string, message: string, auth = access()) {
    if (!team) throw new Error('请先使用 /warp-team open <成员名>');
    if (to === team.name || !message.trim()) throw new Error('请指定其他成员及非空消息');
    if (team.name === 'main' && !auth.memberBriefs) {
      const prior = [...assignments.values()].findLast(a => a.name === to);
      if (prior && (!auth.rootId || prior.rootId !== auth.rootId)) throw new Error('根任务授权已失效');
    }
    if (auth.guarded) await handshake(team.room, to, true, members.get(to));
    auth.check();
    return contact(team.room, to, `[团队消息 ${team.name} → ${to}] ${message}`);
  }

  async function open(
    name: string,
    ctx: ExtensionContext,
    auth: ReturnType<typeof access>,
    signal?: AbortSignal,
    base?: string,
    launchOptions?: Pick<LaunchOptions, 'mode' | 'model' | 'provider' | 'thinking' | 'tabId' | 'strictMode'> & { autoClose?: boolean },
  ) {
    if (name === 'main') throw new Error('main 是主控保留名');
    const config = resolveWorkerModelConfig(launchOptions);
    if (query && config.model) {
      const bound = await requireModel(query, config.model, config.provider);
      launchOptions = { ...launchOptions, model: bound.model, provider: bound.provider };
    }
    if (launchOptions) {
      if (launchOptions.tabId !== undefined) resolveTargetTabId(launchOptions.tabId);
    }
    mainUiCtx = ctx;
    const current = await ensureMainTeam(ctx);
    if (current.name !== 'main') throw new Error('仅 main 可创建成员 Tab');
    const { room } = current;
    if (opening.has(name) || members.has(name) || existsSync(address(room, name))) throw new Error(`${name} 已存在，请续派`);
    opening.add(name);
    const modelLabel = launchOptions?.model
      ? (launchOptions.provider ? `${launchOptions.provider}/${launchOptions.model}` : launchOptions.model)
      : undefined;
    memberMeta.set(name, {
      launchMode: launchOptions?.mode ?? 'tab',
      model: modelLabel,
      openedAt: Date.now(),
      autoClose: launchOptions?.autoClose,
    });
    refreshTracker();
    try {
      auth.check();
      const workspace = await createWorkspaceAsync(ctx.cwd, basename(room), name, base);
      members.set(name, workspace);
      persistState();
      try {
        auth.check();
        const effectiveTabId = launchOptions?.tabId ?? (launchOptions?.mode === 'split' ? current.anchorTabId : undefined);
        const mergedOptions = launchOptions || effectiveTabId
          ? { ...launchOptions, ...(effectiveTabId ? { tabId: effectiveTabId } : {}) }
          : undefined;
        const hasLaunchOpts = mergedOptions && Object.values(mergedOptions).some(v => v !== undefined);
        await launch(room, name, workspace, auth.guarded, signal, hasLaunchOpts ? mergedOptions : undefined);
        if (launchOptions?.mode === 'split' && hasHeadlessWorker(room, name)) {
          const meta = memberMeta.get(name);
          if (meta) meta.launchMode = 'headless';
        }
        signal?.throwIfAborted();
        auth.check();
        const hs = await handshake(room, name, auth.guarded, workspace);
        if (query) {
          if (!hs.model || (modelLabel && hs.model !== modelLabel)) throw new Error('成员实际模型与派工不符，未发送正文');
          await requireModel(query, hs.model);
          memberMeta.get(name)!.model = hs.model;
        }
        if (hs.pid) {
          const meta = memberMeta.get(name);
          if (meta) meta.pid = hs.pid;
          persistState();
        }
        auth.check();
      } catch (error) {
        if (workspace.mode === 'shared' && !existsSync(address(room, name))) {
          members.delete(name);
          memberMeta.delete(name);
          persistState();
        }
        throw new Error(`启动 Tab 或握手失败：${String(error).trim()}；${describe(workspace)}`);
      }
    } finally {
      opening.delete(name);
      refreshTracker();
    }
  }

  async function close(name: string, ctx?: ExtensionContext, options?: { removeWorktree?: boolean; force?: boolean }) {
    if (name === 'main') throw new Error('不能关闭主控 main');
    if (team?.name !== 'main') throw new Error('仅 main 可关闭成员');
    if (opening.has(name)) throw new Error(`${name} 正在启动，暂不可关闭`);
    const workspace = members.get(name);
    const socket = address(team.room, name);
    if (!workspace && !existsSync(socket)) throw new Error(`未找到成员：${name}`);
    const disconnected = await contact(team.room, name, '', '/shutdown').then(() => true, () => false);
    const stoppedProcess = stopHeadlessWorker(team.room, name);
    const closedSurface = await closeWorkerSurface(team.room, name);
    if (existsSync(socket)) {
      try { unlinkSync(socket); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
    let removedWorktree = false;
    let removedBranch = false;
    if (options?.removeWorktree && workspace?.mode === 'worktree') {
      ({ removedWorktree, removedBranch } = await removeWorkspace(ctx?.cwd ?? team.cwd, workspace, { force: options.force }));
    }
    const pendingItem = [...assignments.values()].findLast(job => job.name === name && !job.report);
    members.delete(name);
    memberMeta.delete(name);
    persistState();
    refreshTracker();
    if (!hasPendingMembers()) stopWatchdog();
    if (pendingItem) {
      pendingItem.retired = '成员已关闭';
      persistState();
      cancelDependents(pendingItem.taskId, pendingItem.retired);
      const abortEvt: WarpAbortedEvent = {
        protocolVersion: PROTOCOL_VERSION,
        name,
        taskId: pendingItem.taskId,
        reason: 'closed',
      };
      pi.events?.emit(PI_EVENTS.WARP_ABORTED, abortEvt);
      if (barrierQueuedCount > 0 && !hasPendingMembers()) {
        const flushed = barrierQueuedCount;
        barrierQueuedCount = 0;
        persistState();
        notify(`[团队汇合完成] 成员 ${name} 已关闭，其余 ${flushed} 份已入队回报现可一次性核实与归并。`, undefined, true);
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

  async function attachMember(name: string, tabId?: string) {
    if (name === 'main') throw new Error('不能附着主控 main');
    if (team?.name !== 'main') throw new Error('仅 main 可附着成员终端');
    const workspace = members.get(name);
    if (!workspace) throw new Error(`未找到成员：${name}`);
    const resolvedTabId = tabId !== undefined ? resolveTargetTabId(tabId) : team.anchorTabId;
    const info = resolvedTabId
      ? await attach(team.room, name, workspace, { tabId: resolvedTabId })
      : await attach(team.room, name, workspace);
    const text = `已在 Warp 打开成员 ${name} 终端（${info.directory}${info.logPath ? `，日志：${info.logPath}` : ''}）`;
    return { text, details: { name, ...info } };
  }

  async function abortMember(name: string) {
    if (name === 'main') throw new Error('不能中止主控 main');
    if (team?.name !== 'main') throw new Error('仅 main 可中止成员任务');
    const socket = address(team.room, name);
    if (!members.has(name) && !existsSync(socket)) throw new Error(`未找到成员：${name}`);
    const raw = await contact(team.room, name, '', '/abort');
    const result = JSON.parse(raw) as { aborted: boolean; taskId?: string };
    if (result.aborted) {
      const item = (result.taskId ? assignments.get(result.taskId) : undefined)
        ?? [...assignments.values()].findLast(job => job.name === name && !job.report);
      if (item && !item.report) item.activity = { at: Date.now(), event: '主控已请求中止' };
      void updateWorkerSurfaceStatus(team.room, name, 'aborted');
      const abortEvt: WarpAbortedEvent = {
        protocolVersion: PROTOCOL_VERSION,
        name,
        taskId: item?.taskId ?? result.taskId,
        reason: 'manual',
      };
      pi.events?.emit(PI_EVENTS.WARP_ABORTED, abortEvt);
    }
    const text = result.aborted
      ? `已向成员 ${name} 发送中止请求${result.taskId ? `（任务 ${result.taskId}）` : ''}`
      : `成员 ${name} 当前空闲，无需中止`;
    return { text, details: { name, ...result } };
  }

  async function recover(ctx: ExtensionContext, targetRoom?: string) {
    if (team) throw new Error(`当前已在团队 ${team.room}（${team.name}），无需重连`);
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
    const anchorTabId = chosen.snapshot.anchorTabId ?? await captureAnchorTabId();
    await joinTeam(chosen.room, 'main', ctx, anchorTabId);
    for (const [memberName, workspace] of chosen.snapshot.members) members.set(memberName, workspace);
    for (const item of chosen.snapshot.assignments) assignments.set(item.taskId, item);
    for (const entry of chosen.snapshot.stopped ?? []) stopped.set(entry[0].taskId, entry);
    for (const job of chosen.snapshot.queue ?? []) stopped.set(job.taskId, [job, '重启后未恢复授权，请核实现场再重新派工']);
    if (chosen.snapshot.memberMeta) {
      for (const [memberName, meta] of chosen.snapshot.memberMeta) memberMeta.set(memberName, meta);
    }
    if (chosen.snapshot.surfaces) {
      for (const [memberName, surface] of chosen.snapshot.surfaces) restoreWorkerSurface(chosen.room, memberName, surface);
    }
    barrierQueuedCount = chosen.snapshot.barrierQueuedCount ?? 0;
    persistState();
    refreshTracker();
    ensureWatchdog();
    const text = `已重连团队 ${chosen.room}：恢复 ${members.size} 名成员、${assignments.size} 条派工记录`;
    return { text, details: { room: chosen.room, members: [...members.keys()], assignments: assignments.size } };
  }

  async function assign(request: Dispatch, task: string, auth: ReturnType<typeof access>, signal?: AbortSignal) {
    const { name, base, barrier, requiredBaseSha } = request;
    if (team?.name !== 'main') throw new Error('仅 main 可派工');
    if (!task.trim()) throw new Error('任务不能为空');
    let workspace = members.get(name);
    if (!workspace) throw new Error('成员未绑定');
    const { room } = team;
    if (!request.launchOptions) {
      const hs = await handshake(room, name, auth.guarded, workspace);
      if (query) {
        const bound = memberMeta.get(name)?.model;
        if (!hs.model || (bound && bound !== hs.model)) throw new Error('成员实际模型已变更，不能复用旧会话');
        await requireModel(query, hs.model);
      }
      if (hs.pid) {
        const meta = memberMeta.get(name);
        if (meta) meta.pid = hs.pid;
      }
      if (base !== undefined) {
        const status = await memberStatus(room, name);
        if (status.state !== 'idle') throw new Error('成员非空闲，无法切换基线');
        auth.check();
        workspace = await resetWorkspaceAsync(team.cwd, workspace, base);
        members.set(name, workspace);
        persistState();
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
    const unresolved = [...assignments.values()].findLast(a => a.name === name && !a.report && !a.retired);
    assignments.set(job.taskId, item);
    persistState();
    refreshTracker();
    try {
      await contact(room, name, JSON.stringify(job), '/assign');
      item.delivery = 'submitted';
      if (unresolved && !unresolved.report) {
        unresolved.retired = `已由 ${job.taskId} 接替`;
        cancelDependents(unresolved.taskId, unresolved.retired);
      }
      void updateWorkerSurfaceStatus(room, name, 'busy');
      const dispatchEvt: WarpDispatchedEvent = {
        protocolVersion: PROTOCOL_VERSION,
        name,
        taskId: job.taskId,
        mode: workspace.mode,
      };
      pi.events?.emit(PI_EVENTS.WARP_DISPATCHED, dispatchEvt);
      ensureWatchdog();
    } catch (error) {
      if (!item.report) {
        if (error instanceof Refused) { assignments.delete(job.taskId); persistState(); refreshTracker(); throw error; }
        item.delivery = '投递不确定';
      }
    }
    persistState();
    refreshTracker();
    const status = item.report?.status ?? item.delivery;
    const barrierHint = useBarrier ? '（已启用团队汇合屏障，等待全员回报后一次性唤醒）' : '';
    const text = `${name} ${job.taskId}: ${status}；${describe(workspace)}${barrierHint}`;
    return { content: [{ type: 'text' as const, text }], details: { name, taskId: job.taskId, rootId: auth.rootId, status, workspace } };
  }

  type ListDetails = { reports: Report[]; cycles?: string[][]; summary?: ReturnType<typeof overview> };
  async function list(filter?: string, taskId?: string): Promise<ListDetails & { text: string }> {
    if (!team) return { text: '暂无团队', reports: [] };
    const { room } = team;
    const sockets = readdirSync(room).filter(f => f.endsWith('.sock')).map(f => f.slice(0, -5));
    const queued = [...deferredJobs.values()].map(j => [j, '等待前置验收'] as const);
    const pending = [...queued, ...stopped.values()].filter(([j]) => (!filter || j.name === filter) && (!taskId || j.taskId === taskId))
      .map(([j, why]) => `${j.name} ${j.taskId} · ${why} · ${j.task}`);
    if (taskId && pending.length) return { text: pending.join('\n'), reports: [] };
    const history = [...assignments.values()];
    const names = new Set([...sockets, ...members.keys(), ...history.filter(a => a.rootId || taskId || filter).map(a => a.name)]);
    const target = taskId ? assignments.get(taskId)?.name : filter;
    if (taskId && (!target || (filter && target !== filter))) return { text: '未找到任务', reports: [] };
    const states = await Promise.all([...names].filter(name => !target || name === target).map(async name => {
      const status = await memberStatus(room, name);
      const { state } = status;
      const workspace = members.get(name);
      const items = history.filter(item => item.name === name && (!taskId || item.taskId === taskId));
      const latest = items.findLast(item => item.delivery === 'submitted');
      const visible = items.filter(item => filter || taskId || item === latest || item.delivery !== 'submitted');
      const text = [`${name}: ${state}`, ...(workspace ? [describe(workspace)] : []), ...visible.map(item => {
        const result = item.report ? describeReport(item.report) : `${item.delivery} ${state === 'offline' ? '结果未知' : '尚未收到'}`;
        mergeMemberActivity(item, status);
        const decision = verdict(item);
        return `${item.taskId} 任务：${item.task}\n${recent(item.activity)}\n回报：${result}${decision ? `\n${decision}` : ''}`;
      })].join('\n');
      const view = target ? undefined : memberView(name, state, workspace?.mode, visible, recent);
      return { text, view, reports: visible.flatMap(item => item.report ?? []) };
    }));
    const cycles = taskId ? [] : waitCycles(history).filter(c => !filter || c.includes(filter));
    const warnings = [...cycles.map(cycleWarning), ...pending];
    const text = [...warnings, ...states.map(s => s.text)].join('\n');
    const summary = !target && states.length ? overview(states.flatMap(s => s.view ?? []), warnings) : undefined;
    return { text: text || '未找到成员', reports: states.flatMap(s => s.reports), cycles, ...(summary && { summary }) };
  }

  function checkRoot(auth: ReturnType<typeof access>, ctx: ExtensionContext, rootId?: string) {
    if (managed || (team && team.name !== 'main')) throw new Error('仅主控可派工和验收');
    if (auth.memberBriefs) {
      if (rootId) throw new Error('专项授权不能用于普通根任务');
      return;
    }
    if (!auth.rootId || (auth.local && !rootId)) throw new Error('缺少根任务授权，请先用 agent_root start');
    if ((rootId && auth.rootId !== rootId) || (auth.local && auth.local.cwd !== realpathSync(ctx.cwd)) || (team && team.cwd !== realpathSync(ctx.cwd))) throw new Error('根任务授权已失效');
  }

  async function dispatch(job: Dispatch, ctx: ExtensionContext, signal?: AbortSignal) {
    const auth = access();
    checkRoot(auth, ctx, job.rootId);
    const { name, taskId, previousTaskId, base, launchOptions } = job;
    if (auth.memberBriefs && (!auth.memberBriefs[name] || previousTaskId || job.dependsOn.length || job.inputs || job.acceptance || job.requiredBaseSha)) throw new Error('超出专项授权范围');
    job.rootId = auth.rootId;
    if (previousTaskId) {
      const previous = assignments.get(previousTaskId);
      if (!previous?.report || previous.retired || previous.rootId !== job.rootId) throw new Error('原尝试未结束或不属于当前根任务');
      if (reviewable(previous) && !previous.decision) throw new Error('请先验收或否决原尝试');
    }
    if (!launchOptions) {
      const prior = [...assignments.values()].findLast(a => a.name === name);
      if (prior && prior.rootId !== job.rootId) throw new Error('不能跨根任务复用成员会话');
    }
    if (auth.local && !auth.local.development && (base !== undefined || members.get(name)?.mode === 'worktree')) throw new Error('根任务仅授权只读');
    for (const id of job.dependsOn) {
      const prior = assignments.get(id);
      if (prior && prior.rootId === job.rootId && prior.scope !== auth.scope) throw new Error('前置授权范围已失效');
    }
    const task = dependencyInput(job, assignments, deferredJobs);
    if (task === undefined) {
      deferredJobs.set(taskId, job);
      persistState();
      return { content: [{ type: 'text' as const, text: `${name} ${taskId}: queued（等待前置验收）` }], details: { name, taskId, status: 'queued', dependsOn: job.dependsOn } };
    }
    deferredJobs.delete(taskId);
    if (job.requiredBaseSha) {
      const current = members.get(name);
      const actual = base !== undefined ? await resolveCommit(ctx.cwd, base) : current?.mode === 'worktree' ? await resolveCommit(current.directory, 'HEAD') : undefined;
      if (actual !== job.requiredBaseSha) throw new Error('工作树基线不匹配，请补齐输入');
      auth.check();
    }
    if (launchOptions) await open(name, ctx, auth, signal, base, launchOptions);
    return assign(job, task, auth, signal);
  }

  pi.registerTool({
    name: 'agent_accept', label: '主控验收', executionMode: 'sequential',
    description: '主控核实原始证据后对普通回报作决定。通过填写 evidence，有下游时提供 handoff（结论、来源与限制）；否决填写 reason。仅通过才释放依赖。',
    parameters: decisionParams,
    async execute(_id, decision, signal, _update, ctx) {
      const item = assignments.get(decision.taskId);
      if (!item?.rootId || !reviewable(item) || item.decision) throw new Error('任务不在待验收状态');
      const auth = access();
      checkRoot(auth, ctx, item.rootId);
      if (item.scope !== auth.scope) throw new Error('验收范围已失效');
      item.decision = parseDecision(decision);
      persistState();
      if (item.decision.decision === 'reject') cancelDependents(item.taskId, item.decision.reason);
      else for (const job of deferredJobs.values()) {
        if (!job.dependsOn.includes(item.taskId)) continue;
        try { await dispatch(job, ctx, signal); }
        catch (error) { stopQueued(job, error instanceof Error ? error.message : String(error)); }
      }
      return { content: [{ type: 'text', text: `${item.taskId} ${verdict(item)}` }], details: decision };
    },
  });

  const name = Type.String({ pattern: memberPattern });
  pi.registerTool({
    name: 'agent_spawn', label: 'Swarm 新成员派工',
    promptGuidelines: ['agent_spawn 仅在能独立交付或复核时使用。非规划先 agent_root start。任务写清分工、约束、证据入口和验收点。收到普通回报后主控核实并用 agent_accept 决定；求助以 previousTaskId 补齐材料续派，勿用聊天修订。专项评审和会诊按原流程。'],
    description: '用户授权后新建成员启动 Pi（默认开 Warp Tab，若 Warp Local Control 可用则后台静默建 Tab；传 split: true 在指定 tabId 或主控锚定 Tab 内动态分屏不抢焦点，若 Local Control 不可用会自动降级为 headless 后台运行；传 headless: true 直接后台无头运行；传 autoClose: true 则收到回报后自动关闭成员与分屏/Tab 窗口；可传 model / provider / thinking 指定成员模型；可传 dependsOn 指定前置 taskId 列表，依赖均经主控验收后注入核实依据和交接材料），不继承对话，支持并行派工。开发必须传 base（如 HEAD）创建独立工作树；省略仅共享分析沟通。明确范围、分工和验收。自动回报后核实汇总，勿轮询或自动回执。',
    parameters: Type.Object({
      name,
      ...contextFields,
      task: Type.String(),
      base: Type.Optional(Type.String()),
      dependsOn: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { minItems: 1 })),
      headless: Type.Optional(Type.Boolean()),
      split: Type.Optional(Type.Boolean()),
      strictMode: Type.Optional(Type.Boolean()),
      autoClose: Type.Optional(Type.Boolean()),
      barrier: Type.Optional(Type.Boolean({ description: '启用团队汇合屏障：并发派发多成员时，先完成的成员静默入队，待全员回报后一次性唤醒主控归并' })),
      tabId: Type.Optional(Type.String({ minLength: 1 })),
      model: Type.Optional(Type.String({ minLength: 1 })),
      provider: Type.Optional(Type.String({ minLength: 1 })),
      thinking: Type.Optional(Type.Union([
        Type.Literal('off'),
        Type.Literal('minimal'),
        Type.Literal('low'),
        Type.Literal('medium'),
        Type.Literal('high'),
        Type.Literal('xhigh'),
        Type.Literal('max'),
      ])),
    }),
    async execute(_id, { name, task, base, dependsOn, headless, split, strictMode, autoClose, barrier, tabId, model, provider, thinking, ...context }, signal, _update, ctx) {
      if (!task.trim()) throw new Error('任务不能为空');
      if (headless && split) throw new Error('headless 与 split 不能同时为 true');
      signal?.throwIfAborted();
      const mode: LaunchMode | undefined = split ? 'split' : headless === undefined ? undefined : headless ? 'headless' : 'tab';
      const launchOptions = {
        mode,
        ...(strictMode !== undefined ? { strictMode } : {}),
        ...(autoClose !== undefined ? { autoClose } : {}),
        ...(tabId !== undefined ? { tabId } : {}),
        model,
        provider,
        thinking,
      };
      return dispatch({ ...context, taskId: randomUUID(), name, task, base, barrier, launchOptions, dependsOn: [...new Set(dependsOn)] }, ctx, signal);
    },
  });

  pi.registerTool({
    name: 'agent_assign', label: '续派任务',
    description: '主控向已有空闲成员派新任务；默认沿用原目录和分支，传 base（如 HEAD）可将干净的独立工作树安全重置到新基线以复用成员池；可传 dependsOn 指定前置 taskId 列表，依赖均经主控验收后派发。补取、返工须传 previousTaskId 和更新的 inputs。共享成员仅分析沟通。',
    parameters: Type.Object({
      ...contextFields,
      name,
      task: Type.String(),
      base: Type.Optional(Type.String()),
      dependsOn: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { minItems: 1 })),
      barrier: Type.Optional(Type.Boolean({ description: '启用团队汇合屏障：等待全部并发成员回报后一次性唤醒主控' })),
    }, { additionalProperties: false }),
    async execute(_id, { dependsOn, ...request }, signal, _update, ctx) {
      if (!request.task.trim()) throw new Error('任务不能为空');
      return dispatch({ ...request, taskId: randomUUID(), dependsOn: [...new Set(dependsOn)] }, ctx, signal);
    },
  });

  pi.registerTool({
    name: 'agent_attach', label: '按需打开成员终端', executionMode: 'sequential',
    description: '主控在 Warp 中按需为指定成员（尤其是无头成员）打开终端（默认在主控锚定 Tab 分屏，可传 tabId 指定目标 Tab）并查看其工作目录与最近日志。',
    parameters: Type.Object({ name, tabId: Type.Optional(Type.String({ minLength: 1 })) }, { additionalProperties: false }),
    async execute(_id, { name, tabId }) {
      const { text, details } = await attachMember(name, tabId);
      return { content: [{ type: 'text' as const, text }], details };
    },
  });

  pi.registerTool({
    name: 'agent_close', label: '关闭成员并清理', executionMode: 'sequential',
    description: '主控断开成员连接并移出团队；传 removeWorktree: true 可同步清理独立工作树和分支（未提交改动需 force: true）。',
    parameters: Type.Object({
      name,
      removeWorktree: Type.Optional(Type.Boolean()),
      force: Type.Optional(Type.Boolean()),
    }, { additionalProperties: false }),
    async execute(_id, { name, removeWorktree, force }, _signal, _update, ctx) {
      const { text, details } = await close(name, ctx, { removeWorktree, force });
      return { content: [{ type: 'text' as const, text }], details };
    },
  });

  pi.registerTool({
    name: 'agent_abort', label: '中止成员任务', executionMode: 'sequential',
    description: '主控向正在执行的成员发送中止请求，取消当前卡住或不再需要的任务，不关闭成员 Tab。',
    parameters: Type.Object({ name }, { additionalProperties: false }),
    async execute(_id, { name }) {
      const { text, details } = await abortMember(name);
      return { content: [{ type: 'text' as const, text }], details };
    },
  });

  pi.registerTool({
    name: 'agent_recover', label: '恢复团队连接', executionMode: 'sequential',
    description: '主控重启后重连尚未关闭的团队房间，恢复成员工作树绑定、元数据与派工记录；省略 room 自动匹配当前目录最近团队。',
    parameters: Type.Object({ room: Type.Optional(Type.String()) }, { additionalProperties: false }),
    async execute(_id, { room }, _signal, _update, ctx) {
      const { text, details } = await recover(ctx, room);
      return { content: [{ type: 'text' as const, text }], details };
    },
  });

  pi.registerTool({
    name: 'agent_report', label: '结构化汇报进度',
    description: '成员在执行主控派工时提交结构化进度（替代易出错的末行 JSON），任务结束时将随最终结果自动回传主控。',
    parameters: Type.Object({
      state: Type.Union([
        Type.Literal('completed'),
        Type.Literal('partial'),
        Type.Literal('blocked'),
        Type.Literal('needs_help'),
      ]),
      summary: Type.String({ minLength: 1 }),
      reason: Type.Optional(Type.String()),
      dependsOn: Type.Optional(Type.String()),
    }, { additionalProperties: false }),
    async execute(_id, { state, summary, reason, dependsOn }) {
      if (!team || team.name === 'main') throw new Error('仅团队成员在执行派工任务时可调用 agent_report');
      if (active?.phase !== 'collecting') throw new Error('当前无进行中的主控派工任务');
      const trimmedSummary = summary.trim();
      if (!trimmedSummary) throw new Error('summary 不能为空');
      let progress: Progress;
      if (state === 'completed') {
        if (reason !== undefined || dependsOn !== undefined) throw new Error('state 为 completed 时不得填写 reason 或 dependsOn');
        progress = { state: 'completed' };
      } else {
        if (!reason?.trim()) throw new Error(`state 为 ${state} 时必须填写非空 reason`);
        if (dependsOn !== undefined && !dependsOn.trim()) throw new Error('dependsOn 不能为空白');
        progress = { state, reason: reason.trim(), ...(dependsOn ? { dependsOn: dependsOn.trim() } : {}) };
      }
      active.structured = { text: trimmedSummary, progress };
      active.result = { status: '已回报', text: trimmedSummary, progress };
      pushActivity(`已声明进度 ${state}`);
      return {
        content: [{ type: 'text' as const, text: `已记录结构化进度：${progressLabels[state]}（${state}），任务结束时将自动回传主控` }],
        details: { taskId: active.id, progress },
      };
    },
  });

  pi.registerTool({
    name: 'agent_review_verdict', label: '结构化评审裁决',
    description: '只读评审员提交结构化评审结论（含 blocking 列表与非阻断建议），便于主控按治理分级自动过滤防御性建议并决定是否放行。',
    parameters: Type.Object({
      verdict: Type.Union([Type.Literal('pass'), Type.Literal('revise')]),
      summary: Type.String({ minLength: 1 }),
      blocking: Type.Array(Type.Object({
        category: Type.Union([Type.Literal('fact'), Type.Literal('gap'), Type.Literal('bug')]),
        fileLine: Type.String({ minLength: 1 }),
        counterexample: Type.String({ minLength: 1 }),
        minFix: Type.String({ minLength: 1 }),
        pocRedline: Type.Optional(Type.Union([
          Type.Literal('distorts_result'),
          Type.Literal('unauthorized_egress_or_cost'),
          Type.Literal('breaks_prod'),
        ])),
      }, { additionalProperties: false })),
      advisory: Type.Optional(Type.Array(Type.Object({
        note: Type.String({ minLength: 1 }),
      }, { additionalProperties: false }))),
    }, { additionalProperties: false }),
    async execute(_id, { verdict, summary, blocking, advisory }) {
      if (!team || team.name === 'main') throw new Error('仅团队评审成员在执行派工任务时可调用 agent_review_verdict');
      if (active?.phase !== 'collecting') throw new Error('当前无进行中的主控派工任务');
      const trimmedSummary = summary.trim();
      if (!trimmedSummary) throw new Error('summary 不能为空');
      if (verdict === 'pass' && blocking.length > 0) {
        throw new Error('存在 blocking 阻断项时 verdict 不得为 pass');
      }
      const cleanBlocking = blocking.map((b) => ({
        category: b.category,
        fileLine: b.fileLine.trim(),
        counterexample: b.counterexample.trim(),
        minFix: b.minFix.trim(),
        ...(b.pocRedline ? { pocRedline: b.pocRedline } : {}),
      }));
      const cleanAdvisory = advisory?.map((a) => ({ note: a.note.trim() })).filter((a) => Boolean(a.note));
      const effectiveVerdict: ReviewVerdict['verdict'] = cleanBlocking.length > 0 ? 'revise' : 'pass';
      const structuredVerdict: ReviewVerdict = {
        verdict: effectiveVerdict,
        summary: trimmedSummary,
        blocking: cleanBlocking,
        ...(cleanAdvisory?.length ? { advisory: cleanAdvisory } : {}),
      };
      active.reviewVerdict = structuredVerdict;
      const lines = [
        `**${effectiveVerdict === 'pass' ? '通过' : '需修改后复审'}。** ${trimmedSummary}`,
        ...(cleanBlocking.length
          ? [
              '',
              '### 1. 阻断级问题（Blocking）',
              ...cleanBlocking.map((b, i) => `${i + 1}. [${b.category}]${b.pocRedline ? `[${b.pocRedline}]` : ''} ${b.fileLine} → ${b.counterexample} → 最小修法：${b.minFix}`),
            ]
          : []),
        ...(cleanAdvisory?.length
          ? ['', '### 2. 建议与防御性项（Non-blocking）', ...cleanAdvisory.map((a) => `- ${a.note}`)]
          : []),
      ];
      const formattedText = lines.join('\n');
      const progress: Progress = { state: 'completed' };
      active.structured = { text: formattedText, progress };
      active.result = { status: '已回报', text: formattedText, progress };
      pushActivity(`已提交结构化评审裁决 ${effectiveVerdict}`);
      return {
        content: [{ type: 'text' as const, text: `已记录结构化评审裁决：${effectiveVerdict}（阻断项 ${cleanBlocking.length}，建议 ${cleanAdvisory?.length ?? 0}），任务结束时将自动回传主控` }],
        details: { taskId: active.id, reviewVerdict: structuredVerdict },
      };
    },
  });

  const listParams = Type.Object({ name: Type.Optional(name), taskId: Type.Optional(Type.String()) });
  pi.registerTool<typeof listParams, ListDetails>({
    name: 'agent_list', label: '团队进度', description: '默认查最新任务、最近进展与循环等待，name 查历史，taskId 查单项。idle、submitted、已回报均不表示完成。核实成员自报结果，遇阻塞按原因和依赖协调后再续派。',
    parameters: listParams,
    renderResult(result, { expanded }, theme, ctx) {
      const summary = result.details?.summary;
      const text = !expanded && !ctx.isError && summary
        ? `${format(summary, theme)}\n${ctx.keyHint('app.tools.expand', '查看本次查询全文')}`
        : result.content.filter(c => c.type === 'text').map(c => c.text).join('\n');
      return new Text(text, 0, 0);
    },
    async execute(_id, { name, taskId }) {
      const { text, ...details } = await list(name, taskId);
      return { content: [{ type: 'text', text }], details };
    },
  });

  const paths = Type.Array(Type.String({ minLength: 1 }), { minItems: 1 });
  async function changes(cwd: string, applyOpts?: ApplyOptions) {
    if (team?.name !== 'main') throw new Error('仅团队主控可检查或集成成员成果');
    const workspaces = new Map(members);
    // autoClose disconnects the worker, not its deliverable.
    for (const item of [...assignments.values()].reverse()) {
      if (!workspaces.has(item.name) && item.workspace.mode === 'worktree' && existsSync(item.workspace.directory)) {
        workspaces.set(item.name, item.workspace);
      }
    }
    return inspectChanges(cwd, workspaces, applyOpts);
  }

  pi.registerTool({
    name: 'agent_changes', label: '成员变更预览',
    description: '主控只读查看成员相对首派基线的改动。指定 name 和 paths（仓库相对路径）预览补丁；默认仅无冲突新增/修改可取得 previewId，传 allowDelete: true 可预览删除，传 threeWay: true 可对主分支已推进的修改启用 3-way 预览，传 detectRenames: true 可识别文件重命名。',
    parameters: Type.Object({
      name: Type.Optional(name),
      paths: Type.Optional(paths),
      allowDelete: Type.Optional(Type.Boolean()),
      threeWay: Type.Optional(Type.Boolean()),
      detectRenames: Type.Optional(Type.Boolean()),
    }),
    async execute(_id, { name, paths, allowDelete, threeWay, detectRenames }, _signal, _update, ctx) {
      if (paths && !name) throw new Error('预览文件须指定成员');
      const applyOpts: ApplyOptions = { allowDelete, threeWay, detectRenames };
      const view = await changes(ctx.cwd, applyOpts);
      const preview = name && paths ? await previewChanges(view, name, paths, applyOpts) : undefined;
      if (name && !view.worktrees.has(name)) throw new Error('请选择已绑定的独立工作树成员');
      const files = preview?.files ?? view.changes.filter(file => !name || file.name === name);
      const labels: Record<string, string> = { A: '新增', M: '修改', D: '删除', R: '重命名', T: '类型变化', U: '未解决冲突' };
      const lines = files.map(f => `${f.name} ${labels[f.kind] ?? f.kind} ${f.fromPath ? `${JSON.stringify(f.fromPath)} → ` : ''}${JSON.stringify(f.path)}${f.conflict ? ` · ${f.conflict}` : ''}`);
      const commits = name ? await inspectMemberCommits(view.worktrees.get(name)!) : [];
      if (commits.length && !preview) {
        lines.push(`未合入提交（${commits.length}）：`, ...commits.slice(0, 10).map(c => `  ${c}`));
      }
      if (preview) {
        lines.push(preview.patch.toString('utf8'));
        if (preview.dryRunError) lines.push(`预检冲突：${preview.dryRunError}`);
        if (preview.previewId) lines.push(`previewId: ${preview.previewId}`);
      }
      return { content: [{ type: 'text', text: lines.join('\n') || '无独立工作树变更' }], details: { files, previewId: preview?.previewId, ...(commits.length ? { commits } : {}) } };
    },
  });

  pi.registerTool({
    name: 'agent_apply', label: '集成已选成员成果', executionMode: 'sequential',
    description: '仅主控在授权范围内按预览的 name、paths 原顺序和 previewId 写入主工作区（与预览相同的 allowDelete / threeWay / detectRenames 选项），不暂存、提交或合并。',
    parameters: Type.Object({
      name,
      paths,
      previewId: Type.String({ minLength: 1 }),
      allowDelete: Type.Optional(Type.Boolean()),
      threeWay: Type.Optional(Type.Boolean()),
      detectRenames: Type.Optional(Type.Boolean()),
    }),
    async execute(_id, { name, paths, previewId, allowDelete, threeWay, detectRenames }, signal, _update, ctx) {
      const auth = access();
      const prior = [...assignments.values()].findLast(a => a.name === name);
      if (!prior?.rootId || (auth.local && !auth.local.development)) throw new Error('缺少开发授权');
      checkRoot(auth, ctx, prior.rootId);
      const applyOpts: ApplyOptions = { allowDelete, threeWay, detectRenames };
      const view = await changes(ctx.cwd, applyOpts);
      const preview = await previewChanges(view, name, paths, applyOpts);
      signal?.throwIfAborted();
      auth.check();
      auth.checkIntegration?.(preview.files.flatMap(f => f.fromPath ? [f.fromPath, f.path] : [f.path]));
      await applyChanges(view.root, preview, previewId, applyOpts);
      return { content: [{ type: 'text', text: `已写入主工作区，未暂存：${paths.join('、')}` }], details: { name, paths } };
    },
  });

  pi.registerCommand('warp-team', {
    description: 'Warp OSS 协作：open [--headless|--split] [--tab <tabId>] [--model <id>] [--provider <name>] [--thinking <level>] <成员名...> | list [成员] | assign <成员> <任务> | send <成员> <聊天> | attach <成员> [--tab <tabId>] | abort <成员> | close <成员> [--remove-worktree] [--force] | reconnect [room]',
    async handler(args, ctx) {
      const [action, ...names] = args.trim().split(/\s+/);
      const body = args.trim().replace(/^\S+\s+\S+\s+/, '');
      if (action === 'open' && names.length) {
        let headless = false;
        let split = false;
        let tabId: string | undefined;
        let model: string | undefined;
        let provider: string | undefined;
        let thinking: ThinkingLevel | undefined;
        const targets: string[] = [];
        for (let i = 0; i < names.length; i++) {
          const token = names[i];
          if (token === '--headless') headless = true;
          else if (token === '--split') split = true;
          else if (token === '--tab') { tabId = names[++i]; if (!tabId) throw new Error('--tab 需要指定 tabId'); }
          else if (token.startsWith('--tab=')) tabId = token.slice('--tab='.length);
          else if (token === '--model') { model = names[++i]; if (!model) throw new Error('--model 需要指定模型名'); }
          else if (token.startsWith('--model=')) model = token.slice('--model='.length);
          else if (token === '--provider') { provider = names[++i]; if (!provider) throw new Error('--provider 需要指定提供商'); }
          else if (token.startsWith('--provider=')) provider = token.slice('--provider='.length);
          else if (token === '--thinking') { thinking = names[++i] as ThinkingLevel; if (!thinking) throw new Error('--thinking 需要指定级别'); }
          else if (token.startsWith('--thinking=')) thinking = token.slice('--thinking='.length) as ThinkingLevel;
          else targets.push(token);
        }
        if (headless && split) throw new Error('--headless 与 --split 不能同时指定');
        if (!targets.length) return ctx.ui.notify('/warp-team open [--headless|--split] [--tab <tabId>] [--model <id>] [--provider <name>] [--thinking <level>] <成员名...>', 'info');
        const auth = access(true);
        const launchOptions: Pick<LaunchOptions, 'mode' | 'tabId' | 'model' | 'provider' | 'thinking'> = {
          mode: split ? 'split' : headless ? 'headless' : undefined,
          ...(tabId !== undefined ? { tabId } : {}),
          model,
          provider,
          thinking,
        };
        await Promise.all(targets.map(async name => {
          await open(name, ctx, auth, undefined, undefined, launchOptions);
          const actualMode = memberMeta.get(name)?.launchMode;
          const tags = [actualMode === 'split' ? '分屏' : actualMode === 'headless' ? '无头后台' : '', tabId ? `Tab ${tabId}` : '', model ? `模型 ${provider ? `${provider}/` : ''}${model}` : ''].filter(Boolean);
          ctx.ui.notify(`${name} 已连接${tags.length ? `（${tags.join('，')}）` : ''}，共享目录`, 'info');
        }));
      } else if (action === 'list') {
        const result = await list(names[0]);
        ctx.ui.notify(result.summary ? format(result.summary) : result.text, 'info');
      } else if (action === 'assign' && names.length >= 2) ctx.ui.notify((await dispatch({ name: names[0], task: body, taskId: randomUUID(), rootId: localRoot?.id, dependsOn: [] }, ctx)).content[0].text, 'info');
      else if (action === 'send' && names.length >= 2) ctx.ui.notify(await send(names[0], body, access(true)), 'info');
      else if (action === 'attach' && names.length) {
        let tabId: string | undefined;
        let targetName: string | undefined;
        for (let i = 0; i < names.length; i++) {
          const token = names[i];
          if (token === '--tab') { tabId = names[++i]; if (!tabId) throw new Error('--tab 需要指定 tabId'); }
          else if (token.startsWith('--tab=')) tabId = token.slice('--tab='.length);
          else if (!targetName) targetName = token;
        }
        if (!targetName) return ctx.ui.notify('/warp-team attach <成员> [--tab <tabId>]', 'info');
        ctx.ui.notify((await attachMember(targetName, tabId)).text, 'info');
      }
      else if (action === 'abort' && names.length) ctx.ui.notify((await abortMember(names[0])).text, 'info');
      else if (action === 'reconnect') ctx.ui.notify((await recover(ctx, names[0])).text, 'info');
      else if (action === 'close' && names.length) {
        const removeWorktree = names.includes('--remove-worktree');
        const force = names.includes('--force');
        const target = names.find(token => !token.startsWith('--'));
        if (!target) return ctx.ui.notify('/warp-team close <成员> [--remove-worktree] [--force]', 'info');
        ctx.ui.notify((await close(target, ctx, { removeWorktree, force })).text, 'info');
      } else ctx.ui.notify('/warp-team open [--headless] api web | list [成员] | assign api 任务 | send api 消息 | attach api | abort api | close api [--remove-worktree] | reconnect [room]', 'info');
    },
  });

  pi.registerTool({
    name: 'agent_send', label: '团队消息', description: '仅聊天，忙时排队，不建立任务。主控名 main，不自动互相回执。',
    parameters: Type.Object({ to: Type.String(), message: Type.String() }),
    async execute(_id, { to, message }) {
      const status = await send(to, message);
      return { content: [{ type: 'text', text: status }], details: { to, status } };
    },
  });

  const hooks: TeamControlHooks = {
    snapshot(): TeamControlSnapshot | undefined {
      if (!team) return undefined;
      const history = [...assignments.values()];
      const names = new Set([...opening, ...members.keys()]);
      const memberList: TeamMemberSnapshot[] = [];
      for (const memberName of names) {
        const ws = members.get(memberName);
        const meta = memberMeta.get(memberName);
        const latest = history.findLast(item => item.name === memberName);
        memberList.push({
          name: memberName,
          mode: ws?.mode ?? 'shared',
          directory: ws?.directory ?? team.cwd,
          ...(meta?.launchMode ? { launchMode: meta.launchMode } : {}),
          ...(meta?.model ? { model: meta.model } : {}),
          ...(meta?.pid ? { pid: meta.pid } : {}),
          ...(opening.has(memberName) ? { opening: true } : {}),
          ...(latest ? {
            latestTaskId: latest.taskId,
            latestDelivery: latest.delivery,
            ...(latest.report ? { latestStatus: latest.report.status, latestProgress: latest.report.progress } : {}),
            activity: latest.activity,
            ...(latest.startedAt ? { startedAt: latest.startedAt } : {}),
            ...(latest.finishedAt ? { finishedAt: latest.finishedAt } : {}),
          } : {}),
        });
      }
      const pendingAssignments = history.filter(item => !item.report && item.delivery !== '投递不确定').length;
      return {
        room: team.room,
        name: team.name,
        memberCount: memberList.length,
        members: memberList,
        assignmentCount: history.length,
        pendingAssignments,
        deferredCount: deferredJobs.size,
        barrierQueuedCount,
      };
    },
    abortMember: (targetName: string) => abortMember(targetName),
    closeMember: (targetName: string, options?: { removeWorktree?: boolean; force?: boolean }) => close(targetName, mainUiCtx, options),
  };
  return hooks;
}
