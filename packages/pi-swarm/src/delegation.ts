import { Type, type Static } from 'typebox';
import type { LaunchOptions } from './launcher.ts';
import type { RecordItem } from './protocol.ts';

const text = Type.String({ pattern: '\\S' });
export const rootParams = Type.Object({
  action: Type.Union([Type.Literal('start'), Type.Literal('end')]),
  goal: Type.Optional(text), constraints: Type.Optional(text), acceptance: Type.Optional(text),
  estimate: Type.Optional(Type.String({ pattern: '\\S', description: '预计人数和模型' })),
  development: Type.Optional(Type.Boolean()), rootId: Type.Optional(text),
}, { additionalProperties: false });
export const contextFields = {
  rootId: Type.Optional(Type.String({ description: '非规划派工必填，来自 agent_root' })),
  previousTaskId: Type.Optional(Type.String({ description: '补取或返工的原尝试，不作为通过依赖' })),
  inputs: Type.Optional(Type.String({ pattern: '\\S', description: '可读的原文、版本、文件位置及限制' })),
  acceptance: Type.Optional(Type.String({ pattern: '\\S', description: '本次分工的产物和验收点' })),
  requiredBaseSha: Type.Optional(Type.String({ pattern: '^[a-f0-9]{40,64}$', description: '代码交接时必须可见的提交' })),
};
const contextSchema = Type.Object(contextFields);
export type TaskContext = Static<typeof contextSchema>;
export type Dispatch = TaskContext & {
  taskId: string; name: string; task: string; dependsOn: string[]; base?: string; barrier?: boolean;
  launchOptions?: Pick<LaunchOptions, 'mode' | 'model' | 'provider' | 'thinking' | 'tabId' | 'strictMode'> & { autoClose?: boolean };
};
export const decisionParams = Type.Object({
  taskId: text, decision: Type.Union([Type.Literal('accept'), Type.Literal('reject')]),
  evidence: Type.Optional(text), handoff: Type.Optional(text), reason: Type.Optional(text),
}, { additionalProperties: false });
export type Decision = { decision: 'accept'; evidence: string; handoff?: string } | { decision: 'reject'; reason: string };

export function parseDecision(input: Static<typeof decisionParams>): Decision {
  if (input.decision === 'accept') {
    if (!input.evidence?.trim() || input.reason !== undefined) throw new Error('通过须提供 evidence，不可填写否决理由');
    return { decision: 'accept', evidence: input.evidence, handoff: input.handoff };
  }
  if (!input.reason?.trim() || input.evidence !== undefined || input.handoff !== undefined) throw new Error('否决只填写 reason');
  return { decision: 'reject', reason: input.reason };
}

export function reviewable(item: RecordItem) {
  return !item.retired && item.report?.status === '已回报' && (!item.report.progress || item.report.progress.state === 'completed');
}

export function verdict(item: RecordItem) {
  if (!item.rootId) return '';
  if (item.retired) return `仅留档：${item.retired}`;
  if (item.decision?.decision === 'reject') return `已否决：${item.decision.reason}`;
  if (item.decision?.decision === 'accept') return `验收通过：${item.decision.evidence}`;
  return reviewable(item) ? '待主控验收' : '';
}

export function dependencyInput(job: Dispatch, history: Map<string, RecordItem>, queue: Map<string, Dispatch>) {
  const accepted: string[] = [];
  for (const id of job.dependsOn) {
    const item = history.get(id);
    const dep = item ?? queue.get(id);
    if (!dep) throw new Error(`依赖任务不存在：${id}`);
    if (!job.rootId || dep.rootId !== job.rootId) throw new Error(`依赖不属于当前根任务：${id}`);
    if (!item) continue;
    if (item.retired || item.decision?.decision === 'reject' || (item.report && !reviewable(item))) {
      throw new Error(`依赖任务 ${id} 已失败或未通过验收`);
    }
    if (!item.decision) continue;
    const { handoff, evidence } = item.decision;
    if (!handoff && !job.inputs) throw new Error(`缺少 ${id} 的交接材料，请在 inputs 补充来源与限制`);
    accepted.push(`前置 ${id}：${handoff ?? job.inputs}\n核实依据：${evidence}`);
  }
  if (accepted.length !== job.dependsOn.length) return undefined;
  return [...accepted, job.task].join('\n\n');
}
