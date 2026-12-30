import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  captureWorkspaceDiffBaseline,
  classifyDiffRows,
  collectWorkspaceDiffText,
  computeWorkspaceDiffFingerprint,
  formatAcceptanceCard,
  parseNumstat,
  scanWorkspaceDiff,
} from "../src/risk.ts";
import { scorecardReport } from "../src/diagnostics.ts";
import { archive, create, recordReview, save } from "../src/state.ts";

function git(cwd, ...args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  });
}

test('采集超限不把两次不同交付当作空差异', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'plan-overflow-'));
  t.after(() => rmSync(cwd, {recursive:true,force:true}));
  git(cwd, 'init', '-q');
  writeFileSync(join(cwd,'a'), 'initial');
  git(cwd,'add','a');
  git(cwd,'commit','-qm','baseline');
  assert.ok(computeWorkspaceDiffFingerprint(cwd));
  for (const suffix of ['first','second']) {
    writeFileSync(join(cwd,'a'), 'x'.repeat(11*1024*1024) + suffix);
    assert.equal(git(cwd,'status','--porcelain'), ' M a\n');
    assert.equal(computeWorkspaceDiffFingerprint(cwd), undefined);
  }
});

test("parseNumstat 解析普通改动、二进制文件与空行", () => {
  const rows = parseNumstat("12\t3\tsrc/cart.ts\n-\t-\tassets/logo.png\n\n5\t0\tREADME.md\n");
  assert.deepEqual(rows, [
    { added: 12, removed: 3, path: "src/cart.ts" },
    { added: 0, removed: 0, path: "assets/logo.png", binary: true },
    { added: 5, removed: 0, path: "README.md" },
  ]);
});

test("classifyDiffRows 按低/中/高风险分级并收集全部高风险原因", () => {
  const low = classifyDiffRows([
    { added: 10, removed: 2, path: "README.md" },
    { added: 4, removed: 1, path: "styles/app.css" },
  ]);
  assert.equal(low.level, "low");

  const medium = classifyDiffRows([
    { added: 30, removed: 5, path: "src/cart.ts" },
    { added: 20, removed: 0, path: "test/cart.test.ts" },
  ]);
  assert.equal(medium.level, "medium");

  const high = classifyDiffRows([
    { added: 350, removed: 80, path: "src/payment/checkout.ts" },
    { added: 2, removed: 5, path: "test/cart.test.ts" },
  ]);
  assert.equal(high.level, "high");
  assert.equal(high.reasons.length, 3);
  assert.ok(high.reasons.some((r) => r.includes("超过 400 行")));
  assert.ok(high.reasons.some((r) => r.includes("高风险路径")));
  assert.ok(high.reasons.some((r) => r.includes("删减了既有测试行")));
  assert.deepEqual(high.sensitivePaths, ["src/payment/checkout.ts"]);
  assert.deepEqual(high.removedTestPaths, ["test/cart.test.ts"]);
});

test("scanWorkspaceDiff 支持工作区未提交/未跟踪文件、特性分支回退对比与非 Git 目录", (t) => {
  const plainDir = mkdtempSync(join(tmpdir(), "pi-plan-nogit-"));
  t.after(() => rmSync(plainDir, { recursive: true, force: true }));
  assert.equal(scanWorkspaceDiff(plainDir), undefined);

  const repo = mkdtempSync(join(tmpdir(), "pi-plan-git-"));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  git(repo, "init", "-b", "main");
  mkdirSync(join(repo, "src"), { recursive: true });
  mkdirSync(join(repo, "test"), { recursive: true });
  writeFileSync(join(repo, "src/cart.ts"), "export const total = (p: number) => p;\n");
  writeFileSync(join(repo, "test/cart.test.ts"), "test('a', () => {});\ntest('b', () => {});\n");
  git(repo, "add", ".");
  git(repo, "commit", "-m", "init");

  // 1. Working tree changes + untracked sensitive file + removed test line
  git(repo, "checkout", "-b", "feat/cart");
  writeFileSync(join(repo, "src/cart.ts"), "export const total = (p: number, q: number) => p * q;\n");
  writeFileSync(join(repo, "test/cart.test.ts"), "test('a', () => {});\n");
  mkdirSync(join(repo, "migrations"), { recursive: true });
  writeFileSync(join(repo, "migrations/001_init.sql"), "CREATE TABLE t (id INT);\n");

  const wtScan = scanWorkspaceDiff(repo);
  assert.ok(wtScan);
  assert.equal(wtScan.branch, "feat/cart");
  assert.equal(wtScan.basis, "working-tree");
  assert.equal(wtScan.assessment.level, "high");
  assert.ok(wtScan.files.some((f) => f.path === "migrations/001_init.sql" && f.untracked));
  assert.deepEqual(wtScan.assessment.removedTestPaths, ["test/cart.test.ts"]);

  // 2. After committing on feature branch, falls back to main...HEAD
  git(repo, "add", ".");
  git(repo, "commit", "-m", "feat cart");
  const branchScan = scanWorkspaceDiff(repo);
  assert.ok(branchScan);
  assert.equal(branchScan.basis, "branch-diff");
  assert.equal(branchScan.baseRef, "main");
  assert.equal(branchScan.assessment.level, "high");
  assert.equal(branchScan.files.length, 3);
});

