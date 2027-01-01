import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  queryFactorySnapshot,
  type FactoryTimelineEntry,
  type EventBusLike,
} from 'pi-protocol';
import type { Task, Intake } from './controller.ts';
import type { Group } from './group.ts';
import { PI_EVENTS, PROTOCOL_VERSION, type DomainObserver, type DomainObserverRegistrySlot, type FactoryResult } from 'pi-protocol';

export function registerObserver(events: EventBusLike & { on(name: string, handler: (data: unknown) => void): void }) {
  events?.on?.(PI_EVENTS.DOMAIN_OBSERVERS, data => {
    const slot = data as DomainObserverRegistrySlot;
    if (slot.protocolVersion === PROTOCOL_VERSION) slot.register(factoryObserver(events));
  });
}

export function factoryObserver(events: EventBusLike): DomainObserver {
  let previous: string | undefined;
  const taskIds = new Set<string>();
  let rootDir: string | undefined;
  return {
    domain: 'factory',
    observe() {
      const current = queryFactorySnapshot(events);
      const { task, active, available } = current;
      const snapshot = { domain: 'factory', available, active, phase: task?.phase, summary: { ...current } };
      const key = JSON.stringify([task?.id, task?.phase, active]);
      if (task) {
        taskIds.add(task.id);
        rootDir = current.rootDir;
      }
      if (key === previous || (!task && !previous)) return { snapshot };
      previous = key;
      return { snapshot, changeEvent: { type: 'factory_phase_change', data: { task, active } } };
    },
    collectMeta: () => taskIds.size ? { factoryTaskIds: [...taskIds], factoryRootDir: rootDir } : undefined,
    matchWait(condition, snapshot, pending) {
      if (condition === 'factory-done') return snapshot.available && !!snapshot.summary?.task && !snapshot.active && !pending;
      if (/^factory-phase:.+/.test(condition)) return snapshot.phase === condition.slice(14);
    },
    evaluate,
  };
}

interface FactoryMeta { factoryTaskIds?: string[]; factoryRootDir?: string }
function readFactoryRuns(meta: FactoryMeta) {
  return (meta.factoryTaskIds ?? []).map((id) => {
    if (!meta.factoryRootDir) throw Error(`缺少 ${id} 的 Factory 根目录`);
    const dir = join(meta.factoryRootDir, id);
    const task: Task | Intake | Group = JSON.parse(readFileSync(join(dir, 'task.json'), 'utf8'));
    const path = join(dir, 'timeline.jsonl');
    const timeline: FactoryTimelineEntry[] = existsSync(path)
      ? readFileSync(path, 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((s) => JSON.parse(s))
      : [];
    return { task, timeline, dir };
  });
}

export const domain = 'factory';
export const evaluate: NonNullable<DomainObserver['evaluate']> = (meta, events) => {
  const anomalies: string[] = [];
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
  if (!tasks.length) return;
  const last = events.findLast(e => e.type === 'factory_phase_change' && e.data?.task)?.data?.task as { id: string } | undefined;
  return { result: { tasks, factory: tasks.find(t => t.taskId === last?.id) ?? tasks.at(-1) }, anomalies };
};
