import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.mjs";
import { applyTaskClose } from "../src/close.mjs";
import { lintLibraries } from "../src/lint.mjs";
import { createWikiRuntime } from "../src/runtime.mjs";
import { saveEntry } from "../src/save.mjs";
import { writeTaskDoc } from "../src/task.mjs";

function makeEnv(repoName = "repo-p3") {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wiki-p3-"));
  const globalRoot = path.join(tmp, "wiki");
  const repoRoot = path.join(tmp, repoName);
  fs.mkdirSync(globalRoot, { recursive: true });
  fs.mkdirSync(path.join(repoRoot, ".git"), { recursive: true });
  const { config } = loadConfig({ cwd: repoRoot, overrides: { globalRoot } });
  return { tmp, globalRoot, repoRoot, cwd: repoRoot, config };
}

test("CAP-14: similar_found normalizes doc suffixes & emits Error prefix, wiki_list shows status, task_write appends safely & exposes title/forceNew", () => {
  const env = makeEnv("pay-p3");
  const { handlers } = createWikiRuntime(null, { globalRoot: env.globalRoot });
  const ctx = { cwd: env.repoRoot };

  // 1. Save 支付回调幂等方案 -> saving 支付回调幂等机制 must be blocked by suffix normalization AND emit Error: prefix
  const s1 = handlers.tools.wiki_save(
    {
      title: "支付回调幂等方案",
      type: "design",
      scope: "repo:pay-p3",
      summary: "支付回调防重设计",
      tags: ["payment"],
      body: "## 方案\n唯一流水号。\n",
    },
    ctx
  );
  assert.equal(s1.details.ok, true);

  const s2 = handlers.tools.wiki_save(
    {
      title: "支付回调幂等机制",
      type: "design",
      scope: "repo:pay-p3",
      summary: "重复写入测试",
      tags: ["payment"],
      body: "## 方案\n重复。\n",
    },
    ctx
  );
  assert.equal(s2.details.ok, false);
  assert.equal(s2.details.status, "similar_found");
  assert.ok(s2.content[0].text.startsWith("Error:"), "similar_found must include Error: prefix");

  // 2. wiki_list displays [deprecated] and [draft] status badges in text output
  handlers.tools.wiki_save(
    {
      title: "旧版对账草稿",
      type: "note",
      scope: "repo:pay-p3",
      summary: "草稿",
      tags: ["draft-tag"],
      status: "draft",
      ignoreSimilar: true,
      body: "## 草稿\n内容\n",
    },
    ctx
  );
  handlers.tools.wiki_save(
    {
      title: "已废弃方案",
      type: "design",
      scope: "repo:pay-p3",
      summary: "废弃",
      tags: ["old-tag"],
      status: "deprecated",
      ignoreSimilar: true,
      body: "## 旧\n内容\n",
    },
    ctx
  );
  const listOut = handlers.tools.wiki_list({ repo: "pay-p3" }, ctx);
  assert.ok(listOut.content[0].text.includes("[draft]"));
  assert.ok(listOut.content[0].text.includes("[deprecated]"));

  // 3. wiki_task_write supports custom title, defaults to safe append (preserving FIRST draft), supports overwrite: true, and warns when switching tasks
  const t1 = handlers.tools.wiki_task_write(
    {
      taskName: "回调改造",
      title: "支付回调防重架构设计",
      docType: "design",
      content: "## 第一版\nFIRST_DRAFT_CONTENT\n",
    },
    ctx
  );
  assert.equal(t1.details.ok, true);
  assert.equal(t1.details.docTitle, "支付回调防重架构设计");
  assert.ok(t1.details.docPath.includes("支付回调防重架构设计.md"));

  // Repeat write without section must APPEND rather than overwrite FIRST_DRAFT_CONTENT
  const t1Append = handlers.tools.wiki_task_write(
    {
      taskId: t1.details.taskId,
      docType: "design",
      content: "## 第二版补充\nSECOND_DRAFT_CONTENT\n",
    },
    ctx
  );
  assert.equal(t1Append.details.ok, true);
  assert.equal(t1Append.details.writeMode, "append");
  const docAfterAppend = fs.readFileSync(path.join(env.globalRoot, t1.details.docPath), "utf8");
  assert.ok(docAfterAppend.includes("FIRST_DRAFT_CONTENT"), "First draft must NOT be silently overwritten");
  assert.ok(docAfterAppend.includes("SECOND_DRAFT_CONTENT"));

  // Explicit overwrite: true replaces content
  const t1Overwrite = handlers.tools.wiki_task_write(
    {
      taskId: t1.details.taskId,
      docType: "design",
      overwrite: true,
      content: "## 最终版\nOVERWRITTEN_CONTENT\n",
    },
    ctx
  );
  assert.equal(t1Overwrite.details.writeMode, "overwrite");
  const docAfterOverwrite = fs.readFileSync(path.join(env.globalRoot, t1.details.docPath), "utf8");
  assert.equal(docAfterOverwrite.includes("FIRST_DRAFT_CONTENT"), false);
  assert.ok(docAfterOverwrite.includes("OVERWRITTEN_CONTENT"));

  // Creating a new task while previous task is still active warns about previousActiveTaskId
  const t2 = handlers.tools.wiki_task_write(
    {
      taskName: "全新并发任务",
      forceNew: true,
      docType: "design",
      content: "## 方案\n新任务\n",
    },
    ctx
  );
  assert.equal(t2.details.ok, true);
  assert.equal(t2.details.previousActiveTaskId, t1.details.taskId);
  assert.ok(t2.content[0].text.includes("remains active"));
});

