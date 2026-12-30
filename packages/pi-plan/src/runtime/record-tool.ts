import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { clearAdvisoryState } from "./advisory-store.ts";
import { evaluateGovernanceBudget, formatCapabilityGrant } from "../governance.ts";
import { RESEARCH_FORBIDDEN_TOOLS } from "./tool-guard.ts";
import { projectTaskReadModel, canStart, needsDesign, phase, type Plan } from "../state.ts";
import {
  checkFormalPlan,
  executionCandidate,
  type Candidate,
  executionTitle,
  proposalLines,
  ready,
  teamNotice,
} from "./approval.ts";
import { label, output } from "./presentation.ts";
import { record, recordSchema, prepareRecord, reviewOnly } from "../record.ts";
import { logEvent } from "../diagnostics.ts";
import { checkDocumentCoverage, planningFiles } from "../wiki.ts";
import { findMissingMilestones, isPlanStale } from "../quality.ts";
import { review } from "../review.ts";
import { auditConvergence, type ExtractedLedger } from "../ledger.ts";
import { type PlanRuntime, common } from "./session.ts";
import type { ApprovalRuntime } from "./approval.ts";
import type { ReviewRuntime } from "./review-flow.ts";
import type { AdvisoryRuntime } from "./advisory.ts";
import type { SplitRuntime } from "./split.ts";
import type { Acceptance } from "./acceptance.ts";

