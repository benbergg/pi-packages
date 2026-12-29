import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import {
  createAgentSession,
  DefaultResourceLoader,
  SessionManager,
  ModelRuntime,
} from "@earendil-works/pi-coding-agent";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { getKeybindings } from "@earendil-works/pi-tui";
import { create, isBugfix, list, summary } from "../src/state.ts";
import { resolveGovernancePolicy } from "../src/governance.ts";
import { lintPlanDocument } from "../src/quality.ts";
import { instructions } from "../src/policy.ts";

async function setupSession(t, { withWarp = false } = {}) {
  const tmp = mkdtempSync(join(tmpdir(), "plan-bugfix-"));
  const agentDir = join(tmp, "agent");
  const cwd = join(tmp, "project");
  for (const d of [agentDir, cwd]) mkdirSync(d, { recursive: true });
  Object.assign(process.env, {
    PI_OFFLINE: "1",
    PI_CODING_AGENT_DIR: agentDir,
    OPENAI_API_KEY: "test-only",
  });
  const modelRuntime = await ModelRuntime.create({ agentDir });
  const model = modelRuntime.getModel("openai", "gpt-4o");
  assert.ok(model);
  const paths = [resolve(import.meta.dirname, "../extensions/plan.ts")];
  if (withWarp) paths.push(resolve(import.meta.dirname, "../../pi-warp/index.ts"));
  const resourceLoader = new DefaultResourceLoader({
    agentDir,
    cwd,
    additionalExtensionPaths: paths,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
  });
  await resourceLoader.reload();
  const { session } = await createAgentSession({
    agentDir,
    cwd,
    resourceLoader,
    modelRuntime,
    model,
    sessionManager: SessionManager.inMemory(cwd),
  });
  t.after(() => session.dispose());

  const panels = [];
  const answers = [];
  const notes = [];
  await session.bindExtensions({
    mode: "tui",
    uiContext: {
      setWidget() {},
      setStatus() {},
      notify(m) { notes.push(m); },
      async input() { return undefined; },
      async custom(factory, options) {
        const answer = answers.shift();
        const theme = { fg: (_, text) => text, bold: (text) => text };
        let result;
        const panel = await factory(
          { mode: "fullscreen", terminal: { rows: 50 }, requestRender() {} },
          theme,
          getKeybindings(),
          (v) => { result = v; },
        );
        const rows = panel.render(120).map((line) => line.trim());
        panels.push(rows.join("\n"));
        const index = typeof answer === "string" ? rows.findIndex((line) => line.endsWith(`. ${answer}`)) : -1;
        if (typeof answer === "string") assert.notEqual(index, -1, `Option not found: ${answer}\n${rows.join("\n")}`);
        if (options?.blocked?.kind === "permission") {
          panel.handleInput(index >= 0 ? rows[index].match(/(\d+)\. /)[1] : "\x1b");
          if (index >= 0) panel.handleInput("\r");
        } else {
          panel.handleInput(index >= 0 ? rows[index].match(/(\d+)\. /)[1] : "\x1b");
        }
        panel.dispose();
        return result;
      },
      async select(_title, options) {
        panels.push([_title, ...options].join("\n"));
        return answers.shift();
      },
      async confirm() { return false; },
    },
  });

  const toolResults = [];
  session.subscribe((ev) => {
    if (ev.type === "tool_execution_end") {
      toolResults.push({ id: ev.toolCallId, tool: ev.toolName, isError: ev.isError, result: ev.result });
    }
  });
  return { session, cwd, panels, answers, notes, toolResults };
}

function mockTurns(session, turns) {
  let i = 0;
  session.agent.streamFunction = () => {
    const stream = createAssistantMessageEventStream();
    const turn = turns[i++] ?? { content: [{ type: "text", text: "done" }] };
    const message = {
      role: "assistant",
      content: turn.content,
      api: "openai-responses",
      provider: "openai",
      model: "gpt-4o",
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: turn.content.some((c) => c.type === "toolCall") ? "toolUse" : "stop",
      timestamp: Date.now(),
    };
    stream.push({ type: "start", partial: message });
    stream.push({ type: "done", reason: message.stopReason, message });
    stream.end();
    return stream;
  };
}

