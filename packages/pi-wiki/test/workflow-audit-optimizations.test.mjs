import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.mjs";
import { loadLibrariesIndexes } from "../src/index-store.mjs";
import { resolveLibraries } from "../src/library.mjs";
import { buildSessionContext } from "../src/query.mjs";
import { createWikiRuntime } from "../src/runtime.mjs";
import { saveEntry, updateEntry } from "../src/save.mjs";
import { writeTaskDoc } from "../src/task.mjs";

function makeEnv(repoName = "order-core", extraConfig = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wiki-wf-opt-"));
  const globalRoot = path.join(tmp, "vault");
  const repoRoot = path.join(tmp, repoName);
  fs.mkdirSync(globalRoot, { recursive: true });
  fs.mkdirSync(path.join(repoRoot, ".git"), { recursive: true });

  const sentMessages = [];
  const notifications = [];
  const statuses = [];
  const appended = [];
  const mockPi = {
    appendEntry(customType, data) {
      appended.push({ type: "custom", customType, data });
    },
    sendUserMessage(content, opts) {
      sentMessages.push({ content, opts });
    },
  };
  const ctx = {
    cwd: repoRoot,
    isIdle: () => true,
    ui: {
      notify(msg) {
        notifications.push(msg);
      },
      setStatus(k, v) {
        statuses.push({ k, v });
      },
    },
    sessionManager: {
      getBranch: () => appended,
    },
  };
  const runtime = createWikiRuntime(mockPi, { globalRoot, ...extraConfig });
  return { tmp, globalRoot, repoRoot, repoName, ctx, sentMessages, notifications, statuses, ...runtime };
}

test("Module A: 0-Token /wiki cancel records cancelReason, mixed cancel+ADR preserves lesson, and /wiki tasks reopen reactivates task", async () => {
  const { globalRoot, ctx, handlers, state } = makeEnv("risk-core");

  // 1. Create active task & cancel via 0-Token /wiki cancel <reason>
  const t1 = handlers.tools.wiki_task_write(
    { taskName: "新积分体系改造", docType: "design", content: "## 方案\n异步扣减积分。\n" },
    ctx
  ).details;
  assert.equal(t1.ok, true);
  assert.equal(state.activeTaskId, t1.taskId);

  const cancelOut = await handlers.handleCommand("cancel 与风控中台冲突暂缓", ctx);
  assert.ok(cancelOut.includes("已取消任务"));
  assert.ok(cancelOut.includes("与风控中台冲突暂缓"));
  assert.equal(state.activeTaskId, null);

  const ym = `${t1.taskId.slice(0, 4)}-${t1.taskId.slice(4, 6)}`;
  const archivedCard = path.join(
    globalRoot,
    "workspace",
    "archive",
    ym,
    t1.taskId,
    "新积分体系改造-任务卡.md"
  );
  const cardText = fs.readFileSync(archivedCard, "utf8");
  assert.ok(cardText.includes("status: cancelled"));
  assert.ok(cardText.includes("cancel_reason: 与风控中台冲突暂缓"));
  assert.ok(cardText.includes("取消原因：与风控中台冲突暂缓"));

  const logText = fs.readFileSync(path.join(globalRoot, "_log.md"), "utf8");
  assert.ok(logText.includes("[cancel-task]"));
  assert.ok(logText.includes("与风控中台冲突暂缓"));

  // 2. Reopen cancelled task via /wiki tasks reopen <taskId>
  const reopenOut = await handlers.handleCommand(`tasks reopen ${t1.taskId}`, ctx);
  assert.ok(reopenOut.includes("Reopened task"));
  assert.equal(state.activeTaskId, t1.taskId);
  assert.equal(fs.existsSync(path.join(globalRoot, "workspace", "active", t1.taskId)), true);

  // Can edit reopened task again
  const edited = handlers.tools.wiki_task_write(
    { docType: "plan", content: "## Step 1\n重新评估风控边界。\n" },
    ctx
  ).details;
  assert.equal(edited.ok, true);
  assert.equal(edited.taskId, t1.taskId);

  // 3. Mixed cancel + negative-knowledge ADR promotion atomically records lesson while status='cancelled'
  const mixed = handlers.tools.wiki_task_close_apply(
    {
      taskId: t1.taskId,
      cancel: true,
      cancelReason: "异步扣减存在双花风险，方案否决",
      actions: [
        {
          action: "create",
          title: "积分扣减禁止异步最终一致方案",
          type: "decision",
          scope: "repo:risk-core",
          summary: "异步扣减与风控中台实时限额存在竞态双花风险，明确否决该方案。",
          tags: ["points", "risk", "rejected"],
          body: "## 决定\n否决异步扣减方案，后续必须走同步预占。\n",
        },
      ],
    },
    ctx
  ).details;
  assert.equal(mixed.ok, true);
  assert.equal(mixed.mode, "cancel");
  assert.equal(mixed.promotedTo.length, 1);
  assert.ok(fs.existsSync(path.join(globalRoot, mixed.promotedTo[0])));

  const mixedCardText = fs.readFileSync(archivedCard, "utf8");
  assert.ok(mixedCardText.includes("status: cancelled"));
  assert.ok(mixedCardText.includes("否决教训 / 关联沉淀"));
  assert.ok(mixedCardText.includes("积分扣减禁止异步最终一致方案"));
});

