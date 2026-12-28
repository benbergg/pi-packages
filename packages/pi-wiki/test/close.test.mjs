import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.mjs";
import { applyTaskClose, previewTaskClose } from "../src/close.mjs";
import { createWikiRuntime } from "../src/runtime.mjs";
import { saveEntry } from "../src/save.mjs";
import { findTaskDir, listTasks, normalizeTaskId, writeTaskDoc } from "../src/task.mjs";

test("同名报告与调研：未解决冲突不落库，合并保留两份归档来源", t => {
  const ctx = setupEnv();
  t.after(() => fs.rmSync(ctx.tmp, {recursive:true, force:true}));
  const first = writeTaskDoc({taskName:"加载路径", docType:"report", content:"## 报告\n本地结果"}, ctx);
  const second = writeTaskDoc({taskId:first.taskId, docType:"research", content:"## 调研\n入口"}, ctx);
  const taskId = first.taskId;
  const preview = previewTaskClose({ taskId }, ctx);
  assert.equal(preview.conflicts.length, 1, JSON.stringify(preview.recommendedActions));
  const actions = [first,second].map(d => ({action:"create", sourceDoc:d.docPath, scope:"global", type:"reference", title:"加载路径", body:"## 入口\n运行观察"}));
  assert.match(applyTaskClose({taskId, actions}, ctx).error, /冲突/);
  assert.equal(findTaskDir(ctx.globalRoot, taskId).location,"active");
  assert.match(applyTaskClose({taskId, actions:[{...actions[0],sourceDoc:"missing.md"}]},ctx).error, /来源/);
  const merged = applyTaskClose({taskId, actions:[{...actions[0],sourceDocs:actions.map(a=>a.sourceDoc)}]},ctx);
  assert.ok(merged.ok,merged.error);
  const body = fs.readFileSync(path.join(ctx.globalRoot,"global/reference/加载路径.md"),"utf8");
  for (const doc of [first,second]) assert.ok(body.includes(`${merged.archivedTo}/${path.basename(doc.docPath)}`),body);
});

test("同目标不同章节沿用预览版本，外部版本变化仍阻止写入", t => {
  const ctx = setupEnv();
  t.after(() => fs.rmSync(ctx.tmp, {recursive:true, force:true}));
  const page = saveEntry({title:"章节合并", type:"reference", scope:"global", summary:"合并版本",tags:["merge"],body:"## 入口\n原文\n## 参数\n原文"},ctx);
  const doc = writeTaskDoc({taskName:"合并章节", docType:"report", content:"## 入口\n验证"},ctx);
  const taskId = doc.taskId;
  const actions = ["入口","参数"].map(section => ({action:"merge", sourceDoc:doc.docPath, targetPath:page.path,
    expectedMtimeMs:page.mtimeMs, section, body:`补充${section}`}));
  const file = path.join(ctx.globalRoot,page.path);
  const before = fs.readFileSync(file,"utf8");
  const stale = applyTaskClose({taskId, actions:[{...actions[0],expectedMtimeMs:page.mtimeMs-1}]},ctx);
  assert.equal(stale.ok,false);
  assert.equal(fs.readFileSync(file,"utf8"),before);
  const version = Math.trunc(fs.statSync(file).mtimeMs);
  const closed = applyTaskClose({taskId, actions:actions.map(a=>({...a,expectedMtimeMs:version}))},ctx);
  assert.ok(closed.ok,closed.error);
  assert.match(fs.readFileSync(file,"utf8"),/补充入口[\s\S]*补充参数/);
});

function setupEnv() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wiki-close-"));
  const globalRoot = path.join(tmp, "wiki");
  const repoRoot = path.join(tmp, "bytenew-smartscene");
  fs.mkdirSync(globalRoot, { recursive: true });
  fs.mkdirSync(path.join(repoRoot, ".git"), { recursive: true });
  const { config } = loadConfig({ cwd: repoRoot, overrides: { globalRoot } });
  return { tmp, globalRoot, repoRoot, cwd: repoRoot, config };
}

