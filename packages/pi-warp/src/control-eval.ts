import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { PlanSnapshot, TaskProgress, WorkerUsageMetrics } from '../../pi-protocol/index.ts';
import {
  addUsageTotals,
  emptyUsageTotals,
  type ControlComparisonReport,
  type ControlEvaluationReport,
  type ControlSessionMeta,
  type ControlTraceEvent,
  type ToolEvalSummary,
  type WorkerEvalSummary,
} from './control-types.ts';

export function readTraceEvents(eventsPath: string): ControlTraceEvent[] {
  if (!existsSync(eventsPath)) return [];
  const raw = readFileSync(eventsPath, 'utf8');
  const events: ControlTraceEvent[] = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      events.push(JSON.parse(trimmed) as ControlTraceEvent);
    } catch {
      /* ignore partial trailing line */
    }
  }
  return events;
}

export function readSessionMeta(sessionDir: string): ControlSessionMeta {
  const file = join(sessionDir, 'meta.json');
  if (!existsSync(file)) throw new Error(`未找到控制会话元数据：${file}`);
  return JSON.parse(readFileSync(file, 'utf8')) as ControlSessionMeta;
}

export function evaluateSessionDir(
  sessionDir: string,
  livePlan?: PlanSnapshot,
): ControlEvaluationReport {
  const meta = readSessionMeta(sessionDir);
  const events = readTraceEvents(meta.eventsPath);
  return evaluateTrace(meta, events, livePlan);
}

