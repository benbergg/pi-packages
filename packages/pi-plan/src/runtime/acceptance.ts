import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionContext, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { acceptance, acceptanceFacts, directCompletion } from "../actions.ts";
import type { Choices } from "../choice.ts";
import { resolveWikiDocPath } from "../config.ts";
import { logEvent } from "../diagnostics.ts";
import { reviewOnly, type Update } from "../record.ts";
import { collectWorkspaceDiffText, computeWorkspaceDiffFingerprint, findStaleVerifiedMilestones, formatAcceptanceCard, scanWorkspaceDiff, type WorkspaceDiffScan } from "../risk.ts";
import { childResults, create, dir, projectTaskReadModel, recordReview, save, summary, type Plan } from "../state.ts";
import { runWebReview } from "../web-review.ts";
import { describeClose, previewClose, requireWiki, resolveClose, wiki } from "../wiki.ts";
import { decisionGuard, executionCandidate, executionTitle, type createApproval, type TaskRuntime } from "./approval.ts";
import type { PlanSessionState } from "./session-state.ts";
import { label, nextReviewRound, output } from "./presentation.ts";

async function openWebAcceptance(
  ctx: ExtensionContext,
  p: Plan,
  diffScan?: WorkspaceDiffScan,
  closeSummary?: string,
  hasCloseConflicts = false,
) {
  let docPath = p.documents.report ?? p.documents.plan ?? p.documents.design ?? ctx.cwd;
  let markdown = "";
  if (p.documents.report) {
    try {
      if (p.storage === "local") {
        markdown = existsSync(p.documents.report) ? readFileSync(p.documents.report, "utf8") : "";
      } else if ("executeTool" in ctx && typeof ctx.executeTool === "function") {
        const res = await wiki(ctx as ExtensionToolContext, "wiki_get", { path: p.documents.report });
        const details = res.details as { body?: unknown } | undefined;
        markdown = typeof details?.body === "string" ? details.body : res.content;
      } else {
        const { absPath } = await resolveWikiDocPath(p.documents.report, ctx.cwd);
        if (absPath) markdown = readFileSync(absPath, "utf8");
      }
    } catch {
      markdown = "";
    }
  }
  if (!markdown.trim()) {
    markdown = `# 交付验收摘要 · ${label(p)}\n\n${summary(p)}`;
  }
  const diffBundle = collectWorkspaceDiffText(ctx.cwd);
  const riskSummary = formatAcceptanceCard(p, diffScan, computeWorkspaceDiffFingerprint(ctx.cwd));
  return runWebReview(ctx, {
    stage: "acceptance",
    round: nextReviewRound(p, "acceptance"),
    title: label(p),
    goal: p.goal,
    docPath,
    markdown,
    scope: p.scope,
    milestones: p.milestones.map((m) => `${m.evidence ? "✓" : "○"} ${m.name}`),
    decisions: p.decisions,
    history: p.reviews,
    diffText: diffBundle?.diffText ?? "",
    riskSummary,
    closeSummary,
    hasCloseConflicts,
    allowCodeOnlyApprove: true,
  });
}

interface AcceptanceRuntime extends TaskRuntime {
  choices: Choices;
  reviewDesign(ctx: ExtensionContext, p: Plan): Promise<void>;
  authorize: ReturnType<typeof createApproval>["authorize"];
  chooseExecution: ReturnType<typeof createApproval>["chooseExecution"];
  focus(ctx: ExtensionContext, plan: Plan): void;
  finish(ctx: ExtensionContext, plan: Plan): void;
  shouldAutoReview(p: Plan, stage: "execution", cwd: string): boolean;
  triggerAutoReview(ctx: ExtensionContext, p: Plan, stage: "execution"): string;
}

