import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createWikiRuntime } from "../src/runtime.mjs";
import { saveEntry } from "../src/save.mjs";
import { writeTaskDoc } from "../src/task.mjs";
import { applyTaskClose, previewTaskClose } from "../src/close.mjs";
import { lintLibraries } from "../src/lint.mjs";
import { applyWikiGc, scanWikiGc } from "../src/gc.mjs";
import { buildSessionContext } from "../src/query.mjs";
import { loadLibrariesIndexes } from "../src/index-store.mjs";
import { resolveLibraries } from "../src/library.mjs";
import { loadConfig } from "../src/config.mjs";

function makeTempEnv(repoName = "bytenew-basic-engine") {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wiki-karpathy-"));
  const globalRoot = path.join(tmp, "wiki");
  const repoRoot = path.join(tmp, repoName);
  fs.mkdirSync(globalRoot, { recursive: true });
  fs.mkdirSync(path.join(repoRoot, ".git"), { recursive: true });
  return { tmp, globalRoot, repoRoot, repoName };
}

test("Markdown write guard blocks stray repo .md writes while whitelisting intrinsic & existing docs", () => {
  const { globalRoot, repoRoot } = makeTempEnv("demo-service");
  // Create an already-existing repo markdown doc
  fs.mkdirSync(path.join(repoRoot, "docs"), { recursive: true });
  fs.writeFileSync(path.join(repoRoot, "docs", "existing-arch.md"), "# Existing\n", "utf8");

  const mockPi = { appendEntry() {} };
  const mockCtx = { cwd: repoRoot, ui: { notify() {}, setStatus() {} } };
  const { handlers } = createWikiRuntime(mockPi, { globalRoot, mdGuardMode: "block" });

  // 1. New stray design/research/plan markdown in repo -> BLOCKED
  for (const rel of ["DESIGN.md", "方案调研.md", "docs/new-analysis.md", "docs/plans/2026-plan.md"]) {
    const res = handlers.onToolCall({ toolName: "write", input: { path: rel } }, mockCtx);
    assert.equal(res?.block, true, `Expected ${rel} to be blocked`);
    assert.ok(res.reason.includes("wiki_task_write"));
    assert.ok(res.reason.includes("wiki_save"));
  }

  // 2. Intrinsic repo docs -> ALLOWED
  for (const rel of [
    "README.md",
    "README.zh.md",
    "CHANGELOG.md",
    "AGENTS.md",
    "SKILL.md",
    ".github/pull_request_template.md",
    "prompts/wiki-clean.md",
    "skills/demo/SKILL.md",
    "templates/design.md",
    "src/Main.java",
  ]) {
    const res = handlers.onToolCall({ toolName: "write", input: { path: rel } }, mockCtx);
    assert.equal(res, undefined, `Expected ${rel} to be allowed`);
  }

  // 3. Overwriting or editing already-existing normal repo doc -> ALLOWED
  assert.equal(
    handlers.onToolCall({ toolName: "write", input: { path: "docs/existing-arch.md" } }, mockCtx),
    undefined
  );
  assert.equal(
    handlers.onToolCall({ toolName: "edit", input: { path: "docs/existing-arch.md" } }, mockCtx),
    undefined
  );

  // 4. Writing inside global wiki root -> ALLOWED
  assert.equal(
    handlers.onToolCall({ toolName: "write", input: { path: path.join(globalRoot, "note.md") } }, mockCtx),
    undefined
  );

  // 5. mdGuardAllowRepos allows the configured repo
  const { handlers: allowHandlers } = createWikiRuntime(mockPi, {
    globalRoot,
    mdGuardMode: "block",
    mdGuardAllowRepos: ["demo-service"],
  });
  assert.equal(
    allowHandlers.onToolCall({ toolName: "write", input: { path: "DESIGN.md" } }, mockCtx),
    undefined
  );
});