export function evaluateTrace(
  meta: ControlSessionMeta,
  events: ControlTraceEvent[],
  livePlan?: PlanSnapshot,
): ControlEvaluationReport {
  const now = Date.now();
  const startAt = meta.startedAt ?? events[0]?.at ?? meta.createdAt;
  const endAt = meta.stoppedAt ?? events[events.length - 1]?.at ?? now;
  const wallDurationMs = Math.max(0, endAt - startAt);

  let agentActiveMs = 0;
  let activeSince: number | undefined;
  let uiWaitMs = 0;
  let commandsSent = 0;
  const promptOpenedAt = new Map<string, number>();
  const promptIntervals: Array<{ start: number; end: number }> = [];
  const promptTitleCounts = new Map<string, number>();
  const promptsBySource: Record<string, number> = {};
  let promptsTotal = 0;

  let mainUsage = emptyUsageTotals();
  let workerUsage = emptyUsageTotals();

  const toolCalls = new Map<string, { calls: number; errors: number; durations: number[] }>();
  const pendingToolStart = new Map<string, { name: string; at: number }>();

  const workersByTaskId = new Map<string, WorkerEvalSummary>();
  const stagesVisited: string[] = [];
  const anomalies: string[] = [];
  let lastPlanData: Record<string, unknown> | undefined;

  for (const evt of events) {
    const d = evt.data ?? {};
    switch (evt.type) {
      case 'command_sent':
        commandsSent += 1;
        break;
      case 'agent_start':
        if (activeSince === undefined) activeSince = evt.at;
        break;
      case 'agent_settled':
        if (activeSince !== undefined) {
          agentActiveMs += Math.max(0, evt.at - activeSince);
          activeSince = undefined;
        }
        if (d.aborted === true) anomalies.push(`主控回合被中止（seq=${evt.seq}）`);
        break;
      case 'turn_end': {
        mainUsage = addUsageTotals(mainUsage, {
          turns: 1,
          inputTokens: typeof d.inputTokens === 'number' ? d.inputTokens : 0,
          outputTokens: typeof d.outputTokens === 'number' ? d.outputTokens : 0,
          cacheReadTokens: typeof d.cacheReadTokens === 'number' ? d.cacheReadTokens : 0,
          cacheWriteTokens: typeof d.cacheWriteTokens === 'number' ? d.cacheWriteTokens : 0,
          totalTokens: typeof d.totalTokens === 'number' ? d.totalTokens : 0,
          cost: typeof d.cost === 'number' ? d.cost : 0,
        });
        if (d.stopReason === 'error') {
          anomalies.push(`主控模型调用异常（seq=${evt.seq}${typeof d.errorMessage === 'string' ? `: ${d.errorMessage}` : ''}）`);
        }
        break;
      }
      case 'tool_call': {
        const name = typeof d.toolName === 'string' ? d.toolName : 'unknown';
        const callId = typeof d.toolCallId === 'string' ? d.toolCallId : `${name}:${evt.seq}`;
        pendingToolStart.set(callId, { name, at: evt.at });
        const bucket = toolCalls.get(name) ?? { calls: 0, errors: 0, durations: [] };
        bucket.calls += 1;
        toolCalls.set(name, bucket);
        mainUsage = addUsageTotals(mainUsage, { toolCalls: 1 });
        break;
      }
      case 'tool_result': {
        const name = typeof d.toolName === 'string' ? d.toolName : 'unknown';
        const callId = typeof d.toolCallId === 'string' ? d.toolCallId : undefined;
        const started = callId ? pendingToolStart.get(callId) : undefined;
        if (callId) pendingToolStart.delete(callId);
        const bucket = toolCalls.get(name) ?? { calls: 0, errors: 0, durations: [] };
        if (started) {
          const rawMs = Math.max(0, evt.at - started.at);
          let overlapMs = 0;
          for (const iv of promptIntervals) {
            const ovStart = Math.max(started.at, iv.start);
            const ovEnd = Math.min(evt.at, iv.end);
            if (ovEnd > ovStart) overlapMs += ovEnd - ovStart;
          }
          bucket.durations.push(Math.max(0, rawMs - overlapMs));
        }
        if (d.isError === true) {
          bucket.errors += 1;
          anomalies.push(`工具 ${name} 返回错误（seq=${evt.seq}）`);
        }
        toolCalls.set(name, bucket);
        break;
      }
      case 'ui_prompt_open': {
        const promptId = typeof d.promptId === 'string' ? d.promptId : `p-${evt.seq}`;
        promptOpenedAt.set(promptId, evt.at);
        promptsTotal += 1;
        const rawTitle = typeof d.title === 'string' ? d.title : '';
        const normTitle = rawTitle.split(/\r?\n/)[0]?.trim().slice(0, 80);
        if (normTitle) {
          promptTitleCounts.set(normTitle, (promptTitleCounts.get(normTitle) ?? 0) + 1);
        }
        break;
      }
      case 'ui_prompt_resolved': {
        const promptId = typeof d.promptId === 'string' ? d.promptId : '';
        const opened = promptOpenedAt.get(promptId);
        if (opened !== undefined) {
          uiWaitMs += Math.max(0, evt.at - opened);
          promptIntervals.push({ start: opened, end: evt.at });
          promptOpenedAt.delete(promptId);
        }
        const source = typeof d.source === 'string' ? d.source : 'unknown';
        promptsBySource[source] = (promptsBySource[source] ?? 0) + 1;
        break;
      }
      case 'warp_dispatched': {
        const taskId = typeof d.taskId === 'string' ? d.taskId : `w-${evt.seq}`;
        const name = typeof d.name === 'string' ? d.name : 'unknown';
        workersByTaskId.set(taskId, {
          name,
          taskId,
          mode: typeof d.mode === 'string' ? d.mode : undefined,
          status: 'dispatched',
        });
        break;
      }
      case 'warp_reported': {
        const taskId = typeof d.taskId === 'string' ? d.taskId : `w-${evt.seq}`;
        const name = typeof d.name === 'string' ? d.name : 'unknown';
        const existing = workersByTaskId.get(taskId) ?? { name, taskId, status: 'dispatched' };
        const status = typeof d.status === 'string' ? d.status : '已回报';
        const progress = d.progress as TaskProgress | undefined;
        const usage = d.usage as WorkerUsageMetrics | undefined;
        const durationMs = typeof d.durationMs === 'number' ? d.durationMs : usage?.durationMs;
        existing.status = status;
        if (progress) existing.progress = progress;
        if (durationMs !== undefined) existing.durationMs = durationMs;
        if (usage) {
          existing.usage = usage;
          workerUsage = addUsageTotals(workerUsage, {
            turns: usage.turns ?? 0,
            toolCalls: usage.toolCalls ?? 0,
            inputTokens: usage.inputTokens ?? 0,
            outputTokens: usage.outputTokens ?? 0,
            cacheReadTokens: usage.cacheReadTokens ?? 0,
            cacheWriteTokens: usage.cacheWriteTokens ?? 0,
            totalTokens: usage.totalTokens ?? 0,
            cost: usage.cost ?? 0,
          });
        }
        if (typeof d.textPreview === 'string') existing.textPreview = d.textPreview;
        workersByTaskId.set(taskId, existing);
        if (status === '失败' || status === '已中止') {
          anomalies.push(`成员 ${name} 任务 ${taskId} 异常结束：${status}`);
        } else if (progress && progress.state !== 'completed') {
          anomalies.push(`成员 ${name} 任务 ${taskId} 未完全完成：${progress.state}（${progress.reason}）`);
        }
        break;
      }
      case 'warp_aborted': {
        const taskId = typeof d.taskId === 'string' ? d.taskId : undefined;
        const name = typeof d.name === 'string' ? d.name : 'unknown';
        const reason = typeof d.reason === 'string' ? d.reason : 'manual';
        if (taskId && workersByTaskId.has(taskId)) {
          const existing = workersByTaskId.get(taskId)!;
          existing.abortedReason = reason;
          if (existing.status === 'dispatched') existing.status = '已中止';
        }
        if (reason === 'crashed' || reason === 'timeout') {
          anomalies.push(`成员 ${name} 触发看门狗回收（${reason}）`);
        }
        break;
      }
      case 'plan_stage_change': {
        const stage = typeof d.status === 'string' ? d.status : undefined;
        if (stage && stagesVisited[stagesVisited.length - 1] !== stage) {
          stagesVisited.push(stage);
        }
        lastPlanData = d;
        break;
      }
      case 'error': {
        const msg = typeof d.message === 'string' ? d.message : '未知错误';
        anomalies.push(`控制面错误（seq=${evt.seq}）：${msg}`);
        break;
      }
      default:
        break;
    }
  }

  if (activeSince !== undefined) {
    agentActiveMs += Math.max(0, endAt - activeSince);
  }
  if (promptOpenedAt.size > 0) {
    anomalies.push(`仍有 ${promptOpenedAt.size} 个未响应的 UI 弹窗`);
  }

  const stageCounts = new Map<string, number>();
  for (const s of stagesVisited) {
    stageCounts.set(s, (stageCounts.get(s) ?? 0) + 1);
  }
  for (const [stage, count] of stageCounts.entries()) {
    if (count > 1) {
      anomalies.push(`计划阶段发生回退震荡：${stage} 出现 ${count} 次`);
    }
  }
  for (const [title, count] of promptTitleCounts.entries()) {
    if (count > 1) {
      anomalies.push(`同类 UI 弹窗重复触发 ${count} 次：${title}`);
    }
  }

  const byTool: ToolEvalSummary[] = [...toolCalls.entries()]
    .map(([name, b]) => {
      const avg = b.durations.length ? Math.round(b.durations.reduce((s, v) => s + v, 0) / b.durations.length) : undefined;
      const max = b.durations.length ? Math.max(...b.durations) : undefined;
      return {
        name,
        calls: b.calls,
        errors: b.errors,
        ...(avg !== undefined ? { avgDurationMs: avg } : {}),
        ...(max !== undefined ? { maxDurationMs: max } : {}),
      };
    })
    .sort((a, b) => b.calls - a.calls);

  const workerItems = [...workersByTaskId.values()];
  let workersCompleted = 0;
  let workersFailedOrAborted = 0;
  let workersPartialOrBlocked = 0;
  let workersReported = 0;
  for (const w of workerItems) {
    if (w.status !== 'dispatched') workersReported += 1;
    if (w.status === '失败' || w.status === '已中止') {
      workersFailedOrAborted += 1;
    } else if (w.status === '已回报') {
      if (!w.progress || w.progress.state === 'completed') workersCompleted += 1;
      else workersPartialOrBlocked += 1;
    }
  }

  const workerDurations = workerItems
    .filter((w): w is WorkerEvalSummary & { durationMs: number } => typeof w.durationMs === 'number' && w.durationMs > 0)
    .sort((a, b) => a.durationMs - b.durationMs);
  if (workerDurations.length >= 3) {
    const medianMs = workerDurations[Math.floor(workerDurations.length / 2)].durationMs;
    const slowest = workerDurations[workerDurations.length - 1];
    if (slowest.durationMs > 60_000 && medianMs > 0 && slowest.durationMs > medianMs * 2) {
      anomalies.push(
        `长尾成员耗时显著偏高：${slowest.name}（${(slowest.durationMs / 1000).toFixed(1)}s，中位数 ${(medianMs / 1000).toFixed(1)}s）`,
      );
    }
  }

  const planInfo = buildPlanEval(livePlan, lastPlanData);

  return {
    version: 1,
    sessionId: meta.sessionId,
    evaluatedAt: now,
    meta: {
      cwd: meta.cwd,
      launchMode: meta.launchMode,
      createdAt: meta.createdAt,
      ...(meta.startedAt ? { startedAt: meta.startedAt } : {}),
      ...(meta.stoppedAt ? { stoppedAt: meta.stoppedAt } : {}),
      ...(meta.model ? { model: meta.model } : {}),
      ...(meta.provider ? { provider: meta.provider } : {}),
      ...(meta.thinking ? { thinking: meta.thinking } : {}),
      ...(meta.tags?.length ? { tags: meta.tags } : {}),
    },
    timeline: {
      wallDurationMs,
      agentActiveMs,
      uiWaitMs,
      eventCount: events.length,
      commandsSent,
      stagesVisited,
    },
    usage: {
      main: mainUsage,
      workers: workerUsage,
      combined: addUsageTotals(mainUsage, workerUsage),
    },
    tools: {
      totalCalls: mainUsage.toolCalls,
      totalErrors: byTool.reduce((s, t) => s + t.errors, 0),
      byTool,
    },
    prompts: {
      total: promptsTotal,
      bySource: promptsBySource,
      pending: promptOpenedAt.size,
    },
    workers: {
      dispatched: workerItems.length,
      reported: workersReported,
      completed: workersCompleted,
      failedOrAborted: workersFailedOrAborted,
      partialOrBlocked: workersPartialOrBlocked,
      items: workerItems,
    },
    ...(planInfo ? { plan: planInfo } : {}),
    anomalies,
  };
}

