import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  formatAdoptionMode,
  formatAdoptionVerdict,
  type ExecutionBaseline,
  type Plan,
} from "./state.ts";

export interface DiffRow {
  added: number;
  removed: number;
  path: string;
  binary?: boolean;
  untracked?: boolean;
}

export type RiskLevel = "low" | "medium" | "high";

export interface RiskAssessment {
  level: RiskLevel;
  reasons: string[];
  sensitivePaths: string[];
  removedTestPaths: string[];
  totalLines: number;
}

export interface WorkspaceDiffScan {
  branch: string;
  basis: "working-tree" | "branch-diff";
  baseRef?: string;
  files: DiffRow[];
  totalAdded: number;
  totalRemoved: number;
  preExistingCount?: number;
  assessment: RiskAssessment;
}

const HIGH_LINE_THRESHOLD = 400;
const MAX_UNTRACKED_BYTES = 256 * 1024;
const SENSITIVE_PATTERNS: readonly RegExp[] = [
  /(?:^|[/_.-])(?:auth|oauth|login|session|permission|rbac|acl)(?:[/_.-]|$)/i,
  /(?:^|[/_.-])(?:pay|payment|billing|checkout|invoice|price|wallet|ledger)(?:[/_.-]|$)/i,
  /(?:^|[/_.-])(?:migrations?|schema|ddl)(?:[/_.-]|$)/i,
  /(?:^|[/_.-])(?:secrets?|credentials?|keystore|vault|token)(?:[/_.-]|$)/i,
  /(?:^|\/)\.github\//i,
  /(?:^|\/)\.env(?:\.|$)/i,
  /(?:^|\/)(?:deploy|k8s|helm|terraform|infra|factory)\//i,
  /\.sql$/i,
];
const TEST_PATH_RE =
  /(?:^|\/)(?:test|tests|__tests__|spec|specs)\/|\.(?:test|spec)\.[a-z0-9]+$|(?:Test|Tests|Spec)\.(?:java|kt|scala|cs|swift)$|_test\.go$/i;
const LOW_RISK_EXT_RE = /\.(?:md|markdown|txt|css|scss|less|svg|png|jpe?g|webp|gif|ico)$/i;

export function isSensitivePath(path: string): boolean {
  const normalized = path.replace(/\\/g, "/");
  return SENSITIVE_PATTERNS.some((re) => re.test(normalized));
}

export function isTestPath(path: string): boolean {
  const normalized = path.replace(/\\/g, "/");
  return TEST_PATH_RE.test(normalized);
}

export function parseNumstat(output: string): DiffRow[] {
  const rows: DiffRow[] = [];
  for (const raw of output.split(/\r?\n/)) {
    if (!raw.trim()) continue;
    const parts = raw.split("\t");
    if (parts.length < 3) continue;
    const [aRaw, rRaw, ...rest] = parts;
    const path = rest.join("\t").trim();
    if (!path) continue;
    const binary = aRaw === "-" || rRaw === "-";
    const added = binary ? 0 : Number.parseInt(aRaw, 10) || 0;
    const removed = binary ? 0 : Number.parseInt(rRaw, 10) || 0;
    rows.push({ added, removed, path, ...(binary ? { binary: true } : {}) });
  }
  return rows;
}

/**
 * Deterministic, 0-token risk classifier inspired by software-factory's risk.py.
 */
export function classifyDiffRows(rows: readonly DiffRow[]): RiskAssessment {
  const totalLines = rows.reduce((sum, r) => sum + r.added + r.removed, 0);
  const sensitivePaths: string[] = [];
  const removedTestPaths: string[] = [];

  for (const row of rows) {
    if (isSensitivePath(row.path)) sensitivePaths.push(row.path);
    if (row.removed > 0 && isTestPath(row.path)) removedTestPaths.push(row.path);
  }

  const reasons: string[] = [];
  if (totalLines > HIGH_LINE_THRESHOLD) {
    reasons.push(`改动超过 ${HIGH_LINE_THRESHOLD} 行（共 ${totalLines} 行），难以一次细读`);
  }
  if (sensitivePaths.length > 0) {
    const sample = sensitivePaths.slice(0, 4).join("、");
    const more = sensitivePaths.length > 4 ? ` 等 ${sensitivePaths.length} 个` : "";
    reasons.push(`触碰高风险路径：${sample}${more}`);
  }
  if (removedTestPaths.length > 0) {
    const sample = removedTestPaths.slice(0, 4).join("、");
    const more = removedTestPaths.length > 4 ? ` 等 ${removedTestPaths.length} 个` : "";
    reasons.push(`删减了既有测试行：${sample}${more}`);
  }

  if (reasons.length > 0) {
    return { level: "high", reasons, sensitivePaths, removedTestPaths, totalLines };
  }
  if (rows.length === 0) {
    return { level: "low", reasons: ["当前工作区无未提交改动"], sensitivePaths, removedTestPaths, totalLines };
  }
  if (rows.every((r) => LOW_RISK_EXT_RE.test(r.path.replace(/\\/g, "/")))) {
    return { level: "low", reasons: ["仅涉及文档、文案或静态样式"], sensitivePaths, removedTestPaths, totalLines };
  }
  return { level: "medium", reasons: ["常规代码改动"], sensitivePaths, removedTestPaths, totalLines };
}