test("task close supports merge + create + supersede + skip, seals to archive/YYYY-MM, and maintains bidirectional traceability", () => {
  const ctx = setupEnv();

  // Existing living doc to be merged & old doc to be superseded
  const existingRef = saveEntry(
    {
      title: "中差评跟踪表结构与同步规则",
      type: "reference",
      scope: "domain:voc-rate",
      repos: ["bytenew-smartscene"],
      summary: "voc_neg_rate_track 表字段与同步映射说明。",
      tags: ["voc", "neg-rate"],
      entities: ["voc_neg_rate_track"],
      body: "## 字段口径\n\nreplier_id 原被复用。\n",
    },
    ctx
  );
  const oldDoc = saveEntry(
    {
      title: "旧版中差评同步方案",
      type: "design",
      scope: "domain:voc-rate",
      repos: ["bytenew-smartscene"],
      summary: "旧版直接全量同名映射方案。",
      tags: ["voc", "legacy"],
      ignoreSimilar: true,
      body: "## 方案\n全量 alignByName。\n",
    },
    ctx
  );

  // Active task with design + plan
  const tDesign = writeTaskDoc(
    {
      taskName: "中差评投诉人字段拆分",
      docType: "design",
      domain: "voc-rate",
      repos: ["bytenew-smartscene"],
      entities: ["voc_neg_rate_track", "complain_id"],
      tickets: ["69123"],
      dateStr: "2026-12-20",
      content: "## 结论\n\n新增 complain_id 字段存储投诉人，replier_id 恢复为回评人。\n",
    },
    ctx
  );
  writeTaskDoc(
    {
      taskId: tDesign.taskId,
      docType: "plan",
      dateStr: "2026-12-20",
      content: "## Task 1\n\n执行 mvn test。\n",
    },
    ctx
  );

  // 1. Preview recommends skip for plan and merge/create for design
  const preview = previewTaskClose({ taskId: tDesign.taskId }, ctx);
  assert.equal(preview.ok, true);
  assert.equal(preview.recommendedActions.find((a) => a.docType === "plan").action, "skip");

  // 2. Apply confirmed actions: merge into existingRef + create ADR + supersede oldDoc + skip plan
  const closed = applyTaskClose(
    {
      taskId: tDesign.taskId,
      dateStr: "2026-12-20",
      actions: [
        {
          action: "merge",
          targetPath: existingRef.path,
          section: "字段口径",
          sectionMode: "append",
          body: "2026-12-20 拆分：complain_id 存投诉人，replier_id 恢复为回评人。",
          entities: ["complain_id"],
        },
        {
          action: "create",
          title: "中差评跟踪禁用隐式同名覆盖",
          type: "decision",
          scope: "domain:voc-rate",
          repos: ["bytenew-smartscene"],
          summary: "禁止跨表字段复用 columnCode 触发 alignByName 隐式覆盖。",
          tags: ["voc", "decision"],
          body: "## 决定\n新增字段必须唯一 columnCode。\n",
        },
        {
          action: "supersede",
          targetPath: oldDoc.path,
          supersededBy: "domains/voc-rate/decision/中差评跟踪禁用隐式同名覆盖",
        },
        {
          action: "skip",
          sourceDoc: "plan",
        },
      ],
    },
    ctx
  );

  assert.equal(closed.ok, true);
  assert.equal(closed.archivedTo, `workspace/archive/2026-12/${tDesign.taskId}`);
  assert.equal(fs.existsSync(path.join(ctx.globalRoot, `workspace/active/${tDesign.taskId}`)), false);
  assert.equal(fs.existsSync(path.join(ctx.globalRoot, closed.archivedTo)), true);

  // Verify merge updated section AND recorded archive source + ticket
  const mergedText = fs.readFileSync(path.join(ctx.globalRoot, existingRef.path), "utf8");
  assert.ok(mergedText.includes("complain_id 存投诉人"));
  assert.ok(mergedText.includes(closed.archivedTo));
  assert.ok(mergedText.includes("69123"));

  // Verify old doc marked deprecated with superseded_by
  const oldText = fs.readFileSync(path.join(ctx.globalRoot, oldDoc.path), "utf8");
  assert.ok(oldText.includes("status: deprecated"));
  assert.ok(oldText.includes("中差评跟踪禁用隐式同名覆盖"));

  // Verify archived task card has promoted_to links
  const archived = listTasks(ctx.globalRoot, { status: "archived" });
  assert.equal(archived.length, 1);
  assert.equal(archived[0].status, "archived");
  assert.ok(archived[0].promotedTo.includes(existingRef.path));
});

