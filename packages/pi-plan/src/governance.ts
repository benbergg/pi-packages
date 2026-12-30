import { createRequire } from "node:module";
import { isAbsolute, join, relative, resolve } from "node:path";
import { getPackageDir } from "@earendil-works/pi-coding-agent";
import type { PocRedline, ReviewIssue, ReviewVerdict } from "../../pi-protocol/index.ts";
import type { Plan } from "./state.ts";
import { classifyGrant, type CapabilityGrant, type GovernanceTier } from "./capability.ts";
export { capabilityGrantSchema, governanceMetricsSchema, formatCapabilityGrant, openBashWithPaths,
  type CapabilityGrant, type GovernanceMetrics, type GovernanceTier } from "./capability.ts";

export interface GovernancePolicy {
  tier: GovernanceTier;
  label: string;
  /** Replan count threshold that triggers the convergence circuit breaker. */
  maxTotalReplans: number;
  /** Cost warning/circuit-breaker threshold in USD (overridden by grantSpec.maxCostUsd when set). */
  budgetWarnUsd: number;
}

const POC_REDLINES = new Set<PocRedline>(["distorts_result", "unauthorized_egress_or_cost", "breaks_prod"]);

/**
 * Resolves deterministic risk-tiered governance level from plan charter, depth, and capability grant.
 * - L1 (轻量/实验): depth=轻量 or charter.mode in (poc, watch) unless explicitly escalated to L3
 * - L3 (生产高危): depth=深度 or grantSpec touches sensitive paths or externalPolicy=budgeted
 * - L2 (标准研发): default
 */
export function resolveGovernancePolicy(p: Pick<Plan, "depth" | "charter" | "grantSpec" | "workflow">): GovernancePolicy {
  const level = classifyGrant(p);
  if (level.tier === "L3") {
    return {
      ...level,
      maxTotalReplans: 4,
      budgetWarnUsd: 40,
    };
  }

  if (level.tier === "L1") {
    return {
      ...level,
      maxTotalReplans: 2,
      budgetWarnUsd: 8,
    };
  }

  return {
    ...level,
    maxTotalReplans: 3,
    budgetWarnUsd: 20,
  };
}

/**
 * Matches a workspace-relative path against a simple glob/prefix pattern.
 * Supports `*` (single segment), `**` (any depth), and directory prefixes (`packages/foo` or `packages/foo/`).
 */