test("Module B: wiki_raw_save captures online material with URL/SHA-256 dedup, multi-format raw/ ingest handles txt/html/pdf, and includeRaw searches raw", async () => {
  const { globalRoot, ctx, handlers, sentMessages } = makeEnv("rag-service");

  // 1. Capture online article via wiki_raw_save
  const cap1 = handlers.tools.wiki_raw_save(
    {
      title: "RAG 评测最佳实践",
      sourceUrl: "https://example.com/rag-eval/",
      origin: "web",
      author: "Alice",
      tags: ["RAG", "Eval"],
      content: "## 核心指标\n\n召回率 Recall@K 与忠实度 Faithfulness。\n",
    },
    ctx
  ).details;
  assert.equal(cap1.ok, true);
  assert.equal(cap1.deduplicated, false);
  assert.ok(cap1.path.startsWith("raw/"));
  assert.ok(fs.existsSync(cap1.absPath));

  // Dedup on normalized URL (trailing slash & fragment ignored)
  const capDup = handlers.tools.wiki_raw_save(
    {
      title: "RAG 评测最佳实践重复抓取",
      sourceUrl: "https://example.com/rag-eval#section-1",
      content: "Updated text",
    },
    ctx
  ).details;
  assert.equal(capDup.ok, true);
  assert.equal(capDup.deduplicated, true);
  assert.equal(capDup.path, cap1.path);

  // updateIfChanged creates immutable versioned sibling -v2.md without overwriting original
  const capV2 = handlers.tools.wiki_raw_save(
    {
      title: "RAG 评测最佳实践",
      sourceUrl: "https://example.com/rag-eval",
      content: "## 核心指标\n\n新增 MRR 与 NDCG 指标。\n",
      updateIfChanged: true,
    },
    ctx
  ).details;
  assert.equal(capV2.ok, true);
  assert.equal(capV2.deduplicated, false);
  assert.notEqual(capV2.path, cap1.path);
  assert.equal(capV2.supersedesRaw, cap1.path);

  // 2. /wiki ingest <url> expands prompt with URL capture instruction
  await handlers.handleCommand("ingest https://example.com/new-article", ctx);
  assert.equal(sentMessages.length, 1);
  assert.ok(sentMessages[0].content.includes("wiki_raw_save"));
  assert.ok(sentMessages[0].content.includes("https://example.com/new-article"));

  // 3. Multi-format raw/ files: .txt, .html, .pdf (binary)
  const rawBatch = path.join(globalRoot, "raw", "batch");
  fs.mkdirSync(rawBatch, { recursive: true });
  fs.writeFileSync(path.join(rawBatch, "notes.txt"), "线上排障文本：分库路由键为 tenant_id。\n", "utf8");
  fs.writeFileSync(
    path.join(rawBatch, "guide.html"),
    "<html><head><title>网关配置指南</title><style>.x{}</style></head><body><h1>网关</h1><p>超时阈值 3000ms</p></body></html>",
    "utf8"
  );
  fs.writeFileSync(path.join(rawBatch, "spec.pdf"), Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37, 0x00, 0xff]));

  const prev = handlers.tools.wiki_task_close_preview({ sourcePath: "raw/batch" }, ctx).details;
  assert.equal(prev.ok, true);
  assert.equal(prev.mode, "ingest");
  assert.equal(prev.docs.length, 3, "Directory scan under raw/ must include .txt, .html, and .pdf");

  const htmlDoc = prev.docs.find((d) => d.fileName === "guide.html");
  assert.equal(htmlDoc.title, "网关配置指南");
  assert.ok(htmlDoc.excerpt.includes("超时阈值 3000ms"));

  const pdfDoc = prev.docs.find((d) => d.fileName === "spec.pdf");
  assert.equal(pdfDoc.binary, true);
  assert.ok(pdfDoc.excerpt.includes("二进制 PDF 原件"));

  // Ingest apply tracks SHA-256 for all 3 including PDF without modifying originals
  const applied = handlers.tools.wiki_task_close_apply(
    {
      sourcePath: "raw/batch",
      readonlySource: true,
      actions: [
        {
          action: "create",
          title: "网关超时与分库路由要点",
          type: "reference",
          scope: "repo:rag-service",
          summary: "网关超时阈值 3000ms，分库路由键为 tenant_id。",
          tags: ["gateway", "sharding"],
          body: "## 口径\n超时 3000ms。\n",
        },
      ],
    },
    ctx
  ).details;
  assert.equal(applied.ok, true);
  assert.equal(applied.mode, "ingest");
  assert.equal(applied.ingestedRawRelPaths.length, 3);

  // 4. wiki_search with includeRaw=true finds raw sources and wiki_get reads them directly
  const rawSearch = handlers.tools.wiki_search({ query: "NDCG", includeRaw: true }, ctx).details;
  assert.ok(rawSearch.results.some((r) => r.isRawSource && r.path === capV2.path));

  const gotRaw = handlers.tools.wiki_get({ path: capV2.path, section: "核心指标" }, ctx).details;
  assert.equal(gotRaw.found, true);
  assert.ok(gotRaw.body.includes("NDCG"));

  const gotPdf = handlers.tools.wiki_get({ path: "raw/batch/spec.pdf" }, ctx).details;
  assert.equal(gotPdf.found, true);
  assert.equal(gotPdf.binary, true);
  assert.ok(gotPdf.body.includes("多模态文件读取工具"));
});