test("applyTaskClose rolls back created files, modified files, and task directory on failure", () => {
  const ctx = setupEnv();

  const existing = saveEntry(
    {
      title: "核心接口契约",
      type: "reference",
      scope: "repo:bytenew-smartscene",
      summary: "初始版本",
      tags: ["api"],
      body: "## 接口\n原始正文。\n",
    },
    ctx
  );
  const originalContent = fs.readFileSync(existing.absPath, "utf8");

  const t = writeTaskDoc(
    {
      taskName: "回滚测试任务",
      docType: "design",
      dateStr: "2026-12-20",
      content: "## 方案\n测试。\n",
    },
    ctx
  );

  const failed = applyTaskClose(
    {
      taskId: t.taskId,
      actions: [
        {
          action: "merge",
          targetPath: existing.path,
          section: "接口",
          sectionMode: "append",
          body: "未提交的变更。",
        },
        {
          action: "create",
          title: "临时新建条目",
          type: "note",
          scope: "repo:bytenew-smartscene",
          tags: ["tmp"],
          body: "## 记录\n应被回滚删除。\n",
        },
      ],
      _testHookBeforeArchive: () => {
        throw new Error("Simulated disk failure");
      },
    },
    ctx
  );

  assert.equal(failed.ok, false);
  assert.equal(failed.rolledBack, true);
  // Existing doc restored verbatim
  assert.equal(fs.readFileSync(existing.absPath, "utf8"), originalContent);
  // Newly created entry deleted
  assert.equal(fs.existsSync(path.join(ctx.globalRoot, "repos/bytenew-smartscene/note/临时新建条目.md")), false);
  // Active task still in workspace/active
  assert.equal(fs.existsSync(path.join(ctx.globalRoot, `workspace/active/${t.taskId}`)), true);
});

test("/wiki-absorb reads legacy source strictly readonly without modifying or moving original files", () => {
  const ctx = setupEnv();
  const legacyDir = path.join(ctx.tmp, "legacy-atlas-task");
  fs.mkdirSync(legacyDir, { recursive: true });
  const legacyDoc = path.join(legacyDir, "抖音评价校验设计.md");
  const legacyRaw = `---
title: 抖音评价校验设计
repo: bytenew-smartscene
ticket: "69192"
---

## 决定
待拉取表迁移至 DRDS 物理删除。
`;
  fs.writeFileSync(legacyDoc, legacyRaw, "utf8");

  const preview = previewTaskClose({ sourcePath: legacyDir }, ctx);
  assert.equal(preview.ok, true);
  assert.equal(preview.mode, "absorb");
  assert.equal(preview.docs.length, 1);

  const absorbed = applyTaskClose(
    {
      sourcePath: legacyDir,
      readonlySource: true,
      actions: [
        {
          action: "create",
          title: "抖音评价待拉取DRDS物理删除决策",
          type: "decision",
          scope: "domain:voc-rate",
          repos: ["bytenew-smartscene", "wjb-base-rate"],
          summary: "待拉取表统一存 DRDS 并物理删除。",
          tags: ["voc", "drds"],
          tickets: ["69192"],
          body: "## 决定\n使用 DRDS t_seller_traderate_pending_pull 物理删除。\n",
        },
      ],
    },
    ctx
  );

  assert.equal(absorbed.ok, true);
  assert.equal(absorbed.mode, "absorb");
  // Original legacy file untouched byte-for-byte!
  assert.equal(fs.existsSync(legacyDoc), true);
  assert.equal(fs.readFileSync(legacyDoc, "utf8"), legacyRaw);
  // New wiki entry records original legacy path in sources
  const newWikiText = fs.readFileSync(path.join(ctx.globalRoot, absorbed.promotedTo[0]), "utf8");
  assert.ok(newWikiText.includes(legacyDir));
});

