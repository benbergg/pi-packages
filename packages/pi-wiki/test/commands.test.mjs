import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createWikiRuntime } from "../src/runtime.mjs";
import { saveEntry } from "../src/save.mjs";
import { getWikiCommandCompletions, parseWikiCommand, resolveSmartScope } from "../src/commands.mjs";

function makeCmdEnv(repoName = "order-core") {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wiki-cmd-"));
  const globalRoot = path.join(tmp, "vault");
  const repoRoot = path.join(tmp, repoName);
  fs.mkdirSync(globalRoot, { recursive: true });
  fs.mkdirSync(path.join(repoRoot, ".git"), { recursive: true });

  const sentMessages = [];
  const notifications = [];
  let idle = true;
  const mockPi = {
    appendEntry() {},
    sendUserMessage(content, opts) {
      sentMessages.push({ content, opts });
    },
  };
  const ctx = {
    cwd: repoRoot,
    isIdle: () => idle,
    setIdle(val) {
      idle = val;
    },
    ui: {
      notify(msg) {
        notifications.push(msg);
      },
      setStatus() {},
    },
    sessionManager: { getBranch: () => [] },
  };
  const runtime = createWikiRuntime(mockPi, { globalRoot });
  return { tmp, globalRoot, repoRoot, repoName, ctx, sentMessages, notifications, ...runtime };
}

test("Unified /wiki command parser handles order-independent flags, quotes, and backward-compatible aliases", () => {
  const p1 = parseWikiCommand("onboard --force /tmp/repo \"只刷新打标模块\"");
  assert.equal(p1.sub, "onboard");
  assert.equal(p1.flags.has("--force"), true);
  assert.deepEqual(p1.positionals, ["/tmp/repo", "只刷新打标模块"]);

  const p2 = parseWikiCommand("absorb /old/Atlas/doc.md");
  assert.equal(p2.sub, "ingest");
  assert.equal(p2.rest, "/old/Atlas/doc.md");

  const p3 = parseWikiCommand("init-schema --force");
  assert.equal(p3.sub, "init");
  assert.equal(p3.positionals[0], "schema");
  assert.equal(p3.flags.has("--force"), true);

  const p4 = parseWikiCommand("init-local");
  assert.equal(p4.sub, "init");
  assert.equal(p4.positionals[0], "local");

  const p5 = parseWikiCommand("overview my-repo");
  assert.equal(p5.sub, "show");
  assert.equal(p5.rest, "my-repo");
});

test("Unified /wiki command autocomplete covers all 20 subcommands and second-level flags", () => {
  const all = getWikiCommandCompletions("");
  assert.equal(all.length, 20);
  assert.ok(all.some((i) => i.value === "ask" && i.description.startsWith("[AI]")));
  assert.ok(all.some((i) => i.value === "check" && i.description.startsWith("[本地]")));
  assert.ok(all.some((i) => i.value === "cancel" && i.description.startsWith("[本地]")));
  assert.ok(all.some((i) => i.value === "guard" && i.description.startsWith("[本地]")));
  assert.ok(all.some((i) => i.value === "trash" && i.description.startsWith("[本地]")));
  assert.ok(all.some((i) => i.value === "stats" && i.description.startsWith("[本地]")));

  const filtered = getWikiCommandCompletions("in");
  assert.deepEqual(
    filtered.map((i) => i.value),
    ["ingest", "init"]
  );

  const initArgs = getWikiCommandCompletions("init ");
  assert.ok(initArgs.some((i) => i.value === "init schema"));
  assert.ok(initArgs.some((i) => i.value === "init local"));

  const taskArgs = getWikiCommandCompletions("tasks a");
  assert.deepEqual(
    taskArgs.map((i) => i.label),
    ["active", "archived", "all"]
  );
});

test("Wiki 工作流区分候选、明确确认与取消，保留文字和规划入口", async () => {
  const { ctx, handlers, sentMessages } = makeCmdEnv("ask-flow");
  for (const command of ["ingest", "save", "clean", "finish"]) {
    await handlers.handleCommand(command, ctx);
    const text = sentMessages.at(-1).content;
    assert.match(text, /ask_user_question.*allowOther: false.*文字明确询问.*取消则停止.*pi-plan/);
    assert.match(text, /选择不代表批准写入.*调整后重新展示并确认.*取消不写入/);
    assert.doesNotMatch(text, /\{\{INTERACTION\}\}/);
    if (command === "ingest") assert.match(text, /供单选.*完整路径/);
    if (command === "clean" || command === "save") assert.match(text, /multiSelect: true/);
    if (command === "clean") assert.match(text, /mode: "scan"[\s\S]*确认最终清单后[\s\S]*mode: "apply"/);
    if (command === "finish") assert.match(text, /wiki_task_close_preview[\s\S]*expectedMtimeMs[\s\S]*确认最终清单后[\s\S]*wiki_task_close_apply/);
  }
});