export function createAcceptance(runtime: AcceptanceRuntime) {
  const { pi, session, get, update, display, choices, authorize, focus, finish, shouldAutoReview, triggerAutoReview } = runtime;
  const { choose } = choices;

  async function reconfirmExecution(ctx: ExtensionContext, plan: Plan, message: string) {
    const candidate = executionCandidate(plan);
    const choice = await runtime.chooseExecution(ctx, plan, candidate, executionTitle(plan, ctx.cwd, candidate), ["确认并执行", "暂不执行"], "确认并执行");
    if (choice !== "确认并执行") return false;
    authorize(ctx, "dialog", message, candidate);
    return true;
  }

  function done(ctx: ExtensionContext, p: Plan) {
    const completion = directCompletion(projectTaskReadModel(p), () => childResults(p).lines.length > 0);
    if (!completion.allowed) {
      if (completion.next === 'confirm_design') return runtime.reviewDesign(ctx, p);
      pi.sendUserMessage(completion.reason);
      return;
    }
    if (p.status !== "completed") update(ctx, { ...p, status: "completed", next: "" });
    if (!p.taskId) {
      finish(ctx, get());
      return;
    }
    requireWiki(pi);
    session.closing = true;
    session.previewed = false;
    pi.sendUserMessage(`调用 plan_wiki preview，预览 ${p.taskId} 的结项动作。`);
  }

  async function accept(ctx: ExtensionToolContext, u: Update) {
    if (session.gateBlockedThisTurn) throw new Error("本轮已暂缓或仅通过代码验收，不再发起验收。");
    let p = get();
    const children = childResults(p);
    const facts = acceptanceFacts(session.readModel(p, ctx.cwd), children);
    const eligibility = acceptance(facts, u.gapNotes);
    if (!eligibility.allowed) throw new Error(eligibility.reason);
    const { aggregate, design, researchOnly, gaps, partial } = facts;
    const gapNotes = children.gaps.length ? { ...u.gapNotes, ...Object.fromEntries(children.gaps.map(g => [g.name, g.note])) } : u.gapNotes;
    const currentFp = researchOnly ? undefined : computeWorkspaceDiffFingerprint(ctx.cwd);
    const stale = findStaleVerifiedMilestones(p, currentFp);
    if (stale.length) throw new Error(`验证后代码已变：${stale.join('、')}。请补验，或 verify(reuse) 说明无关依据`);
    if (!researchOnly && shouldAutoReview(p, "execution", ctx.cwd)) {
      return output(triggerAutoReview(ctx, p, "execution"));
    }
    if (!ctx.hasUI) return output("请在回复中确认验收并结项");
    const finalOption = gaps.length ? "接受以上遗留并结项（不计为通过）" : "验收并结项并应用以上变更";
    const iterateOption = "验收归档并开启下一轮迭代规划";
    const codeOnlyOption = "通过代码验收（暂不归档，可继续提交/联调）";
    const feedbackOption = "提出修改意见并补修";
    const webOption = "在网页中查看交付与 Diff 并验收";
    const verified = p.milestones.filter((m) => m.evidence).length;
    if (u.verdict || u.verdictNote) {
      const withVerdict = structuredClone(p);
      withVerdict.charter = {
        ...(withVerdict.charter ?? {}),
        ...(u.verdict ? { verdict: u.verdict } : {}),
        ...(u.verdictNote?.trim() ? { verdictNote: u.verdictNote.trim() } : {}),
      };
      const keepExec = session.executing;
      update(ctx, withVerdict);
      if (keepExec) {
        session.executing = true;
        display(ctx);
      }
      p = withVerdict;
    }
    const canContinueIterate = !design && p.charter?.verdict === "iterate" && !p.taskId;
    if (p.taskId) requireWiki(pi);
    const checkDecision = await decisionGuard(session, ctx, p);
    const preview = p.taskId ? await previewClose(ctx, p.taskId) : undefined;
    const conflictCount = preview?.conflicts?.length ?? 0;
    const hasConflicts = conflictCount > 0;
    const closeOption = hasConflicts ? "继续处理归档冲突（尚未批准写入）" : finalOption;
    const options = aggregate ? [closeOption, '暂不结项'] : partial ? [closeOption, feedbackOption, '回到执行模式补充验证', '暂不结项'] : researchOnly
      ? [...(canContinueIterate ? [iterateOption] : []), closeOption, "暂不结项"]
      : [
          ...(canContinueIterate ? [iterateOption] : []),
          webOption,
          closeOption,
          codeOnlyOption,
          feedbackOption,
          "回到执行模式补充验证",
          "暂不结项",
        ];
    const diffScan = researchOnly ? undefined : scanWorkspaceDiff(ctx.cwd, p.executionBaseline);
    function checkDelivery() {
      checkDecision();
      if (children.lines.join('\n') !== childResults(p).lines.join('\n')) throw new Error('子规划结果已变化，请重新核对后验收');
      if (!researchOnly && currentFp !== computeWorkspaceDiffFingerprint(ctx.cwd)) throw new Error('交付已变化，请重新核对后验收');
    }
    const head = [
      `验收并结项 · ${label(p)}`,
      ...(aggregate ? ['子规划汇总验收'] : [p.goal !== label(p) ? p.goal : '', ...children.lines]),
      aggregate ? '' : design ? '设计已确认，未实施' : researchOnly ? "纯调研结项（无实施里程碑）" : p.validation ? `验证要求：${p.validation}` : `里程碑 ${verified}/${p.milestones.length} 已验证`,
    ];
    let nextOps: string | undefined;
    let closeContent: string | undefined;
    let body = aggregate ? children.lines.join('\n') : researchOnly ? summary(p) : formatAcceptanceCard({ ...p, gapNotes }, diffScan, currentFp);
    if (preview && p.taskId) {
      if (hasConflicts) {
        closeContent = `有 ${conflictCount} 处归档目标冲突，仅结项时需要处理。`;
      } else {
        const resolved = describeClose(p.taskId, preview.recommendedActions);
        nextOps = resolved.ops;
        closeContent = resolved.content;
      }
      if (!hasConflicts) body += "\n" + closeContent;
    }
    const deferAcceptance = () => {
      session.gateBlockedThisTurn = true;
      if (partial) session.revokeExecution();
      else session.pauseExecution();
      display(ctx);
      return output(partial ? "未通过项已保留，暂停执行，未归档。" : "保持待验收只读，未归档。");
    };
    const finalizeArchive = async (plan: Plan, note?: string) => {
      checkDelivery();
      if (hasConflicts && plan.taskId && preview) {
        const resolved = await resolveClose(ctx, plan.taskId, choices, preview);
        if (!resolved) return deferAcceptance();
        const decision = await choose(ctx, [...head, body, resolved.content].join("\n"), [finalOption, "暂不结项"], "permission");
        checkDelivery();
        logEvent(ctx, plan, "interaction", "accept", decision === finalOption ? "approve" : "defer");
        if (decision !== finalOption) return deferAcceptance();
        nextOps = resolved.ops;
      }
      const done = structuredClone(plan);
      if (!researchOnly || aggregate) {
        recordReview(done, 'acceptance', 'approved', partial ? `接受遗留（不计为通过）：${gaps.join('、')}` : note);
        done.gapNotes = gapNotes;
        if (!aggregate && done.taskId) done.acceptedBaseline = currentFp ?? null;
        if (partial) delete done.codeAccepted;
      }
      done.status = "completed";
      done.acceptedGaps = gaps;
      done.next = "";
      update(ctx, done, "accepted");
      if (!done.taskId) {
        finish(ctx, get());
        session.justArchived = true;
        return output("已验收并归档本地规划。");
      }
      session.closing = true;
      session.previewed = true;
      session.previewOps = nextOps;
      return output(
        `已确认验收。调用 wiki_task_close_apply：taskId=${done.taskId}，actions 按以下最终坐标填写，taskId 仅传顶层，单来源可省 sourceDocs，保留多来源并补充提炼正文；无动作传 []：\n${nextOps}`,
      );
    };
    const acceptCodeOnly = (plan: Plan, note?: string) => {
      checkDelivery();
      session.gateBlockedThisTurn = true;
      const next = structuredClone(plan);
      recordReview(next, "acceptance", "approved", note || "代码验收通过（暂不归档）");
      next.codeAccepted = true;
      next.status = "acceptance_pending";
      next.next = "代码验收已通过（暂未归档），可按约定完成提交/推送或联调后再次调用 plan_record accept 结项归档";
      const keepExec = session.grant?.cwd === ctx.cwd;
      update(ctx, next, "code_accepted");
      if (keepExec) {
        session.executing = true;
        display(ctx);
      }
      return output(
        `已通过代码验收${note ? `（附注：${note}）` : ""}，任务暂未归档。可按约定继续提交/推送或联调；全部收尾后再次调用 plan_record accept 完成结项归档。`,
      );
    };
    const reenterForFeedback = async (plan: Plan, feedback: string) => {
      const next = structuredClone(plan);
      const entry = recordReview(next, "acceptance", "rejected", feedback);
      if (session.grant?.cwd === ctx.cwd) {
        session.executing = true;
        update(ctx, next, "acceptance_rejected");
        display(ctx);
        return output(
          `代码验收第 ${entry.round} 轮提出以下修改意见，已进入执行模式，请按原执行范围原地补修并复验（无需修改实施计划，verify 用 affected 标明全部补修项）：\n${feedback}`,
        );
      }
      update(ctx, next, "acceptance_rejected");
      if (next.scope && !reviewOnly(next.scope)) {
        if (await reconfirmExecution(ctx, next, feedback)) {
          return output(
            `代码验收第 ${entry.round} 轮提出以下修改意见，已重新核对范围并进入执行模式，请原地补修并复验（无需修改实施计划，verify 用 affected 标明全部补修项）：\n${feedback}`,
          );
        }
        session.gateBlockedThisTurn = true;
        return output(`代码验收第 ${entry.round} 轮修改意见已记录，但暂未恢复执行授权（保持只读）：\n${feedback}`);
      }
      return output(
        `代码验收第 ${entry.round} 轮提出以下修改意见，当前会话无原授权，请用 plan_record request_execution 核对范围后原地补修，verify 用 affected 标明全部补修项：\n${feedback}`,
      );
    };
    const finalizeArchiveAndIterate = (plan: Plan) => {
      checkDelivery();
      const done = structuredClone(plan);
      if (!researchOnly) recordReview(done, "acceptance", "approved");
      done.status = "completed";
      done.acceptedGaps = gaps;
      done.next = "";
      update(ctx, done, "accepted");
      finish(ctx, get());
      const archivedDocs = Object.entries(done.documents).map(
        ([k]) => `${k}: ${join(dir(done.id, true), `${k}.md`)}`,
      );
      const nextGoal = done.charter?.verdictNote
        ? `继续迭代（承接 ${label(done)}）：${done.charter.verdictNote}`
        : `继续迭代：${done.goal}`;
      const nextPlan = create(nextGoal, ctx.cwd, done.storage);
      nextPlan.depth = done.depth;
      nextPlan.originalGoal = done.originalGoal ?? done.goal;
      nextPlan.decisions = [
        `承接上轮验收结论（继续迭代）：${done.charter?.verdictNote ?? done.goal}`,
        ...(archivedDocs.length ? [`上轮归档参考文档：${archivedDocs.join("；")}`] : []),
      ];
      nextPlan.next = "围绕上轮未验证项或下一阶段目标，先明确本轮范围再进入设计";
      save(nextPlan);
      focus(ctx, nextPlan);
      return output(
        `已验收并归档上轮规划，并自动开启下一轮迭代规划（${nextPlan.id.slice(0, 8)}，当前只读规划中）。请先与用户确认本轮迭代范围，再按规范编写技术方案。`,
      );
    };
    const choice = await choose(ctx, [...head, body, hasConflicts ? closeContent : ""].filter(Boolean).join("\n"), options, "permission");
    logEvent(
      ctx,
      p,
      "interaction",
      "accept",
      choice === iterateOption
        ? "approve_iterate"
        : choice === webOption
          ? "web_accept"
          : choice === closeOption
            ? hasConflicts ? "resolve_conflicts" : "approve"
            : choice === codeOnlyOption
              ? "approve_code_only"
              : choice === feedbackOption
                ? "adjust"
                : choice === "回到执行模式补充验证"
                  ? "reverify"
                  : "defer",
      diffScan?.assessment.level,
    );
    checkDecision();
    if ((partial || aggregate) && choice && !options.includes(choice)) throw new Error('存在遗留，不能标记通过');
    if (choice === iterateOption) {
      return finalizeArchiveAndIterate(p);
    }
    if (choice === webOption) {
      const res = await openWebAcceptance(ctx, p, diffScan, closeContent, hasConflicts);
      checkDecision();
      if (res.status === "approved") {
        logEvent(ctx, p, "interaction", "accept", hasConflicts ? "resolve_conflicts" : "approve", diffScan?.assessment.level);
        return finalizeArchive(p, res.note);
      }
      if (res.status === "approved_code_only") {
        logEvent(ctx, p, "interaction", "accept", "approve_code_only", diffScan?.assessment.level);
        return acceptCodeOnly(p, res.note);
      }
      if (res.status === "rejected") {
        logEvent(ctx, p, "interaction", "accept", "reject", diffScan?.assessment.level);
        return reenterForFeedback(p, res.reason);
      }
      return deferAcceptance();
    }
    if (choice === codeOnlyOption) {
      return acceptCodeOnly(p);
    }
    if (choice === feedbackOption) {
      const feedback = (
        await ctx.ui.input("请输入代码修改意见（将原地补修并复验，不修改实施计划）：", undefined, { signal: ctx.signal })
      )?.trim();
      checkDecision();
      if (feedback) return reenterForFeedback(p, feedback);
      session.gateBlockedThisTurn = true;
      return output("等待用户补充修改意见，本轮不再追问。");
    }
    if (choice !== closeOption && choice !== "回到执行模式补充验证") {
      return deferAcceptance();
    }
    if (choice === "回到执行模式补充验证") {
      const next = structuredClone(p);
      next.status = "executing";
      if (next.autoReviewed) delete next.autoReviewed.execution;
      if (session.grant?.cwd === ctx.cwd) {
        session.executing = true;
        update(ctx, next);
        display(ctx);
        return output("已回到执行模式，范围与决策不变；补充验证后用 plan_record verify 记录。");
      }
      update(ctx, next);
      if (next.scope && !reviewOnly(next.scope)) {
        if (await reconfirmExecution(ctx, next, '补充验证')) {
          return output("已重新核对范围并回到执行模式，补充验证后用 plan_record verify 记录。");
        }
        session.gateBlockedThisTurn = true;
        return output("暂不执行，保持只读；如需恢复执行可调用 plan_record request_execution 或按 F6。");
      }
      return output("当前会话没有原授权，保持只读，请用 plan_record request_execution 提供执行范围后恢复执行。");
    }
    return finalizeArchive(p);
  }
  return { accept, done };
}

