import { existsSync, readFileSync } from "node:fs";
import { type ExtensionContext, type ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { readPlanSettings, resolveWikiDocPath } from "../config.ts";
import { formatCapabilityGrant, openBashWithPaths } from "../governance.ts";
import { changeLines, deliveryLabel, projectTaskReadModel, canStart, needsDesign, recordReview, type Plan, type ReviewStage } from "../state.ts";
import { designConfirmation, designDelivery } from "../actions.ts";
import { designDelivered, executionCandidate, planHandoff, teamNotice } from "./approval.ts";
import { label, nextReviewRound, output } from "./presentation.ts";
import { logEvent } from "../diagnostics.ts";
import { wiki } from "../wiki.ts";
import { runWebReview } from "../web-review.ts";
import {
  buildDeepReviewBrief,
  buildDeepReviewDispatchPrompt,
  formatReviewModelConfig,
  review,
  type DeepReviewStage,
} from "../review.ts";
import type { PlanRuntime } from "./session.ts";
import type { ApprovalRuntime } from "./approval.ts";

export type ReviewRuntime = ReturnType<typeof createReviews>;
export function createReviews(runtime: PlanRuntime, approval: ApprovalRuntime) {
  const { pi, session, choices, update, display, hasWarp, reviewModelConfig } = runtime;
  const { choose } = choices;
  const { decide, deferApproval, approveDesign, startExecution } = approval;

  function deepReviewOptionLabel(): string {
    const cfg = reviewModelConfig();
    const hint = cfg.model || cfg.thinking ? `，${formatReviewModelConfig(cfg)}` : "";
    return `深度源码评审（Warp 只读成员${hint}）`;
  }
  function grantDeepReview(
    ctx: ExtensionContext,
    p: Plan,
    stage: DeepReviewStage,
    incremental = false,
    hasExecutionGrant = false,
  ): string {
    const replanFocus = stage !== "execution" ? p.replanFocus : undefined;
    const stageText = stage === "execution" ? (incremental ? "实施结果增量复审" : "实施结果 Code Review") : stage === "plan" ? "实施计划" : "技术方案";
    session.deepReviewGrant = {
      cwd: ctx.cwd,
      scope: `只读深度源码评审（${stageText}：${label(p)}），仅允许共享目录只读核验，禁止修改文件、创建工作树或运行 Shell`,
      brief: buildDeepReviewBrief(p, stage, { incremental, replanFocus }),
      stage,
      baseDesignVersion: stage === "design" ? p.designVersion : undefined,
    };
    return buildDeepReviewDispatchPrompt(p, stage, reviewModelConfig(), {
      incremental,
      hasExecutionGrant,
      replanFocus,
      launchMode: readPlanSettings().reviewLaunchMode,
    });
  }
  async function readDocForReview(ctx: ExtensionContext, p: Plan, stage: ReviewStage) {
    const docPath = p.documents[stage];
    if (!docPath) throw new Error(stage === "design" ? "未找到技术方案文档" : "未找到实施计划文档");
    if (p.storage === "local") {
      if (!existsSync(docPath)) throw new Error(`文档不存在：${docPath}`);
      return { docPath, markdown: readFileSync(docPath, "utf8") };
    }
    if ("executeTool" in ctx && typeof ctx.executeTool === "function") {
      const res = await wiki(ctx as ExtensionToolContext, "wiki_get", { path: docPath });
      const details = res.details as { body?: unknown } | undefined;
      return { docPath, markdown: typeof details?.body === "string" ? details.body : res.content };
    }
    const { absPath, checked } = await resolveWikiDocPath(docPath, ctx.cwd);
    if (!absPath) throw new Error(`无法读取 Wiki 文档：${docPath}（已检查：${checked.join("、")}）`);
    return { docPath: absPath, markdown: readFileSync(absPath, "utf8") };
  }
  function rejectReview(ctx: ExtensionContext, p: Plan, stage: ReviewStage, reason: string) {
    const next = structuredClone(p);
    const entry = recordReview(next, stage, "rejected", reason);
    update(ctx, next, `${stage}_rejected`);
    return entry;
  }
  async function openWebReviewForStage(ctx: ExtensionContext, p: Plan, stage: ReviewStage, scope?: string, candidate = executionCandidate(p)) {
    const { docPath, markdown } = await readDocForReview(ctx, p, stage);
    const result = await runWebReview(ctx, {
      stage,
      allowStrict: stage === 'plan' && Boolean(candidate.scope) && openBashWithPaths(candidate.grantSpec),
      round: nextReviewRound(p, stage),
      allowDesignOnly: stage === 'design' && designDelivery(projectTaskReadModel(p)).allowed,
      title: label(p),
      goal: p.goal,
      docPath,
      markdown,
      scope: stage === "plan" ? [candidate.scope, candidate.grantSpec && formatCapabilityGrant(candidate.grantSpec), ...changeLines(p)].filter(Boolean).join("\n") : scope ?? p.scope,
      milestones: stage === "plan" ? p.milestones.filter((m) => !m.evidence).map(deliveryLabel) : undefined,
      decisions: p.decisions,
      history: p.reviews,
      collaborationNotice: stage === "plan" && candidate.collaboration ? teamNotice : undefined,
    });
    if (result.status === 'approved' && result.strict) candidate.grantSpec = { ...candidate.grantSpec, allowBash: false };
    return result;
  }
  async function promptDesignApproval(ctx: ExtensionToolContext, p: Plan, scope: string) {
    if (!ctx.hasUI) return output('技术方案已保存，等待人工确认。保持只读，不继续编写计划。');
    const deepLabel = hasWarp() ? deepReviewOptionLabel() : undefined;
    const answer = await decide(ctx, p, () => choices.chooseDesign(ctx, `技术方案 · ${label(p)}\n${scope}\n${p.documents.design}`, designDelivery(projectTaskReadModel(p)).allowed, deepLabel, true));
    if (answer.id === "feedback") {
      logEvent(ctx, p, "interaction", "design", "adjust");
      return output(`用户提出以下意见（未确认方案，不授权执行），请回应并在必要时修订技术方案后重新发起确认：\n${answer.text}`);
    }
    const choice = answer.id;
    const events = { web: 'web_review', continue: 'approve', design_only: 'approve_design', review: 'review', deep: 'deep_review', adjust: 'adjust', defer: 'cancel' };
    logEvent(ctx, p, "interaction", "design", events[choice]);
    if (choice === 'design_only') {
      approveDesign(ctx, p, undefined, choice);
      return { ...output(designDelivered), terminate: true };
    }
    if (choice === "web") {
      if (session.current !== p) throw new Error("规划已变化，请重新核对技术方案");
      const res = await decide(ctx, p, () => openWebReviewForStage(ctx, p, "design", scope));
      if (session.current !== p) throw new Error("规划已变化，请重新核对技术方案");
      if (res.status === 'design_only') {
        approveDesign(ctx, p, res.note, res.status);
        return { ...output(designDelivered), terminate: true };
      }
      if (res.status === "approved") {
        logEvent(ctx, p, "interaction", "design", "approve");
        const msg = res.note ? `技术方案已通过审核（附注：${res.note}）。` : "技术方案已通过审核。";
        approveDesign(ctx, p, res.note);
        return output(`${msg}${planHandoff}`);
      }
      if (res.status === "rejected") {
        logEvent(ctx, p, "interaction", "design", "reject");
        const entry = rejectReview(ctx, p, "design", res.reason);
        return output(`技术方案第 ${entry.round} 轮审核未通过（已退回规划中，未确认方案，不授权执行），请根据以下审核意见修订技术方案后重新发起确认：\n${res.reason}`);
      }
      deferApproval();
      return output("保留方案，暂不继续，不再追问。");
    }
    if (choice === "review") {
      if (session.current !== p) throw new Error("规划已变化，请重新核对技术方案");
      const report = await review(pi, ctx, p);
      return output(
        `独立评审结果（尚未确认方案，不编写实施计划）：\n\n${report}\n\n核对阻断项，向用户展示结论，不自动重开确认面板。`,
      );
    }
    if (choice === "deep") {
      if (session.current !== p) throw new Error("规划已变化，请重新核对技术方案");
      return output(grantDeepReview(ctx, p, "design"));
    }
    if (choice === "adjust") {
      const feedback = (await ctx.ui.input("请输入对技术方案的调整意见（留空则由对话补充）：", undefined, { signal: ctx.signal }))?.trim();
      if (feedback) {
        logEvent(ctx, p, "interaction", "design", "reject");
        const entry = rejectReview(ctx, p, "design", feedback);
        return output(`技术方案第 ${entry.round} 轮审核未通过（已退回规划中，未确认方案，不授权执行），请根据以下审核意见修订技术方案后重新发起确认：\n${feedback}`);
      }
      deferApproval();
      return output("等待用户补充调整意见，本轮不再追问。");
    }
    if (choice !== "continue") {
      deferApproval();
      return output("保留方案，暂不继续，不再追问。");
    }
    if (session.current !== p) throw new Error("规划已变化，请重新核对技术方案");
    approveDesign(ctx, p);
    return output(`技术方案已确认。${planHandoff}`);
  }
  async function handleCommandWebReview(ctx: ExtensionContext, p: Plan, stage: ReviewStage, candidate = executionCandidate(p)) {
    const res = await decide(ctx, p, () => openWebReviewForStage(ctx, p, stage, undefined, candidate));
    if (session.current !== p || !ctx.isIdle()) return;
    if (stage === "design") {
      if (res.status === 'design_only') {
        approveDesign(ctx, p, res.note, res.status);
        ctx.ui.notify(designDelivered, 'info');
      } else if (res.status === "approved") {
        const message = res.note ? `技术方案已通过审核（附注：${res.note}）。` : "技术方案已通过审核。";
        approveDesign(ctx, p, res.note);
        pi.sendUserMessage(message + planHandoff);
      } else if (res.status === "rejected") {
        const entry = rejectReview(ctx, p, "design", res.reason);
        pi.sendUserMessage(`技术方案第 ${entry.round} 轮审核未通过，请按以下审核意见修订技术方案并重新提交审核：\n${res.reason}`);
      }
      return;
    }
    if (res.status === "approved" && p.scope) {
      startExecution(ctx, candidate, res.note);
    } else if (res.status === "rejected") {
      const entry = rejectReview(ctx, p, "plan", res.reason);
      pi.sendUserMessage(`实施计划第 ${entry.round} 轮审核未通过，请按以下审核意见修订实施计划并重新调用 plan_record propose 提交审核：\n${res.reason}`);
    }
  }
  async function reviewDesign(ctx: ExtensionContext, p: Plan) {
    if (!ctx.hasUI) return;
    const eligibility = designConfirmation(projectTaskReadModel(p));
    if (!eligibility.allowed) return ctx.ui.notify(eligibility.reason, 'warning');
    const deepLabel = hasWarp() ? deepReviewOptionLabel() : undefined;
    const { id: choice } = await decide(ctx, p, () => choices.chooseDesign(ctx, `技术方案 · ${label(p)}\n${p.documents.design}`, designDelivery(projectTaskReadModel(p)).allowed, deepLabel));
    if (session.current !== p || !ctx.isIdle()) return;
    if (choice === "web") {
      await handleCommandWebReview(ctx, p, "design");
    } else if (choice === 'design_only') {
      approveDesign(ctx, p, undefined, choice);
      ctx.ui.notify(designDelivered, 'info');
    } else if (choice === "continue") {
      const message = "技术方案已确认。";
      approveDesign(ctx, p);
      pi.sendUserMessage(message + planHandoff);
    } else if (choice === "review") {
      session.reviewRequested = true;
      pi.sendUserMessage("请调用 plan_review，展示独立评审结论，不改稿。");
    } else if (choice === "deep") {
      pi.sendUserMessage(grantDeepReview(ctx, p, "design"));
    } else if (choice === "adjust") {
      const feedback = (await ctx.ui.input("请输入对技术方案的调整意见：", undefined, { signal: ctx.signal }))?.trim();
      if (feedback && session.current === p && ctx.isIdle()) {
        const entry = rejectReview(ctx, p, "design", feedback);
        pi.sendUserMessage(`技术方案第 ${entry.round} 轮审核未通过，请按以下审核意见修订技术方案并重新提交审核：\n${feedback}`);
      }
    }
  }
  async function reviewCommand(ctx: ExtensionContext, p: Plan) {
    const webStage: ReviewStage | undefined =
      p.status === "design_pending" && !p.questions.length && p.documents.design
        ? "design"
        : p.status === "approval_pending" && canStart(p) && p.documents.plan
          ? "plan"
          : undefined;
    const deepStage: DeepReviewStage =
      (p.status === "acceptance_pending" && !projectTaskReadModel(p).delivery.confirmedDesign) || p.status === "executing"
        ? "execution"
        : p.documents.plan && !needsDesign(p) && p.status !== "plan_drafting"
          ? "plan"
          : "design";
    const deepLabel = hasWarp() ? deepReviewOptionLabel() : undefined;
    const methods = [
      ...(webStage ? ["网页人工审核（在浏览器中查看文档并提交通过/不通过）"] : []),
      "独立文档评审（当前模型，新上下文，额外一次调用）",
      ...(deepLabel ? [deepLabel] : []),
    ];
    const method = await choose(ctx, "评审方式", methods);
    if (!method) return;
    if (method.startsWith("网页") && webStage) {
      await handleCommandWebReview(ctx, p, webStage);
      return;
    }
    if (deepLabel && method === deepLabel) {
      const next = structuredClone(p);
      const incremental = deepStage === "execution" && Boolean(p.executionReviewRound);
      if (deepStage === "execution") {
        next.executionReviewRound = (next.executionReviewRound ?? 0) + 1;
      }
      const keepExecutionForReviewFix = deepStage === "execution" && session.grant?.cwd === ctx.cwd;
      update(ctx, next, `manual_review_${deepStage}`);
      if (keepExecutionForReviewFix) {
        session.executing = true;
        display(ctx);
      }
      pi.sendUserMessage(grantDeepReview(ctx, next, deepStage, incremental, keepExecutionForReviewFix));
      return;
    }
    session.pauseExecution();
    display(ctx);
    session.reviewRequested = true;
    pi.sendUserMessage("请调用 plan_review，展示独立评审结论，不改稿。");
  }
  async function runRequestedReview(ctx: ExtensionToolContext) {
    if (!session.reviewRequested) throw new Error("需要用户从 /plan review 发起独立评审");
    session.reviewRequested = false;
    return output(await review(pi, ctx, runtime.get()));
  }

  return {
    reviewDesign, promptDesignApproval, openWebReviewForStage, handleCommandWebReview,
    grantDeepReview, readDocForReview, rejectReview, deepReviewOptionLabel, reviewCommand, runRequestedReview,
  };
}