test("Unified /wiki AI subcommands dispatch expanded workflow prompts via pi.sendUserMessage (and queue followUp when streaming)", async () => {
  const { globalRoot, repoRoot, repoName, ctx, handlers, sentMessages } = makeCmdEnv("billing-core");

  saveEntry(
    {
      title: "跨仓计费链路",
      type: "design",
      scope: "domain:billing-flow",
      repos: [repoName, "order-core"],
      summary: "计费链路",
      tags: ["billing"],
      body: "## 链路\nx\n",
    },
    { cwd: repoRoot, config: { globalRoot } }
  );

  // 1. /wiki ask dispatches prompt immediately when idle
  await handlers.handleCommand("ask 计费扣减如何保证幂等", ctx);
  assert.equal(sentMessages.length, 1);
  assert.ok(sentMessages[0].content.includes("计费扣减如何保证幂等"));
  assert.equal(sentMessages[0].opts, undefined);

  // 2. /wiki clean accepts bare domain name (`billing-flow`) and resolves to `domain:billing-flow`
  await handlers.handleCommand("clean billing-flow", ctx);
  assert.equal(sentMessages.length, 2);
  assert.ok(sentMessages[1].content.includes("domain:billing-flow"));

  // 3. /wiki ingest handles both raw/ and external paths (and silent alias `absorb`)
  await handlers.handleCommand("ingest raw/prd.md", ctx);
  assert.equal(sentMessages.length, 3);
  assert.ok(sentMessages[2].content.includes('"raw/prd.md"'));

  await handlers.handleCommand("absorb /legacy/Atlas/design.md", ctx);
  assert.equal(sentMessages.length, 4);
  assert.ok(sentMessages[3].content.includes('"/legacy/Atlas/design.md"'));

  // 4. /wiki finish, /wiki save, /wiki onboard --force
  await handlers.handleCommand("finish", ctx);
  assert.equal(sentMessages.length, 5);
  assert.ok(sentMessages[4].content.includes("wiki_task_close_preview({})"));

  await handlers.handleCommand("onboard --force . 只刷新计费模块", ctx);
  assert.equal(sentMessages.length, 6);
  assert.ok(sentMessages[5].content.includes("forceFull: true"));
  assert.ok(sentMessages[5].content.includes("只刷新计费模块"));

  // 5. While streaming (isIdle() === false), dispatches with deliverAs: "followUp"
  ctx.setIdle(false);
  await handlers.handleCommand("save 计费幂等约定", ctx);
  assert.equal(sentMessages.length, 7);
  assert.deepEqual(sentMessages[6].opts, { deliverAs: "followUp" });
});

test("Unified /wiki local subcommands: check combines lint+insights, show/open default to current repo, init handles schema & local, help prints card", async () => {
  const { globalRoot, repoRoot, repoName, ctx, handlers } = makeCmdEnv("pay-gateway");

  // init schema (default)
  const initRes = await handlers.handleCommand("init", ctx);
  assert.ok(initRes.includes("Initialized vault schema"));
  assert.equal(fs.existsSync(path.join(globalRoot, "_schema.md")), true);

  saveEntry(
    {
      title: "pay-gateway",
      type: "overview",
      scope: `repo:${repoName}`,
      role: "primary",
      summary: "支付网关服务",
      tags: ["pay"],
      body: "## 职责与边界\n支付接入。\n",
    },
    { cwd: repoRoot, config: { globalRoot } }
  );

  // show (no arg -> current repo _overview.md)
  const showRes = await handlers.handleCommand("show", ctx);
  assert.ok(showRes.includes("支付接入"));

  // open (no arg -> current repo _overview.md obsidian link)
  const openRes = await handlers.handleCommand("open", ctx);
  assert.ok(openRes.includes("obsidian://open?path="));
  assert.ok(openRes.includes("pay-gateway"));

  // check combines static lint + semantic graph insights
  const checkRes = await handlers.handleCommand("check", ctx);
  assert.ok(checkRes.includes("Lint:"));
  assert.ok(checkRes.includes("Karpathy 语义图谱体检"));

  // help prints grouped AI + local card
  const helpRes = await handlers.handleCommand("help", ctx);
  assert.ok(helpRes.includes("【AI 工作流"));
  assert.ok(helpRes.includes("【本地速查与运维"));

  // smart scope resolution helper
  assert.equal(resolveSmartScope(".", [], { currentRepo: repoName }), `repo:${repoName}`);
  assert.equal(resolveSmartScope("all", [], { currentRepo: repoName }), null);
  assert.equal(
    resolveSmartScope("voc-rate", [], { currentRepo: repoName, config: { knownDomains: { "voc-rate": "desc" } } }),
    "domain:voc-rate"
  );
});