test("Task write does NOT silence /wiki-finish reminder, and empty repos still get routing context", () => {
  const { globalRoot, repoRoot, repoName } = makeTempEnv("fresh-unonboarded-repo");
  const notifications = [];
  const statuses = [];
  const mockPi = { appendEntry() {} };
  const mockCtx = {
    cwd: repoRoot,
    ui: {
      notify(m) {
        notifications.push(m);
      },
      setStatus(k, v) {
        statuses.push({ k, v });
      },
    },
  };

  // Even an empty repo with no _overview.md gets compact routing rules
  const preloaded = loadConfig({ cwd: repoRoot, overrides: { globalRoot } });
  const env = resolveLibraries({ cwd: repoRoot, config: preloaded.config, preloaded });
  const loaded = loadLibrariesIndexes(env);
  const ctxBlock = buildSessionContext(loaded, { currentRepo: repoName, config: preloaded.config });
  assert.ok(ctxBlock);
  assert.ok(ctxBlock.text.includes("Docs routing:"));
  assert.ok(ctxBlock.text.includes("wiki_task_write"));

  const { state, handlers } = createWikiRuntime(mockPi, {
    globalRoot,
    remindMinTotalToolCalls: 4,
    remindMinDevToolCalls: 2,
    remindMaxPerSession: 2,
    remindMinGap: 1,
  });

  // Write a task doc via wiki_task_write -> sets taskDocWritten=true, permanentWikiWritten=false
  const tw = handlers.tools.wiki_task_write(
    { taskName: "打标过滤导出", docType: "design", content: "## 方案\n导出支持打标过滤。\n" },
    mockCtx
  );
  assert.equal(tw.details.ok, true);
  assert.equal(state.taskDocWritten, true);
  assert.equal(state.permanentWikiWritten, false);
  assert.ok(statuses.some((s) => s.k === "pi-wiki" && s.v.includes(tw.details.taskId)));

  // Simulate dev tool calls after task doc write
  handlers.onToolCall({ toolName: "edit", input: { path: "src/Export.java" } }, mockCtx);
  handlers.onToolCall({ toolName: "edit", input: { path: "src/ExportTest.java" } }, mockCtx);
  handlers.onToolCall({ toolName: "bash", input: { command: "mvn test" } }, mockCtx);
  handlers.onToolCall({ toolName: "read", input: { path: "pom.xml" } }, mockCtx);

  // Reminder MUST fire because task is still open and not converged yet!
  handlers.onAgentSettled({ aborted: false }, mockCtx);
  assert.equal(notifications.length, 1);
  assert.ok(notifications[0].includes("/wiki finish"));
});