function runGit(cwd: string, args: string[], maxBuffer = 10 * 1024 * 1024): string | undefined {
  try {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 3000,
      maxBuffer,
    });
  } catch {
    return undefined;
  }
}

/**
 * Computes a deterministic fingerprint of HEAD + working-tree diff + untracked files.
 * Used to detect whether code actually changed between execution Code Review rounds.
 */
export function computeWorkspaceDiffFingerprint(cwd: string): string | undefined {
  const inside = runGit(cwd, ["rev-parse", "--is-inside-work-tree"])?.trim();
  if (inside !== "true") return undefined;

  const hash = createHash("sha256");
  const head = runGit(cwd, ["rev-parse", "--verify", "--quiet", "HEAD"])?.trim();
  if (!head && !runGit(cwd, ['status', '--porcelain=v2', '--branch'])?.startsWith('# branch.oid (initial)\n')) return undefined;
  hash.update(`HEAD:${head || 'NO_HEAD'}\n`);
  const status = runGit(cwd, ['status', '--porcelain=v1']);
  const diff = runGit(cwd, ['diff', '--binary', head ? 'HEAD' : '--cached']);
  const unstaged = head ? '' : runGit(cwd, ['diff', '--binary']);
  const untrackedOut = runGit(cwd, ['ls-files', '-z', '--others', '--exclude-standard']);
  if (status === undefined || diff === undefined || unstaged === undefined || untrackedOut === undefined) return undefined;
  hash.update(`STATUS:\n${status}\nDIFF:\n${diff}${unstaged}\n`);
  const untracked = untrackedOut.split('\0').filter(Boolean).sort();
  for (const rel of untracked) {
    hash.update(`UNTRACKED:${rel}\n`);
    try {
      const abs = join(cwd, rel);
      const st = statSync(abs);
      if (st.isFile() && st.size <= MAX_UNTRACKED_BYTES) {
        hash.update(readFileSync(abs));
      } else {
        hash.update(`size=${st.size},mtime=${st.mtimeMs}`);
      }
    } catch {
      return undefined;
    }
    hash.update("\n");
  }

  return hash.digest("hex").slice(0, 16);
}

/**
 * Collects unified git diff (plus untracked text files) for the Web acceptance viewer.
 */
export function collectWorkspaceDiffText(
  cwd: string,
  maxChars = 160_000,
): { diffText: string; truncated: boolean } | undefined {
  const inside = runGit(cwd, ["rev-parse", "--is-inside-work-tree"])?.trim();
  if (inside !== "true") return undefined;

  const branch = runGit(cwd, ["branch", "--show-current"])?.trim() || "HEAD";
  const hasHead = runGit(cwd, ["rev-parse", "--verify", "--quiet", "HEAD"]) !== undefined;

  const chunks: string[] = [];
  let trackedDiff = hasHead
    ? runGit(cwd, ["diff", "HEAD"]) ?? ""
    : runGit(cwd, ["diff", "--cached"]) ?? "";
  const untrackedOut = runGit(cwd, ["ls-files", "--others", "--exclude-standard"]) ?? "";
  const untracked = untrackedOut.split(/\r?\n/).map((s) => s.trim()).filter(Boolean).sort();

  if (!trackedDiff.trim() && untracked.length === 0 && hasHead) {
    const base = resolveDefaultBase(cwd, branch);
    if (base) {
      trackedDiff = runGit(cwd, ["diff", `${base}...HEAD`]) ?? "";
    }
  }
  if (trackedDiff.trim()) chunks.push(trackedDiff.trimEnd());

  for (const rel of untracked) {
    try {
      const abs = join(cwd, rel);
      const st = statSync(abs);
      if (!st.isFile()) continue;
      if (st.size > MAX_UNTRACKED_BYTES) {
        chunks.push(`diff --git a/${rel} b/${rel}\nnew file (size ${st.size} bytes, omitted)`);
        continue;
      }
      const buf = readFileSync(abs);
      if (buf.includes(0)) {
        chunks.push(`diff --git a/${rel} b/${rel}\nnew binary file (omitted)`);
        continue;
      }
      const lines = buf.toString("utf8").split(/\r?\n/);
      chunks.push(
        `diff --git a/${rel} b/${rel}\nnew file\n--- /dev/null\n+++ b/${rel}\n@@ -0,0 +1,${lines.length} @@\n` +
          lines.map((l) => `+${l}`).join("\n"),
      );
    } catch {
      /* ignore unreadable untracked file */
    }
  }

  const full = chunks.join("\n\n");
  if (!full) return { diffText: "", truncated: false };
  if (full.length <= maxChars) return { diffText: full, truncated: false };
  return {
    diffText: full.slice(0, maxChars) + "\n\n...（Diff 过长已截断，请在终端或 IDE 查看完整改动）",
    truncated: true,
  };
}