test("formatAcceptanceCard 输出风险分级、截断文件清单、评审摘要与验证证据", () => {
  const p = create("购物车总价算上数量", "/tmp/repo", "local");
  p.milestones = [
    { name: "修复总价公式", evidence: "npm test 全绿（改前红，改后绿）" },
    { name: "联调验证", outcome: "unverified", observation: "缺少测试环境" },
  ];
  recordReview(p, "design", "rejected", "缺异常分支");
  recordReview(p, "design", "approved");
  p.autoReviewed = { execution: true };

  const files = Array.from({ length: 10 }, (_, i) => ({
    added: 5 + i,
    removed: 1,
    path: `src/file-${i}.ts`,
  }));
  const card = formatAcceptanceCard(p, {
    branch: "feat/cart",
    basis: "working-tree",
    files,
    totalAdded: 95,
    totalRemoved: 10,
    assessment: classifyDiffRows(files),
  });

  assert.match(card, /风险分级：中风险/);
  assert.match(card, /10 个文件（\+95 \/ -10 行）/);
  assert.match(card, /其余 2 个文件/);
  assert.match(card, /撤回提示：/);
  assert.match(card, /设计 2 轮 \/ 计划 0 轮（驳回 1 次）/);
  assert.doesNotMatch(card, /验收前深度 Code Review 已完成/);
  assert.match(card, /✓ npm test 全绿/);
  assert.match(card, /○ 未验证（缺少测试环境）/);
});

test("scorecardReport 聚合完成率、无遗留率、审核驳回与人工介入，不泄露隐私内容", (t) => {
  const prev = process.env.PI_CODING_AGENT_DIR;
  const agentDir = mkdtempSync(join(tmpdir(), "pi-plan-scorecard-"));
  process.env.PI_CODING_AGENT_DIR = agentDir;
  t.after(() => {
    if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prev;
    rmSync(agentDir, { recursive: true, force: true });
  });

  const secret = "top-secret-customer-goal";
  const now = new Date();

  // 1 completed (clean), 2 cancelled => completion rate 1/3 (33% < 50% warning)
  const p1 = create(`${secret}-1`, "/tmp/repo-a", "local");
  p1.created = now.getTime() - 3 * 3600_000;
  p1.status = "completed";
  recordReview(p1, "design", "rejected", "secret reason");
  recordReview(p1, "design", "approved");
  recordReview(p1, "plan", "approved");
  p1.status = "completed";
  save(p1);
  archive(p1);

  const p2 = create(`${secret}-2`, "/tmp/repo-b", "local");
  p2.status = "cancelled";
  save(p2);
  archive(p2);

  const p3 = create(`${secret}-3`, "/tmp/repo-c", "local");
  p3.status = "cancelled";
  save(p3);
  archive(p3);

  const p4 = create(`${secret}-active`, "/tmp/repo-d", "local");
  save(p4);

  // Write synthetic log with 3 human touches on p1 (avg > 2 triggers warning)
  const logsDir = join(agentDir, "pi-plan", "logs");
  mkdirSync(logsDir, { recursive: true });
  const dayStr = [now.getFullYear(), String(now.getMonth() + 1).padStart(2, "0"), String(now.getDate()).padStart(2, "0")].join("-");
  const logLines = [
    { time: now.toISOString(), version: "0.1.0", session: "s1", plan: p1.id, event: "interaction", action: "design", result: "reject" },
    { time: now.toISOString(), version: "0.1.0", session: "s1", plan: p1.id, event: "interaction", action: "ask", result: "selected" },
    { time: now.toISOString(), version: "0.1.0", session: "s1", plan: p1.id, event: "interaction", action: "accept", result: "reverify" },
  ];
  writeFileSync(join(logsDir, `${dayStr}.jsonl`), logLines.map((r) => JSON.stringify(r)).join("\n") + "\n");

  const report = scorecardReport(now);
  assert.match(report, /共 4 个（进行中 1 · 已完成 1 · 已取消 2）/);
  assert.match(report, /已结项中 1\/3 \(33%\)/);
  assert.match(report, /低于 50%/);
  assert.match(report, /无遗留验收：1\/1 \(100%\)/);
  assert.match(report, /审核驳回：共 1 次（设计 1 \/ 计划 0）/);
  assert.match(report, /人工介入（近 30 天）：均值 3\.00 次\/任务/);
  assert.match(report, /超过 2 次/);
  assert.match(report, /平均结项周期：/);
  assert.ok(!report.includes(secret), "must not leak task goal");
  assert.ok(!report.includes("secret reason"), "must not leak review reason");
});