test("Karpathy cascading ingest suggests _overview.md sync and potential supersede candidates", () => {
  const { globalRoot, repoRoot, repoName } = makeTempEnv("bytenew-basic-engine");
  const envInput = { cwd: repoRoot, config: { globalRoot } };

  // Create repo _overview.md with logical module
  saveEntry(
    {
      title: "bytenew-basic-engine 项目概览",
      type: "overview",
      scope: `repo:${repoName}`,
      role: "primary",
      summary: "基础能力聚合服务。",
      modules: ["basic-engine-traderate"],
      entities: ["TradeRateRpcService"],
      tags: ["basic-engine"],
      body: "## 职责与边界\n基础能力。\n\n## basic-engine-traderate\n\n### basic-engine-traderate-service（服务）\n- 对外 RPC：`TradeRateRpcService`\n",
    },
    envInput
  );

  // Create an existing active design sharing TradeRateRpcService
  saveEntry(
    {
      title: "旧评价同步导出设计",
      type: "design",
      scope: `repo:${repoName}`,
      modules: ["basic-engine-traderate"],
      entities: ["TradeRateRpcService"],
      summary: "老版本同步导出方案。",
      tags: ["export"],
      body: "## 方案\n同步导出。\n",
    },
    envInput
  );

  // Create active task introducing a new entity TradeRateTagExportService
  const tw = writeTaskDoc(
    {
      taskName: "评价异步导出打标过滤",
      docType: "design",
      repos: [repoName],
      modules: ["basic-engine-traderate"],
      entities: ["TradeRateRpcService", "TradeRateTagExportService"],
      tickets: ["JIRA-999"],
      content: "## 方案\n改为异步导出并支持打标过滤。\n",
    },
    envInput
  );
  assert.equal(tw.ok, true);

  const preview = previewTaskClose({ taskId: tw.taskId }, envInput);
  assert.equal(preview.ok, true);
  assert.equal(preview.overviewSyncHints.length, 1);
  assert.equal(preview.overviewSyncHints[0].targetPath, `repos/${repoName}/_overview.md`);
  assert.equal(preview.overviewSyncHints[0].suggestedSection, "basic-engine-traderate");
  assert.ok(preview.overviewSyncHints[0].missingEntities.includes("TradeRateTagExportService"));
  assert.ok(
    preview.recommendedActions.some(
      (a) => a.sourceDoc === "(cascade:overview)" && a.targetPath === `repos/${repoName}/_overview.md`
    )
  );
  assert.ok(preview.potentialSupersedeCandidates.some((c) => c.title === "旧评价同步导出设计"));

  // Apply cascading merge into _overview.md -> tickets must NOT pollute _overview.md
  const applied = applyTaskClose(
    {
      taskId: tw.taskId,
      actions: [
        {
          action: "merge",
          targetPath: `repos/${repoName}/_overview.md`,
          section: "basic-engine-traderate",
          sectionMode: "append",
          entities: ["TradeRateTagExportService"],
          body: "- 新增导出接口：`TradeRateTagExportService`（支持打标过滤）",
        },
      ],
    },
    envInput
  );
  assert.equal(applied.ok, true);
  const ovRaw = fs.readFileSync(path.join(globalRoot, `repos/${repoName}/_overview.md`), "utf8");
  assert.ok(ovRaw.includes("TradeRateTagExportService"));
  assert.ok(!ovRaw.includes("JIRA-999"), "Task tickets should not clutter repo _overview.md");
});

