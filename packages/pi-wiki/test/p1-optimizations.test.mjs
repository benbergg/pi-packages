import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { appendUsageEvent, loadUsageFeedback, summarizeUsageStats } from "../src/usage.mjs";
import { analyzeWikiGraph, formatWikiInsightsText } from "../src/insights.mjs";
import { buildSessionContext } from "../src/query.mjs";
import { searchEntries } from "../src/search.mjs";
import { saveEntry } from "../src/save.mjs";
import { loadLibrariesIndexes } from "../src/index-store.mjs";
import { withFileLock } from "../src/lock.mjs";
import { reopenTask, writeTaskDoc } from "../src/task.mjs";
import { applyTaskClose } from "../src/close.mjs";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("P1-1: Usage telemetry closes loop into insights zero-hit gaps, context ranking, and lib-scoped read counts", () => {
  const tmp = makeTempDir("pi-wiki-p1-usage-");
  const globalRoot = path.join(tmp, "wiki");
  const cacheDir = path.join(globalRoot, ".wiki");
  fs.mkdirSync(globalRoot, { recursive: true });

  saveEntry(
    {
      title: "冷门设计A",
      type: "design",
      scope: "repo:svc-a",
      summary: "Design A",
      tags: ["svc"],
      body: "## 方案\nDesign A body\n",
    },
    { cwd: tmp, config: { globalRoot } }
  );
  saveEntry(
    {
      title: "热门设计B",
      type: "design",
      scope: "repo:svc-a",
      summary: "Design B",
      tags: ["svc"],
      body: "## 方案\nDesign B body\n",
    },
    { cwd: tmp, config: { globalRoot } }
  );

  // Record 3 zero-hit searches and 5 reads of 热门设计B
  for (let i = 0; i < 3; i++) {
    appendUsageEvent(cacheDir, {
      event: "tool",
      tool: "wiki_search",
      ok: true,
      meta: { query: "分库路由兜底", resultCount: 0 },
    });
  }
  for (let i = 0; i < 5; i++) {
    appendUsageEvent(cacheDir, {
      event: "tool",
      tool: "wiki_get",
      ok: true,
      meta: { found: true, lib: "global", path: "repos/svc-a/design/热门设计B.md" },
    });
  }
  // Also record a local read for _overview.md to verify lib isolation
  appendUsageEvent(cacheDir, {
    event: "tool",
    tool: "wiki_get",
    ok: true,
    meta: { found: true, lib: "local", path: "_overview.md" },
  });

  const feedback = loadUsageFeedback(cacheDir, { window: "30d", minZeroHitCount: 2 });
  assert.equal(feedback.zeroHitQueries.length, 1);
  assert.equal(feedback.zeroHitQueries[0].query, "分库路由兜底");
  assert.equal(feedback.zeroHitQueries[0].count, 3);
  assert.equal(feedback.readCounts.get("global:repos/svc-a/design/热门设计B.md"), 5);
  assert.equal(feedback.readCounts.get("local:_overview.md"), 1);

  const loadedLibs = loadLibrariesIndexes({
    global: { exists: true, rootDir: globalRoot, cacheDir },
    local: null,
    config: { exclude: [".wiki", "workspace"] },
  });

  // 1) insights surfaces zero-hit query gaps
  const insights = analyzeWikiGraph(loadedLibs);
  assert.equal(insights.summary.zeroHitQueries, 1);
  assert.match(formatWikiInsightsText(insights), /\[zero_hit_query\] '分库路由兜底'/);

  // 2) buildSessionContext ranks frequently-read 热门设计B ahead of 冷门设计A
  const ctx = buildSessionContext(loadedLibs, {
    currentRepo: "svc-a",
    config: { contextMaxChars: 900, contextMaxEntries: 8 },
  });
  const idxHot = ctx.text.indexOf("热门设计B");
  const idxCold = ctx.text.indexOf("冷门设计A");
  assert.ok(idxHot !== -1 && idxCold !== -1, "Both entries should appear in context");
  assert.ok(idxHot < idxCold, "Frequently read entry should rank ahead of unread entry");

  // 3) summarizeUsageStats counts lib-qualified reads accurately
  const stats = summarizeUsageStats(
    [
      { ts: new Date().toISOString(), event: "tool", tool: "wiki_get", ok: true, meta: { found: true, lib: "global", path: "repos/svc-a/design/热门设计B.md" } },
    ],
    { loadedLibs, window: "30d" }
  );
  assert.equal(stats.reads.activeEntriesRead, 1);
  assert.equal(stats.reads.activeEntriesCold, 1);
});

