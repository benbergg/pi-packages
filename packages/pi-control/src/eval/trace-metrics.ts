import type { WarpReportedEvent } from 'pi-protocol';
import {
  addUsageTotals,
  emptyUsageTotals,
  type ControlEvaluationReport,
  type ControlSessionMeta,
  type ControlTraceEvent,
} from '../types.ts';

/** Integrate observed spans once, even when several prompts, workers and domains overlap. */
export function traceMetrics(meta: ControlSessionMeta, events: ControlTraceEvent[], now: number) {
  const start = meta.startedAt ?? meta.createdAt,
    end = meta.stoppedAt ?? now;
  const timeline: ControlEvaluationReport['timeline'] = {
    wallDurationMs: Math.max(0, end - start),
    agentActiveMs: 0,
    factoryActiveMs: 0,
    domainActiveMs: {},
    activeMs: 0,
    uiWaitMs: 0,
    eventCount: events.length,
    commandsSent: 0,
    stagesVisited: [],
  };
  const prompts: ControlEvaluationReport['prompts'] = {
    total: 0,
    pending: 0,
    bySource: {},
    pages: 0,
    cancellations: 0,
    redesigns: 0,
  };
  const open = new Set<string>(),
    pendingWorkers = new Set<string>(),
    titles = new Map<string, number>();
  const workers = new Map<string, ControlEvaluationReport['workers']['items'][number]>();
  const tools = new Map<string, { name: string; calls: number; errors: number; durations: number[] }>(),
    calls = new Map<string, number>();
  const anomalies: string[] = [];
  let last = start,
    agent = false,
    activeDomains = new Set<string>(),
    main = emptyUsageTotals(),
    team = emptyUsageTotals();
  function advance(at: number) {
    const delta = Math.max(0, at - last);
    if (agent) timeline.agentActiveMs += delta;
    for (const name of activeDomains)
      timeline.domainActiveMs[name] = (timeline.domainActiveMs[name] ?? 0) + delta;
    if (open.size) timeline.uiWaitMs += delta;
    if (agent || activeDomains.size || pendingWorkers.size) timeline.activeMs += delta;
    last = at;
  }
  for (const e of events) {
    advance(e.at);
    const d = e.data ?? {};
    const domain = d.domain ?? (e.type === 'factory_phase_change' ? 'factory' : undefined);
    if (typeof domain === 'string') {
      if (d.active) activeDomains.add(domain);
      else activeDomains.delete(domain);
      const phase = d.phase ?? (d.task as { phase?: string } | undefined)?.phase;
      if (typeof phase === 'string' && timeline.stagesVisited.at(-1) !== phase) timeline.stagesVisited.push(phase);
    }
    switch (e.type) {
      case 'command_sent':
        timeline.commandsSent++;
        break;
      case 'agent_start':
        agent = true;
        break;
      case 'agent_settled':
        agent = false;
        if (d.aborted) anomalies.push('主控回合被中止');
        break;
      case 'turn_end':
        main = addUsageTotals(main, { ...d, turns: 1 });
        if (d.stopReason === 'error') anomalies.push(`模型请求失败：${d.errorMessage ?? e.seq}`);
        break;
      case 'ui_prompt_open': {
        open.add(String(d.promptId));
        prompts.total++;
        if (d.isPaged) prompts.pages++;
        else {
          const title = String(d.title);
          titles.set(title, (titles.get(title) ?? 0) + 1);
        }
        break;
      }
      case 'ui_prompt_resolved': {
        open.delete(String(d.promptId));
        const source = String(d.source);
        prompts.bySource[source] = (prompts.bySource[source] ?? 0) + 1;
        if (d.status === 'cancelled' || d.confirmed === false) prompts.cancellations++;
        if (/修改预期|重新设计|补充目标/.test(JSON.stringify(d.answers ?? d.value ?? '')))
          prompts.redesigns++;
        break;
      }
      case 'tool_call':
      case 'tool_result': {
        const name = String(d.toolName),
          key = String(d.toolCallId);
        const t = tools.get(name) ?? { name, calls: 0, errors: 0, durations: [] };
        tools.set(name, t);
        if (e.type === 'tool_call') {
          t.calls++;
          calls.set(key, e.at);
          main = addUsageTotals(main, { toolCalls: 1 });
        } else {
          if (d.isError) t.errors++;
          const began = calls.get(key);
          if (began !== undefined) t.durations.push(e.at - began);
          calls.delete(key);
        }
        break;
      }
      case 'swarm_dispatched':
      case 'warp_dispatched': {
        const taskId = String(d.taskId);
        pendingWorkers.add(taskId);
        workers.set(taskId, { name: String(d.name), taskId, mode: String(d.mode), status: 'dispatched' });
        break;
      }
      case 'swarm_reported':
      case 'warp_reported': {
        const w = d as unknown as WarpReportedEvent;
        pendingWorkers.delete(w.taskId);
        const row = workers.get(w.taskId) ?? { taskId: w.taskId, name: w.name, status: '已回报' };
        Object.assign(row, {
          status: w.status ?? '已回报',
          progress: w.progress,
          usage: w.usage,
          durationMs: w.durationMs ?? w.usage?.durationMs,
        });
        workers.set(w.taskId, row);
        if (w.usage) team = addUsageTotals(team, w.usage);
        if (w.status === '失败' || w.status === '已中止') anomalies.push(`成员 ${w.name} ${w.status}`);
        break;
      }
      case 'swarm_aborted':
      case 'warp_aborted': {
        const id = String(d.taskId);
        pendingWorkers.delete(id);
        const w = workers.get(id);
        if (w) {
          w.status = '已中止';
          w.abortedReason = String(d.reason);
        }
        if (d.reason === 'timeout' || d.reason === 'crashed') anomalies.push(`成员 ${d.name} ${d.reason}`);
        break;
      }
      case 'notify':
        if (d.type === 'error') anomalies.push(`错误通知：${d.message}`);
        break;
      case 'error':
        anomalies.push(String(d.message));
        break;
    }
  }
  advance(end);
  prompts.pending = open.size;
  if (open.size) anomalies.push(`仍有 ${open.size} 个弹窗待响应`);
  for (const [title, n] of titles) if (n >= 5) anomalies.push(`重复弹窗 ${n} 次：${title.split('\n')[0]}`);
  const byTool = [...tools.values()].map(({ durations, ...t }) => ({
    ...t,
    ...(durations.length
      ? {
          avgDurationMs: Math.round(durations.reduce((a, b) => a + b, 0) / durations.length),
          maxDurationMs: Math.max(...durations),
        }
      : {}),
  }));
  const totalErrors = byTool.reduce((sum, t) => sum + t.errors, 0);
  if (totalErrors / Math.max(1, main.toolCalls) > 0.2)
    anomalies.push(`工具错误率超过 20%：${totalErrors}/${main.toolCalls}`);
  const items = [...workers.values()];
  const completed = items.filter(
    (w) => w.status === '已回报' && (!w.progress || w.progress.state === 'completed'),
  ).length;
  return {
    timeline,
    prompts,
    anomalies,
    usage: { main, workers: team, combined: addUsageTotals(main, team) },
    tools: { totalCalls: main.toolCalls, totalErrors, byTool },
    workers: {
      items,
      dispatched: items.length,
      reported: items.filter((w) => w.status !== 'dispatched').length,
      completed,
      partialOrBlocked: items.filter((w) => w.progress && w.progress.state !== 'completed').length,
      failedOrAborted: items.filter((w) => w.status === '失败' || w.status === '已中止').length,
    },
  };
}
