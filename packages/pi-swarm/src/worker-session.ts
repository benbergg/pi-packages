import { reviewable } from './delegation.ts';
import { realpathSync } from 'node:fs';
import { type ExtensionContext } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { PI_EVENTS, PROTOCOL_VERSION, type ReviewVerdict, type WarpAssignmentState } from 'pi-protocol';
import { modelQuery } from './models.ts';
import { progressLabels } from './team-view.ts';
import { contact, describeWorkspace as describe, listen, progressPrompt, reported, type Activity, type Outcome, type Progress } from './protocol.ts';
import { cleanupRoomSnapshotIfEmpty, createRoomDir, isValidMemberEnv } from './room-state.ts';
import { verifyWorkspace } from './worktrees.ts';
import { type RoomState } from './room-state.ts';
import { stopTrackerTimer, refreshTracker, notify } from './tracker.ts';
import { stopWatchdog, captureAnchorTabId } from './worker-lifecycle.ts';
import { handleIncomingReport } from './scheduler.ts';
import { policy } from './review-gate.ts';

const unknownResult: Outcome = { status: '需核实', text: '无可归属的文本结果' };
const aborted: Outcome = { status: '已中止', text: '' };

export function pushActivity(swarm: RoomState, event: string) {
  if (!swarm.active) return;
  const activity: Activity = { at: Date.now(), event };
  swarm.active.activity = activity;
  if (swarm.team && swarm.team.name !== 'main') {
    contact(swarm.team.room, 'main', JSON.stringify({ name: swarm.team.name, taskId: swarm.active.id, activity }), '/activity').catch(() => {});
  }
}

export async function joinTeam(swarm: RoomState, room: string, name: string, ctx: ExtensionContext, anchorTabId?: string) {
  const idle = () => !swarm.active && ctx.isIdle();
  const server = await listen(room, name, idle, text => notify(swarm, text), {
    current: () => ({ taskId: swarm.active?.id, activity: swarm.active?.activity }),
    info: () => {
      const state = policy(swarm);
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
      swarm.active = { id: job.taskId, mode, writeScope: job.writeScope, ...(allowedTools?.length ? { allowedTools } : {}), phase: 'waiting' };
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
        notify(swarm, prefix + [...context, body].join('\n'), { taskId: job.taskId, assignment: {
          name, mode: job.workspace.mode, scopeStart: header.length, rulesStart: limits.length, taskStart: prefix.length,
        } });
      } catch (error) { swarm.active = undefined; throw error; }
    },
    report(report) {
      handleIncomingReport(swarm, report);
    },
    activity(update) {
      if (name !== 'main') return;
      const item = swarm.assignments.get(update.taskId);
      if (!item || item.name !== update.name || item.report) return;
      if (update.activity && typeof update.activity.at === 'number' && update.activity.at >= item.activity.at && typeof update.activity.event === 'string') {
        item.activity = update.activity;
        refreshTracker(swarm);
      }
    },
    abort() {
      if (name === 'main') throw new Error('不能中止主控');
      if (!swarm.active && ctx.isIdle()) return { aborted: false };
      const taskId = swarm.active?.id;
      if (swarm.active) swarm.active.activity = { at: Date.now(), event: '主控已请求中止' };
      ctx.abort?.();
      return { aborted: true, taskId };
    },
    shutdown() {
      if (name === 'main') throw new Error('不能关闭主控');
      swarm.active = undefined;
      if (swarm.team?.server === server) {
        swarm.team = undefined;
        ctx.ui.setStatus('warp-team', undefined);
        server.close();
      }
      ctx.shutdown?.();
    },
  });
  const joined = { room, name, server, cwd: realpathSync(ctx.cwd), ...(anchorTabId ? { anchorTabId } : {}) };
  swarm.team = joined;
  if (name === 'main') swarm.mainUiCtx = ctx;
  ctx.ui.setStatus('warp-team', `team: ${name}`);
  return joined;
}

export async function ensureMainTeam(swarm: RoomState, ctx: ExtensionContext) {
  if (swarm.team) return swarm.team;
  if (!swarm.joining) {
    swarm.joining = (async () => {
      const anchorTabId = await captureAnchorTabId(swarm);
      return await joinTeam(swarm, createRoomDir(), 'main', ctx, anchorTabId);
    })().finally(() => { swarm.joining = undefined; });
  }
  return swarm.joining;
}

