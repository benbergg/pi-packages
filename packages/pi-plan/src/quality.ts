export { pendingDocs, isPlanStale } from "./state.ts";

export interface PlanLintOptions {
  verificationOnly?: boolean;
  bugfix?: boolean;
}

const hasMilestoneStructure = (content: string) =>
  /(?:里程碑|交付项)\s*[:：]?\s*\S|(?:Task|Step|任务|步骤|阶段)\s*1\b/iu.test(content);

const hasCodeOrConfigTarget = (content: string) =>
  /(?:`[^`\n]+\/[^`\n]+`|(?:src|test|lib|config|packages)\/[\w.-]+|[\w-]+\.(?:ts|tsx|js|jsx|mjs|cjs|java|kt|py|go|rs|sql|xml|ya?ml|json|md|html|css|sh|vue|properties|conf|toml)\b|[A-Z][A-Za-z0-9_]+(?:Controller|Service|Mapper|Config|Handler|Manager|Adapter|Store|Client|Repository|Test)\b|[a-zA-Z_][a-zA-Z0-9_]*\([^()\n]*\))/.test(content);

const hasVerificationMatrix = (content: string) =>
  /(?:验证矩阵|测试矩阵|验收矩阵|预期观察|预期结果|校验项)\s*[:：]?\s*\S/u.test(content);

const hasExecutableVerification = (content: string) =>
  /```(?:bash|sh|shell|console)\s+\S[\s\S]*?```/i.test(content) ||
  /(?:^|\n)\s*(?:[-*]\s*)?Run\s*[:：]\s*\S/im.test(content) ||
  /\b(?:mvn|gradle|npm|pnpm|yarn|node|vitest|jest|pytest|go\s+test|cargo\s+test|curl|psql|mysql|tsx|bash|sh)\b/i.test(content) ||
  /(?:无本地自动(?:验证)?命令|仅(?:需)?(?:真实|测试|预发)环境|纯(?:文档|调研|人工)核验)/u.test(content);

const hasBoundaryOrPrereq = (content: string) =>
  /(?:前置核对|实施前核对|开工前核对|待核实|非目标|不变量|执行范围|风险边界|回滚|回退|停止点)/u.test(content);

const hasBugfixBoundary = (content: string) =>
  hasBoundaryOrPrereq(content) || /(?:hotfix[_-]|开发分支|拟建分支|不修改|不改动)/iu.test(content);

/**
 * Deterministic, 0-token structural lint for full formal implementation plans
 * and lightweight single-doc bugfix plans.
 * Returns human-readable missing items; empty array means valid.
 */
export function lintPlanDocument(content: string, options: PlanLintOptions = {}): string[] {
  const issues: string[] = [];
  if (options.bugfix) {
    if (!hasCodeOrConfigTarget(content)) {
      issues.push("缺少具体代码/配置落点（需标明涉及项目、文件、类或函数）");
    }
    if (!hasExecutableVerification(content)) {
      issues.push("缺少可执行验证命令（需提供测试命令；确无本地命令时请显式注明“无本地自动命令/需真实环境联调”）");
    }
    if (!hasBugfixBoundary(content)) {
      issues.push("缺少开发分支、改动边界（改/不改）或回滚说明");
    }
    return issues;
  }

  const isVerificationPlan =
    options.verificationOnly ||
    /^#\s+.*(?:验证计划|测试计划|回归计划|验收计划)/m.test(content);

  if (!hasMilestoneStructure(content)) {
    issues.push("缺少里程碑或分阶段交付项（需与 propose.milestones 同名同序）");
  }
  if (isVerificationPlan) {
    if (!hasVerificationMatrix(content) && !hasCodeOrConfigTarget(content)) {
      issues.push("缺少验证矩阵/预期观察项或具体定位对象");
    }
  } else if (!hasCodeOrConfigTarget(content)) {
    issues.push("缺少具体代码/配置落点（需标明模块相对路径、文件、类或方法，不能只复述设计摘要）");
  }
  if (!hasExecutableVerification(content)) {
    issues.push("缺少可执行验证命令（需提供验证命令及过滤口径；确无本地命令时请显式注明“无本地自动命令/需真实环境联调”）");
  }
  if (!hasBoundaryOrPrereq(content)) {
    issues.push("缺少前置核对/待核实项、非目标红线或发布回滚边界");
  }
  return issues;
}

function normalize(s: string) {
  return s.replace(/\s+/g, "");
}

/**
 * Verifies that every milestone submitted to propose appears in the plan markdown.
 */
export function findMissingMilestones(milestones: readonly string[], planContent: string): string[] {
  const body = normalize(planContent);
  return milestones.filter((name) => !body.includes(normalize(name)));
}