function buildPlanEval(
  livePlan?: PlanSnapshot,
  lastPlanData?: Record<string, unknown>,
): ControlEvaluationReport['plan'] | undefined {
  if (livePlan?.active && livePlan.plan) {
    const docs = Object.entries(livePlan.plan.documents).map(([kind, filePath]) => {
      let bytes: number | undefined;
      try {
        if (existsSync(filePath)) bytes = statSync(filePath).size;
      } catch { /* ignore */ }
      return { kind, path: filePath, ...(bytes !== undefined ? { bytes } : {}) };
    });
    const advisory = livePlan.grants?.advisory;
    return {
      id: livePlan.plan.id,
      goal: livePlan.plan.goal,
      finalStatus: livePlan.plan.status,
      documents: docs,
      ...(advisory ? {
        advisoryMembers: advisory.members.length,
        advisoryReported: advisory.members.filter(m => m.status === 'reported').length,
      } : {}),
    };
  }
  if (!lastPlanData) return undefined;
  const rawDocs = lastPlanData.documents && typeof lastPlanData.documents === 'object'
    ? (lastPlanData.documents as Record<string, string>)
    : {};
  const docs = Object.entries(rawDocs).map(([kind, filePath]) => {
    let bytes: number | undefined;
    try {
      if (typeof filePath === 'string' && existsSync(filePath)) bytes = statSync(filePath).size;
    } catch { /* ignore */ }
    return { kind, path: String(filePath), ...(bytes !== undefined ? { bytes } : {}) };
  });
  return {
    ...(typeof lastPlanData.planId === 'string' ? { id: lastPlanData.planId } : {}),
    ...(typeof lastPlanData.goal === 'string' ? { goal: lastPlanData.goal } : {}),
    ...(typeof lastPlanData.status === 'string' ? { finalStatus: lastPlanData.status } : {}),
    documents: docs,
  };
}