test("P1-2: Multi-char CJK synonyms match metadata fields & depends_on repos receive 2nd-order affinity boost", () => {
  const tmp = makeTempDir("pi-wiki-p1-search-");
  const globalRoot = path.join(tmp, "wiki");
  const cacheDir = path.join(globalRoot, ".wiki");
  fs.mkdirSync(globalRoot, { recursive: true });

  // Entry whose summary/capabilities only mention 4-char CJK phrase "消息队列" (no "mq" token)
  saveEntry(
    {
      title: "异步解耦组件",
      type: "overview",
      scope: "repo:repo-dep",
      role: "dependency",
      summary: "负责核心消息队列投递与消费保障",
      capabilities: ["高可靠消息队列"],
      tags: ["async"],
      body: "## 职责与边界\n异步事件通道\n",
    },
    { cwd: tmp, config: { globalRoot } }
  );

  // Active repo overview declares depends_on: [repo-dep]
  saveEntry(
    {
      title: "repo-app",
      type: "overview",
      scope: "repo:repo-app",
      role: "primary",
      summary: "主应用仓",
      dependsOn: ["repo-dep"],
      body: "## 职责与边界\n主应用\n",
    },
    { cwd: tmp, config: { globalRoot } }
  );

  // Identical content in repo-dep vs unrelated repo-other
  saveEntry(
    {
      title: "幂等重试规范",
      type: "reference",
      scope: "repo:repo-dep",
      summary: "通用幂等令牌校验规则",
      tags: ["idempotency"],
      body: "## 规则\n使用唯一幂等键防止重复消费。\n",
    },
    { cwd: tmp, config: { globalRoot } }
  );
  saveEntry(
    {
      title: "幂等重试规范",
      type: "reference",
      scope: "repo:repo-other",
      summary: "通用幂等令牌校验规则",
      tags: ["idempotency"],
      body: "## 规则\n使用唯一幂等键防止重复消费。\n",
    },
    { cwd: tmp, config: { globalRoot } }
  );

  const loadedLibs = loadLibrariesIndexes({
    global: { exists: true, rootDir: globalRoot, cacheDir },
    local: null,
    config: { exclude: [".wiki", "workspace"] },
  });

  // 1) Query "mq" matches 4-char CJK synonym "消息队列" in summary & capabilities
  const mqRes = searchEntries(loadedLibs, { query: "mq" });
  const asyncHit = mqRes.results.find((r) => r.path === "repos/repo-dep/_overview.md");
  assert.ok(asyncHit, "Query 'mq' should match entry mentioning '消息队列' in metadata");
  assert.ok(asyncHit.signals.includes("capabilities") || asyncHit.signals.includes("summary"));

  // 2) In repo-app, direct dependency repo-dep outranks unrelated repo-other
  const depRes = searchEntries(loadedLibs, { query: "幂等令牌校验", type: "reference", currentRepo: "repo-app" });
  assert.ok(depRes.results.length >= 2);
  assert.equal(depRes.results[0].path, "repos/repo-dep/reference/幂等重试规范.md");
  assert.ok(depRes.results[0].signals.includes("dep_repo_affinity"));
  assert.ok(depRes.results[0].score > depRes.results[1].score);
});