function countUntrackedLines(cwd: string, relPath: string): { added: number; binary?: boolean } {
  try {
    const abs = join(cwd, relPath);
    const st = statSync(abs);
    if (!st.isFile()) return { added: 0 };
    if (st.size > MAX_UNTRACKED_BYTES) return { added: 0, binary: true };
    const buf = readFileSync(abs);
    if (buf.includes(0)) return { added: 0, binary: true };
    const text = buf.toString("utf8");
    if (!text) return { added: 0 };
    return { added: text.split(/\r?\n/).length };
  } catch {
    return { added: 0 };
  }
}

function resolveDefaultBase(cwd: string, currentBranch: string): string | undefined {
  for (const candidate of ["main", "master"]) {
    if (candidate === currentBranch) continue;
    if (runGit(cwd, ["rev-parse", "--verify", "--quiet", candidate]) !== undefined) {
      return candidate;
    }
  }
  return undefined;
}

/**
 * Captures a lightweight pre-execution snapshot of existing dirty/untracked files
 * so acceptance risk scanning only grades files touched during this execution.
 */
export function captureWorkspaceDiffBaseline(cwd: string): ExecutionBaseline | undefined {
  const inside = runGit(cwd, ["rev-parse", "--is-inside-work-tree"])?.trim();
  if (inside !== "true") return undefined;

  const head = runGit(cwd, ["rev-parse", "--verify", "--quiet", "HEAD"])?.trim();
  const diffOut = head
    ? runGit(cwd, ["diff", "--numstat", "HEAD"]) ?? ""
    : runGit(cwd, ["diff", "--cached", "--numstat"]) ?? "";
  const untrackedOut = runGit(cwd, ["ls-files", "--others", "--exclude-standard"]) ?? "";

  const tracked: ExecutionBaseline["tracked"] = {};
  for (const row of parseNumstat(diffOut)) {
    tracked[row.path] = {
      added: row.added,
      removed: row.removed,
      ...(row.binary ? { binary: true } : {}),
    };
  }
  const untracked = untrackedOut
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean)
    .sort();

  return {
    ...(head ? { head } : {}),
    tracked,
    untracked,
  };
}

/**
 * Scans the git workspace deterministically for changed files and risk signals.
 * When `baseline` is provided, pre-existing unchanged dirty/untracked files are excluded
 * from risk grading and reported separately via `preExistingCount`.
 * Returns undefined if cwd is not a git repository or git is unavailable.
 */
