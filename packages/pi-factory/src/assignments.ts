import { Type, type Static } from 'typebox';
import type { ResearchKey } from '../../pi-protocol/index.ts';
import { assignment, runAssignment, scopeAlignment, type Assignment, type Crew } from './experts.ts';
import type { baselineReader } from './research.ts';
import type { Scope } from './git.ts';
import type { DirectorState } from './director.ts';

const text = Type.String({ pattern: '\\S' });
const key = { taskId: text, attempt: Type.Integer({ minimum: 1 }) };
export const delegation = Type.Union([
  Type.Object({ kind: Type.Literal('assign'), job: assignment }, { additionalProperties: false }),
  Type.Object({ kind: Type.Literal('accept'), ...key, handoff: text }, { additionalProperties: false }),
  Type.Object({ kind: Type.Literal('reject'), ...key, reason: text }, { additionalProperties: false }),
  Type.Object({ kind: Type.Literal('cancel'), ...key, reason: text }, { additionalProperties: false }),
  Type.Object({ kind: Type.Literal('wait') }, { additionalProperties: false }),
]);
export type Collaboration = { required: boolean; distinct: boolean; shared: string[]; jobs: Assignment[] };
export type TeamHost = Crew & {
  primary: string; runId: string; signal: AbortSignal; charge: (job: Assignment) => void;
};
export const teamInstructions = `委派由你决定。team.required 时须至少验收一份独立报告，distinct 时须验收不同于主控的模型贡献。只选 models 中 compatible 的完整 provider/model，结合能力和额度选择。
{"kind":"delegate","targets":["原文"],"actions":[{"kind":"assign","job":{"mode":"investigate","model":"provider/model","question":"问题","inputs":["线索"],"acceptance":"验收条件","maxRequests":3,"dependsOn":[]}}]}。按序处理，一次可验收、撤销和派出多项，无依赖并行。新任务编号从 nextTaskId 顺增；依赖写 [{"taskId":"T1","attempt":1}]，仅整体验收后放行。investigate 至少2次；challenge 仅可用不同于主控的模型复核已验收证据，至少1次。remaining 是扣除所有成员预留后的余额，本次决定也消耗一次；另留综合核验两次及每层裁决一次。退回后可在 job 加 retry 指定旧 taskId。
核实 reported 报告所附原文后用 {"kind":"accept","taskId":"任务号","attempt":1,"handoff":"已核实结论和限制"} 或 {"kind":"reject","taskId":"任务号","attempt":1,"reason":"反例和待补问题"}，多份可一起裁决。部分成立不得整体验收，须拆分任务重新绑定。撤销在途用 cancel 加 taskId、attempt、reason。派工后自动等待回报；有新动作需要等待时可用 {"kind":"wait"}。在途或待验收时不得 finish。`;

export function satisfied(team: Collaboration, primary: string) {
  return !team.required || team.jobs.some(j => j.status === 'accepted' && (!team.distinct || j.model !== primary));
}
export async function candidates(host: TeamHost, paths: string[]) {
  return (await host.candidates()).flatMap(c => {
    const scope = host.scopes[`${c.provider}/${c.model}`];
    return scope ? [{ ...c, scopeAlignment: scopeAlignment(paths, scope) }] : [];
  });
}
const same = (a: ResearchKey, b: ResearchKey) => a.taskId === b.taskId && a.attempt === b.attempt;
const active = (j: Assignment) => j.status === 'queued' || j.status === 'running';
const pending = (j: Assignment) => active(j) || j.status === 'reported';
const label = (j: ResearchKey) => `${j.taskId}#${j.attempt}`;

// Attempts are appended after their prerequisites. Independent reports share one verdict request.
export function reservations(jobs: Assignment[]) {
  const levels = new Map<string, number>();
  let members = 0, verdicts = 0;
  for (const j of jobs) {
    if (!pending(j)) continue;
    if (active(j)) members += j.maxRequests - j.used;
    const level = 1 + Math.max(0, ...(j.dependsOn ?? []).map(k => levels.get(label(k)) ?? 0));
    levels.set(label(j), level);
    verdicts = Math.max(verdicts, level);
  }
  return { members, verdicts };
}

