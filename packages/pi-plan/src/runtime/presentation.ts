import { truncateHead, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { PlanSessionState } from "./session-state.ts";
import { hasCurrentProposal, canResumeReviewFix, canStart, phase, type Plan, type ReviewStage } from "../state.ts";

export function output(value: string) {
  const part = truncateHead(value);
  return {
    content: [
      { type: "text" as const, text: part.content + (part.truncated ? "\n（已截断，请按章节读取）" : "") },
    ],
    details: undefined,
  };
}
export function label(p: Plan) {
  if (p.taskName) return p.taskName;
  const firstLine = p.goal.split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? p.goal;
  const cleaned = firstLine
    .replace(/^#{1,6}\s*/, "")
    .replace(/^(?:[-*+]\s+|\d+[.)、]\s+)/, "")
    .replace(/^(?:目标|需求|任务|主题)\s*[：:]\s*/, "")
    .replace(/\s+/g, " ")
    .trim();
  return (cleaned || p.goal.replace(/\s+/g, " ").trim()).slice(0, 38);
}

export function nextReviewRound(p: Plan, stage: ReviewStage) {
  return (p.reviews?.filter((r) => r.stage === stage).length ?? 0) + 1;
}

export function displayPlan(ctx: ExtensionContext, session: PlanSessionState, key: string) {
  if (!ctx.hasUI) return;
  const p = session.current;
  const stage = p && (p.status === "executing" && !session.executing ? "待继续" : phase(p));
  const status = session.restoreError
    ? "恢复失败 · 只读"
    : session.picking
      ? "选择 Wiki 任务"
      : p
        ? `${session.executing ? "" : "只读 · "}${stage} · ${label(p)}`
        : "";
  ctx.ui.setStatus(key, status ? `PLAN · ${status}` : undefined);
  const lines: string[] = [];
  if (p && !session.collapsed && !session.picking) {
    const done = p.milestones.filter((m) => m.evidence).length;
    if (p.validation && p.milestones.length === 1) lines.push(`验证：${p.validation}`);
    else if (p.milestones.length && hasCurrentProposal(p)) {
      lines.push(`里程碑 ${done}/${p.milestones.length}`);
      const first = p.milestones.findIndex((m) => !m.evidence);
      const start = Math.max(0, (first < 0 ? done : first) - 2);
      for (const [i, m] of p.milestones.entries())
        if (i >= start && i < start + 5)
          lines.push(`${m.evidence ? "✓" : i === first && session.executing ? "●" : "○"} ${m.name}`);
    }
    if (p.questions.length) lines.push(`待确认：${p.questions[0]}`);
    else if (p.next) lines.push(`下一步：${p.next}`);
    if (p.status === "design_pending" && !p.questions.length && p.documents.design)
      lines.push("F6 确认技术方案 · /plan 更多操作");
    else if (p.status === "plan_ready")
      lines.push("F6 继续提交实施计划里程碑 · /plan 更多操作");
    else if (p.status === "approval_pending" && canStart(p))
      lines.push(p.documents.plan ? "F6 评审实施计划 · /plan 更多操作" : "F6 核对执行范围 · /plan 更多操作");
    else if (p.status === "ready" && canStart(p))
      lines.push("F6 核对范围并执行 · /plan 更多操作");
    else if (p.status === "executing" && !session.executing && (canStart(p) || canResumeReviewFix(p)))
      lines.push("F6 核对范围并继续执行 · /plan 更多操作");
    else if (p.status === "acceptance_pending")
      lines.push("F6 验收与结项 · /plan 更多操作");
  }
  ctx.ui.setWidget(key, lines.length ? lines : undefined);
}