test("computeWorkspaceDiffFingerprint 感知代码变化且 collectWorkspaceDiffText 包含修改与新增文件", (t) => {
  const repo = mkdtempSync(join(tmpdir(), "pi-plan-fp-"));
  t.after(() => rmSync(repo, { recursive: true, force: true }));

  assert.equal(computeWorkspaceDiffFingerprint(repo), undefined, "non-git dir returns undefined");

  git(repo, "init");
  git(repo, "config", "user.email", "test@example.com");
  git(repo, "config", "user.name", "Test");
  writeFileSync(join(repo, "a.ts"), "export const a = 1;\n");
  git(repo, "add", ".");
  git(repo, "commit", "-m", "init");

  const fp0 = computeWorkspaceDiffFingerprint(repo);
  assert.ok(fp0 && fp0.length === 16);

  writeFileSync(join(repo, "a.ts"), "export const a = 2;\n");
  const fp1 = computeWorkspaceDiffFingerprint(repo);
  assert.notEqual(fp1, fp0, "modifying tracked file changes fingerprint");
  assert.equal(computeWorkspaceDiffFingerprint(repo), fp1, "unchanged repo yields stable fingerprint");

  writeFileSync(join(repo, "b.ts"), "export const b = 3;\n");
  const fp2 = computeWorkspaceDiffFingerprint(repo);
  assert.notEqual(fp2, fp1, "adding untracked file changes fingerprint");

  const bundle = collectWorkspaceDiffText(repo);
  assert.ok(bundle);
  assert.equal(bundle.truncated, false);
  assert.match(bundle.diffText, /diff --git a\/a\.ts b\/a\.ts/);
  assert.match(bundle.diffText, /\+export const a = 2;/);
  assert.match(bundle.diffText, /diff --git a\/b\.ts b\/b\.ts/);
  assert.match(bundle.diffText, /\+export const b = 3;/);
});

test("captureWorkspaceDiffBaseline 隔离执行前既有脏文件，避免验收误报高风险", (t) => {
  const repo = mkdtempSync(join(tmpdir(), "pi-plan-baseline-"));
  t.after(() => rmSync(repo, { recursive: true, force: true }));

  git(repo, "init");
  git(repo, "config", "user.email", "test@example.com");
  git(repo, "config", "user.name", "Test");
  mkdirSync(join(repo, "src"), { recursive: true });
  mkdirSync(join(repo, "reports"), { recursive: true });
  writeFileSync(join(repo, "src", "app.ts"), "export const v = 1;\n");
  writeFileSync(join(repo, "src", "pre-dirty.ts"), "export const old = 1;\n");
  git(repo, "add", ".");
  git(repo, "commit", "-m", "init");

  // Pre-existing dirty tracked file + high-risk untracked file (>400 lines & sensitive name)
  writeFileSync(join(repo, "src", "pre-dirty.ts"), "export const old = 2;\n");
  writeFileSync(join(repo, "reports", "m3-session.log"), Array.from({ length: 500 }, (_, i) => `line-${i}`).join("\n") + "\n");

  // Capture baseline right before execution starts
  const baseline = captureWorkspaceDiffBaseline(repo);
  assert.ok(baseline);
  assert.ok(baseline.untracked.includes("reports/m3-session.log"));
  assert.ok(baseline.tracked["src/pre-dirty.ts"]);

  // Actual execution only modifies 1 regular file
  writeFileSync(join(repo, "src", "app.ts"), "export const v = 2;\nexport const w = 3;\n");

  const withoutBaseline = scanWorkspaceDiff(repo);
  assert.equal(withoutBaseline?.assessment.level, "high", "without baseline, pre-existing files trigger false high risk");

  const withBaseline = scanWorkspaceDiff(repo, baseline);
  assert.ok(withBaseline);
  assert.equal(withBaseline.assessment.level, "medium", "with baseline, risk reflects only this execution");
  assert.equal(withBaseline.files.length, 1);
  assert.equal(withBaseline.files[0].path, "src/app.ts");
  assert.equal(withBaseline.preExistingCount, 2);

  const plan = create("修复参数校验", repo, "local");
  const card = formatAcceptanceCard(plan, withBaseline);
  assert.match(card, /风险分级：中风险/);
  assert.match(card, /已有基线排除：已排除执行前工作区既有的 2 个未提交\/未跟踪文件/);
});