// A paid in-flight request has no recoverable result. Its dependants cannot inherit a later attempt.
export function recoverTeam(team: Collaboration) {
  for (const job of team.jobs) {
    if (job.status === 'running') job.status = 'interrupted';
    if (job.status !== 'queued') continue;
    if (job.dependsOn?.some(key => !team.jobs.some(p => same(p, key) && (pending(p) || p.status === 'accepted')))) {
      job.status = 'cancelled';
      job.reason = '前置尝试未通过或中断';
    }
  }
}

export function coordinator(input: {
  repo: string; base: string; scope: Scope; state: DirectorState; remaining: () => number;
  event: (text: string, job?: Assignment) => void; save: () => void;
}, reader: ReturnType<typeof baselineReader>, host: TeamHost, team: Collaboration) {
  const { state, save, event, remaining } = input;
  const { jobs } = team;
  const local = new Set<Assignment>();
  let wake: (() => void) | undefined;
  let queue: ReturnType<Crew['open']> | undefined;
  let closing = false;
  let waitForAll = false;
  const lookup = (k: ResearchKey) => jobs.find(j => same(k, j));
  const parents = (j: Assignment) => (j.dependsOn ?? []).map(k => {
    const parent = lookup(k);
    if (!parent) throw new Error(`缺少前置任务 ${label(k)}`);
    return parent;
  });
  function record(job: Assignment, summary: string) {
    save();
    event(`${label(job)} · ${job.model} · ${summary}`, job);
  }
  function cancel(job: Assignment, reason: string) {
    if (!active(job)) return;
    job.status = 'cancelled';
    job.reason = reason;
    record(job, `已撤销 · ${reason}`);
    if (local.has(job)) queue!.cancel(job);
  }
  function schedule() {
    for (const job of jobs) {
      if (job.status !== 'queued') continue;
      const unmet = parents(job).filter(p => p.status !== 'accepted');
      if (unmet.some(p => !pending(p))) {
        cancel(job, '前置任务未通过');
        continue;
      }
      // Reports restored from disk are not tasks in this Swarm instance.
      if (local.has(job) || unmet.some(p => !local.has(p))) continue;
      queue ??= host.open(host.runId, { run, notify });
      local.add(job);
      queue.enqueue({ taskId: job.taskId, attempt: job.attempt,
        dependsOn: unmet.map(({ taskId, attempt }) => ({ taskId, attempt })) });
    }
  }
  function notify(key: ResearchKey, outcome: string) {
    const job = lookup(key)!;
    if (!closing && !host.signal.aborted) {
      if (outcome === 'cancelled' && active(job)) cancel(job, '前置任务未通过');
      if (outcome === 'failed' && active(job)) {
        job.status = 'blocked';
        job.reason = '成员执行失败';
        save();
      }
      schedule();
    }
    wake?.();
  }
  async function run(key: ResearchKey, signal: AbortSignal): Promise<'reported' | 'blocked' | 'cancelled'> {
    const job = lookup(key)!;
    const combined = AbortSignal.any([host.signal, signal]);
    job.status = 'running';
    record(job, job.question);
    try {
      const { refs } = reader.evidence();
      const handoff = jobs.filter(j => j.status === 'accepted' && (job.mode === 'challenge' ||
        job.inputs.includes(j.taskId) || job.dependsOn?.some(k => same(k, j))))
        .map(j => ({ finding: j.handoff!, lines: Object.fromEntries(j.report!.evidence.map(ref => [ref, refs.get(ref)!])) }));
      const result = await runAssignment({ ...input, primary: host.primary, crew: host, job, signal: combined,
        remaining: () => remaining() - reservations(jobs).members + job.maxRequests - job.used,
        handoff, charge: () => host.charge(job) });
      combined.throwIfAborted();
      if (result.kind === 'blocked') {
        job.reason = result.reason;
        job.status = 'blocked';
      } else {
        reader.read([...new Set(result.evidence.map(ref => ref.slice(0, ref.lastIndexOf(':'))))]);
        state.paths = [...reader.files.keys()];
        job.report = result;
        job.status = 'reported';
      }
    } catch (error) {
      if (!active(job)) return 'cancelled';
      job.status = combined.aborted ? 'interrupted' : 'blocked';
      job.reason = error instanceof Error ? error.message : String(error);
    }
    record(job, `${job.status === 'reported' ? '待验收' : job.status === 'interrupted' ? '已中断' : '受阻'} · ${job.used}/${job.maxRequests}`);
    return job.status === 'reported' ? 'reported' : 'blocked';
  }
  function act(action: Static<typeof delegation>, visible: Set<Assignment>) {
    if (action.kind === 'wait') {
      if (!jobs.some(j => j.status === 'running') && !jobs.some(j => j.status === 'reported' && !visible.has(j)))
        throw new Error('没有在途任务，请裁决已有报告');
      waitForAll = true;
      return;
    }
    if (action.kind !== 'assign') {
      const job = lookup(action);
      if (!job) throw new Error('任务或尝试已失效');
      if (action.kind === 'cancel') {
        if (!active(job)) throw new Error('只能撤销排队或在途任务');
        cancel(job, action.reason);
      } else {
        if (!visible.has(job) || job.status !== 'reported') throw new Error('本轮未收到对应待验收报告');
        if (action.kind === 'accept') {
          job.status = 'accepted';
          job.handoff = action.handoff;
        } else {
          job.status = 'rejected';
          job.reason = action.reason;
        }
        record(job, `${action.kind} · ${job.handoff ?? job.reason}`);
        if (local.has(job)) queue!.decide(job, action.kind);
      }
      schedule();
      return;
    }
    const spec = action.job;
    const prior = jobs.findLast(j => j.taskId === spec.retry);
    if (spec.retry && (!prior || !['rejected', 'blocked', 'interrupted', 'cancelled'].includes(prior.status)))
      throw new Error('只能续派已经终止的尝试');
    const job: Assignment = { ...spec, taskId: prior?.taskId ?? `T${jobs.length + 1}`,
      attempt: (prior?.attempt ?? 0) + 1, status: 'queued', used: 0 };
    const deps = parents(job);
    if (deps.some(p => !pending(p) && p.status !== 'accepted')) throw new Error('不能依赖未通过的任务');
    if (spec.mode === 'investigate' && spec.maxRequests < 2) throw new Error('调查至少需要两次请求');
    if (spec.mode === 'challenge' && (spec.model === host.primary || (!deps.length && !jobs.some(j => j.status === 'accepted'))))
      throw new Error('复核需要不同模型及已验收的证据');
    const { members, verdicts } = reservations([...jobs, job]);
    if (remaining() < members + verdicts + 2) throw new Error(`成员额度不足，含在途、裁决及收尾还需 ${members + verdicts + 2} 次`);
    jobs.push(job);
    record(job, '已登记 · ' + job.question);
    schedule();
  }
  return {
    act, schedule,
    async drainRunning() {
      while (jobs.some(j => j.status === 'running')) {
        host.signal.throwIfAborted();
        await new Promise<void>(resolve => { wake = resolve; });
        wake = undefined;
      }
      host.signal.throwIfAborted();
    },
    async wait() {
      const all = waitForAll;
      waitForAll = false;
      while (jobs.some(active)) {
        host.signal.throwIfAborted();
        const { members, verdicts } = reservations(jobs);
        const spare = remaining() - members - verdicts - 2;
        if (jobs.some(j => j.status === 'reported') && ((!all && spare > 0) || !jobs.some(j => j.status === 'running'))) return;
        await new Promise<void>(resolve => { wake = resolve; });
        wake = undefined;
      }
      host.signal.throwIfAborted();
    },
    close() { closing = true; return queue?.close(); },
  };
}