export function scanWorkspaceDiff(cwd: string, baseline?: ExecutionBaseline): WorkspaceDiffScan | undefined {
  const inside = runGit(cwd, ["rev-parse", "--is-inside-work-tree"])?.trim();
  if (inside !== "true") return undefined;

  const branch = runGit(cwd, ["branch", "--show-current"])?.trim() || "HEAD";
  const hasHead = runGit(cwd, ["rev-parse", "--verify", "--quiet", "HEAD"]) !== undefined;

  const diffOut = hasHead
    ? runGit(cwd, ["diff", "--numstat", "HEAD"]) ?? ""
    : runGit(cwd, ["diff", "--cached", "--numstat"]) ?? "";
  const untrackedOut = runGit(cwd, ["ls-files", "--others", "--exclude-standard"]) ?? "";

  const byPath = new Map<string, DiffRow>();
  for (const row of parseNumstat(diffOut)) {
    byPath.set(row.path, row);
  }
  for (const rel of untrackedOut.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)) {
    if (byPath.has(rel)) continue;
    const { added, binary } = countUntrackedLines(cwd, rel);
    byPath.set(rel, { added, removed: 0, path: rel, untracked: true, ...(binary ? { binary: true } : {}) });
  }

  let basis: "working-tree" | "branch-diff" = "working-tree";
  let baseRef: string | undefined;
  let preExistingCount = 0;

  if (baseline && byPath.size > 0) {
    const baseUntracked = new Set(baseline.untracked);
    for (const [path, row] of [...byPath.entries()]) {
      if (row.untracked) {
        if (baseUntracked.has(path)) {
          byPath.delete(path);
          preExistingCount += 1;
        }
        continue;
      }
      const baseRow = baseline.tracked[path];
      if (!baseRow) continue;
      if (
        row.added === baseRow.added &&
        row.removed === baseRow.removed &&
        Boolean(row.binary) === Boolean(baseRow.binary)
      ) {
        byPath.delete(path);
        preExistingCount += 1;
      } else if (!row.binary) {
        byPath.set(path, {
          ...row,
          added: Math.max(0, row.added - baseRow.added),
          removed: Math.max(0, row.removed - baseRow.removed),
        });
      }
    }
  }

  if (byPath.size === 0 && preExistingCount === 0 && hasHead) {
    const base = resolveDefaultBase(cwd, branch);
    if (base) {
      const branchOut = runGit(cwd, ["diff", "--numstat", `${base}...HEAD`]) ?? "";
      for (const row of parseNumstat(branchOut)) {
        byPath.set(row.path, row);
      }
      if (byPath.size > 0) {
        basis = "branch-diff";
        baseRef = base;
      }
    }
  }

  const files = [...byPath.values()].sort((a, b) => b.added + b.removed - (a.added + a.removed) || a.path.localeCompare(b.path));
  const totalAdded = files.reduce((sum, f) => sum + f.added, 0);
  const totalRemoved = files.reduce((sum, f) => sum + f.removed, 0);
  const assessment = classifyDiffRows(files);

  return {
    branch,
    basis,
    baseRef,
    files,
    totalAdded,
    totalRemoved,
    ...(preExistingCount > 0 ? { preExistingCount } : {}),
    assessment,
  };
}

function riskBadge(level: RiskLevel): string {
  return level === "high" ? "高风险" : level === "medium" ? "中风险" : "低风险";
}

function trimLine(value: string, max = 140): string {
  const single = value.replace(/\s+/g, " ").trim();
  return single.length > max ? `${single.slice(0, max - 1)}…` : single;
}

export function findStaleVerifiedMilestones(p: Plan, currentFingerprint?: string): string[] {
  if (!currentFingerprint) return [];
  return p.milestones
    .filter((m) => Boolean(m.verifiedFingerprint && (m.reuse?.fingerprint ?? m.verifiedFingerprint) !== currentFingerprint))
    .map((m) => m.name);
}

/**
 * Formats a concise, 10-second scannable acceptance card for the `accept` panel.
 */
