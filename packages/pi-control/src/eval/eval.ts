import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { traceMetrics } from './trace-metrics.ts';
import { createRequire } from 'node:module';
import type { DomainObserver } from 'pi-protocol';
import { planObserver } from '../plan-observer.ts';

type Evaluator = Pick<DomainObserver, 'domain' | 'evaluate'>;
// Only the installed workspace chooses executable plugins, never session metadata.
function offlineEvaluators(): Evaluator[] {
  const load = createRequire(import.meta.url);
  const { piDomainObservers }: { piDomainObservers: string[] } = load('../../../../package.json');
  return [planObserver(), ...piDomainObservers.map((entry): Evaluator => load(realpathSync(load.resolve(entry))))];
}
import type {
  ControlEvaluationReport,
  ControlSessionMeta,
  ControlTraceEvent,
  FactoryResult,
} from '../types.ts';
const formatDuration = (ms: number) => (ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`);
export function readTrace(file: string): ControlTraceEvent[] {
  return existsSync(file)
    ? readFileSync(file, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((s) => JSON.parse(s))
    : [];
}
export function evaluateSessionDir(dir: string, evaluators: Iterable<Evaluator> = offlineEvaluators()): ControlEvaluationReport {
  const meta: ControlSessionMeta = JSON.parse(readFileSync(join(dir, 'meta.json'), 'utf8'));
  const events = readTrace(meta.eventsPath);
  const now = Date.now();
  const base = traceMetrics(meta, events, now);
  const { anomalies } = base;
  const suiteError = join(dir, 'suite-error.json');
  if (existsSync(suiteError))
    anomalies.push(`剧本未结算：${JSON.parse(readFileSync(suiteError, 'utf8')).error}`);
  const domains: ControlEvaluationReport['domains'] = Object.create(null);
  for (const observer of evaluators) {
    const name = observer.domain;
    const data = meta.domains?.[name] ?? (name === 'factory' ? { factoryRootDir: meta.factoryRootDir, factoryTaskIds: meta.factoryTaskIds } : {});
    const contribution = observer.evaluate?.(data, events);
    if (!contribution) continue;
    domains[name] = contribution.result;
    if (contribution.activeMs !== undefined) base.timeline.domainActiveMs[name] = contribution.activeMs;
    anomalies.push(...(contribution.anomalies ?? []));
  }
  base.timeline.factoryActiveMs = base.timeline.domainActiveMs.factory ?? 0;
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
    domains,
    tasks: (domains.factory?.tasks as FactoryResult[] | undefined) ?? [],
    factory: domains.factory?.factory as FactoryResult | undefined,
    plan: domains.plan as ControlEvaluationReport['plan'],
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
      tags: r.meta.tags,
      domains: r.domains,
      domainActiveMs: r.timeline.domainActiveMs,
      planStatus: r.plan?.finalStatus,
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
    '| 会话 | 标签 | 领域耗时 | 规划 | 模型 | 耗时 | Tokens | 费用 | 弹窗 | 阶段 | 请求 | 异常 |',
    '|---|---|---|---|---|---:|---:|---:|---:|---|---:|---:|',
    ...c.sessions.map(
      (s) =>
        `| ${s.sessionId} | ${s.tags?.join(', ') ?? '-'} | ${Object.entries(s.domainActiveMs ?? {}).map(([k, ms]) => `${k}: ${formatDuration(ms)}`).join(', ') || '-'} | ${s.planStatus ?? '-'} | ${s.model ?? '-'} | ${formatDuration(s.wallDurationMs)} | ${s.combinedTokens} | ${s.cost} | ${s.prompts} | ${s.finalPhase ?? '-'} | ${s.used ?? '-'}/${s.budget ?? '-'} | ${s.anomalies} |`,
    ),
  ].join('\n');
}