const researchForbidden = RESEARCH_FORBIDDEN_TOOLS;
export function registerRecordTool(
  runtime: PlanRuntime,
  approval: ApprovalRuntime,
  reviews: ReviewRuntime,
  advisory: AdvisoryRuntime,
  split: SplitRuntime,
  acceptance: Acceptance,
) {
  const { pi, session, choices, get, update, finish, hasWarp } = runtime;
  const { choose } = choices;
  const { decide, chooseExecution, deferApproval, replaceScope, withdrawSimpleProposal, executeApproved } = approval;
  const { promptDesignApproval, openWebReviewForStage, grantDeepReview, readDocForReview, rejectReview, deepReviewOptionLabel } = reviews;
  const { requestAdvisory, closeAdvisory, finishAdvisory } = advisory;
  const { splitPlan } = split;
  const { accept } = acceptance;

  pi.registerTool({
    ...common,
    name: "plan_record",
    label: "规划记录",
    description:
      "按 request.action 选择一项：checkpoint 保存变化，request_design 审核设计，propose 提交范围与验证或里程碑，request_execution 申请执行，verify 记录证据，accept 验收，replan 重议。专项：set_goal、split、request_research、request_advisory、finish_advisory。",
    parameters: recordSchema,
    prepareArguments: prepareRecord,
    async execute(_, { request: u }, _s, _on, ctx) {
      if (u.action === "split") return splitPlan(ctx, u);
      if (u.action === "accept") return accept(ctx, u);
      if (u.action === "request_research") {
        if (session.gateBlockedThisTurn) throw new Error("本轮已处理确认或暂缓，请先响应用户反馈，不再重复弹窗。");
        const p = get();
        if (session.executing || !needsDesign(p)) throw new Error("仅在调研/技术方案规划阶段可申请调研期临时只读放行");
        if (u.tools.some((t) => researchForbidden.has(t)))
          throw new Error("调研期临时放行仅限外部只读工具，不支持写入、命令或派工工具");
        const title = [`调研期只读工具放行 · ${label(p)}`, `工作目录：${ctx.cwd}`, `放行工具：${u.tools.join("、")}`, `只读范围：${u.scope}`].join("\n");
        if (!ctx.hasUI) {
          session.gateBlockedThisTurn = true;
          return output(`${title}\n当前无交互界面，未放行外部工具，请仅使用本地只读工具完成调研。`);
        }
        const choice = await choose(ctx, title, ["允许调研只读访问", "拒绝，仅用本地资料"], "permission");
        logEvent(ctx, p, "interaction", "research", choice === "允许调研只读访问" ? "approve" : "cancel");
        if (session.current !== p) throw new Error("规划已变化，请重新核对");
        if (choice !== "允许调研只读访问") {
          session.gateBlockedThisTurn = true;
          return output("用户未授权外部调研工具，请仅使用本地只读工具完成调研，不再追问。");
        }
        session.researchGrant = { cwd: ctx.cwd, tools: new Set(u.tools), scope: u.scope };
        return output(`已授予调研期临时只读访问（${u.tools.join("、")}），仅限当前会话与调研阶段，进入实施计划后自动收回。请严格按以下范围执行只读查证：${u.scope}`);
      }
      if (u.action === "finish_advisory") return finishAdvisory();
      if (u.action === "request_advisory") {
        if (session.gateBlockedThisTurn) throw new Error("本轮已处理确认或暂缓，请先响应用户反馈，不再重复弹窗。");
        const prompt = await requestAdvisory(ctx, u);
        if (!prompt) session.gateBlockedThisTurn = true;
        return output(prompt ?? "用户暂缓研究，保持只读，不再追问。");
      }
      if (u.action === "request_design") {
        if (session.gateBlockedThisTurn) throw new Error("本轮已处理确认或暂缓，请先响应用户反馈，不再重复弹窗。");
        const p = get();
        if (p.questions.length) {
          throw new Error(
            `当前仍有 ${p.questions.length} 条未决问题（如：${p.questions[0]}），请先解决未答项再发起技术方案确认`,
          );
        }
        if (!p.documents.design || p.status !== "design_pending") {
          throw new Error(`需先保存技术方案并进入“技术方案待确认”状态（当前：${phase(p)}）`);
        }
        return promptDesignApproval(ctx, p, u.scope);
      }
      if (u.action === "request_execution") {
        if (session.gateBlockedThisTurn) throw new Error("本轮已处理确认或暂缓，请先响应用户反馈，不再重复弹窗。");
        const p = get();
        ready(p);
        if (reviewOnly(u.scope)) throw new Error("scope 只写批准后允许执行的操作、影响和停止点，不能填仅审阅计划、不执行");
        if (session.executing) {
          if (!u.replaceScope) throw new Error("已在执行中。原计划不变，仅更换授权请用 request_execution 并传 replaceScope:true；修改计划才用 replan");
          replaceScope(ctx, p);
        }
        return confirmExecution(ctx, u);
      }
      if (u.action === "set_goal" && session.advisoryGrant) {
        const pending = session.pendingAdvisoryMembers();
        if (pending.length > 0) {
          throw new Error(
            `调研/会诊团仍有未回报成员（${pending.join("、")}），请等待全员汇合回报后再发起立项决策或锁定目标；如需中止卡住成员请调用 agent_abort`,
          );
        }
      }
      if (u.action === 'propose') {
        if (session.gateBlockedThisTurn) throw new Error('本轮已暂缓，不再提交或请求执行。');
        if (projectTaskReadModel(get()).delivery.confirmedDesign) throw new Error('本次仅确认设计，未批准继续写计划');
        checkFormalPlan(get(), u.grantSpec);
        await checkDocumentCoverage(ctx, get());
      }
      if (u.action === "propose" && !u.lightweight) {
        const cur = get();
        if (cur.documents.plan && isPlanStale(cur)) {
          throw new Error("技术方案已更新，当前实施计划基于旧版设计尚未同步。请先读取最新技术方案并更新实施计划，再调用 propose。");
        }
        if (cur.documents.plan && u.milestones?.length && cur.depth !== "light") {
          let planText = session.latestPlanContent.get(cur.id);
          if (planText === undefined) {
            try {
              planText = (await readDocForReview(ctx, cur, "plan")).markdown;
            } catch {
              planText = undefined;
            }
          }
          if (planText !== undefined) {
            const missing = findMissingMilestones(u.milestones, planText);
            if (missing.length) {
              throw new Error(
                `提交的里程碑未在实施计划正文中出现，请保持正文里程碑总览与 propose.milestones 同名同序：${missing.join("、")}`,
              );
            }
          }
        }
      }
      let budgetWarningSuffix = "";
      if (u.action === "replan" && u.target !== "patch") {
        const cur = get();
        const budget = evaluateGovernanceBudget(cur);
        if (budget.exceeded) {
          const reasonText = budget.reasons.join("；");
          if (ctx.hasUI) {
            const optDirect = "继续局部修订";
            const optFreeze = "冻结当前方案，按现有计划继续推进";
            const optStop = "终止止损（取消当前规划）";
            const cbTitle = [
              `⚠️ 治理预算与收敛熔断 · ${label(cur)}（${budget.policy.label}）`,
              `触发原因：${reasonText}`,
              `本次 replan 目标：${u.target ?? "plan"}${u.next ? ` — ${u.next}` : ""}`,
              "建议避免陷入反复重规划/复审循环，请选择下一步收敛策略：",
            ].join("\n");
            const choice = await choose(ctx, cbTitle, [optDirect, optFreeze, optStop], "permission");
            logEvent(
              ctx,
              cur,
              "interaction",
              "governance_circuit_breaker",
              choice === optDirect ? "continue_direct" : choice === optFreeze ? "freeze" : choice === optStop ? "stop" : "cancel",
            );
            if (session.current !== cur) throw new Error("规划已变化，请重新核对");
            if (choice === optStop) {
              const cancelled = structuredClone(cur);
              cancelled.status = "cancelled";
              cancelled.next = "";
              finish(ctx, cancelled);
              session.gateBlockedThisTurn = true;
              return output("已按用户选择终止止损并归档取消当前规划。");
            }
            if (choice !== optDirect) {
              session.gateBlockedThisTurn = true;
              return output("已冻结当前方案，未执行 replan。请按现有计划或已定决策继续推进，不再反复重规划。");
            }
          } else {
            budgetWarningSuffix = `\n\n⚠️ [治理预算预警] ${reasonText}。建议收敛方案、尽快进入最小验证，避免继续扩大重规划循环。`;
          }
        }
      }
      if ((u.action === "replan" && u.target === "patch") || ("docImpact" in u && u.docImpact)) {
        const files = await planningFiles(ctx, get());
        const missing = files.filter(f => !u.docImpact?.some(d => d.docPath === f.path));
        if ((u.action === 'replan' && u.target === 'patch' && missing.length) || u.docImpact?.some(d => !files.some(f => f.path === d.docPath)))
          throw new Error('请按已有文件填写 docImpact（sections 或 unchangedReason）：' + files.map(f => f.path).join('、'));
      }
      const previous = get();
      const prevStatus = previous.status;
      // 独立评审后仅重显待审计划，不能用省略参数的提交覆盖范围和证据。
      const resumePanel = u.action === 'propose' && Object.keys(u).length === 1 &&
        prevStatus === 'approval_pending' && previous.documents.plan && previous.scope;
      const result = resumePanel ? '继续审核当前实施计划' : await record(
        structuredClone(get()),
        u,
        ctx,
        session.executing,
        (p) => update(ctx, structuredClone(p), u.action),
      );
      let goalAuditSuffix = "";
      if (u.action === "set_goal" && session.advisoryGrant) {
        const ledgers = [...session.advisoryGrant.members.values()]
          .map((m) => m.extracted)
          .filter((x): x is ExtractedLedger => Boolean(x));
        if (ledgers.length && u.sources?.length) {
          const audit = auditConvergence(ledgers, "", u.sources);
          if (audit.missingSources.length) {
            goalAuditSuffix = `\n提示：调研成员曾上报但未列入 set_goal.sources 的来源：${audit.missingSources
              .slice(0, 6)
              .map((s) => `[${s.member}] ${s.url}`)
              .join("、")}`;
          }
        }
        closeAdvisory(get().id, false);
      } else if (u.action === "set_goal") {
        session.advisoryGrant = undefined;
        clearAdvisoryState(get().id);
      }
      const p = get();
      if (u.action === 'propose' && u.lightweight && p.scope && canStart(p))
        return confirmExecution(ctx, p);
      if (u.action !== "propose" || u.lightweight || !ctx.hasUI || !canStart(p)) return output(`${result}${goalAuditSuffix}${budgetWarningSuffix}`);
      return reviewProposal(ctx, p, result);
    },
  });

  async function confirmExecution(ctx: ExtensionToolContext, proposal: Candidate) {
    const p = get();
    const candidate = executionCandidate(proposal);
    const title = executionTitle(p, ctx.cwd, candidate);
    if (!ctx.hasUI) {
      deferApproval();
      update(ctx, { ...p, ...candidate });
      return output(`${title}\n尚未授权。请展示上述范围，邀请用户回复“按计划执行”。`);
    }
    const options = ['确认并执行', '调整方案', '暂不执行'];
    const choice = await chooseExecution(ctx, p, candidate, title, options, '确认并执行');
    logEvent(ctx, p, 'interaction', 'execution', choice ? `option_${options.indexOf(choice) + 1}` : 'cancel');
    if (session.current !== p) throw new Error('规划已变化，请重新核对执行范围');
    if (choice === '确认并执行') return executeApproved(ctx, candidate);
    if (choice !== '调整方案') {
      deferApproval();
      return output('暂不执行，保留计划并停止，不再追问。');
    }
    if (!p.hasExecuted && !p.documents.plan && !p.documents.design) withdrawSimpleProposal(ctx, p);
    const feedback = (await ctx.ui.input('请输入调整意见（留空则由对话补充）：', undefined, { signal: ctx.signal }))?.trim();
    if (!feedback) deferApproval();
    return output(feedback ? `未授权执行，请根据以下意见调整后重新申请：\n${feedback}` : '未授权，等待用户补充意见，本轮不再追问。');
  }

  async function reviewProposal(ctx: ExtensionToolContext, p: Plan, result: string) {
    const candidate = executionCandidate(p);
    const grantLine = candidate.grantSpec ? `结构化权限边界：${formatCapabilityGrant(candidate.grantSpec)}` : undefined;
    const title = [`实施计划评审 · ${label(p)}`, p.documents.plan, `工作目录：${ctx.cwd}`,
      `范围与影响：${candidate.scope}`,
      ...(grantLine ? [grantLine] : []),
      ...(candidate.collaboration ? [teamNotice] : []),
      ...proposalLines(p)].join("\n");
    const deepLabel = hasWarp() ? deepReviewOptionLabel() : undefined;
    const options = [
      "在网页中查看并审核",
      "确认计划并执行",
      "独立评审计划",
      ...(deepLabel ? [deepLabel] : []),
      "提出修改意见",
      "稍后评审",
    ];
    const choice = await chooseExecution(ctx, p, candidate, title, options, '确认计划并执行');
    logEvent(
      ctx,
      p,
      "interaction",
      "plan_review",
      choice === "在网页中查看并审核"
        ? "web_review"
        : choice === "确认计划并执行"
          ? "approve"
          : choice === "独立评审计划"
            ? "review"
            : deepLabel && choice === deepLabel
              ? "deep_review"
              : choice === "提出修改意见"
                ? "adjust"
                : "cancel",
    );
    if (session.current !== p) throw new Error("规划已变化，请重新核对实施计划");
    if (choice === "在网页中查看并审核") {
      const res = await decide(ctx, p, () => openWebReviewForStage(ctx, p, "plan", undefined, candidate));
      if (session.current !== p) throw new Error("规划已变化，请重新核对实施计划");
      if (res.status === "approved" && p.scope) {
        logEvent(ctx, p, "interaction", "plan_review", "approve");
        return executeApproved(ctx, candidate, res.note);
      }
      if (res.status === "rejected") {
        logEvent(ctx, p, "interaction", "plan_review", "reject");
        const entry = rejectReview(ctx, p, "plan", res.reason);
        return output(`实施计划第 ${entry.round} 轮审核未通过（已退回实施计划编写中，未授权执行），请根据以下审核意见修订实施计划后重新调用 plan_record propose 提交审核：\n${res.reason}`);
      }
      deferApproval();
      return output(`${result}，暂缓评审，保持只读，不再追问。`);
    }
    if (choice === "确认计划并执行" && p.scope) return executeApproved(ctx, candidate);
    if (choice === "独立评审计划") {
      const report = await review(pi, ctx, p);
      return output(
        `独立评审结果（尚未确认计划，保持只读，不授权执行）：\n\n${report}\n\n核对阻断项，向用户展示结论，不自动重开确认面板。`,
      );
    }
    if (deepLabel && choice === deepLabel) {
      return output(grantDeepReview(ctx, p, "plan"));
    }
    if (choice === "提出修改意见") {
      const feedback = (await ctx.ui.input("请输入对实施计划的修改意见（留空则由对话补充）：", undefined, { signal: ctx.signal }))?.trim();
      if (feedback) {
        logEvent(ctx, p, "interaction", "plan_review", "reject");
        const entry = rejectReview(ctx, p, "plan", feedback);
        return output(`实施计划第 ${entry.round} 轮审核未通过（已退回实施计划编写中，未授权执行），请根据以下审核意见修订实施计划后重新调用 plan_record propose 提交审核：\n${feedback}`);
      }
      deferApproval();
      return output("计划待修改，等待用户补充意见，本轮不再追问。");
    }
    deferApproval();
    return output(`${result}，暂缓评审，保持只读，不再追问。`);
  }
}