// 已确认坐标只能原样使用；调整目标后必须重新确认，并复核验收时的工作区。
export async function checkArchive(
  ctx: ExtensionContext, s: PlanSessionState, current: Plan, taskId: string, next: string,
  choices: Choices, focus: AcceptanceRuntime["focus"], deny: (reason: string) => { block: true; reason: string },
) {
  const checkBaseline = async () => {
    if (!current.milestones.length) return;
    const baseline = current.acceptedBaseline;
    const actual = computeWorkspaceDiffFingerprint(ctx.cwd);
    if (baseline && actual === baseline) return;
    if (!baseline && await choices.confirmAction(ctx, '交付基线不可比', '请人工核对验收后交付未变，确认仍可归档？') && s.current === current && s.closing) return;
    if (s.current !== current) return deny('当前任务已变化');
    const p = structuredClone(current);
    p.status = 'acceptance_pending';
    p.next = '归档前交付基线变化或不可比，请重新核对证据和遗留';
    delete p.acceptedBaseline;
    delete p.acceptedGaps;
    delete p.codeAccepted;
    if (p.autoReviewed) delete p.autoReviewed.execution;
    s.closing = false;
    s.previewed = false;
    s.previewOps = undefined;
    s.revokeExecution();
    save(p);
    focus(ctx, p);
    return deny(p.next);
  };
  if (s.previewOps !== undefined && next === s.previewOps) return checkBaseline();
  const changes = [s.previewOps && `原确认：\n${s.previewOps}`, next || "仅归档，不写入正式知识库"].filter(Boolean).join("\n变更为：\n");
  s.previewed = false;
  s.previewOps = undefined;
  if (await choices.confirmAction(ctx, `确认归档 ${taskId} 并应用以下变更？`, changes) && s.current === current && s.closing) {
    const blocked = await checkBaseline();
    if (blocked) return blocked;
    s.previewOps = next;
    s.previewed = true;
    return;
  }
  return deny("已保留原任务，重新预览后再确认");
}