export function saveEvaluationReport(sessionDir: string, report: ControlEvaluationReport): string {
  const file = join(sessionDir, 'eval.json');
  writeFileSync(file, JSON.stringify(report, null, 2));
  return file;
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  const secs = ms / 1000;
  if (secs < 60) return `${secs.toFixed(1)}s`;
  const mins = Math.floor(secs / 60);
  const rem = Math.round(secs % 60);
  return `${mins}m${rem}s`;
}

export function formatEvaluationMarkdown(report: ControlEvaluationReport): string {
  const lines: string[] = [
    `# Pi-Warp 会话评估报告：${report.sessionId}`,
    '',
    `- 工作目录：${report.meta.cwd}`,
    `- 启动模式：${report.meta.launchMode}${report.meta.model ? ` · 模型：${report.meta.provider ? `${report.meta.provider}/` : ''}${report.meta.model}` : ''}`,
    `- 总耗时：${formatDuration(report.timeline.wallDurationMs)}（Agent 活跃：${formatDuration(report.timeline.agentActiveMs)}，UI 等待：${formatDuration(report.timeline.uiWaitMs)}）`,
    `- 事件数：${report.timeline.eventCount} · 指令数：${report.timeline.commandsSent} · UI 弹窗：${report.prompts.total}（待响应：${report.prompts.pending}）`,
  ];
  if (report.plan) {
    lines.push(`- 规划状态：${report.plan.finalStatus ?? '未知'}${report.plan.goal ? ` · 目标：${report.plan.goal}` : ''}`);
    if (report.timeline.stagesVisited.length) {
      lines.push(`- 阶段轨迹：${report.timeline.stagesVisited.join(' → ')}`);
    }
    if (report.plan.documents.length) {
      lines.push(`- 产出文档：${report.plan.documents.map(d => `${d.kind}(${d.bytes !== undefined ? `${d.bytes}B` : d.path})`).join('、')}`);
    }
  }
  lines.push(
    '',
    '## Token 与费用汇总',
    '',
    '| 范围 | 回合 | 工具调用 | Input | Output | CacheRead | Total Tokens | Cost |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
    `| 主控 | ${report.usage.main.turns} | ${report.usage.main.toolCalls} | ${report.usage.main.inputTokens} | ${report.usage.main.outputTokens} | ${report.usage.main.cacheReadTokens} | ${report.usage.main.totalTokens} | $${report.usage.main.cost.toFixed(4)} |`,
    `| 成员团 | ${report.usage.workers.turns} | ${report.usage.workers.toolCalls} | ${report.usage.workers.inputTokens} | ${report.usage.workers.outputTokens} | ${report.usage.workers.cacheReadTokens} | ${report.usage.workers.totalTokens} | $${report.usage.workers.cost.toFixed(4)} |`,
    `| 合计 | ${report.usage.combined.turns} | ${report.usage.combined.toolCalls} | ${report.usage.combined.inputTokens} | ${report.usage.combined.outputTokens} | ${report.usage.combined.cacheReadTokens} | ${report.usage.combined.totalTokens} | $${report.usage.combined.cost.toFixed(4)} |`,
  );
  if (report.workers.items.length) {
    lines.push(
      '',
      `## 专家/成员团执行明细（完成 ${report.workers.completed}/${report.workers.dispatched}，失败/中止 ${report.workers.failedOrAborted}，部分/阻塞 ${report.workers.partialOrBlocked}）`,
      '',
      '| 成员 | 状态 | 进度 | 耗时 | Tokens | 工具调用 |',
      '| --- | --- | --- | ---: | ---: | ---: |',
    );
    for (const w of report.workers.items) {
      lines.push(`| ${w.name} | ${w.status} | ${w.progress?.state ?? '-'} | ${w.durationMs !== undefined ? formatDuration(w.durationMs) : '-'} | ${w.usage?.totalTokens ?? 0} | ${w.usage?.toolCalls ?? 0} |`);
    }
  }
  if (report.tools.byTool.length) {
    lines.push(
      '',
      `## 工具调用统计（共 ${report.tools.totalCalls} 次，错误 ${report.tools.totalErrors} 次）`,
      '',
      '| 工具 | 调用 | 错误 | 平均耗时 | 最大耗时 |',
      '| --- | ---: | ---: | ---: | ---: |',
    );
    for (const t of report.tools.byTool.slice(0, 15)) {
      lines.push(`| ${t.name} | ${t.calls} | ${t.errors} | ${t.avgDurationMs !== undefined ? formatDuration(t.avgDurationMs) : '-'} | ${t.maxDurationMs !== undefined ? formatDuration(t.maxDurationMs) : '-'} |`);
    }
  }
  if (report.anomalies.length) {
    lines.push('', '## 异常与优化信号', '');
    for (const a of report.anomalies) lines.push(`- ${a}`);
  } else {
    lines.push('', '## 异常与优化信号', '', '- 无异常记录');
  }
  return lines.join('\n');
}