test("Lint L021-L025 detects zombie tasks, code/module drift, stale deprecated/draft, stray .md, duplicates; wiki_gc trashes & restores safely", () => {
  const { globalRoot, repoRoot, repoName } = makeTempEnv("bytenew-basic-engine");
  // Set up real physical dirs matching logical module basic-engine-worktable (prefix match) and missing module ghost-mod
  fs.mkdirSync(path.join(repoRoot, "basic-engine-worktable-service", "src"), { recursive: true });
  const driftedCodeFile = path.join(repoRoot, "basic-engine-worktable-service", "src", "ExportService.java");
  fs.writeFileSync(driftedCodeFile, "class ExportService {}\n", "utf8");

  // Set file mtime to 2026-06-20 while doc updated is 2026-06-01 (> 7 days drift)
  const driftMtime = new Date("2026-06-20T12:00:00Z");
  fs.utimesSync(driftedCodeFile, driftMtime, driftMtime);

  const envInput = { cwd: repoRoot, config: { globalRoot } };
  const nowMs = Date.parse("2026-10-01T00:00:00Z");

  // 1. Overview with 1 valid prefix-matched logical module + 1 deleted module (L022)
  saveEntry(
    {
      title: "bytenew-basic-engine 项目概览",
      type: "overview",
      scope: `repo:${repoName}`,
      role: "primary",
      localPath: repoRoot,
      summary: "聚合服务。",
      modules: ["basic-engine-worktable", "basic-engine-ghost"],
      tags: ["basic-engine"],
      body: "## 职责与边界\n聚合。\n",
    },
    envInput
  );

  // 2. Active design with drifted literal code path (L022)
  const designSave = saveEntry(
    {
      title: "工作台导出方案",
      type: "design",
      scope: `repo:${repoName}`,
      paths: ["basic-engine-worktable-service/src/ExportService.java"],
      entities: ["ExportRpcService"],
      tags: ["worktable", "export"],
      summary: "工作台导出机制。",
      body: "## 方案\n详情。\n",
    },
    envInput
  );
  // Backdate its `updated` to 2026-06-01
  const designAbs = path.join(globalRoot, designSave.path);
  fs.writeFileSync(
    designAbs,
    fs.readFileSync(designAbs, "utf8").replace(/updated:\s*\d{4}-\d{2}-\d{2}/, "updated: 2026-06-01"),
    "utf8"
  );

  // 3. Similar active entry in same scope (L025)
  saveEntry(
    {
      title: "工作台导出方案补充",
      type: "reference",
      scope: `repo:${repoName}`,
      entities: ["ExportRpcService"],
      tags: ["worktable", "export"],
      summary: "工作台导出补充说明。",
      ignoreSimilar: true,
      body: "## 补充\n重复碎片。\n",
    },
    envInput
  );

  // 4. Old deprecated entry (>90d -> L023)
  const depSave = saveEntry(
    {
      title: "废弃导出旧方案",
      type: "design",
      scope: `repo:${repoName}`,
      status: "deprecated",
      summary: "旧版。",
      tags: ["legacy"],
      ignoreSimilar: true,
      body: "## 旧方案\n已废弃。\n",
    },
    envInput
  );
  const depAbs = path.join(globalRoot, depSave.path);
  fs.writeFileSync(
    depAbs,
    fs.readFileSync(depAbs, "utf8").replace(/updated:\s*\d{4}-\d{2}-\d{2}/, "updated: 2026-01-01"),
    "utf8"
  );

  // 5. Stale draft (>14d -> L024)
  const draftSave = saveEntry(
    {
      title: "未写完草稿",
      type: "note",
      scope: `repo:${repoName}`,
      status: "draft",
      summary: "草稿。",
      tags: ["wip"],
      body: "## WIP\n待补。\n",
    },
    envInput
  );
  const draftAbs = path.join(globalRoot, draftSave.path);
  fs.writeFileSync(
    draftAbs,
    fs.readFileSync(draftAbs, "utf8").replace(/updated:\s*\d{4}-\d{2}-\d{2}/, "updated: 2026-08-01"),
    "utf8"
  );

  // 6. Stray unindexed markdown file in wiki root (L024)
  fs.writeFileSync(path.join(globalRoot, "随手乱放的笔记.md"), "# 临时记一下\n没写 frontmatter。\n", "utf8");

  // 7. Zombie active task (>14d -> L021)
  const zTask = writeTaskDoc(
    {
      taskName: "僵尸未收口任务",
      docType: "design",
      repos: [repoName],
      dateStr: "2026-08-01",
      content: "## 草稿\n忘记收口了。\n",
    },
    envInput
  );
  assert.equal(zTask.ok, true);

  // Run lint with nowMs = 2026-10-01
  const lint = lintLibraries(envInput, { nowMs });
  const rules = new Set(lint.issues.map((i) => i.rule));
  assert.ok(rules.has("L021"), "Expected L021 zombie active task");
  assert.ok(rules.has("L022"), "Expected L022 code/module drift");
  assert.ok(rules.has("L023"), "Expected L023 old deprecated entry");
  assert.ok(rules.has("L024"), "Expected L024 stale draft & stray md");
  assert.ok(rules.has("L025"), "Expected L025 duplicate fragment");

  // Verify basic-engine-worktable (prefix-matched dir) did NOT false-positive on L022, while basic-engine-ghost DID
  const modDrifts = lint.issues.filter((i) => i.rule === "L022" && i.driftKind === "module");
  assert.equal(modDrifts.length, 1);
  assert.equal(modDrifts[0].driftRef, "basic-engine-ghost");

  // Run GC scan
  const scan = scanWikiGc(envInput, { nowMs });
  assert.equal(scan.ok, true);
  assert.ok(scan.staleRefresh.length >= 2);
  assert.ok(scan.trashCandidates.some((c) => c.path === depSave.path));
  assert.ok(scan.trashCandidates.some((c) => c.path === draftSave.path));
  assert.ok(scan.trashCandidates.some((c) => c.path === "随手乱放的笔记.md" && c.stray));
  assert.ok(scan.zombieTasks.some((t) => t.taskId === zTask.taskId));
  assert.ok(scan.duplicateFragments.length >= 1);

  // Apply safe soft-trash for deprecated entry, stray file, and zombie task
  const gcApply = applyWikiGc(
    {
      dateStr: "2026-10-01",
      actions: [
        { action: "trash_entry", path: depSave.path, reason: "超期废弃" },
        { action: "trash_entry", path: "随手乱放的笔记.md", reason: "野文件" },
        { action: "trash_task", taskId: zTask.taskId, reason: "僵尸任务" },
      ],
    },
    envInput
  );
  assert.equal(gcApply.ok, true);
  assert.equal(gcApply.applied.length, 3);
  assert.equal(fs.existsSync(depAbs), false);
  assert.equal(fs.existsSync(path.join(globalRoot, "随手乱放的笔记.md")), false);
  assert.equal(fs.existsSync(path.join(globalRoot, "workspace", "active", zTask.taskId)), false);

  // Verify recoverable trash exists in .wiki/trash/2026-10/
  const trashedDep = gcApply.applied.find((a) => a.from === depSave.path);
  assert.ok(fs.existsSync(path.join(globalRoot, ".wiki", "trash", trashedDep.trashPath)));

  // Verify _log.md recorded the GC
  const logRaw = fs.readFileSync(path.join(globalRoot, "_log.md"), "utf8");
  assert.ok(logRaw.includes("[gc:"));

  // Verify restore brings trashed file right back!
  const restored = applyWikiGc(
    {
      dateStr: "2026-10-01",
      actions: [{ action: "restore", trashPath: trashedDep.trashPath }],
    },
    envInput
  );
  assert.equal(restored.ok, true);
  assert.equal(fs.existsSync(depAbs), true);
});

