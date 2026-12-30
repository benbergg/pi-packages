import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync } from "node:fs";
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
import { create, save, list, summary } from "../src/state.ts";
import { resolveGovernancePolicy } from "../src/governance.ts";
import { lintPlanDocument } from "../src/quality.ts";
import { instructions } from "../src/policy.ts";

async function setupSession(t) {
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

test("旧 bugfix 恢复后保持只读，仍校验旧单文档并等待用户明确批准", async (t) => {
  const { session, cwd, panels, answers, toolResults } = await setupSession(t);
  const old = { ...create("修正查询", cwd, "local"), workflow: "bugfix", depth: "light" };
  save(old);
  await session.prompt(`/plan resume ${old.id}`);
  const restored = list()[0];
  assert.equal(resolveGovernancePolicy(restored).tier, "L1");
  assert.match(summary(restored), /规划中 · L1/);
  assert.doesNotMatch(instructions(restored, false), /Bugfix|修复单|hotfix|plan depth/);
  const bugfixDoc = "## 修复范围\n修改 src/query.ts，执行 npm test。执行范围：不修改其他服务。";
  mockTurns(session, [
    {
      content: [
        { type: "toolCall", id: "denied", name: "write", arguments: { path: "before.txt", content: "no" } },
        { type: "toolCall", id: "invalid", name: "plan_document", arguments: { kind: "plan", content: "只写结论" } },
        { type: "toolCall", id: "c2", name: "plan_document", arguments: { kind: "plan", taskName: "回评容量校验修复", content: bugfixDoc } },
        {
          type: "toolCall",
          id: "c3",
          name: "plan_record",
          arguments: {
            action: "propose",
            milestones: ["修复容量查询并通过本地回归"],
            scope: "只修改 src/query.ts 并运行本地测试",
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

  answers.push("确认计划并执行");

  await session.prompt("提交修复范围");
  await new Promise((r) => setImmediate(r));
  await session.waitForIdle();

  assert.equal(toolResults.find(r => r.id === "denied").isError, true);
  assert.match(toolResults.find(r => r.id === "invalid").result.content[0].text, /缺少必要信息/);
  const docRes = toolResults.find((r) => r.id === "c2");
  assert.equal(docRes?.isError, false);

  const proposeRes = toolResults.find((r) => r.id === "c3");
  assert.equal(proposeRes?.isError, false);
  assert.match(proposeRes?.result?.content?.[0]?.text ?? "", /已切换到执行模式/);

  // 旧记录仍须明确批准才进入执行。
  assert.equal(panels.length, 1);
  assert.match(panels[0], /实施计划评审/);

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

  answers.push('确认计划并执行', '验收并结项并应用以上变更');
  const revised = `${bugfixDoc}\n补测容量为零的查询。`;
  const calls = [
    ['plan_record', { action: 'checkpoint', docImpact: [{ docPath: active[0].documents.plan, sections: ['修复范围'] }] }],
    ['plan_document', { kind: 'plan', intent: 'revise', section: '修复范围', content: revised }],
    ['plan_record', { action: 'propose', milestones: ['修复容量查询并通过本地回归'], scope: '只修改 src/query.ts 并运行本地测试' }],
    ['write', { path: 'src/query.ts', content: 'export const capacity = 0;' }],
    ['plan_record', { action: 'verify', index: 1, evidence: 'node --test passed' }],
    ['plan_record', { action: 'accept' }],
  ];
  toolResults.length = 0;
  mockTurns(session, [
    { content: calls.map(([name, args], i) => ({ type: 'toolCall', id: `finish${i}`, name, arguments: args })) },
    { content: [{ type: 'text', text: '完成' }] },
  ]);
  await session.prompt('修订后重新提交并验收');
  await session.waitForIdle();
  assert.deepEqual(toolResults.map(r => r.isError), calls.map(() => false), JSON.stringify(toolResults));
  assert.deepEqual(list(), []);
  const [archived] = list(true);
  assert.equal(archived.id, old.id);
  assert.equal(archived.workflow, 'bugfix');
  assert.equal(archived.status, 'completed');
  assert.equal(archived.milestones[0].evidence, 'node --test passed');
  assert.deepEqual(Object.keys(archived.documents), ['plan']);
  assert.ok(readFileSync(archived.documents.plan, 'utf8').includes(revised));
});

test("故障词按普通任务启动，不弹模式选择", async (t) => {
  const { session, panels } = await setupSession(t);
  mockTurns(session, [{ content: [{ type: "text", text: "ok" }] }]);

  await session.prompt("/plan new 诊断禅道bug#85435 故障原因");
  await new Promise((r) => setImmediate(r));
  await session.waitForIdle();

  assert.equal(panels.length, 0);
  const active = list();
  assert.equal(active.length, 1);
  assert.equal(active[0].workflow, undefined);
  assert.equal(active[0].depth, "auto");
});

test("已移除命令既不新建也不切换任务", async (t) => {
  const { session, notes, panels, cwd } = await setupSession(t);
  for (const command of ["fix", "depth deep"]) {
    await session.prompt(`/plan ${command}`);
    assert.match(notes.at(-1), /已移除/);
    assert.equal(list().length, 0);
  }
  const p = create("已有规划", cwd, "local");
  save(p);
  await session.prompt(`/plan resume ${p.id}`);
  for (const command of ["fix 修正按钮", "depth"]) {
    await session.prompt(`/plan ${command}`);
    assert.match(notes.at(-1), /已移除/);
    assert.deepEqual(list(), [p]);
  }
  assert.equal(panels.length, 0);
});