export function compareEvaluations(reports: ControlEvaluationReport[]): ControlComparisonReport {
  return {
    evaluatedAt: Date.now(),
    sessions: reports.map(r => ({
      sessionId: r.sessionId,
      ...(r.meta.model ? { model: r.meta.provider ? `${r.meta.provider}/${r.meta.model}` : r.meta.model } : {}),
      wallDurationMs: r.timeline.wallDurationMs,
      combinedTokens: r.usage.combined.totalTokens,
      combinedCost: r.usage.combined.cost,
      toolCalls: r.tools.totalCalls,
      toolErrors: r.tools.totalErrors,
      workersDispatched: r.workers.dispatched,
      workersCompleted: r.workers.completed,
      workersFailed: r.workers.failedOrAborted,
      promptsTotal: r.prompts.total,
      ...(r.plan?.finalStatus ? { finalPlanStatus: r.plan.finalStatus } : {}),
      anomalyCount: r.anomalies.length,
    })),
  };
}

export function formatComparisonMarkdown(comparison: ControlComparisonReport): string {
  const lines = [
    '# Pi-Warp 多会话对比报告',
    '',
    '| 会话 | 模型 | 耗时 | 总 Tokens | 费用 | 工具(错) | 成员(成/派/败) | 弹窗 | 最终阶段 | 异常 |',
    '| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | ---: |',
  ];
  for (const s of comparison.sessions) {
    lines.push(
      `| ${s.sessionId} | ${s.model ?? '-'} | ${formatDuration(s.wallDurationMs)} | ${s.combinedTokens} | $${s.combinedCost.toFixed(4)} | ${s.toolCalls}(${s.toolErrors}) | ${s.workersCompleted}/${s.workersDispatched}/${s.workersFailed} | ${s.promptsTotal} | ${s.finalPlanStatus ?? '-'} | ${s.anomalyCount} |`,
    );
  }
  return lines.join('\n');
}