export function formatAcceptanceCard(p: Plan, scan?: WorkspaceDiffScan, currentFingerprint?: string): string {
  const lines: string[] = [];
  const staleSet = new Set(findStaleVerifiedMilestones(p, currentFingerprint));

  if (scan) {
    const basisLabel =
      scan.basis === "branch-diff" && scan.baseRef
        ? `${scan.branch} 对比 ${scan.baseRef}`
        : `${scan.branch} 工作区`;
    lines.push(
      `风险分级：${riskBadge(scan.assessment.level)}（${scan.assessment.reasons.join("；")}）`,
    );
    if (scan.files.length > 0) {
      lines.push(
        `改动概览：${basisLabel} · ${scan.files.length} 个文件（+${scan.totalAdded} / -${scan.totalRemoved} 行）`,
      );
      const shown = scan.files.slice(0, 8);
      for (const f of shown) {
        const stat = f.binary ? "binary" : `+${f.added}/-${f.removed}`;
        const tag = f.untracked ? " [新]" : "";
        lines.push(`  · ${f.path}${tag} (${stat})`);
      }
      if (scan.files.length > shown.length) {
        lines.push(`  · …其余 ${scan.files.length - shown.length} 个文件`);
      }
      const rollbackHint =
        scan.basis === "branch-diff"
          ? "已提交改动可用 git revert 撤回"
          : "未提交改动可用 git checkout / git restore 撤回";
      lines.push(`撤回提示：${rollbackHint}${scan.assessment.level === "high" ? "（高风险请重点核对敏感路径与回滚步骤）" : ""}`);
    } else {
      lines.push(`改动概览：${basisLabel} · 无未提交代码改动`);
    }
    if (scan.preExistingCount && scan.preExistingCount > 0) {
      lines.push(`已有基线排除：已排除执行前工作区既有的 ${scan.preExistingCount} 个未提交/未跟踪文件`);
    }
  }

  if (staleSet.size > 0) {
    lines.push(`验证时效：⚠️ ${staleSet.size} 项里程碑在验证通过后工作区代码发生变化，建议复验后结项`);
  }

  const reviewParts: string[] = [];
  if (p.reviews?.length) {
    const designCount = p.reviews.filter((r) => r.stage === "design").length;
    const planCount = p.reviews.filter((r) => r.stage === "plan").length;
    const rejected = p.reviews.filter((r) => r.verdict === "rejected").length;
    reviewParts.push(
      `人工审核：设计 ${designCount} 轮 / 计划 ${planCount} 轮${rejected ? `（驳回 ${rejected} 次）` : ""}`,
    );
  }
  if (p.autoReviewed?.execution) {
    const roundHint = p.executionReviewRound && p.executionReviewRound > 1 ? `（共 ${p.executionReviewRound} 轮）` : "";
    reviewParts.push(`验收前深度 Code Review 已完成${roundHint}`);
  }
  if (p.codeAccepted) {
    reviewParts.push("代码验收已通过（待结项归档）");
  }
  if (reviewParts.length) {
    lines.push(`评审摘要：${reviewParts.join(" · ")}`);
  }

  if (p.charter && (p.charter.mode || p.charter.successCriteria?.length || p.charter.killCriteria?.length || p.charter.verdict)) {
    lines.push("立项预期与采纳核对：");
    if (p.charter.mode) lines.push(`  · 立项模式：${formatAdoptionMode(p.charter.mode)}`);
    if (p.charter.successCriteria?.length) {
      lines.push(`  · 成功指标：${p.charter.successCriteria.map((x) => trimLine(x, 100)).join("；")}`);
    }
    if (p.charter.killCriteria?.length) {
      lines.push(`  · 止损线：${p.charter.killCriteria.map((x) => trimLine(x, 100)).join("；")}`);
    }
    if (p.charter.verdict) {
      lines.push(
        `  · 采纳结论：${formatAdoptionVerdict(p.charter.verdict)}${p.charter.verdictNote ? `（${trimLine(p.charter.verdictNote, 120)}）` : ""}`,
      );
    }
  }

  if (p.milestones.length) {
    if (p.decisions.length) lines.push(`有效决定：${p.decisions.join('；')}`);
    for (const c of p.changes ?? []) lines.push(`变更：${c.reason}；复验：${c.affected.join('、') || '无'}；新增：${c.added.join('、') || '无'}；移除：${c.dropped.join('、') || '无'}`);
    if (!currentFingerprint || p.milestones.some(m => !m.verifiedFingerprint)) lines.push('工作区基线不可比，请核对实际交付与验证覆盖。');
    lines.push("验证证据：");
    for (const [i, m] of p.milestones.entries()) {
      const staleTag = staleSet.has(m.name) ? " [⚠️ 验证后代码已变，建议复验]" : "";
      const status = m.evidence
        ? `✓ ${trimLine(m.evidence)}`
        : m.outcome === "failed"
          ? `✗ 失败${m.observation ? `（${trimLine(m.observation)}）` : ""}`
          : `○ 未验证${m.observation ? `（${trimLine(m.observation)}）` : ""}`;
      const prefix = p.validation && p.milestones.length === 1 ? '' : `${i + 1}. ${m.name} — `;
      lines.push(`  ${prefix}${status}${staleTag}`);
      if (m.reuse) lines.push(`    沿用依据：${m.reuse.reason}`);
      if (!m.evidence && p.gapNotes?.[m.name]) lines.push(`    影响与后续：${p.gapNotes[m.name]}`);
    }
  }

  return lines.join("\n");
}