test("Module C: wiki_get reads workspace tasks, /wiki tasks use|unbind switches tasks, multi-doc per docType, duplicate-rewrite guard, and active task body search", async () => {
  const { globalRoot, ctx, handlers, state } = makeEnv("multi-task-repo");

  // 1. Create Task A with 2 distinct reports under docType='report'
  const tA = handlers.tools.wiki_task_write(
    {
      taskName: "双十一压测与灰度",
      docType: "design",
      content: "## 架构方案\n\n采用 TokenBucket 限流。\n\n## 回滚预案\n\n配置开关秒级降级。\n",
    },
    ctx
  ).details;
  assert.equal(tA.ok, true);

  // Duplicate-rewrite guard blocks silent append when >=2 H2 headings overlap
  const dupBlocked = handlers.tools.wiki_task_write(
    {
      docType: "design",
      content: "## 架构方案\n\n改用漏桶算法。\n\n## 回滚预案\n\n增加熔断兜底。\n",
    },
    ctx
  ).details;
  assert.equal(dupBlocked.ok, false);
  assert.equal(dupBlocked.status, "duplicate_rewrite_blocked");
  assert.equal(dupBlocked.overlappingSections.length, 2);

  // Explicit overwrite: true succeeds
  const overwritten = handlers.tools.wiki_task_write(
    {
      docType: "design",
      overwrite: true,
      content: "## 架构方案\n\n改用漏桶算法 LeakyBucketLimiter。\n\n## 回滚预案\n\n增加熔断兜底。\n",
    },
    ctx
  ).details;
  assert.equal(overwritten.ok, true);
  assert.equal(overwritten.writeMode, "overwrite");

  // Two distinct reports in the same task under docType='report'
  const r1 = handlers.tools.wiki_task_write(
    { docType: "report", title: "压测报告", content: "## 结论\nQPS 达 5000。\n" },
    ctx
  ).details;
  const r2 = handlers.tools.wiki_task_write(
    { docType: "report", title: "灰度验收报告", content: "## 结论\n灰度 24h 零异常。\n" },
    ctx
  ).details;
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  assert.notEqual(r1.docPath, r2.docPath);
  assert.ok(r1.docPath.endsWith("/压测报告.md"));
  assert.ok(r2.docPath.endsWith("/灰度验收报告.md"));

  // 2. wiki_search(includeActiveTasks=true) searches INSIDE active task doc bodies and returns readable path
  const searchTask = handlers.tools.wiki_search(
    { query: "LeakyBucketLimiter", includeActiveTasks: true },
    ctx
  ).details;
  assert.ok(searchTask.results.some((r) => r.isActiveTask && r.path === tA.docPath));
  assert.ok(searchTask.results[0].snippets.length > 0);

  // 3. wiki_get reads task doc directly (with section & taskDocs) and bare taskId reads card
  const gotDoc = handlers.tools.wiki_get({ path: tA.docPath, section: "架构方案" }, ctx).details;
  assert.equal(gotDoc.found, true);
  assert.ok(gotDoc.body.includes("LeakyBucketLimiter"));
  assert.ok(gotDoc.taskDocs.length >= 4);

  const gotCardById = handlers.tools.wiki_get({ title: tA.taskId }, ctx).details;
  assert.equal(gotCardById.found, true);
  assert.ok(gotCardById.body.includes("灰度验收报告"));

  // /wiki show & /wiki open support taskId and workspace path
  const showTask = await handlers.handleCommand(`show ${tA.taskId}`, ctx);
  assert.ok(showTask.includes("双十一压测与灰度"));
  const openTask = await handlers.handleCommand(`open ${r2.docPath}`, ctx);
  assert.ok(openTask.includes("obsidian://open?path="));

  // 4. Create Task B, then switch back to Task A via /wiki tasks use & unbind via /wiki tasks unbind
  const tB = handlers.tools.wiki_task_write(
    { taskName: "紧急故障排查", docType: "research", content: "## 现象\n连接池耗尽。\n" },
    ctx
  ).details;
  assert.equal(state.activeTaskId, tB.taskId);

  const useOut = await handlers.handleCommand(`tasks use ${tA.taskId}`, ctx);
  assert.ok(useOut.includes(tA.taskId));
  assert.equal(state.activeTaskId, tA.taskId);

  const unbindOut = await handlers.handleCommand("tasks unbind", ctx);
  assert.ok(unbindOut.includes("Unbound"));
  assert.equal(state.activeTaskId, null);
});