test("Cross-session auto-resume activates only for a single active repo task and clears when multiple exist", () => {
  const { globalRoot, repoRoot, repoName } = makeTempEnv("bytenew-basic-engine");
  const envInput = { cwd: repoRoot, config: { globalRoot } };

  // Session A creates 1 active task for this repo
  const t1 = writeTaskDoc(
    {
      taskName: "跨会话自动续接测试",
      docType: "design",
      repos: [repoName],
      content: "## 方案\n第一会话设计。\n",
    },
    envInput
  );
  assert.equal(t1.ok, true);

  // Fresh Session B (empty sessionManager branch) starts in the same repo
  const statuses = [];
  const mockPi = { appendEntry() {} };
  const mockCtx = {
    cwd: repoRoot,
    ui: {
      notify() {},
      setStatus(k, v) {
        statuses.push({ k, v });
      },
    },
    sessionManager: {
      getBranch() {
        return [];
      },
    },
  };
  const { state, handlers } = createWikiRuntime(mockPi, { globalRoot });
  handlers.onSessionStart({ reason: "new" }, mockCtx);

  assert.equal(state.activeTaskId, null);
  assert.equal(state.inferredTaskId, t1.taskId);
  assert.ok(statuses.some((s) => s.k === "pi-wiki" && s.v === `wiki: ${t1.taskId} [待续接]`));

  // before_agent_start marks it [auto-resume]
  const startEv = { systemPromptOptions: { sections: {} } };
  handlers.onBeforeAgentStart(startEv, mockCtx);
  assert.ok(startEv.systemPromptOptions.sections["pi-wiki"].includes("[auto-resume]"));

  // wiki_task_close_preview without taskId automatically resolves the single inferred task
  const prev = handlers.tools.wiki_task_close_preview({}, mockCtx);
  assert.equal(prev.details.ok, true);
  assert.equal(prev.details.taskId, t1.taskId);

  // Adding a second active task for the same repo disables ambiguous auto-resume
  const t2 = writeTaskDoc(
    {
      taskName: "第二个并发任务",
      docType: "design",
      repos: [repoName],
      content: "## 方案\n并发任务。\n",
    },
    envInput
  );
  assert.equal(t2.ok, true);

  const rt2 = createWikiRuntime(mockPi, { globalRoot });
  rt2.handlers.onSessionStart({ reason: "new" }, mockCtx);
  assert.equal(rt2.state.inferredTaskId, null);

  // Writing a plan without taskId/taskName on single-task session B promotes inferredTaskId -> explicit activeTaskId
  // (using a fresh single-task repo to verify promotion cleanly)
  const single = makeTempEnv("single-task-repo");
  const st1 = writeTaskDoc(
    { taskName: "单任务续写", docType: "design", repos: [single.repoName], content: "## 方案\n初稿。\n" },
    { cwd: single.repoRoot, config: { globalRoot: single.globalRoot } }
  );
  const singleCtx = { cwd: single.repoRoot, ui: { notify() {}, setStatus() {} }, sessionManager: { getBranch: () => [] } };
  const rtSingle = createWikiRuntime(mockPi, { globalRoot: single.globalRoot });
  rtSingle.handlers.onSessionStart({ reason: "new" }, singleCtx);
  assert.equal(rtSingle.state.inferredTaskId, st1.taskId);
  const planWrite = rtSingle.handlers.tools.wiki_task_write(
    { docType: "plan", content: "## 计划\n1. 实现。\n" },
    singleCtx
  );
  assert.equal(planWrite.details.ok, true);
  assert.equal(planWrite.details.taskId, st1.taskId);
  assert.equal(rtSingle.state.activeTaskId, st1.taskId);
  assert.equal(rtSingle.state.inferredTaskId, null);
});