test("CAP-16: mdGuard blocks bash/multi_edit/patch repo markdown writes and onAgentSettled deduplicates identical reminders", () => {
  const env = makeEnv("guard-p3");
  const notifications = [];
  const ctx = {
    cwd: env.repoRoot,
    ui: {
      notify(msg) {
        notifications.push(msg);
      },
      setStatus() {},
    },
  };
  const { handlers } = createWikiRuntime(null, {
    globalRoot: env.globalRoot,
    remindMinTotalToolCalls: 4,
    remindMinDevToolCalls: 2,
    remindMaxPerSession: 2,
    remindMinGap: 1,
  });

  // 1. bash heredoc / redirection / tee writing repo .md -> BLOCKED
  const bashHeredoc = handlers.onToolCall(
    { toolName: "bash", input: { command: "cat <<'EOF' > docs/plans/new-plan.md\n# Plan\nEOF" } },
    ctx
  );
  assert.equal(bashHeredoc?.block, true);

  const bashTee = handlers.onToolCall(
    { toolName: "bash", input: { command: "echo '# Notes' | tee notes-temp.md" } },
    ctx
  );
  assert.equal(bashTee?.block, true);

  // Reading a markdown file in bash (no redirection) -> ALLOWED
  const bashRead = handlers.onToolCall(
    { toolName: "bash", input: { command: "cat README.md" } },
    ctx
  );
  assert.equal(bashRead, undefined);

  // 2. multi_edit creating a new .md in repo -> BLOCKED
  const multiEdit = handlers.onToolCall(
    { toolName: "multi_edit", input: { edits: [{ path: "DESIGN_TEMP.md", old: "", new: "# hi" }] } },
    ctx
  );
  assert.equal(multiEdit?.block, true);

  // 3. patch adding a new .md in repo -> BLOCKED
  const patchAdd = handlers.onToolCall(
    {
      toolName: "patch",
      input: {
        patch: "*** Begin Patch\n*** Add File: docs/specs/temp-spec.md\n+# Spec\n*** End Patch",
      },
    },
    ctx
  );
  assert.equal(patchAdd?.block, true);

  // 4. Reminder deduplication: identical generic reminder fires at most once even across multiple settled turns
  notifications.length = 0;
  for (let i = 0; i < 6; i++) {
    handlers.onToolCall({ toolName: "edit", input: { path: `src/file${i}.ts` } }, ctx);
  }
  handlers.onAgentSettled({ aborted: false }, ctx);
  assert.equal(notifications.length, 1);

  for (let i = 0; i < 6; i++) {
    handlers.onToolCall({ toolName: "edit", input: { path: `src/more${i}.ts` } }, ctx);
  }
  handlers.onAgentSettled({ aborted: false }, ctx);
  assert.equal(notifications.length, 1, "Identical generic reminder must not repeat in same session");
});

test("CAP-18: lint L027 warns on links to deprecated entries with superseded_by, and close supersede refuses empty superseded_by", () => {
  const env = makeEnv("dep-loop");

  const replacement = saveEntry(
    {
      title: "新版分布式限流方案",
      type: "design",
      scope: "repo:dep-loop",
      summary: "新限流方案",
      tags: ["ratelimit"],
      body: "## 方案\n采用滑动窗口。\n",
    },
    env
  );
  assert.equal(replacement.ok, true);

  const oldEntry = saveEntry(
    {
      title: "旧版单机限流方案",
      type: "design",
      scope: "repo:dep-loop",
      summary: "旧限流方案",
      tags: ["ratelimit-old"],
      status: "deprecated",
      ignoreSimilar: true,
      extraFrontmatter: { superseded_by: replacement.path.replace(/\.md$/, "") },
      body: "## 旧方案\n单机计数。\n",
    },
    env
  );
  assert.equal(oldEntry.ok, true);

  // Active entry linking to deprecated entry -> must trigger L027 warning with superseded_by hint
  saveEntry(
    {
      title: "网关接入文档",
      type: "howto",
      scope: "repo:dep-loop",
      summary: "接入说明",
      tags: ["gateway"],
      ignoreSimilar: true,
      body: "## 限流配置\n参考 [[旧版单机限流方案]]。\n",
    },
    env
  );

  const lintRes = lintLibraries(env);
  const l027 = lintRes.issues.find((i) => i.rule === "L027");
  assert.ok(l027, "Expected L027 warning for active entry referencing deprecated entry");
  assert.equal(l027.severity, "warning");
  assert.ok(l027.message.includes("superseded by"));

  // Close apply supersede WITHOUT supersededBy and WITHOUT preceding create/merge must fail & rollback (preventing L018)
  const task = writeTaskDoc(
    { taskName: "废弃校验任务", docType: "design", content: "## 方案\n测试\n" },
    env
  );
  const targetActive = saveEntry(
    {
      title: "待废弃设计",
      type: "design",
      scope: "repo:dep-loop",
      summary: "测试",
      tags: ["test-sup"],
      ignoreSimilar: true,
      body: "## 内容\nx\n",
    },
    env
  );
  const badClose = applyTaskClose(
    {
      taskId: task.taskId,
      actions: [{ action: "supersede", targetPath: targetActive.path }],
    },
    env
  );
  assert.equal(badClose.ok, false);
  assert.equal(badClose.rolledBack, true);
  assert.match(badClose.error, /superseded_by|supersededBy/i);
});
