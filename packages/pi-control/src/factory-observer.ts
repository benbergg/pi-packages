import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  queryFactorySnapshot,
  type FactoryTimelineEntry,
  type EventBusLike,
} from '../../pi-protocol/index.ts';
import type { Task, Intake } from '../../pi-factory/src/controller.ts';
import type { Group } from '../../pi-factory/src/group.ts';
import type { ControlSessionMeta } from './types.ts';

export function factoryObserver(
  events: EventBusLike,
  meta: ControlSessionMeta,
  persist: () => void,
  log: (type: string, data: Record<string, unknown>) => void,
) {
  let previous: string | undefined;
  return () => {
    const snapshot = queryFactorySnapshot(events),
      t = snapshot.task;
    if (t) {
      const key = JSON.stringify([t.id, t.phase, snapshot.active]);
      if (previous !== key) {
        previous = key;
        if (!meta.factoryTaskIds?.includes(t.id)) {
          (meta.factoryTaskIds ??= []).push(t.id);
          meta.factoryRootDir = snapshot.rootDir;
          persist();
        }
        log('factory_phase_change', { task: t, active: snapshot.active });
      }
    }
    return snapshot;
  };
}
export function readFactoryRuns(meta: ControlSessionMeta) {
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
