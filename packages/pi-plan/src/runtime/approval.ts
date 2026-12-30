import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { resolveWikiDocPath } from "../config.ts";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { designConfirmation, designDelivery, executionAuthorization, executionReadiness, formalPlanRequirement } from "../actions.ts";
import type { Choices } from "../choice.ts";
import { logEvent } from "../diagnostics.ts";
import { formatCapabilityGrant, openBashWithPaths, type CapabilityGrant } from "../governance.ts";
import { executionHandoff } from "../record.ts";
import { captureWorkspaceDiffBaseline } from "../risk.ts";
import { dir, projectTaskReadModel, recordReview, type Plan } from "../state.ts";
import { requireWiki } from "../wiki.ts";
import { clearAdvisoryState } from "./advisory-store.ts";
import { label, output } from "./presentation.ts";
import type { PlanSessionState } from "./session-state.ts";

export const designDelivered = '设计已确认，未实施。保持只读，等待用户主动结项或明确继续写计划。';
export const planHandoff = "读取已确认的技术方案，编写并提交实施计划。批准执行前保持只读，propose 必须提供 scope 说明批准后的执行范围与边界，审核通过即直接进入执行。";
export const teamNotice = "含成员协作：可开 Tab、建工作树、派工和沟通，主控可按授权范围将预览选定的文件写入主工作区，可能产生额外模型费用。共享目录只读，独立工作树可开发。按任务阶段和工具类别授权，不隔离 Shell、绝对路径、网络或费用。";
export function checkFormalPlan(p: Plan, grantSpec: CapabilityGrant | undefined) {
  const result = formalPlanRequirement(projectTaskReadModel(p), grantSpec);
  if (!result.allowed) throw new Error(result.reason);
}

export type Candidate = Pick<Plan, "scope" | "grantSpec" | "collaboration">;
export function executionCandidate({ scope, grantSpec, collaboration }: Candidate): Candidate {
  return { scope, grantSpec: structuredClone(grantSpec), collaboration };
}

// 只在等待用户决定时保留快照，不把历史审批变成可复用的授权凭证。
export async function decisionGuard(session: PlanSessionState, ctx: ExtensionContext, p: Plan) {
  const cwd = ctx.cwd;
  const original = structuredClone(p);
  const record = join(dir(p.id), "plan.json");
  const read = (path: string) => existsSync(path) ? readFileSync(path, "utf8") : undefined;
  const saved = read(record);
  const documents = new Map<string, string | undefined>();
  for (const path of Object.values(p.documents)) {
    const file = p.storage === "local" ? path : (await resolveWikiDocPath(path, cwd)).absPath;
    if (file) documents.set(file, read(file));
  }
  return () => {
    if (session.current !== p || ctx.cwd !== cwd || !isDeepStrictEqual(p, original) || saved !== read(record) ||
        [...documents].some(([path, text]) => read(path) !== text))
      throw new Error("规划已变化，请重新核对任务、正文和授权范围");
  };
}

export function executionTitle(p: Plan, cwd: string, { scope, collaboration, grantSpec }: Candidate) {
  checkFormalPlan(p, grantSpec);
  const grantLine = grantSpec ? `结构化权限边界：${formatCapabilityGrant(grantSpec)}` : undefined;
  return [`执行计划 · ${label(p)}`, `工作目录：${cwd}`, `范围与影响：${scope}`, ...(grantLine ? [grantLine] : []), ...(collaboration ? [teamNotice] : []),
    ...proposalLines(p)].join("\n");
}
export function proposalLines(p: Plan) {
  if (p.validation && p.milestones.length === 1) return [`验证：${p.validation}`];
  const change = p.changes?.at(-1);
  if (!change?.proposed) return p.milestones.filter(m => !m.evidence).map(m => `• ${m.name}`);
  return [change.reason, ...p.milestones.map(m => `${change.added.includes(m.name) ? '新增' : change.affected.includes(m.name) ? '复验' : '保留'}：${m.name}`), ...change.dropped.map(n => `移除：${n}`),
    ...(p.milestones.every(m => m.evidence) ? ['确认后直接待验收，不授予写权限'] : [])];
}
export function ready(p: Plan) {
  const task = projectTaskReadModel(p);
  const result = executionReadiness(task);
  if (!result.allowed) throw new Error(result.reason + (result.next === "confirm_design" ? p.next : ""));
  return task;
}