test("Module D: _overview.md inserts new/appended content BEFORE ## 知识索引, close merge enforces expectedMtimeMs, and evidence/ assets migrate cleanly", () => {
  const { globalRoot, repoRoot, ctx, handlers } = makeEnv("obsidian-repo");

  // 1. Save _overview.md with auto-index at bottom
  const ov = handlers.tools.wiki_save(
    {
      title: "obsidian-repo",
      type: "overview",
      scope: "repo:obsidian-repo",
      role: "primary",
      summary: "测试仓概览。",
      tags: ["demo"],
      modules: ["core"],
      body: "## 职责与边界\n核心服务。\n\n## core\n初始内容。\n",
    },
    ctx
  ).details;
  assert.equal(ov.ok, true);

  // Create missing section on _overview.md -> must appear BEFORE ## 知识索引
  const updSec = handlers.tools.wiki_update(
    {
      path: ov.path,
      section: "已知坑",
      body: "- 禁止在循环里查库。",
      createSectionIfMissing: true,
    },
    ctx
  ).details;
  assert.equal(updSec.ok, true);

  const ovRaw1 = fs.readFileSync(path.join(globalRoot, ov.path), "utf8");
  assert.ok(ovRaw1.indexOf("## 已知坑") < ovRaw1.indexOf("## 知识索引"), "New section must be inserted before ## 知识索引");

  // Append without section on _overview.md -> must also appear BEFORE ## 知识索引
  const updApp = handlers.tools.wiki_update(
    {
      path: ov.path,
      append: true,
      body: "## 补充说明\n额外约定。",
    },
    ctx
  ).details;
  assert.equal(updApp.ok, true);
  const ovRaw2 = fs.readFileSync(path.join(globalRoot, ov.path), "utf8");
  assert.ok(ovRaw2.indexOf("## 补充说明") < ovRaw2.indexOf("## 知识索引"), "Appended content must be inserted before ## 知识索引");

  // 2. Task with evidence/arch.png referenced in design + merge optimistic lock test
  const t = handlers.tools.wiki_task_write(
    {
      taskName: "架构升级附图",
      docType: "design",
      domain: "voc-rate",
      repos: ["obsidian-repo"],
      content: "## 架构图\n\n![[evidence/arch.png|600]]\n",
    },
    ctx
  ).details;
  const evDir = path.join(globalRoot, t.taskDir, "evidence");
  fs.mkdirSync(evDir, { recursive: true });
  const fakePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02]);
  fs.writeFileSync(path.join(evDir, "arch.png"), fakePng);

  // Preview reports targetMtimeMs on merge recommendation
  const prev = handlers.tools.wiki_task_close_preview({ taskId: t.taskId }, ctx).details;
  const ovHint = prev.recommendedActions.find((a) => a.targetPath === ov.path);
  assert.ok(ovHint && typeof ovHint.targetMtimeMs === "number");

  // Stale expectedMtimeMs triggers atomic rollback (including cleaning up copied assets!)
  const conflictClose = handlers.tools.wiki_task_close_apply(
    {
      taskId: t.taskId,
      actions: [
        {
          action: "create",
          title: "架构升级总览",
          type: "design",
          scope: "domain:voc-rate",
          repos: ["obsidian-repo"],
          summary: "带架构图的升级方案。",
          tags: ["arch"],
          body: "## 架构图\n\n![[evidence/arch.png|600]]\n",
        },
        {
          action: "merge",
          targetPath: ov.path,
          section: "core",
          expectedMtimeMs: 12345, // intentionally stale
          body: "不应写入。",
        },
      ],
    },
    ctx
  ).details;
  assert.equal(conflictClose.ok, false);
  assert.equal(conflictClose.rolledBack, true);
  assert.equal(
    fs.existsSync(path.join(globalRoot, "domains/voc-rate/assets/arch.png")),
    false,
    "Copied asset must be rolled back when close transaction fails"
  );

  // Now apply with fresh expectedMtimeMs -> succeeds and migrates evidence/arch.png -> domains/voc-rate/assets/arch.png
  const okClose = handlers.tools.wiki_task_close_apply(
    {
      taskId: t.taskId,
      actions: [
        {
          action: "create",
          title: "架构升级总览",
          type: "design",
          scope: "domain:voc-rate",
          repos: ["obsidian-repo"],
          summary: "带架构图的升级方案。",
          tags: ["arch"],
          body: "## 架构图\n\n![[evidence/arch.png|600]]\n",
        },
        {
          action: "merge",
          targetPath: ov.path,
          section: "core",
          expectedMtimeMs: ovHint.targetMtimeMs,
          body: "- 新增架构升级契约。",
        },
      ],
    },
    ctx
  ).details;
  assert.equal(okClose.ok, true);
  assert.equal(okClose.migratedAssets.length, 1);
  assert.equal(okClose.migratedAssets[0].to, "domains/voc-rate/assets/arch.png");
  assert.equal(fs.existsSync(path.join(globalRoot, "domains/voc-rate/assets/arch.png")), true);
  const createdBody = fs.readFileSync(path.join(globalRoot, "domains/voc-rate/design/架构升级总览.md"), "utf8");
  assert.ok(createdBody.includes("![[domains/voc-rate/assets/arch.png|600]]"));
});