export function registerWorkerSession(swarm: RoomState) {
  if (swarm.managed) for (const event of [PI_EVENTS.SWARM_ASSIGNMENT, PI_EVENTS.WARP_ASSIGNMENT]) {
    swarm.pi.events.on(event, data => {
      if (swarm.active?.phase === 'collecting') {
        const target = data as WarpAssignmentState;
        target.protocolVersion = PROTOCOL_VERSION;
        target.mode = swarm.active.mode;
        if (swarm.active.writeScope) target.writeScope = swarm.active.writeScope;
        if (swarm.active.allowedTools?.length) target.allowedTools = [...swarm.active.allowedTools];
      }
    });
  }

  swarm.pi.on('session_start', async (event, ctx) => {
    const member = process.env.PI_WARP_MEMBER;
    if (!member) {
      swarm.query = modelQuery(ctx, swarm.pi.events);
      void captureAnchorTabId(swarm);
      return;
    }
    if (event.reason !== 'startup') return;
    delete process.env.PI_WARP_MEMBER;
    delete process.env.PI_WARP_MANAGED;
    if (!isValidMemberEnv(member)) throw new Error('无效的团队地址');
    const split = member.lastIndexOf('/');
    await joinTeam(swarm, member.slice(0, split), member.slice(split + 1), ctx);
  });

  swarm.pi.on('input', (event) => {
    if (event.source !== 'interactive') return;
    if (process.env.PI_WARP_MEMBER || (swarm.team && swarm.team.name !== 'main')) return;
    void captureAnchorTabId(swarm, { force: true });
  });

  swarm.pi.on('message_start', ({ message }) => {
    if (!swarm.active) return;
    if (message.role === 'custom' && message.customType === 'warp-assignment' &&
        (message.details as { taskId?: string })?.taskId === swarm.active.id) {
      if (swarm.active.phase === 'waiting') {
        swarm.active.phase = 'collecting';
        pushActivity(swarm, '任务开始');
      }
    } else if (swarm.active.phase === 'collecting' && (message.role === 'user' ||
        (message.role === 'custom' && message.customType === 'warp-team'))) swarm.active.phase = 'frozen';
  });

  swarm.pi.on('tool_execution_start', ({ toolName }) => {
    if (swarm.active?.phase === 'collecting') pushActivity(swarm, `工具开始 ${toolName}`);
  });

  swarm.pi.on('tool_result', ({ toolName }) => {
    if (swarm.active?.phase === 'collecting') {
      swarm.active.usage = { ...(swarm.active.usage ?? {}), toolCalls: (swarm.active.usage?.toolCalls ?? 0) + 1 };
      pushActivity(swarm, `工具返回 ${toolName}`);
    }
  });

  swarm.pi.on('turn_end', ({ message, toolResults }) => {
    if (swarm.active?.phase !== 'collecting' || message.role !== 'assistant') return;
    const msgUsage = (message as { usage?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; totalTokens?: number; cost?: { total?: number } } }).usage;
    const prev = swarm.active.usage ?? {};
    const inputTokens = (prev.inputTokens ?? 0) + (typeof msgUsage?.input === 'number' ? msgUsage.input : 0);
    const outputTokens = (prev.outputTokens ?? 0) + (typeof msgUsage?.output === 'number' ? msgUsage.output : 0);
    const cacheReadTokens = (prev.cacheReadTokens ?? 0) + (typeof msgUsage?.cacheRead === 'number' ? msgUsage.cacheRead : 0);
    const cacheWriteTokens = (prev.cacheWriteTokens ?? 0) + (typeof msgUsage?.cacheWrite === 'number' ? msgUsage.cacheWrite : 0);
    const totalTokens = (prev.totalTokens ?? 0) + (typeof msgUsage?.totalTokens === 'number'
      ? msgUsage.totalTokens
      : (typeof msgUsage?.input === 'number' ? msgUsage.input : 0) + (typeof msgUsage?.output === 'number' ? msgUsage.output : 0));
    const cost = (prev.cost ?? 0) + (typeof msgUsage?.cost?.total === 'number' ? msgUsage.cost.total : 0);
    swarm.active.usage = {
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
      swarm.active.result = { status: '失败', text: '模型调用失败，请查看成员 Tab' };
    } else if (message.stopReason === 'aborted') {
      swarm.active.result = aborted;
    } else if (toolResults.length || message.stopReason === 'toolUse' || !text) {
      if (!swarm.active.structured) swarm.active.result = unknownResult;
    } else if (swarm.active.structured) {
      const parsed = reported(text);
      swarm.active.result = {
        status: '已回报',
        text: parsed.text || swarm.active.structured.text,
        progress: parsed.progress ?? swarm.active.structured.progress,
      };
    } else {
      swarm.active.result = reported(text);
    }
  });

  swarm.pi.on('agent_settled', async (event, ctx) => {
    if (!swarm.team || !swarm.active) return;
    const result = event.aborted && swarm.active.phase !== 'frozen' ? aborted : swarm.active.result ?? unknownResult;
    const usage = swarm.active.usage;
    const reviewVerdict = swarm.active.reviewVerdict;
    const report = {
      name: swarm.team.name,
      taskId: swarm.active.id,
      ...result,
      ...(usage ? { usage } : {}),
      ...(reviewVerdict ? { reviewVerdict } : {}),
    };
    swarm.active = undefined;
    try { await contact(swarm.team.room, 'main', JSON.stringify(report), '/report'); }
    catch (error) { ctx.ui.notify(`任务 ${report.taskId} 回报失败：${error}`, 'error'); }
  });

  swarm.pi.on('session_shutdown', async () => {
    swarm.query = undefined;
    stopTrackerTimer(swarm);
    stopWatchdog(swarm);
    if (swarm.mainUiCtx?.hasUI) {
      swarm.mainUiCtx.ui.setWidget?.('warp-team', undefined);
      swarm.mainUiCtx.ui.setStatus('warp-team', undefined);
    }
    swarm.mainUiCtx = undefined;
    swarm.active = undefined;
    swarm.joining = undefined;
    swarm.managedTeam = swarm.managed;
    swarm.planRoot = undefined;
    swarm.barrierQueuedCount = 0;
    const preserve = swarm.deferredJobs.size > 0 || swarm.stopped.size > 0 || [...swarm.assignments.values()].some(a =>
      a.rootId && !a.retired && !a.decision && (!a.report || reviewable(a)));
    swarm.localRoot = undefined;
    swarm.deferredJobs.clear();
    swarm.stopped.clear();
    swarm.assignments.clear();
    if (swarm.team?.name === 'main' && !preserve) cleanupRoomSnapshotIfEmpty(swarm.team.room, swarm.members.keys());
    swarm.members.clear();
    swarm.memberMeta.clear();
    swarm.opening.clear();
    if (!swarm.team) return;
    const { server } = swarm.team;
    swarm.team = undefined;
    await new Promise<void>(resolve => server.close(() => resolve()));
  });


  swarm.pi.registerTool({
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
      if (!swarm.team || swarm.team.name === 'main') throw new Error('仅团队成员在执行派工任务时可调用 agent_report');
      if (swarm.active?.phase !== 'collecting') throw new Error('当前无进行中的主控派工任务');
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
      swarm.active.structured = { text: trimmedSummary, progress };
      swarm.active.result = { status: '已回报', text: trimmedSummary, progress };
      pushActivity(swarm, `已声明进度 ${state}`);
      return {
        content: [{ type: 'text' as const, text: `已记录结构化进度：${progressLabels[state]}（${state}），任务结束时将自动回传主控` }],
        details: { taskId: swarm.active.id, progress },
      };
    },
  });

  swarm.pi.registerTool({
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
      if (!swarm.team || swarm.team.name === 'main') throw new Error('仅团队评审成员在执行派工任务时可调用 agent_review_verdict');
      if (swarm.active?.phase !== 'collecting') throw new Error('当前无进行中的主控派工任务');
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
      swarm.active.reviewVerdict = structuredVerdict;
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
      swarm.active.structured = { text: formattedText, progress };
      swarm.active.result = { status: '已回报', text: formattedText, progress };
      pushActivity(swarm, `已提交结构化评审裁决 ${effectiveVerdict}`);
      return {
        content: [{ type: 'text' as const, text: `已记录结构化评审裁决：${effectiveVerdict}（阻断项 ${cleanBlocking.length}，建议 ${cleanAdvisory?.length ?? 0}），任务结束时将自动回传主控` }],
        details: { taskId: swarm.active.id, reviewVerdict: structuredVerdict },
      };
    },
  });

}
