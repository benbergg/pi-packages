import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createWikiRuntime } from "../src/runtime.mjs";
import {
  USAGE_LOG_FILENAME,
  USAGE_PREV_FILENAME,
  appendUsageEvent,
  readUsageEvents,
  summarizeUsageStats,
} from "../src/usage.mjs";

function makeUsageEnv(repoName = "trade-core", extraConfig = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wiki-usage-"));
  const globalRoot = path.join(tmp, "vault");
  const repoRoot = path.join(tmp, repoName);
  fs.mkdirSync(globalRoot, { recursive: true });
  fs.mkdirSync(path.join(repoRoot, ".git"), { recursive: true });
  const notifications = [];
  const sent = [];
  const mockPi = {
    appendEntry() {},
    sendUserMessage(content, opts) {
      sent.push({ content, opts });
    },
  };
  const ctx = {
    cwd: repoRoot,
    isIdle: () => true,
    ui: {
      notify(msg) {
        notifications.push(msg);
      },
      setStatus() {},
    },
    sessionManager: { getBranch: () => [] },
  };
  const runtime = createWikiRuntime(mockPi, { globalRoot, ...extraConfig });
  return { tmp, globalRoot, repoRoot, repoName, ctx, notifications, sent, ...runtime };
}

test("Usage log captures tool calls, zero-hit searches, read coverage, guard blocks, reminders, and renders /wiki stats", async () => {
  const { globalRoot, repoName, ctx, handlers } = makeUsageEnv("trade-core", {
    remindMinTotalToolCalls: 4,
    remindMinDevToolCalls: 4,
    remindMinResearchToolCalls: 3,
    remindMaxPerSession: 2,
    remindMinGap: 1,
  });

  // 1. Save two entries (one will be read, one stays cold) + trigger similar_found
  const s1 = handlers.tools.wiki_save(
    {
      title: "订单幂等扣减设计",
      type: "design",
      scope: `repo:${repoName}`,
      summary: "订单扣减按 requestId 幂等。",
      tags: ["order", "idempotency"],
      entities: ["OrderQuotaService"],
      body: "## 敏感正文标记\nSECRET_BODY_DO_NOT_LOG_12345\n",
    },
    ctx
  );
  assert.equal(s1.details.ok, true);

  const s2 = handlers.tools.wiki_save(
    {
      title: "冷门未读指南",
      type: "howto",
      scope: `repo:${repoName}`,
      summary: "运维操作。",
      tags: ["ops"],
      body: "## 步骤\n无。\n",
    },
    ctx
  );
  assert.equal(s2.details.ok, true);

  // Trigger similar_found anti-fragmentation block
  const sDup = handlers.tools.wiki_save(
    {
      title: "订单幂等扣减设计补充",
      type: "design",
      scope: `repo:${repoName}`,
      summary: "重复。",
      tags: ["order", "idempotency"],
      entities: ["OrderQuotaService"],
      body: "## 补充\n重复内容。\n",
    },
    ctx
  );
  assert.equal(sDup.details.ok, false);
  assert.equal(sDup.details.status, "similar_found");

  // 2. Search: 1 hit + 2 zero-hits
  const hitSearch = handlers.tools.wiki_search({ query: "订单幂等" }, ctx);
  assert.ok(hitSearch.details.results.length >= 1);
  const miss1 = handlers.tools.wiki_search({ query: "不存在的神秘协议" }, ctx);
  assert.equal(miss1.details.results.length, 0);
  const miss2 = handlers.tools.wiki_search({ query: "不存在的神秘协议" }, ctx);
  assert.equal(miss2.details.results.length, 0);

  // 3. Read 1 of the 2 entries via wiki_get
  const g1 = handlers.tools.wiki_get({ path: s1.details.path }, ctx);
  assert.equal(g1.details.found, true);

  // 4. Context injection
  handlers.onBeforeAgentStart({ systemPromptOptions: { sections: {} } }, ctx);

  // 5. Guard block (repo .md + immutable raw/)
  const gBlock1 = handlers.onToolCall({ toolName: "write", input: { path: "DESIGN.md" } }, ctx);
  assert.equal(gBlock1?.block, true);
  fs.mkdirSync(path.join(globalRoot, "raw"), { recursive: true });
  const rawFile = path.join(globalRoot, "raw", "spec.md");
  fs.writeFileSync(rawFile, "# Spec\n", "utf8");
  const gBlock2 = handlers.onToolCall({ toolName: "edit", input: { path: rawFile } }, ctx);
  assert.equal(gBlock2?.block, true);

  // 6. Task create + close
  const tw = handlers.tools.wiki_task_write(
    { taskName: "统计闭环测试", docType: "design", content: "## 方案\nok\n" },
    ctx
  );
  assert.equal(tw.details.ok, true);
  const closed = handlers.tools.wiki_task_close_apply({ taskId: tw.details.taskId, cancel: true }, ctx);
  assert.equal(closed.details.ok, true);

  // 7. Command usage + /wiki stats report
  await handlers.handleCommand("ask 订单幂等怎么做的", ctx);
  const statsOut = await handlers.handleCommand("stats 30d", ctx);

  // Privacy check: raw usage.jsonl must NEVER contain document body text
  const rawLog = fs.readFileSync(path.join(globalRoot, ".wiki", USAGE_LOG_FILENAME), "utf8");
  assert.equal(rawLog.includes("SECRET_BODY_DO_NOT_LOG_12345"), false);

  // Verify report content
  assert.ok(statsOut.includes("pi-wiki 使用效果统计（窗口：30d）"));
  assert.ok(statsOut.includes("不存在的神秘协议"));
  assert.ok(statsOut.includes("相似查重防碎片拦截 1 次"));
  assert.ok(statsOut.includes("业务仓野 .md=1，不可变 raw/=1"));
  assert.ok(statsOut.includes("已读 1/2，未读冷条目 1"));
  assert.ok(statsOut.includes("ask (×1)"));
});