test("Module E: /wiki guard session toggle & mdGuardAllowPaths, domain/global fallback context, and 0-Token /wiki trash list & restore", async () => {
  const { globalRoot, repoRoot, ctx, handlers } = makeEnv("guard-repo", {
    mdGuardMode: "block",
    mdGuardAllowPaths: ["docs/guide/**"],
    knownDomains: { "voc-rate": "评价拉取与中差评", "voc-tagging": "评论打标" },
  });

  // 1. mdGuardAllowPaths allows docs/guide/intro.md while blocking docs/random.md
  assert.equal(
    handlers.onToolCall({ toolName: "write", input: { path: "docs/guide/intro.md" } }, ctx),
    undefined
  );
  const blocked = handlers.onToolCall({ toolName: "write", input: { path: "docs/random.md" } }, ctx);
  assert.equal(blocked?.block, true);

  // /wiki guard off temporarily allows repo .md writes in this session...
  const offMsg = await handlers.handleCommand("guard off", ctx);
  assert.ok(offMsg.includes("'off'"));
  assert.equal(
    handlers.onToolCall({ toolName: "write", input: { path: "docs/random.md" } }, ctx),
    undefined
  );

  // ...but NEVER disables immutable raw/ protection!
  const rawFile = path.join(globalRoot, "raw", "locked.md");
  fs.mkdirSync(path.dirname(rawFile), { recursive: true });
  fs.writeFileSync(rawFile, "# Locked\n", "utf8");
  const rawBlocked = handlers.onToolCall({ toolName: "edit", input: { path: rawFile } }, ctx);
  assert.equal(rawBlocked?.block, true);

  const statusMsg = await handlers.handleCommand("guard status", ctx);
  assert.ok(statusMsg.includes("当前生效=off"));

  // 2. Context injection includes Domains and works with global fallback when currentRepo is null
  const preloaded = loadConfig({
    cwd: repoRoot,
    overrides: { globalRoot, knownDomains: { "voc-rate": "评价", "voc-tagging": "打标" } },
  });
  const env = resolveLibraries({ cwd: repoRoot, config: preloaded.config, preloaded });
  const loaded = loadLibrariesIndexes(env);

  const repoCtx = buildSessionContext(loaded, { currentRepo: "guard-repo", repoRoot, config: preloaded.config });
  assert.ok(repoCtx.text.includes("Domains: voc-rate, voc-tagging"));
  assert.ok(repoCtx.text.length <= 900);

  const globalFallback = buildSessionContext(loaded, { currentRepo: null, config: preloaded.config });
  assert.ok(globalFallback);
  assert.ok(globalFallback.text.includes("Global wiki vault"));
  assert.ok(globalFallback.text.includes("Domains: voc-rate, voc-tagging"));

  // 3. 0-Token /wiki trash list & restore
  const entry = handlers.tools.wiki_save(
    {
      title: "待回收条目",
      type: "note",
      scope: "repo:guard-repo",
      summary: "测试回收站恢复。",
      tags: ["tmp"],
      body: "## 内容\nhello\n",
    },
    ctx
  ).details;
  const gcApply = handlers.tools.wiki_gc(
    { mode: "apply", actions: [{ action: "trash_entry", path: entry.path }] },
    ctx
  ).details;
  assert.equal(gcApply.ok, true);
  const trashPath = gcApply.applied[0].trashPath;

  const listMsg = await handlers.handleCommand("trash", ctx);
  assert.ok(listMsg.includes(trashPath));

  const restoreMsg = await handlers.handleCommand(`trash restore ${trashPath}`, ctx);
  assert.ok(restoreMsg.includes("Restored"));
  assert.equal(fs.existsSync(path.join(globalRoot, entry.path)), true);
});