test("P1-3: withFileLock reclaims dead-PID stale locks and reopenTask validates before moving directory", () => {
  const tmp = makeTempDir("pi-wiki-p1-lock-reopen-");
  const globalRoot = path.join(tmp, "wiki");
  fs.mkdirSync(globalRoot, { recursive: true });

  // 1) Dead PID stale lock is reclaimed immediately after staleMs
  const lockPath = path.join(tmp, "test.lock");
  fs.writeFileSync(lockPath, JSON.stringify({ pid: 999999, ts: Date.now() - 60000 }), "utf8");
  const past = new Date(Date.now() - 60000);
  fs.utimesSync(lockPath, past, past);

  let ran = false;
  withFileLock(lockPath, () => {
    ran = true;
  }, { timeoutMs: 1000, staleMs: 100 });
  assert.equal(ran, true);
  assert.equal(fs.existsSync(lockPath), false);

  // 2) reopenTask validates card BEFORE renameSync: corrupted archived card stays in archive/
  const w = writeTaskDoc(
    { taskName: "损坏回滚验证", docType: "design", content: "## 方案\nTest" },
    { cwd: tmp, config: { globalRoot } }
  );
  const closed = applyTaskClose(
    { taskId: w.taskId, cancel: true, cancelReason: "test" },
    { cwd: tmp, config: { globalRoot } }
  );
  assert.equal(closed.ok, true);

  const archivedDir = path.join(globalRoot, closed.archivedTo);
  const cardName = fs.readdirSync(archivedDir).find((f) => f.endsWith("-任务卡.md"));
  fs.writeFileSync(path.join(archivedDir, cardName), "---\ntitle: [broken\n---\nbody\n", "utf8");

  const reopened = reopenTask(w.taskId, {}, { cwd: tmp, config: { globalRoot } });
  assert.equal(reopened.ok, false);
  assert.equal(reopened.status, "frontmatter_parse_error");
  assert.equal(fs.existsSync(archivedDir), true, "Archived dir must remain intact when validation fails");
  assert.equal(
    fs.existsSync(path.join(globalRoot, "workspace", "active", w.taskId)),
    false,
    "Must not leave partial directory in workspace/active/"
  );
});

test("P1-4: applyTaskClose validates readonlySource conflicts, chains expectedMtimeMs, and prunes old backups", () => {
  const tmp = makeTempDir("pi-wiki-p1-close-");
  const globalRoot = path.join(tmp, "wiki");
  const legacyDir = path.join(tmp, "legacy");
  fs.mkdirSync(globalRoot, { recursive: true });
  fs.mkdirSync(legacyDir, { recursive: true });
  fs.writeFileSync(path.join(legacyDir, "old.md"), "# Old doc\nSome content\n", "utf8");

  // 1) Duplicate create targets in readonlySource mode are rejected up front
  const dupRes = applyTaskClose(
    {
      sourcePath: legacyDir,
      readonlySource: true,
      actions: [
        { action: "create", title: "重名主题", type: "note", scope: "global", body: "A" },
        { action: "create", title: "重名主题", type: "note", scope: "global", body: "B" },
      ],
    },
    { cwd: tmp, config: { globalRoot } }
  );
  assert.equal(dupRes.ok, false);
  assert.match(dupRes.error, /创建目标冲突/);

  // 2) Chained expectedMtimeMs works in readonlySource mode for two merges into same target
  const saved = saveEntry(
    {
      title: "核心规范",
      type: "reference",
      scope: "global",
      summary: "Core spec",
      tags: ["spec"],
      body: "## 第一节\n原文1\n\n## 第二节\n原文2\n",
    },
    { cwd: tmp, config: { globalRoot } }
  );
  const mergeRes = applyTaskClose(
    {
      sourcePath: legacyDir,
      readonlySource: true,
      actions: [
        {
          action: "merge",
          targetPath: saved.path,
          section: "第一节",
          sectionMode: "append",
          expectedMtimeMs: saved.mtimeMs,
          body: "补充1",
        },
        {
          action: "merge",
          targetPath: saved.path,
          section: "第二节",
          sectionMode: "append",
          expectedMtimeMs: saved.mtimeMs,
          body: "补充2",
        },
      ],
    },
    { cwd: tmp, config: { globalRoot } }
  );
  assert.equal(mergeRes.ok, true);
  const updatedText = fs.readFileSync(path.join(globalRoot, saved.path), "utf8");
  assert.match(updatedText, /补充1/);
  assert.match(updatedText, /补充2/);

  // 3) Backup directory pruning keeps at most 10 close-* directories
  const backupBase = path.join(globalRoot, ".wiki", "backup");
  for (let i = 1; i <= 12; i++) {
    fs.mkdirSync(path.join(backupBase, `close-2026-01-${String(i).padStart(2, "0")}T00-00-00-000Z`), {
      recursive: true,
    });
  }
  const pruneTrigger = applyTaskClose(
    {
      sourcePath: legacyDir,
      readonlySource: true,
      actions: [{ action: "skip", sourceDoc: "old.md" }],
    },
    { cwd: tmp, config: { globalRoot } }
  );
  assert.equal(pruneTrigger.ok, true);
  const remaining = fs.readdirSync(backupBase).filter((d) => d.startsWith("close-"));
  assert.ok(remaining.length <= 10, `Expected <= 10 close-* backups, got ${remaining.length}`);
});