test("Passive health alert stays silent when clean and alerts on zombie task or drifted doc", () => {
  const { globalRoot, repoRoot, repoName } = makeTempEnv("health-check-repo");
  fs.mkdirSync(path.join(repoRoot, "mod-a"), { recursive: true });
  const envInput = { cwd: repoRoot, config: { globalRoot } };

  saveEntry(
    {
      title: "health-check-repo 项目概览",
      type: "overview",
      scope: `repo:${repoName}`,
      role: "primary",
      localPath: repoRoot,
      summary: "测试仓。",
      modules: ["mod-a"],
      tags: ["demo"],
      body: "## 职责与边界\n测试。\n",
    },
    envInput
  );

  // 1. Clean state -> 0 health alert lines
  const preloaded = loadConfig({ cwd: repoRoot, overrides: { globalRoot } });
  const env = resolveLibraries({ cwd: repoRoot, config: preloaded.config, preloaded });
  const cleanCtx = buildSessionContext(loadLibrariesIndexes(env), {
    currentRepo: repoName,
    repoRoot,
    config: preloaded.config,
  });
  assert.equal(cleanCtx.stats.health.total, 0);
  assert.ok(!cleanCtx.text.includes("Health alert:"));

  // 2. Delete mod-a directory + create old zombie task -> triggers Health alert
  fs.rmdirSync(path.join(repoRoot, "mod-a"));
  writeTaskDoc(
    {
      taskName: "长期未动僵尸任务",
      docType: "design",
      repos: [repoName],
      dateStr: "2026-01-01",
      content: "## 方案\n旧任务。\n",
    },
    envInput
  );

  const dirtyCtx = buildSessionContext(loadLibrariesIndexes(env), {
    currentRepo: repoName,
    repoRoot,
    config: preloaded.config,
    nowMs: Date.parse("2026-06-01T00:00:00Z"),
  });
  assert.equal(dirtyCtx.stats.health.zombieTasks, 1);
  assert.equal(dirtyCtx.stats.health.driftedDocs, 1);
  assert.ok(dirtyCtx.text.includes("Health alert: 1 zombie task, 1 drifted doc -> run /wiki clean"));
});