test("bugfix workflow defaults to L1 轻量修复, concise policy, and escalates cleanly on depth/sensitive upgrade", () => {
  const p = create("修复禅道bug#85435 回评容量误判", "/tmp/demo", "local", { workflow: "bugfix" });
  assert.equal(isBugfix(p), true);
  assert.equal(p.depth, "light");
  const gov = resolveGovernancePolicy(p);
  assert.equal(gov.tier, "L1");
  assert.equal(gov.label, "L1 轻量修复");
  assert.equal(gov.maxDesignPlanReviews, 0);
  assert.equal(gov.allowExecutionAutoReview, false);
  assert.match(summary(p), /Bugfix · 轻量 · L1 轻量修复/);

  const prompt = instructions(p, false);
  assert.match(prompt, /Bugfix 轻量修复模式（单文档闭环）/);
  assert.match(prompt, /plan_guide\(topics:\["bugfix"\]\)/);
  assert.doesNotMatch(prompt, /按指南的方法、模板和示范独立推导设计/);

  // Upgrading depth to 标准 escalates to L2
  p.depth = "standard";
  assert.equal(resolveGovernancePolicy(p).tier, "L2");
});

test("lintPlanDocument(bugfix:true) validates lightweight 3-item checks without requiring milestone table", () => {
  const validBugfix = [
    "# Bug #85435：回评容量查询误选未生效续期记录",
    "",
    "> **仓库与分支**：`bytenew-llm` · 拟建分支 `hotfix_20261228_85435`",
    "> **执行范围**：仅修改 `bytenew-llm`，不改 `banniu-biz-authorization`。",
    "",
    "## 1. 故障现象与真实链路",
    "- 链路：Dify 容量工具 → `api/voc_api.py` → `database/t_worksys_company_version_extend.py::query_voc_capacity`。",
    "",
    "## 2. 改动清单",
    "- `database/t_worksys_company_version_extend.py`：补 `status=1`、`expires_time > now`，`is_consume IN (0,1)`。",
    "",
    "## 3. 验证方式",
    "```bash",
    "pytest -q tests/test_voc_capacity.py",
    "```",
  ].join("\n");

  assert.deepEqual(lintPlanDocument(validBugfix, { bugfix: true }), []);

  const vagueBugfix = "## 1. 现象\n回评报错容量不足。\n## 2. 方案\n优化查询逻辑并补齐单测。";
  const issues = lintPlanDocument(vagueBugfix, { bugfix: true });
  assert.equal(issues.length, 3, issues.join("\n"));
  assert.ok(issues.some((x) => x.includes("代码/配置落点")));
  assert.ok(issues.some((x) => x.includes("可执行验证命令")));
  assert.ok(issues.some((x) => x.includes("开发分支")));
});

