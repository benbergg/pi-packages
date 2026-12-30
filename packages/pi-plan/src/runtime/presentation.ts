import { truncateHead } from "@earendil-works/pi-coding-agent";
import type { Plan, ReviewStage } from "../state.ts";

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
