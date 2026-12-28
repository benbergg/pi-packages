import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createWikiRuntime } from "../src/runtime.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXT_ENTRY = path.resolve(__dirname, "../extensions/wiki/index.ts");

test("extensions/wiki/index.ts passes Node TypeScript syntax check", () => {
  execFileSync(process.execPath, ["--check", EXT_ENTRY], { encoding: "utf8" });
});

test("createWikiRuntime wires all 11 tools, session task persistence, before_agent_start injection, tool_call guard, and agent_settled debounce", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wiki-rt-"));
  const globalRoot = path.join(tmp, "wiki");
  const repoRoot = path.join(tmp, "bytenew-smartscene");
  fs.mkdirSync(globalRoot, { recursive: true });
  fs.mkdirSync(path.join(repoRoot, ".git"), { recursive: true });

  const appendedEntries = [];
  const notifications = [];
  const statusUpdates = [];
  const mockPi = {
    appendEntry(customType, data) {
      appendedEntries.push({ type: "custom", customType, data });
    },
  };
  const mockCtx = {
    cwd: repoRoot,
    ui: {
      notify(msg) {
        notifications.push(msg);
      },
      setStatus(key, text) {
        statusUpdates.push({ key, text });
      },
    },
    sessionManager: {
      getBranch() {
        return appendedEntries;
      },
    },
  };

  const { state, handlers } = createWikiRuntime(mockPi, {
    globalRoot,
    remindMinTotalToolCalls: 4,
    remindMinDevToolCalls: 2,
    remindMaxPerSession: 1,
    remindMinGap: 2,
  });

  // 1. All 14 tools present (including wiki_gc, wiki_scan, and wiki_raw_save)
  assert.equal(Object.keys(handlers.tools).length, 14);
  const scanRes = handlers.tools.wiki_scan({ path: repoRoot }, mockCtx);
  assert.equal(scanRes.details.ok, true);
  assert.ok(scanRes.content[0].text.includes("Repo Static Scan: bytenew-smartscene"));

  // 2. Save dependency card & primary overview via tools
  const dep = handlers.tools.wiki_save(
    {
      title: "bytenew-biztable 项目概览",
      type: "overview",
      scope: "repo:bytenew-biztable",
      role: "dependency",
      summary: "多维表引擎与ONS后置事件。",
      tags: ["biztable"],
      capabilities: ["动态表元数据", "ONS后置事件"],
      body: "## 一句话定位\n多维表。\n",
    },
    mockCtx
  );
  assert.equal(dep.details.ok, true);

  const primary = handlers.tools.wiki_save(
    {
      title: "bytenew-smartscene 项目概览",
      type: "overview",
      scope: "repo:bytenew-smartscene",
      role: "primary",
      summary: "智能场景核心服务。",
      tags: ["smartscene"],
      dependsOn: ["bytenew-biztable"],
      body: "## 定位\nVOC 业务。\n",
    },
    mockCtx
  );
  assert.equal(primary.details.ok, true);

  // 3. wiki_task_write auto-binds activeTaskId & persists via pi.appendEntry
  const tw = handlers.tools.wiki_task_write(
    {
      taskName: "扩展测试任务",
      docType: "design",
      domain: "voc-rate",
      content: "## 方案\n测试设计。\n",
    },
    mockCtx
  );
  assert.equal(tw.details.ok, true);
  assert.equal(state.activeTaskId, tw.details.taskId);
  assert.equal(appendedEntries.length, 1);

  // 4. Simulate session resume -> restores bound activeTaskId
  handlers.onSessionStart({ reason: "resume" }, mockCtx);
  assert.equal(state.activeTaskId, tw.details.taskId);

  // 5. before_agent_start injects section["pi-wiki"] with dependency radar + bound active task
  const startEvent = { systemPromptOptions: { sections: {} } };
  handlers.onBeforeAgentStart(startEvent, mockCtx);
  const injected = startEvent.systemPromptOptions.sections["pi-wiki"];
  assert.ok(injected);
  assert.ok(injected.includes("Upstream/Dependency repos: bytenew-biztable"));
  assert.ok(injected.includes(tw.details.taskId));
  assert.ok(injected.includes("[bound]"));

  // 6. tool_call hard guard blocks writing to repo docs/plans/*.md
  const guardRes = handlers.onToolCall({ toolName: "write", input: { path: "docs/plans/temp.md" } }, mockCtx);
  assert.equal(guardRes?.block, true);
  assert.ok(guardRes?.reason.includes("wiki_task_write"));
  assert.ok(notifications.some((n) => n.includes("wiki_task_write")));
  assert.ok(statusUpdates.some((s) => s.key === "pi-wiki" && String(s.text).includes(tw.details.taskId)));

  // 7. agent_settled reminder fires once debounce met (when wikiWritten=false)
  notifications.length = 0;
  handlers.onToolCall({ toolName: "edit", input: { path: "src/a.ts" } }, mockCtx);
  handlers.onToolCall({ toolName: "bash", input: { command: "mvn test" } }, mockCtx);
  handlers.onToolCall({ toolName: "read", input: { path: "src/b.ts" } }, mockCtx);
  handlers.onAgentSettled({ aborted: false }, mockCtx);
  assert.equal(notifications.length, 1);
  assert.ok(notifications[0].includes("/wiki finish"));

  // Second settle suppressed by remindMaxPerSession=1
  handlers.onAgentSettled({ aborted: false }, mockCtx);
  assert.equal(notifications.length, 1);

  // 8. /wiki command dispatcher works
  const statusOut = await handlers.handleCommand("status", mockCtx);
  assert.ok(statusOut.includes("bytenew-smartscene"));

  // 9. Close bound task via tool clears activeTaskId and status bar
  const closed = handlers.tools.wiki_task_close_apply({ cancel: true }, mockCtx);
  assert.equal(closed.details.ok, true);
  assert.equal(state.activeTaskId, null);
  assert.equal(statusUpdates[statusUpdates.length - 1].text, undefined);
});