test("/plan fix runs single-doc bugfix lifecycle: bugfix guide -> direct plan_document -> 1-step propose & execute", async (t) => {
  const { session, panels, answers, toolResults } = await setupSession(t, { withWarp: true });

  const bugfixDoc = [
    "# Bug #85435：回评容量查询误选未生效续期记录",
    "",
    "> **仓库与分支**：`bytenew-llm` · 拟建分支 `hotfix_20261228_85435`",
    "> **执行范围**：仅修改 `bytenew-llm` 本地代码与测试，不修改其他服务或历史数据。",
    "",
    "## 1. 故障现象与真实链路",
    "- Dify → `api/voc_api.py` → `database/t_worksys_company_version_extend.py::query_voc_capacity`。",
    "",
    "## 2. 改动清单（改 / 不改）",
    "| 项目 / 文件 | 改动内容 | 说明 |",
    "|---|---|---|",
    "| `database/t_worksys_company_version_extend.py` | 增加 `status=1`、`expires_time > now`，改 `is_consume IN (0,1)` | 本次修改 |",
    "| `banniu-biz-authorization` | 不修改 | 保持既有契约 |",
    "",
    "## 3. 验证方式",
    "```bash",
    "pytest -q tests/test_voc_capacity.py",
    "```",
    "",
    "## 4. 风险与回滚",
    "- 回滚方式：回退 `bytenew-llm` 单服务版本，无表结构变更。",
  ].join("\n");

  mockTurns(session, [
    {
      content: [
        { type: "toolCall", id: "c1", name: "plan_guide", arguments: { topics: ["bugfix"] } },
        { type: "toolCall", id: "c2", name: "plan_document", arguments: { kind: "plan", taskName: "回评容量校验修复", content: bugfixDoc } },
        {
          type: "toolCall",
          id: "c3",
          name: "plan_record",
          arguments: {
            action: "propose",
            milestones: ["修复容量查询并通过本地回归"],
            scope: "仅在 bytenew-llm 建分支 hotfix_20261228_85435 修改查询并跑单测",
          },
        },
      ],
    },
    { content: [{ type: "text", text: "ready to execute" }] },
    {
      content: [
        {
          type: "toolCall",
          id: "c4",
          name: "plan_record",
          arguments: { action: "replan", target: "plan", next: "补充边界用例" },
        },
      ],
    },
    { content: [{ type: "text", text: "replanned" }] },
  ]);

  // Approve the single-doc bugfix review panel directly (no design confirm, no auto-review!)
  answers.push("确认计划并执行");

  await session.prompt("/plan fix 诊断禅道bug#85435 故障原因");
  await new Promise((r) => setImmediate(r));
  await session.waitForIdle();

  const guideRes = toolResults.find((r) => r.id === "c1");
  assert.equal(guideRes?.isError, false);
  assert.match(guideRes?.result?.content?.[0]?.text ?? "", /hotfix_YYYYMMDD/);

  const docRes = toolResults.find((r) => r.id === "c2");
  assert.equal(docRes?.isError, false);

  const proposeRes = toolResults.find((r) => r.id === "c3");
  assert.equal(proposeRes?.isError, false);
  assert.match(proposeRes?.result?.content?.[0]?.text ?? "", /已切换到执行模式/);

  // Only 1 review panel shown, titled Bug 修复单评审, and NO auto-review triggered
  assert.equal(panels.length, 1);
  assert.match(panels[0], /Bug 修复单评审/);

  const active = list();
  assert.equal(active.length, 1);
  assert.equal(active[0].workflow, "bugfix");
  assert.equal(active[0].status, "executing");
  assert.equal(active[0].documents.design, undefined);
  assert.ok(active[0].documents.plan);

  // Replan on bugfix returns to 实施计划编写中 (not 规划中)
  await session.prompt("需要补充一个边界用例");
  await new Promise((r) => setImmediate(r));
  await session.waitForIdle();
  const replanRes = toolResults.find((r) => r.id === "c4");
  assert.equal(replanRes?.isError, false);
  assert.equal(list()[0].status, "plan_drafting");
});

test("/plan new detects bug-like goal and offers 1-click switch to 轻量 Bugfix", async (t) => {
  const { session, panels, answers } = await setupSession(t);
  mockTurns(session, [{ content: [{ type: "text", text: "ok" }] }]);

  answers.push("轻量 Bugfix（单文档修补单，1 次确认直达执行，推荐）");
  await session.prompt("/plan new 诊断禅道bug#85435 故障原因");
  await new Promise((r) => setImmediate(r));
  await session.waitForIdle();

  assert.equal(panels.length, 1);
  assert.match(panels[0], /检测到缺陷\/故障类目标/);
  const active = list();
  assert.equal(active.length, 1);
  assert.equal(active[0].workflow, "bugfix");
  assert.equal(active[0].depth, "light");
});
