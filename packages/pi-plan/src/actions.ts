import { resolveGovernancePolicy, type CapabilityGrant } from "./governance.ts";
import { reviewOnly } from "./record.ts";
import { childrenOf, type childResults, type TaskReadModel } from "./state.ts";

export type Eligibility = { allowed: true } | { allowed: false; reason: string; next: string };
const allowed = { allowed: true } as const;
const blocked = (reason: string, next: string): Eligibility => ({ allowed: false, reason, next });

export function designConfirmation({ commitment: c }: TaskReadModel): Eligibility {
  if (!c.designPending || !c.documents.design || c.questions.length)
    return blocked("请先保存技术方案并解决待决问题", c.questions.length ? "resolve_questions" : "save_design");
  return allowed;
}

export function designDelivery(task: TaskReadModel): Eligibility {
  const approval = designConfirmation(task);
  if (!approval.allowed) return approval;
  if (!task.delivery.designOnly || childrenOf(task.id).length)
    return blocked('存在实施或拆分交付责任，不能仅确认设计结项', 'review_plan');
  return allowed;
}

export function executionReadiness(task: TaskReadModel): Eligibility {
  if (!task.writable)
    return blocked(`当前规划${task.phase}，不可继续执行或改写；如需补修请先使用 /plan reopen 退回待验收或新建规划`, "reopen");
  if (task.commitment.designPending) return blocked("请先确认技术方案。", "confirm_design");
  if (!task.execution.ready)
    return blocked("请先解决待决问题并提交包含未完成里程碑的实施计划", task.commitment.questions.length ? "resolve_questions" : "propose");
  return allowed;
}

export function formalPlanRequirement({ commitment: c }: TaskReadModel, grantSpec?: CapabilityGrant): Eligibility {
  if (!c.documents.plan && resolveGovernancePolicy({ depth: c.depth, workflow: c.workflow, charter: { mode: c.mode }, grantSpec }).tier === "L3")
    return blocked("L3 范围须先提交正式实施计划审核，未授权。请重议计划，涉及安全或契约变更先确认设计。", "draft_plan");
  return allowed;
}

export function executionAuthorization(task: TaskReadModel, scope: string | undefined, grantSpec: CapabilityGrant | undefined): Eligibility {
  const ready = executionReadiness(task);
  if (!ready.allowed) return ready;
  if (task.execution.confirmOnly) return blocked("计划已确认，无剩余工作，进入待验收，未授予写权限。", "accept");
  if (!scope || reviewOnly(scope))
    return blocked("当前计划尚未说明范围与影响，保持只读。请用 plan_record request_execution 提供 scope，请用户核对后再实施。", "provide_scope");
  return formalPlanRequirement(task, grantSpec);
}

type Children = ReturnType<typeof childResults>;

// /plan done 仍可直接结束无实施和子项责任的规划；其余转交验收入口。
export function directCompletion({ delivery: d, commitment: c }: TaskReadModel, hasChildren: () => boolean): Eligibility {
  if (!d.completed && c.designPending) return blocked('请先审核技术方案', 'confirm_design');
  if (!d.completed && (d.awaitingAcceptance || d.hasMilestones || d.implementationHistory || hasChildren()))
    return blocked("调用 plan_record accept 发起验收与结项。", "accept");
  return allowed;
}

// 面板与门禁使用同一份子项快照，提交时由运行时复核。
export function acceptanceFacts(task: TaskReadModel, children: Children) {
  const { commitment: c, delivery: d } = task;
  const aggregate = children.lines.length > 0 && !d.hasMilestones;
  const design = d.confirmedDesign && !aggregate;
  const researchOnly = aggregate || design || (!d.hasMilestones && !d.implementationHistory && !c.questions.length &&
    Boolean(c.documents.research || c.documents.report || d.awaitingAcceptance));
  const gaps = [...d.gaps.map(m => m.name), ...children.gaps.map(g => g.name)];
  const partial = gaps.length > 0 && (aggregate || d.awaitingAcceptance || (task.execution.executing && d.implementing));
  return { task, children, aggregate, design, researchOnly, gaps, partial };
}

export function acceptance(
  { task, children, aggregate, researchOnly, partial }: ReturnType<typeof acceptanceFacts>,
  gapNotes?: Record<string, string>,
): Eligibility {
  const { commitment: c, delivery: d } = task;
  if (c.designPending || (c.documents.design && !d.hasMilestones && !d.confirmedDesign && !aggregate))
    return blocked('请先核对技术方案及尚未完成的交付责任', 'confirm_design');
  if (d.confirmedDesign && (c.questions.length || aggregate)) return blocked('设计仍有待决问题或子项，请重新核对', 'revise');
  if (children.pending.length) return blocked(`子规划尚未验收：${children.pending.join('、')}`, "accept_children");
  const pending = c.pendingFeedback || c.questions.length || c.stale;
  if (aggregate && (pending || c.pendingRevision || !d.canAggregate))
    return blocked("父规划仍有未完成的确认或修订，不能结项", "revise");
  if (researchOnly) return allowed;
  if (pending) return blocked("仍有反馈、待决问题或文档未同步，请先处理", "revise");
  const integration = d.gaps.filter(m => m.integration);
  if (integration.length) return blocked(`集成验证缺口：${integration.map(m => m.name).join('、')}。成员回报不能替代主控独立 verify，请核对实际接口与联调结果。`, 'verify');
  const missing = d.gaps.filter(m => m.outcome !== "failed" && m.outcomeSource !== "verify");
  if (missing.length) return blocked("先完成全部里程碑验证，待复验：" + missing.map(m => m.name).join("、"), "verify");
  for (const { name } of d.gaps) {
    if (!gapNotes?.[name]?.trim()) return blocked(`请用 gapNotes 说明 ${name} 的影响与后续处理`, "explain_gaps");
  }
  if ((!partial && !d.awaitingAcceptance) || !d.hasMilestones)
    return blocked("先完成全部里程碑验证，再发起验收", "verify");
  return allowed;
}
