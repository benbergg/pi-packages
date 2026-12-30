import { formatCapabilityGrant } from "../governance.ts";
import { canResumeReviewFix, projectTaskReadModel, canStart } from "../state.ts";
import { formalPlanRequirement } from "../actions.ts";
import { executionCandidate, executionTitle, proposalLines, teamNotice } from "./approval.ts";
import { label } from "./presentation.ts";
import type { PlanRuntime } from "./session.ts";
import type { ApprovalRuntime } from "./approval.ts";
import type { ReviewRuntime } from "./review-flow.ts";

export function registerShortcuts(runtime: PlanRuntime, approval: ApprovalRuntime, reviews: ReviewRuntime) {
  const { pi, session, hasWarp } = runtime;
  const { chooseExecution, withdrawSimpleProposal, startExecution } = approval;
  const { reviewDesign, handleCommandWebReview, grantDeepReview, rejectReview, deepReviewOptionLabel } = reviews;

  pi.registerShortcut("f6", {
    description: "按当前阶段一键确认、评审或继续执行",
    async handler(ctx) {
      const p = session.current;
      if (!ctx.hasUI || !ctx.isIdle() || session.picking || !p) return;
      if (p.status === "design_pending") return reviewDesign(ctx, p);
      if (p.status === "plan_ready") {
        pi.sendUserMessage("按已保存的实施计划调用 plan_record propose 提交里程碑。审批前保持只读，scope 只写批准后的操作与停止点；只评审时省略 scope。");
        return;
      }
      if (p.status === "approval_pending" && canStart(p)) {
        const requirement = formalPlanRequirement(projectTaskReadModel(p), p.grantSpec);
        if (!requirement.allowed) return ctx.ui.notify(requirement.reason, 'warning');
        const candidate = executionCandidate(p);
        const title = [
          `${p.documents.plan ? '实施计划评审' : '核对执行范围'} · ${label(p)}`,
          p.documents.plan,
          `工作目录：${ctx.cwd}`,
          candidate.scope ? `范围与影响：${candidate.scope}` : "尚未说明执行范围，请先补充 scope。",
          candidate.grantSpec && `结构化权限边界：${formatCapabilityGrant(candidate.grantSpec)}`,
          ...(candidate.scope && candidate.collaboration ? [teamNotice] : []),
          ...proposalLines(p),
        ].filter(Boolean).join("\n");
        const deepLabel = hasWarp() ? deepReviewOptionLabel() : undefined;
        const options = p.documents.plan ? ["独立评审计划", ...(deepLabel ? [deepLabel] : []), "提出修改意见", "稍后评审"] : ['提出修改意见', '暂不执行'];
        if (candidate.scope) options.unshift("确认计划并执行");
        if (p.documents.plan) options.unshift("在网页中查看并审核");
        const choice = await chooseExecution(ctx, p, candidate, title, options, '确认计划并执行');
        if (session.current !== p || !ctx.isIdle()) return;
        if (choice === "在网页中查看并审核") await handleCommandWebReview(ctx, p, "plan", candidate);
        else if (choice === "确认计划并执行" && p.scope) startExecution(ctx, candidate);
        else if (choice === "独立评审计划") {
          session.reviewRequested = true;
          pi.sendUserMessage("请调用 plan_review，展示独立评审结论，不改稿。");
        } else if (deepLabel && choice === deepLabel) {
          pi.sendUserMessage(grantDeepReview(ctx, p, "plan"));
        } else if (choice === "提出修改意见") {
          const feedback = (await ctx.ui.input("请输入对实施计划的修改意见：", undefined, { signal: ctx.signal }))?.trim();
          if (feedback && session.current === p && ctx.isIdle()) {
            if (!p.documents.plan && !p.hasExecuted) {
              withdrawSimpleProposal(ctx, p);
              pi.sendUserMessage(`请根据反馈调整简案后重新提交：${feedback}`);
              return;
            }
            const entry = rejectReview(ctx, p, "plan", feedback);
            pi.sendUserMessage(`实施计划第 ${entry.round} 轮审核未通过，请按以下审核意见修订实施计划并重新调用 plan_record propose 提交审核：\n${feedback}`);
          }
        }
        return;
      }
      if ((p.status === "ready" && canStart(p)) || (p.status === "executing" && !session.executing && (canStart(p) || canResumeReviewFix(p)))) {
        const requirement = formalPlanRequirement(projectTaskReadModel(p), p.grantSpec);
        if (!requirement.allowed) return ctx.ui.notify(requirement.reason, 'warning');
        const candidate = executionCandidate(p);
        if (candidate.scope) {
          const choice = await chooseExecution(ctx, p, candidate, executionTitle(p, ctx.cwd, candidate), ["开始执行", "暂不执行"], "开始执行");
          if (choice !== "开始执行" || session.current !== p || !ctx.isIdle()) return;
        }
        startExecution(ctx, candidate);
        return;
      }
      if (p.status === "acceptance_pending") {
        pi.sendUserMessage("调用 plan_record accept 发起验收与结项。");
      }
    },
  });
}