export interface TaskRuntime {
  pi: ExtensionAPI;
  session: PlanSessionState;
  get(): Plan;
  update(ctx: ExtensionContext, p: Plan, cause?: string): void;
  display(ctx: ExtensionContext): void;
}

export function createApproval({ pi, session, get, update, display, prepareStage, choices }: TaskRuntime & {
  choices: Choices;
  prepareStage(ctx: ExtensionContext, message: string): boolean;
}) {
  async function decide<T>(ctx: ExtensionContext, p: Plan, show: () => Promise<T>) {
    const check = await decisionGuard(session, ctx, p);
    const decision = await show();
    check();
    return decision;
  }
  async function chooseExecution(ctx: ExtensionContext, plan: Plan, candidate: Candidate, title: string, options: string[], approve: string) {
    const strict = '禁用 Bash 并确认执行';
    const canTighten = candidate.scope && openBashWithPaths(candidate.grantSpec) && options.includes(approve);
    const rows = canTighten ? options.flatMap(label => label === approve ? [label, strict] : [label]) : options;
    const result = await decide(ctx, plan, () => choices.choose(ctx, title, rows, 'permission'));
    if (canTighten && result === strict) {
      candidate.grantSpec = { ...candidate.grantSpec, allowBash: false };
      return approve;
    }
    return result;
  }
  function replaceScope(ctx: ExtensionContext, p: Plan) {
    session.revokeExecution();
    const next: Plan = { ...p, status: p.milestones.some(m => !m.evidence) ? "ready" : "acceptance_pending",
      scope: undefined, grantSpec: undefined, collaboration: undefined, next: "" };
    update(ctx, next);
  }
  function deferApproval() {
    session.gateBlockedThisTurn = true;
    session.revokeExecution();
  }
  function approveDesign(ctx: ExtensionContext, p: Plan, message: string, note?: string, decision: 'continue' | 'design_only' = 'continue') {
    const task = projectTaskReadModel(p);
    const result = decision === 'design_only' ? designDelivery(task) : designConfirmation(task);
    if (!result.allowed) throw new Error(result.reason);
    session.researchGrant = undefined;
    session.advisoryGrant = undefined;
    clearAdvisoryState(p.id);
    const skipCompact = Boolean(p.hasExecuted);
    const next = structuredClone(p);
    recordReview(next, "design", "approved", note);
    delete next.replanFocus;
    if (decision === 'design_only') {
      deferApproval();
      session.deepReviewGrant = undefined;
      next.status = 'acceptance_pending';
      next.next = designDelivered;
      update(ctx, next, 'design_approved');
      return false;
    }
    next.status = "plan_drafting";
    next.next = planHandoff;
    update(ctx, next, "design_approved");
    return !skipCompact && prepareStage(ctx, message);
  }
  function continueDesign(ctx: ExtensionContext, p: Plan) {
    if (!projectTaskReadModel(p).delivery.confirmedDesign || p.status !== 'acceptance_pending' || p.questions.length)
      throw new Error('请先确认当前设计');
    update(ctx, { ...p, status: 'plan_drafting', next: planHandoff });
    pi.sendUserMessage(planHandoff);
  }
  function approvePlan(ctx: ExtensionContext, p: Plan) {
    if (ready(p).execution.confirmOnly) {
      const approved = structuredClone(p);
      recordReview(approved, 'plan', 'approved');
      session.revokeExecution();
      update(ctx, { ...approved, status: 'acceptance_pending', next: '计划已确认，无剩余实施项，请核对交付证据' }, 'plan_approved');
      return;
    }
    update(ctx, { ...p, status: "ready", next: "" });
  }
  function withdrawSimpleProposal(ctx: ExtensionContext, p: Plan) {
    update(ctx, { ...p, status: 'planning', milestones: [], scope: undefined, grantSpec: undefined,
      collaboration: undefined, validation: undefined, next: '根据意见调整后重新提交' });
  }

  function authorize(
    ctx: ExtensionContext,
    source: "input" | "dialog" | "command",
    message: string,
    { scope, grantSpec, collaboration = false }: Candidate,
    reviewNote?: string,
  ) {
    const p = get();
    const result = executionAuthorization(projectTaskReadModel(p), scope, grantSpec);
    if (!result.allowed) {
      if (result.next === "accept") {
        approvePlan(ctx, p);
        ctx.ui.notify(result.reason, 'info');
      } else if (result.next === "provide_scope") pi.sendUserMessage(result.reason);
      else throw new Error(result.reason + (result.next === "confirm_design" ? p.next : ""));
      return true;
    }
    if (p.storage === "wiki" && p.taskId) requireWiki(pi);
    const firstExecution = !p.hasExecuted;
    const next = structuredClone(p);
    if (p.status === "approval_pending") recordReview(next, "plan", "approved", reviewNote);
    if (p.status === "acceptance_pending" && next.autoReviewed) delete next.autoReviewed.execution;
    next.scope = scope;
    next.grantSpec = grantSpec;
    next.collaboration = collaboration;
    delete next.replanFocus;
    next.status = "executing";
    next.hasExecuted = true;
    next.next = "";
    if (!next.executionBaseline) {
      const baseline = captureWorkspaceDiffBaseline(ctx.cwd);
      if (baseline) next.executionBaseline = baseline;
    }
    update(ctx, next, "plan_approved");
    session.authorize({ cwd: ctx.cwd, collaboration, ...(grantSpec ? { grantSpec } : {}) });
    logEvent(ctx, p, "authorization", source);
    display(ctx);
    return firstExecution && !!p.documents.plan && prepareStage(ctx, message);
  }
  function executeApproved(
    ctx: ExtensionContext,
    candidate: Candidate,
    reviewNote?: string,
  ) {
    const { scope, grantSpec } = candidate;
    const noteLine = reviewNote ? `\n审核附注：${reviewNote}` : "";
    const grantLine = grantSpec ? `\n结构化权限边界：${formatCapabilityGrant(grantSpec)}` : "";
    if (authorize(ctx, "dialog", `已确认的执行范围：${scope}${grantLine}${noteLine}`, candidate, reviewNote))
      return { ...output(get().status === 'acceptance_pending' ? '计划已确认，进入待验收，未授予写权限。' : '已授权，等待阶段压缩后继续。'), terminate: true };
    const verifyHint = get().validation ? `\n验证：${get().validation}，用 verify(index:1,evidence:实际结果) 记录。` : '';
    return output(`用户已授权：${scope}${grantLine}${noteLine}${verifyHint}\n已切换到执行模式。${executionHandoff}超范围先暂停重议，未授权的外发、额外费用或不可逆操作须另行确认。`);
  }
  function startExecution(ctx: ExtensionContext, candidate: Candidate, reviewNote?: string) {
    const message = reviewNote
      ? `只在本次授权范围内执行并验证，到约定停止点即停。审核附注：${reviewNote}`
      : "只在本次授权范围内执行并验证，到约定停止点即停。";
    if (!authorize(ctx, "command", message, candidate, reviewNote)) pi.sendUserMessage(message);
  }
  return { decide, chooseExecution, replaceScope, deferApproval, approveDesign, continueDesign, approvePlan, withdrawSimpleProposal, authorize, executeApproved, startExecution };
}