test("taskId normalization accepts absolute/relative/nested workspace paths and rejects traversal", () => {
  const ctx = setupEnv();
  const created = writeTaskDoc(
    {
      taskName: "pi-wiki能力优化",
      docType: "plan",
      dateStr: "2026-12-21",
      content: "## Step 1\n优化路径解析。\n",
    },
    ctx
  );
  assert.equal(created.ok, true);
  const absTaskDir = path.join(ctx.globalRoot, "workspace", "active", created.taskId);
  const absPlanFile = path.join(ctx.globalRoot, created.docPath);

  // Absolute dir, trailing slash, nested file, and wiki-relative path all normalize to canonical taskId
  assert.equal(normalizeTaskId(ctx.globalRoot, absTaskDir), created.taskId);
  assert.equal(normalizeTaskId(ctx.globalRoot, `${absTaskDir}/`), created.taskId);
  assert.equal(normalizeTaskId(ctx.globalRoot, absPlanFile), created.taskId);
  assert.equal(normalizeTaskId(ctx.globalRoot, `workspace/active/${created.taskId}`), created.taskId);
  assert.equal(normalizeTaskId(ctx.globalRoot, `./workspace/active/${created.taskId}/`), created.taskId);

  // Traversal or outside paths are rejected
  assert.equal(normalizeTaskId(ctx.globalRoot, "../repos/pi-wiki"), null);
  assert.equal(normalizeTaskId(ctx.globalRoot, "/etc/passwd"), null);
  assert.equal(normalizeTaskId(ctx.globalRoot, path.join(ctx.tmp, "unrelated")), null);
  assert.equal(findTaskDir(ctx.globalRoot, "../repos/pi-wiki"), null);

  // previewTaskClose + applyTaskClose succeed when passed full absolute path as taskId
  const preview = previewTaskClose({ taskId: absTaskDir }, ctx);
  assert.equal(preview.ok, true);
  assert.equal(preview.mode, "task");
  assert.equal(preview.taskId, created.taskId);
  assert.equal(preview.recommendedActions[0].action, "skip");

  const closed = applyTaskClose(
    {
      taskId: absTaskDir,
      dateStr: "2026-12-21",
      actions: [{ action: "skip", sourceDoc: created.docPath }],
    },
    ctx
  );
  assert.equal(closed.ok, true);
  assert.equal(closed.mode, "close");
  assert.equal(closed.taskId, created.taskId);
  assert.equal(closed.archivedTo, `workspace/archive/2026-12/${created.taskId}`);
  assert.equal(fs.existsSync(absTaskDir), false);
  assert.equal(fs.existsSync(path.join(ctx.globalRoot, closed.archivedTo)), true);
});

test("passing an active task path as sourcePath resolves to task close and refuses readonlySource=true", () => {
  const ctx = setupEnv();
  const created = writeTaskDoc(
    {
      taskName: "结项路径容错",
      docType: "plan",
      dateStr: "2026-12-21",
      content: "## Step 1\n测试 sourcePath 误传。\n",
    },
    ctx
  );
  assert.equal(created.ok, true);
  const absTaskDir = path.join(ctx.globalRoot, "workspace", "active", created.taskId);

  // 1. previewTaskClose with active task dir in sourcePath auto-switches to mode='task'
  const preview = previewTaskClose({ sourcePath: absTaskDir }, ctx);
  assert.equal(preview.ok, true);
  assert.equal(preview.mode, "task");
  assert.equal(preview.taskId, created.taskId);
  assert.equal(preview.resolvedFromSourcePath, true);

  // 2. applyTaskClose refuses explicit readonlySource: true on active task so it is never left stranded
  const refused = applyTaskClose(
    {
      sourcePath: absTaskDir,
      readonlySource: true,
      actions: [{ action: "skip" }],
    },
    ctx
  );
  assert.equal(refused.ok, false);
  assert.match(refused.error, /workspace\/active/);
  assert.equal(fs.existsSync(absTaskDir), true);

  // 3. Through runtime, passing active task path as sourcePath (without readonlySource=true) closes & unbinds session task
  const rt = createWikiRuntime({}, { globalRoot: ctx.globalRoot });
  const runtimeCtx = { cwd: ctx.repoRoot, ui: { setStatus() {}, notify() {} } };
  rt.bindTask(created.taskId, "planned", runtimeCtx);
  assert.equal(rt.state.activeTaskId, created.taskId);

  const rtPreview = rt.handlers.tools.wiki_task_close_preview({ sourcePath: absTaskDir }, runtimeCtx);
  assert.equal(rtPreview.details.ok, true);
  assert.equal(rtPreview.details.mode, "task");
  assert.match(rtPreview.content[0].text, /Resolved active task/);

  const rtApply = rt.handlers.tools.wiki_task_close_apply(
    {
      sourcePath: absTaskDir,
      actions: [{ action: "skip" }],
    },
    runtimeCtx
  );
  assert.equal(rtApply.details.ok, true);
  assert.equal(rtApply.details.mode, "close");
  assert.equal(rtApply.details.taskId, created.taskId);
  assert.equal(rtApply.details.archivedTo, `workspace/archive/2026-12/${created.taskId}`);
  assert.equal(fs.existsSync(absTaskDir), false);
  assert.equal(rt.state.activeTaskId, null);
});