test("Usage log supports rotation, time-window filtering, and usageLogEnabled=false opt-out", async () => {
  const { globalRoot, ctx, handlers } = makeUsageEnv("quiet-repo", { usageLogEnabled: false });

  handlers.tools.wiki_search({ query: "test" }, ctx);
  await handlers.handleCommand("status", ctx);
  const logPath = path.join(globalRoot, ".wiki", USAGE_LOG_FILENAME);
  assert.equal(fs.existsSync(logPath), false, "No usage.jsonl should be created when usageLogEnabled=false");

  // Direct unit check of rotation & window filtering
  const cacheDir = path.join(globalRoot, ".wiki");
  const nowMs = Date.parse("2026-12-21T12:00:00Z");
  const oldTs = "2026-10-01T00:00:00Z";
  const recentTs = "2026-12-20T00:00:00Z";

  // maxBytes: 200 lets 2 events (~240B) fill usage.jsonl and rotate once before event 3
  appendUsageEvent(cacheDir, { ts: oldTs, event: "tool", tool: "wiki_search", ok: true, meta: { resultCount: 0, query: "old-miss" } }, { maxBytes: 200 });
  appendUsageEvent(cacheDir, { ts: recentTs, event: "tool", tool: "wiki_search", ok: true, meta: { resultCount: 2, query: "recent-hit" } }, { maxBytes: 200 });
  appendUsageEvent(cacheDir, { ts: recentTs, event: "tool", tool: "wiki_scan", ok: true, meta: { updateStatus: "noop" } }, { maxBytes: 200 });

  assert.equal(fs.existsSync(path.join(cacheDir, USAGE_PREV_FILENAME)), true);

  const w7 = readUsageEvents(cacheDir, { window: "7d", nowMs });
  assert.equal(w7.events.length, 2);
  const wAll = readUsageEvents(cacheDir, { window: "all", nowMs });
  assert.equal(wAll.events.length, 3);

  const stats7 = summarizeUsageStats(w7.events, { window: "7d" });
  assert.equal(stats7.search.hitRatePct, 100);
  assert.equal(stats7.workflows.scanNoopRatePct, 100);
});
