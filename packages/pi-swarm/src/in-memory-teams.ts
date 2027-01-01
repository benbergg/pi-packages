import { type OpenFactoryTeam, type OpenResearchTeam, type ResearchJob, type ResearchKey, type ResearchOutcome } from 'pi-protocol';
import type { ExpertId, ExpertStage, ExpertOutcome } from 'pi-protocol';

export function factoryProgress(task: string, member: ExpertId, stage: ExpertStage, state: ExpertOutcome | 'running', count: number) {
  const label = { running: '进行中', completed: '已完成', failed: '失败', cancelled: '已取消' };
  return `Factory ${task} · ${member} ${stage === 'proposal' ? '独立提案' : '交叉质疑'} · ${label[state]} · ${count}/4`;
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


type Entry = {
  job: ResearchJob;
  state: 'queued' | 'running' | 'accepted' | ResearchOutcome;
  stop: AbortController;
};

export const openResearchTeam: OpenResearchTeam = (_runId, hooks) => {
  const entries = new Map<string, Entry>();
  const active = new Set<Promise<void>>();
  let closed = false;
  function entry(key: ResearchKey) {
    const item = entries.get(key.taskId);
    if (!item || item.job.attempt !== key.attempt) throw new Error('缺少前置任务或尝试已失效');
    return item;
  }
  function cancel(key: ResearchKey) {
    const item = entry(key);
    if (!['queued', 'running', 'reported'].includes(item.state)) return;
    item.state = 'cancelled';
    item.stop.abort();
    hooks.notify(item.job, 'cancelled');
    cancelChildren(item.job);
  }
  function cancelChildren(key: ResearchKey) {
    for (const child of entries.values())
      if (child.job.dependsOn.some(k => k.taskId === key.taskId && k.attempt === key.attempt)) cancel(child.job);
  }
  function start(item: Entry) {
    if (closed || item.state !== 'queued' || item.job.dependsOn.some(k => entry(k).state !== 'accepted')) return;
    item.state = 'running';
    const running = (async () => {
      let outcome: ResearchOutcome;
      try { outcome = await hooks.run(item.job, item.stop.signal); }
      catch { outcome = 'failed'; }
      if (item.stop.signal.aborted) return;
      item.state = outcome;
      hooks.notify(item.job, outcome);
      if (outcome !== 'reported') cancelChildren(item.job);
    })();
    active.add(running);
    void running.finally(() => active.delete(running));
  }
  return {
    enqueue(job) {
      const prior = entries.get(job.taskId);
      if (closed || !Number.isInteger(job.attempt) || job.attempt < 1 ||
          (prior && (job.attempt <= prior.job.attempt || !['blocked', 'failed', 'cancelled'].includes(prior.state))))
        throw new Error('无效的研究尝试');
      for (const key of job.dependsOn) {
        if (key.taskId === job.taskId || ['blocked', 'failed', 'cancelled'].includes(entry(key).state))
          throw new Error('前置任务未通过');
      }
      const item: Entry = { job, state: 'queued', stop: new AbortController() };
      entries.set(job.taskId, item);
      start(item);
    },
    decide(key, verdict) {
      const item = entry(key);
      if (closed || item.state !== 'reported') throw new Error('任务不在待验收状态');
      if (verdict === 'reject') return cancel(key);
      item.state = 'accepted';
      for (const child of entries.values()) start(child);
    },
    cancel,
    async close() {
      closed = true;
      for (const item of entries.values()) if (item.state === 'running' || item.state === 'queued') cancel(item.job);
      await Promise.all(active);
    },
  };
};
