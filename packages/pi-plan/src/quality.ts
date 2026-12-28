import type { Plan } from "./state.ts";

export function pendingDocs(p: Plan) {
  return p.changes?.flatMap(c => c.pending) ?? [];
}

export interface PlanLintOptions {
  verificationOnly?: boolean;
  bugfix?: boolean;
}

const hasMilestoneStructure = (content: string) =>
  (/里程碑/u.test(content) && (/\|.+\|/.test(content) || /^\s*(?:[-*]|\d+\.)\s+\S/m.test(content))) ||
  /^#{2,4}\s*(?:Task|Step|任务|步骤|阶段)\s*1\b/im.test(content);

const hasCodeOrConfigTarget = (content: string) =>
  /`[^`\n]*(?:\/|\.(?:ts|tsx|js|jsx|mjs|cjs|java|kt|py|go|rs|sql|xml|ya?ml|json|md|html|css|sh|vue|properties|conf|toml)\b|[A-Z][A-Za-z0-9_]+(?:Controller|Service|Mapper|Config|Handler|Manager|Adapter|Store|Client|Repository|Test)\b|[a-zA-Z_][a-zA-Z0-9_]*\([^`\n]*\))[^`\n]*`/.test(
    content,
  );

const hasVerificationMatrix = (content: string) =>
  /(?:验证矩阵|测试矩阵|验收矩阵|预期观察|预期结果|校验项)/u.test(content) &&
  (/\|.+\|/.test(content) || /^\s*(?:[-*]|\d+\.)\s+\S/m.test(content));

const hasExecutableVerification = (content: string) =>
  /```[\s\S]*?\S[\s\S]*?```/.test(content) ||
  /(?:^|\n)\s*(?:[-*]\s*)?Run\s*[:：]\s*\S/im.test(content) ||
  /`[^`\n]*\b(?:mvn|gradle|npm|pnpm|yarn|node|vitest|jest|pytest|go\s+test|cargo\s+test|curl|psql|mysql|tsx|bash|sh)\b[^`\n]*`/i.test(
    content,
  ) ||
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
      issues.push("缺少具体代码/配置落点（需用反引号标明涉及项目、文件、类或函数）");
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
    issues.push("缺少里程碑总览表或明确的 Task/Step 分阶段结构（需与 propose.milestones 同名同序）");
  }
  if (isVerificationPlan) {
    if (!hasVerificationMatrix(content) && !hasCodeOrConfigTarget(content)) {
      issues.push("缺少验证矩阵/预期观察项或具体定位对象");
    }
  } else if (!hasCodeOrConfigTarget(content)) {
    issues.push("缺少具体代码/配置落点（需用反引号标明模块相对路径、文件、类或方法，不能只复述设计摘要）");
  }
  if (!hasExecutableVerification(content)) {
    issues.push("缺少可执行验证命令（需提供代码块或 Run 命令及过滤口径；确无本地命令时请显式注明“无本地自动命令/需真实环境联调”）");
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

/**
 * Returns true if the plan was written against an older revision of design (or marked stale on import).
 */
export function isPlanStale(p: Plan): boolean {
  if (p.planStale || pendingDocs(p).length) return true;
  if (!p.documents.plan || p.designVersion === undefined) return false;
  return p.planDesignVersion === undefined || p.planDesignVersion < p.designVersion;
}

const statusCodeTokenRe =
  /\b[A-Z]{2,}(?:_[A-Z0-9]+)+\b|\b(?:SUCCEEDED|FAILED|UNKNOWN|CONFLICT|SKIPPED|PENDING|CONFIRMED|ACCEPTED|RUNNING|ACTIVE|CANCELLED|EXPIRED|TIMEOUT|RETRY)\b|(?<!\d)(?:200|201|202|204|400|401|403|404|409|415|422|429|500|502|503|504)(?:\/\d{3,4})?(?!\d)/g;

const tableSeparatorRe = /^\|\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)*\|?$/;
const listItemStartRe = /^\s*(?:[-*+]|\d+[.)、])\s+/;

function countDistinctStatusTokens(text: string): number {
  const matches = text.match(statusCodeTokenRe);
  return matches ? new Set(matches).size : 0;
}

function clipSnippet(text: string, max = 18): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

function formatReadabilityLoc(heading: string | undefined, snippet: string, detail: string): string {
  const prefix = heading ? `「${heading}」` : "";
  return `${prefix}"${clipSnippet(snippet)}"(${detail})`;
}

/**
 * Deterministic, 0-token readability lint for design/plan documents.
 * Detects "wall of text" compression anti-patterns without blocking valid saves.
 */
export function lintReadability(content: string): string[] {
  const stripped = content.replace(/```[\s\S]*?```/g, "\n");
  const lines = stripped.split(/\r?\n/);

  const longBlockHits: string[] = [];
  const overloadedCellHits: string[] = [];
  const denseStatusHits: string[] = [];

  const paragraphs: Array<{ text: string; heading?: string }> = [];
  const listItems: Array<{ text: string; heading?: string }> = [];
  let currentHeading: string | undefined;
  let paraBuf: string[] = [];
  let paraHeading: string | undefined;
  let listBuf: string[] = [];
  let listHeading: string | undefined;

  const flushPara = () => {
    if (paraBuf.length) {
      paragraphs.push({ text: paraBuf.join(" ").trim(), heading: paraHeading });
      paraBuf = [];
      paraHeading = undefined;
    }
  };
  const flushList = () => {
    if (listBuf.length) {
      listItems.push({ text: listBuf.join(" ").trim(), heading: listHeading });
      listBuf = [];
      listHeading = undefined;
    }
  };

  for (const raw of lines) {
    const trimmed = raw.trim();
    if (!trimmed) {
      flushPara();
      flushList();
      continue;
    }
    const headingMatch = /^#{1,6}\s+(.+)$/.exec(trimmed);
    if (headingMatch) {
      flushPara();
      flushList();
      currentHeading = headingMatch[1].trim();
      continue;
    }
    if (/^>/.test(trimmed) || /^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      flushPara();
      flushList();
      continue;
    }
    if (trimmed.startsWith("|") && trimmed.includes("|", 1)) {
      flushPara();
      flushList();
      if (!tableSeparatorRe.test(trimmed)) {
        const cells = trimmed
          .replace(/^\|/, "")
          .replace(/\|$/, "")
          .split("|")
          .map((c) => c.trim());
        for (const cell of cells) {
          if (cell.length > 200 && overloadedCellHits.length < 3) {
            overloadedCellHits.push(formatReadabilityLoc(currentHeading, cell, `${cell.length}字`));
          }
        }
      }
      continue;
    }
    if (listItemStartRe.test(raw)) {
      flushPara();
      flushList();
      listHeading = currentHeading;
      listBuf.push(trimmed.replace(listItemStartRe, ""));
      continue;
    }
    if (listBuf.length && /^\s{2,}/.test(raw)) {
      listBuf.push(trimmed);
      continue;
    }
    flushList();
    if (!paraBuf.length) paraHeading = currentHeading;
    paraBuf.push(trimmed);
  }
  flushPara();
  flushList();

  for (const { text, heading } of paragraphs) {
    if (text.length > 240 && longBlockHits.length < 3) {
      longBlockHits.push(formatReadabilityLoc(heading, text, `${text.length}字`));
    }
    const statusCount = countDistinctStatusTokens(text);
    if (statusCount >= 4 && denseStatusHits.length < 3) {
      denseStatusHits.push(formatReadabilityLoc(heading, text, `${statusCount}项状态/错误码`));
    }
  }
  for (const { text, heading } of listItems) {
    const sentences = (text.match(/[。；;]/g) ?? []).length;
    if (text.length > 280 && sentences >= 3 && longBlockHits.length < 3) {
      longBlockHits.push(formatReadabilityLoc(heading, text, `${text.length}字`));
    }
    const statusCount = countDistinctStatusTokens(text);
    if (statusCount >= 4 && denseStatusHits.length < 3) {
      denseStatusHits.push(formatReadabilityLoc(heading, text, `${statusCount}项状态/错误码`));
    }
  }

  const warnings: string[] = [];
  if (longBlockHits.length) {
    warnings.push(
      `存在超长文本段落或单条列表（超过 240/280 字），建议按语义拆分为带加粗关键词前缀的短列表或表格（命中：${longBlockHits.join("；")}）`,
    );
  }
  if (overloadedCellHits.length) {
    warnings.push(
      `表格存在超长单元格（超过 200 字），建议精简单元格要点，将复杂逻辑下沉为短列表或子小节（命中：${overloadedCellHits.join("；")}）`,
    );
  }
  if (denseStatusHits.length) {
    warnings.push(
      `单段纯文本内集中罗列了多个状态/错误码（≥4 项），建议改用状态对照表提升可扫读性（命中：${denseStatusHits.join("；")}）`,
    );
  }
  return warnings;
}