export function matchGrantPath(relPath: string, pattern: string): boolean {
  const normPath = relPath.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
  const normPattern = pattern.trim().replace(/\\/g, "/").replace(/^\.\//, "");
  if (!normPattern) return false;
  if (normPattern === "*" || normPattern === "**" || normPattern === "**/*") return true;

  // Plain prefix without glob wildcards matches exact file or directory subtree.
  if (!/[*?]/.test(normPattern)) {
    const clean = normPattern.replace(/\/+$/, "");
    return normPath === clean || normPath.startsWith(`${clean}/`);
  }

  // Convert glob to regex cleanly.
  let regex = "^";
  for (let i = 0; i < normPattern.length; i++) {
    const ch = normPattern[i];
    if (ch === "*") {
      if (normPattern[i + 1] === "*") {
        if (normPattern[i + 2] === "/") {
          regex += "(?:.*/)?";
          i += 2;
        } else {
          regex += ".*";
          i += 1;
        }
      } else {
        regex += "[^/]*";
      }
    } else if (ch === "?") {
      regex += "[^/]";
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      regex += `\\${ch}`;
    } else {
      regex += ch;
    }
  }
  regex += "$";
  return new RegExp(regex).test(normPath);
}

// 与 Pi 文件工具共用路径实现，包入口未导出这两个函数。
const { resolveToCwd, readCandidates }: {
  resolveToCwd(input: string, cwd: string): string;
  readCandidates(input: string, cwd: string): { absolutePath: string }[];
} = createRequire(import.meta.url)(join(getPackageDir(), "dist/core/tools/path-utils.js"));

export function resolveRelativeTargetPath(cwd: string, rawPath: string): { rel: string; outsideCwd: boolean } {
  const abs = resolveToCwd(rawPath, cwd);
  const rel = relative(resolve(cwd), abs).replace(/\\/g, "/");
  const outsideCwd = rel === ".." || rel.startsWith("../") || isAbsolute(rel);
  return { rel: rel || ".", outsideCwd };
}

/**
 * Evaluates whether a write/edit operation on rawPath is permitted by CapabilityGrant.
 * Returns undefined if allowed, or a concise denial reason if blocked.
 */
export function checkWriteCapability(
  cwd: string,
  rawPath: string,
  grant?: CapabilityGrant,
  tool: "write" | "edit" = "write",
): string | undefined {
  if (!grant?.writeGlobs?.length && !grant?.forbiddenPaths?.length) return undefined;
  if (tool === "write") return checkTarget(cwd, rawPath, grant);
  // edit 的 findFile 可选中任一候选；授权不依赖检查瞬间的文件存在性。
  for (const { absolutePath } of readCandidates(rawPath, cwd)) {
    const violation = checkTarget(cwd, absolutePath, grant);
    if (violation) return violation;
  }
  return undefined;
}

function checkTarget(cwd: string, rawPath: string, grant: CapabilityGrant): string | undefined {
  const { rel, outsideCwd } = resolveRelativeTargetPath(cwd, rawPath);
  if (outsideCwd) {
    return `越界拦截：${rawPath} 位于授权工作目录（${cwd}）之外，如需修改请先申请扩大授权`;
  }
  if (grant.forbiddenPaths?.length) {
    const hit = grant.forbiddenPaths.find((pat) => matchGrantPath(rel, pat));
    if (hit) {
      return `越界拦截：${rel} 命中禁止修改路径（${hit}），如需修改请先经用户确认并更新授权`;
    }
  }
  if (grant.writeGlobs?.length) {
    const allowed = grant.writeGlobs.some((pat) => matchGrantPath(rel, pat));
    if (!allowed) {
      return `越界拦截：${rel} 超出已授权写入目录（${grant.writeGlobs.join("、")}），如需修改请用 request_execution(replaceScope:true) 申请范围变更`;
    }
  }
  return undefined;
}

export interface GovernanceBudgetStatus {
  policy: GovernancePolicy;
  replanCount: number;
  totalCostUsd: number;
  costLimitUsd: number;
  exceeded: boolean;
  reasons: string[];
}

export function evaluateGovernanceBudget(p: Plan): GovernanceBudgetStatus {
  const policy = resolveGovernancePolicy(p);
  const replanCount = p.governance?.replanCount ?? 0;
  const totalCostUsd = p.governance?.totalCostUsd ?? 0;
  const costLimitUsd = p.grantSpec?.maxCostUsd ?? policy.budgetWarnUsd;

  const reasons: string[] = [];
  if (replanCount >= policy.maxTotalReplans) {
    reasons.push(`已重规划 ${replanCount} 次（${policy.label} 阈值 ${policy.maxTotalReplans} 次）`);
  }
  if (costLimitUsd > 0 && totalCostUsd >= costLimitUsd) {
    reasons.push(`累计成本 $${totalCostUsd.toFixed(2)} 已达阈值 $${costLimitUsd.toFixed(2)}`);
  }

  return {
    policy,
    replanCount,
    totalCostUsd,
    costLimitUsd,
    exceeded: reasons.length > 0,
    reasons,
  };
}

export interface NormalizedReviewVerdict {
  rawVerdict: ReviewVerdict["verdict"];
  effectiveVerdict: "pass" | "revise";
  blocking: ReviewIssue[];
  downgraded: Array<{ issue: ReviewIssue; reason: string }>;
  advisory: Array<{ note: string }>;
  summary: string;
}

/**
 * Deterministically normalizes a structured reviewer verdict according to governance tier.
 * - If no valid blocking issues remain, effectiveVerdict is forced to "pass".
 * - Under L1 (PoC), any blocking issue without an explicit PoC redline is downgraded to advisory.
 */
export function normalizeReviewVerdict(
  verdict: ReviewVerdict,
  tier: GovernanceTier,
): NormalizedReviewVerdict {
  const blocking: ReviewIssue[] = [];
  const downgraded: Array<{ issue: ReviewIssue; reason: string }> = [];
  const advisory = [...(verdict.advisory ?? [])];

  for (const issue of verdict.blocking ?? []) {
    if (tier === "L1") {
      if (!issue.pocRedline || !POC_REDLINES.has(issue.pocRedline)) {
        downgraded.push({
          issue,
          reason: "L1 PoC 护栏：未命中实验失真/越权外发或费用/破坏生产三条红线，自动降级为非阻断建议",
        });
        advisory.push({ note: `[降级][${issue.category}] ${issue.fileLine}: ${issue.counterexample}` });
        continue;
      }
    }
    blocking.push(issue);
  }

  const effectiveVerdict: "pass" | "revise" = blocking.length > 0 ? "revise" : "pass";
  return {
    rawVerdict: verdict.verdict,
    effectiveVerdict,
    blocking,
    downgraded,
    advisory,
    summary: verdict.summary,
  };
}

export function formatNormalizedVerdictBanner(normalized: NormalizedReviewVerdict): string {
  const header =
    normalized.effectiveVerdict === "pass"
      ? normalized.rawVerdict === "revise"
        ? `[结构化评审裁决：已自动归一为通过（原报 revise，${normalized.downgraded.length} 项非红线问题已降级）]`
        : "[结构化评审裁决：通过（0 项阻断级问题）]"
      : `[结构化评审裁决：需修订（${normalized.blocking.length} 项有效阻断级问题${normalized.downgraded.length ? `，另 ${normalized.downgraded.length} 项已降级` : ""}）]`;

  const lines = [header, `摘要：${normalized.summary}`];
  for (const [i, item] of normalized.blocking.entries()) {
    const redline = item.pocRedline ? ` [redline:${item.pocRedline}]` : "";
    lines.push(`${i + 1}. [${item.category}]${redline} ${item.fileLine} → ${item.counterexample} → 最小修法：${item.minFix}`);
  }
  if (normalized.downgraded.length) {
    lines.push("已自动降级（不阻塞推进）：");
    for (const d of normalized.downgraded) {
      lines.push(`- [${d.issue.category}] ${d.issue.fileLine}：${d.reason}`);
    }
  }
  return lines.join("\n");
}

/**
 * Fallback governance reminder when a reviewer replies with plain markdown instead of calling `agent_review_verdict`.
 * Ensures L1 PoC redline guardrails still apply even when structured verdict submission is skipped.
 */
export function formatUnstructuredReviewReminder(policy: GovernancePolicy): string {
  if (policy.tier === "L1") {
    return [
      `[治理护栏提示 · ${policy.label}] 评审员未调用 agent_review_verdict 提交结构化裁决（纯文本回传）。`,
      "请主控严格执行 L1 PoC 三条红线过滤：仅命中「实验结论失真 / 越权外发或费用 / 破坏生产代码」的问题可列为 Accept（阻断）；其余边界/防御性建议一律自动降级为 Defer，严禁因此触发 replan 或阻塞推进。",
    ].join("\n");
  }
  return `[治理护栏提示 · ${policy.label}] 评审员未调用 agent_review_verdict 提交结构化裁决，请主控按四分诊（Accept/Defer/Reject/Escalate）独立核实源码后再决定是否修订，严禁采纳 [defense] 防御性扩边界项。`;
}
