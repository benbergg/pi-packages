import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { traceMetrics } from './trace-metrics.ts';
import { readFactoryRuns } from './factory-observer.ts';
import type {
  ControlEvaluationReport,
  ControlSessionMeta,
  ControlTraceEvent,
  FactoryResult,
} from './types.ts';
const formatDuration = (ms: number) => (ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`);
export function readTrace(file: string): ControlTraceEvent[] {
  return existsSync(file)
    ? readFileSync(file, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((s) => JSON.parse(s))
    : [];
}
export function evaluateSessionDir(dir: string): ControlEvaluationReport {
  const meta: ControlSessionMeta = JSON.parse(readFileSync(join(dir, 'meta.json'), 'utf8'));
  const events = readTrace(meta.eventsPath);
  const now = Date.now();
  const base = traceMetrics(meta, events, now);
  const { anomalies } = base;
  const suiteError = join(dir, 'suite-error.json');
  if (existsSync(suiteError))
    anomalies.push(`剧本未结算：${JSON.parse(readFileSync(suiteError, 'utf8')).error}`);
  const tasks = readFactoryRuns(meta).map(({ task: t, timeline, dir }): FactoryResult => {
    const experts: Record<string, string> = {},
      stageMs: Record<string, number> = {};
    // Attribute elapsed wall time to the most recently observed stage. Do not
    // double count concurrent A/B requests or charge a session tail to a stage.
    for (let i = 0; i < timeline.length; i++) {
      const e = timeline[i];
      if (e.member) experts[`${e.stage}:${e.member}`] = e.action;
      if (timeline[i + 1])
        stageMs[e.stage] =
          (stageMs[e.stage] ?? 0) + Math.max(0, Date.parse(timeline[i + 1].at) - Date.parse(e.at));
    }
    const result: FactoryResult = { taskId: t.id, finalPhase: t.phase, experts, stageMs };
    if (!('kind' in t)) {
      result.used = t.used;
      result.budget = t.budget;
      if (t.budget && t.used !== undefined) result.utilization = t.used / t.budget;
      if (t.budget !== undefined && t.used !== undefined && t.used >= t.budget)
        anomalies.push(`请求预算耗尽：${t.id}`);
    }
    if (t.phase === '阻塞' || t.phase === '已暂停') anomalies.push(`Factory ${t.phase}：${t.reason ?? t.id}`);
    if ('site' in t) {
      Object.assign(result, {
        branch: t.site.branch,
        commit: t.delivery?.commit,
        evidence: t.evidence,
        vortex: t.experiment,
      });
      if (t.evidence && existsSync(join(t.evidence, 'result.json')))
        result.probe = JSON.parse(readFileSync(join(t.evidence, 'result.json'), 'utf8'));
      if (t.evidence && existsSync(join(t.evidence, 'decision.json')))
        result.vortex = JSON.parse(readFileSync(join(t.evidence, 'decision.json'), 'utf8'));
      if (t.phase === '已交付') {
        const receipt = join(dir, 'receipt.json');
        if (!result.commit || !existsSync(receipt)) anomalies.push(`缺少交付提交或回执：${t.id}`);
        else {
          const r = JSON.parse(readFileSync(receipt, 'utf8'));
          if (r.commit !== result.commit || r.branch !== result.branch)
            anomalies.push(`回执与交付不一致：${t.id}`);
        }
        if (!result.probe) anomalies.push(`缺少交付检查结果：${t.id}`);
      }
    }
    return result;
  });
  return {
    ...base,
    version: 2,
    sessionId: meta.sessionId,
    evaluatedAt: now,
    meta: {
      cwd: meta.cwd,
      launchMode: meta.launchMode,
      model: meta.model,
      provider: meta.provider,
      thinking: meta.thinking,
      createdAt: meta.createdAt,
      startedAt: meta.startedAt,
      stoppedAt: meta.stoppedAt,
      tags: meta.tags,
    },
    tasks,
    factory:
      tasks.find(
        (t) =>
          t.taskId ===
          (
            events.findLast((e) => e.type === 'factory_phase_change')?.data?.task as
              | { id: string }
              | undefined
          )?.id,
      ) ?? tasks.at(-1),
  };
}
export function saveEvaluationReport(dir: string, r: ControlEvaluationReport) {
  const file = join(dir, 'eval.json');
  writeFileSync(file, JSON.stringify(r, null, 2), { mode: 0o600 });
  return file;
}
export function compareEvaluations(reports: ControlEvaluationReport[]) {
  return {
    sessions: reports.map((r) => ({
      sessionId: r.sessionId,
      model: r.meta.model,
      wallDurationMs: r.timeline.wallDurationMs,
      combinedTokens: r.usage.combined.totalTokens,
      cost: r.usage.combined.cost,
      prompts: r.prompts.total,
      finalPhase: r.factory?.finalPhase,
      used: r.factory?.used,
      budget: r.factory?.budget,
      anomalies: r.anomalies.length,
    })),
  };
}
export function formatComparisonMarkdown(c: ReturnType<typeof compareEvaluations>) {
  return [
    '| 会话 | 模型 | 耗时 | Tokens | 费用 | 弹窗 | 阶段 | 请求 | 异常 |',
    '|---|---|---:|---:|---:|---:|---|---:|---:|',
    ...c.sessions.map(
      (s) =>
        `| ${s.sessionId} | ${s.model ?? '-'} | ${formatDuration(s.wallDurationMs)} | ${s.combinedTokens} | ${s.cost} | ${s.prompts} | ${s.finalPhase ?? '-'} | ${s.used ?? '-'}/${s.budget ?? '-'} | ${s.anomalies} |`,
    ),
  ].join('\n');
}
