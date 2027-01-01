import { Type, type Static } from 'typebox';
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
]);
export type Collaboration = { required: boolean; distinct: boolean; shared: string[]; jobs: Assignment[] };
export type TeamHost = Crew & {
  primary: string; runId: string; signal: AbortSignal; charge: (job: Assignment) => void;
};
export const teamInstructions = `委派由你决定，不按固定角色或轮次。team.required 时须至少验收一份独立报告，distinct 时须有不同于主控的模型参与并获验收。只选 models 中 compatible 的完整 provider/model，结合能力和剩余额度选择。每轮一个动作，例：
{"kind":"delegate","targets":["原文"],"action":{"kind":"assign","job":{"mode":"investigate","model":"provider/model","question":"问题","inputs":["线索"],"acceptance":"验收条件","maxRequests":3}}}。investigate 至少2次；challenge 仅可用不同于主控的模型对已验收证据找反例，至少1次。预留派工后成员上限加裁决、综合、核验三次。退回后可在 job 加 retry 指定旧 taskId。
收到 reported 后必须先核实所附原文，再独占裁决：同一 delegate 的 action 改为 {"kind":"accept","taskId":"任务号","attempt":1,"handoff":"已核实结论和限制"} 或 {"kind":"reject","taskId":"任务号","attempt":1,"reason":"反例和待补问题"}。仅部分成立不得整体验收，未验收报告不能用于交付。`;

export function satisfied(team: Collaboration, primary: string) {
  return !team.required || team.jobs.some(j => j.status === 'accepted' && (!team.distinct || j.model !== primary));
}

export async function candidates(host: TeamHost, paths: string[]) {
  return (await host.candidates()).flatMap(c => {
    const scope = host.scopes[`${c.provider}/${c.model}`];
    return scope ? [{ ...c, scopeAlignment: scopeAlignment(paths, scope) }] : [];
  });
}

export function coordinator(input: {
  repo: string; base: string; scope: Scope; state: DirectorState; remaining: () => number;
  event: (text: string) => void; save: () => void;
}, reader: ReturnType<typeof baselineReader>, host: TeamHost, team: Collaboration) {
  const { state, save, event, remaining } = input;
  const { jobs } = team;
  const local = new Set<Assignment>();
  let wake: () => void;
  let queue: ReturnType<Crew['open']> | undefined;
  const open = () => host.open(host.runId, {
    async run(key, signal) {
      const job = jobs.find(j => j.taskId === key.taskId && j.attempt === key.attempt)!;
      const combined = AbortSignal.any([host.signal, signal]);
      try {
        const { refs } = reader.evidence();
        const handoff = jobs.filter(j => j.status === 'accepted' && (job.mode === 'challenge' || job.inputs.includes(j.taskId)))
          .map(j => ({ finding: j.handoff!, lines: Object.fromEntries(j.report!.evidence.map(ref => [ref, refs.get(ref)!])) }));
        const result = await runAssignment({ ...input, primary: host.primary, crew: host, job, signal: combined,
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
        job.status = combined.aborted ? 'interrupted' : 'blocked';
        job.reason = error instanceof Error ? error.message : String(error);
      }
      save();
      event(`${job.taskId}#${job.attempt} · ${job.model} · ${job.status === 'reported' ? '待验收' : job.status === 'interrupted' ? '已中断' : '受阻'} · ${job.used}/${job.maxRequests}`);
      return job.status === 'reported' ? 'reported' : 'blocked';
    },
    notify() { wake(); },
  });
  return {
    close: () => queue?.close(),
    async act(action: Static<typeof delegation>) {
      const pending = jobs.find(j => j.status === 'reported');
      if (action.kind !== 'assign') {
        if (!pending || pending.taskId !== action.taskId || pending.attempt !== action.attempt)
          throw new Error('没有对应的待验收尝试');
        if (action.kind === 'accept') {
          pending.status = 'accepted';
          pending.handoff = action.handoff;
        } else {
          pending.status = 'rejected';
          pending.reason = action.reason;
        }
        save();
        if (local.has(pending)) queue!.decide(pending, action.kind);
        event(`${pending.taskId}#${pending.attempt} · ${action.kind} · ${pending.handoff ?? pending.reason}`);
        return;
      }
      if (pending) throw new Error('请先裁决待验收报告');
      const spec = action.job;
      if (spec.mode === 'investigate' && spec.maxRequests < 2) throw new Error('调查至少需要两次请求');
      if (spec.mode === 'challenge' && (spec.model === host.primary || !jobs.some(j => j.status === 'accepted')))
        throw new Error('复核需要不同模型及已验收的证据');
      if (remaining() < spec.maxRequests + 3) throw new Error('成员额度不足，须另留裁决、综合、核验三次');
      const prior = jobs.findLast(j => j.taskId === spec.retry);
      if (spec.retry && (!prior || !['rejected', 'blocked', 'interrupted'].includes(prior.status)))
        throw new Error('只能续派被退回、受阻或中断的任务');
      const job: Assignment = { ...spec, taskId: prior?.taskId ?? `T${jobs.length + 1}`,
        attempt: (prior?.attempt ?? 0) + 1, status: 'running', used: 0 };
      jobs.push(job);
      local.add(job);
      save();
      event(`${job.taskId}#${job.attempt} · ${job.model} · ${job.question}`);
      const done = new Promise<void>(resolve => { wake = resolve; });
      queue ??= open();
      queue.enqueue({ taskId: job.taskId, attempt: job.attempt, dependsOn: [] });
      await done;
      host.signal.throwIfAborted();
      if (job.status === 'running') throw new Error('成员结果未能保存');
    },
  };
}
