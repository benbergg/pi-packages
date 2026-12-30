import assert from "node:assert/strict";
import ts from 'typescript';
import { mkdirSync, mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { instructions, readOnly } from "../src/policy.ts";
import { create, localDocument, save } from "../src/state.ts";
import { prepareRecord, recordSchema } from "../src/record.ts";
import { Value } from "typebox/value";

test('state 依赖闭包仅包含底层能力定义，禁止回引策略与运行时', () => {
  for (const name of ['state.ts', 'capability.ts']) {
    const file = new URL(`../src/${name}`, import.meta.url);
    const { importedFiles } = ts.preProcessFile(readFileSync(file, 'utf8'), true, true);
    for (const { fileName } of importedFiles.filter(i => i.fileName.startsWith('.'))) {
      assert.equal(new URL(fileName, file).href, new URL('./capability.ts', file).href, `${name} -> ${fileName}`);
    }
  }
});

test("plan_record 按动作隔离字段，兼容旧会话但不接受混合权限与证据", () => {
  const valid = [
    { action: "checkpoint", decisionsAppend: ["保留原入口"] },
    { action: "verify", index: 1, evidence: "通过", toolRef: "test" },
    { action: "set_goal", goal: "核实", adoptionMode: "poc", killCriteria: ["超预算"] },
    { action: "split", chunks: [{ title: "前端", goal: "调整按钮" }], chunkIndex: 1 },
  ];
  for (const request of valid) {
    assert.ok(Value.Check(recordSchema, { request }));
    assert.deepEqual(prepareRecord(request), { request });
  }
  for (const request of [
    { action: "ask" }, { action: "checkpoint", grantSpec: { allowBash: true } },
    { action: "accept", replaceScope: true },
    { action: "verify", index: 1, evidence: "通过", results: [{ index: 2, evidence: "通过" }] },
    { action: "split", goal: "改动", chunkIndex: 1 }, { action: "replan", target: "design", patchMilestone: "修正" },
    { action: "propose", lightweight: true, scope: "本地", validation: "实测", milestones: ["A"] },
  ]) {
    assert.equal(Value.Check(recordSchema, { request }), false);
    assert.throws(() => prepareRecord(request), /参数与动作不匹配/);
  }
});

function fakeModel() {
  return {
    id: "fake",
    name: "Fake",
    api: "openai-completions",
    provider: "openai",
    baseUrl: "http://127.0.0.1:0",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128000,
    maxTokens: 4096,
  };
}

function fakeReply(content) {
  return {
    role: "assistant",
    content,
    api: "openai-completions",
    provider: "openai",
    model: "fake",
    usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: content.some((b) => b.type === "toolCall") ? "toolUse" : "stop",
    timestamp: Date.now(),
  };
}

async function createPlanFixture(t) {
  const tmp = mkdtempSync(join(tmpdir(), "pi-plan-p2-"));
  const cwd = join(tmp, "project");
  const agentDir = join(tmp, "agent");
  for (const d of [cwd, agentDir]) mkdirSync(d, { recursive: true });
  const prevState = process.env.PI_PLAN_STATE_DIR;
  const prevWiki = process.env.PI_WIKI_DIR;
  const prevOffline = process.env.PI_OFFLINE;
  const prevAgent = process.env.PI_CODING_AGENT_DIR;
  const prevKey = process.env.OPENAI_API_KEY;
  process.env.PI_PLAN_STATE_DIR = join(tmp, "state");
  process.env.PI_WIKI_DIR = join(tmp, "wiki");
  process.env.PI_OFFLINE = "1";
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.OPENAI_API_KEY = "test-only";
  t.after(() => {
    if (prevState === undefined) delete process.env.PI_PLAN_STATE_DIR;
    else process.env.PI_PLAN_STATE_DIR = prevState;
    if (prevWiki === undefined) delete process.env.PI_WIKI_DIR;
    else process.env.PI_WIKI_DIR = prevWiki;
    if (prevOffline === undefined) delete process.env.PI_OFFLINE;
    else process.env.PI_OFFLINE = prevOffline;
    if (prevAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgent;
    if (prevKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = prevKey;
    rmSync(tmp, { recursive: true, force: true });
  });

  const turns = [];
  const toolResults = [];
  const modelRuntime = await ModelRuntime.create({ agentDir });
  const model = modelRuntime.getModel("openai", "gpt-4o");
  assert.ok(model);
  const loader = new DefaultResourceLoader({
    cwd,
    agentDir,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    additionalExtensionPaths: [resolve(import.meta.dirname, "../extensions/plan.ts")],
  });
  await loader.reload();

  const { session } = await createAgentSession({
    cwd,
    agentDir,
    modelRuntime,
    model,
    sessionManager: SessionManager.inMemory(cwd),
    resourceLoader: loader,
  });
  t.after(() => session.dispose());

  session.agent.streamFunction = () => {
    const stream = createAssistantMessageEventStream();
    const next = turns.shift() ?? { content: [{ type: "text", text: "ok" }] };
    const msg = fakeReply(next.content);
    stream.push({ type: "done", reason: msg.stopReason, message: msg });
    stream.end();
    return stream;
  };

  session.subscribe((ev) => {
    if (ev.type === "tool_execution_end") {
      toolResults.push({
        id: ev.toolCallId,
        tool: ev.toolName,
        isError: ev.isError,
        text: ev.result?.content?.[0]?.text ?? "",
      });
    }
  });

  await session.bindExtensions({
    mode: "tui",
    uiContext: {
      select: async (_title, options) => options[0],
      confirm: async () => true,
      input: async () => "",
      notify: () => {},
      setStatus: () => {},
      setWidget: () => {},
      custom: async () => undefined,
    },
  });

  return { cwd, session, turns, toolResults };
}

test("P2-1: localDocument 支持确定性章节匹配降级并拒绝歧义", async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-plan-p2-sec-"));
  const prevAgent = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(cwd, "agent");
  t.after(() => {
    if (prevAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgent;
    rmSync(cwd, { recursive: true, force: true });
  });

  const p = create("章节匹配测试", cwd, "local");
  save(p);
  await localDocument(
    p,
    "design",
    [
      "# 技术方案",
      "",
      "## 3. 核心架构",
      "",
      "### 3.1 模块与数据归属",
      "旧 3.1 内容",
      "",
      "## 4. 风险与回滚",
      "",
      "### 4.1 阶段总结",
      "旧 4.1",
      "",
      "### 4.2 降级与回退",
      "旧 4.2",
      "",
      "### 4.3 阶段总结",
      "旧 4.3",
    ].join("\n"),
  );

  // 1. 省略编号前缀匹配（保留原 ### 3.1 模块与数据归属）
  await localDocument(p, "design", "新 3.1 内容", "模块与数据归属", { strictSection: true });
  // 2. 唯一编号前缀匹配（保留原 ### 4.2 降级与回退）
  await localDocument(p, "design", "新 4.2 内容", "4.2", { strictSection: true });
  // 3. 带 ### 前缀的精确匹配
  const readBack = await localDocument(p, "design", undefined, "### 3.1 模块与数据归属");
  assert.match(readBack, /### 3\.1 模块与数据归属/);
  assert.match(readBack, /新 3\.1 内容/);

  const full = await localDocument(p, "design");
  assert.match(full, /### 3\.1 模块与数据归属\n\n新 3\.1 内容/);
  assert.match(full, /### 4\.2 降级与回退\n\n新 4\.2 内容/);

  // 4. 歧义章节必须拒绝，绝不静默误改
  await assert.rejects(
    () => localDocument(p, "design", "冲突修改", "阶段总结", { strictSection: true }),
    /存在多个匹配章节（4\.1 阶段总结、4\.3 阶段总结）/,
  );
});

test("P2-2: plan_document 允许对 report 和 research 使用 intent=revise，未创建时精准报错", async (t) => {
  const f = await createPlanFixture(t);
  await f.session.prompt("/plan 完成说明修订测试");
  await new Promise((r) => setTimeout(r, 20));
  await f.session.agent.waitForIdle();

  // 1. 未创建 report 时使用 intent=revise 应报“未关联可修订的完成说明”
  f.turns.push(
    {
      content: [
        { type: "toolCall", id: "r0", name: "plan_document", arguments: { kind: "report", intent: "revise", content: "# 不存在" } },
      ],
    },
    { content: [{ type: "text", text: "done" }] },
  );
  await f.session.prompt("测试未关联报错");
  await f.session.agent.waitForIdle();
  const r0 = f.toolResults.find((r) => r.id === "r0");
  assert.equal(r0?.isError, true);
  assert.match(r0?.text ?? "", /未关联可修订的完成说明/);

  // 2. 首次写入 report 和 research，随后用 intent=revise 按章节修订（含编号前缀降级匹配）
  f.turns.push(
    {
      content: [
        { type: "toolCall", id: "r1", name: "plan_document", arguments: { kind: "report", content: "# 完成说明\n\n## 1. 交付摘要\n\n初版摘要\n\n## 2. 验证结果\n\n初版验证\n" } },
        { type: "toolCall", id: "res1", name: "plan_document", arguments: { kind: "research", content: "# 调研\n\n## 1. 现状\n\n初版调研\n" } },
      ],
    },
    {
      content: [
        { type: "toolCall", id: "r2", name: "plan_document", arguments: { kind: "report", intent: "revise", section: "2", content: "补齐回归验证结果" } },
        { type: "toolCall", id: "res2", name: "plan_document", arguments: { kind: "research", intent: "revise", section: "现状", content: "补充线上日志依据" } },
      ],
    },
    { content: [{ type: "text", text: "ok" }] },
  );
  await f.session.prompt("写入并修订 report 与 research");
  await f.session.agent.waitForIdle();

  for (const id of ["r1", "res1", "r2", "res2"]) {
    const res = f.toolResults.find((r) => r.id === id);
    assert.equal(res?.isError, false, `${id} should succeed: ${JSON.stringify(res)}`);
  }
});

test("P2-3: readOnly 放行 mcp status/search 与 vortex 白名单，且不放行无参 mcp({}) 或未知工具", () => {
  assert.equal(readOnly({ type: "tool_call", toolCallId: "1", toolName: "mcp", input: { action: "status" } }), true);
  assert.equal(readOnly({ type: "tool_call", toolCallId: "2", toolName: "mcp", input: { search: "clouddm" } }), true);
  assert.equal(readOnly({ type: "tool_call", toolCallId: "3", toolName: "mcp", input: {} }), false);
  assert.equal(readOnly({ type: "tool_call", toolCallId: "4", toolName: "mcp", input: { tool: "vortex_navigate" } }), true);
  assert.equal(readOnly({ type: "tool_call", toolCallId: "5", toolName: "mcp", input: { tool: "other_write_tool" } }), false);
});

test("P2-4: policy instructions 明确避免无意义的每轮 checkpoint 刷屏", () => {
  const p = {
    id: "p2-policy",
    goal: "测试低摩擦 checkpoint 提示",
    cwd: "/tmp",
    updated: Date.now(),
    depth: "standard",
    status: "executing",
    decisions: [],
    questions: [],
    next: "",
    milestones: [{ name: "M1" }],
    storage: "local",
    documents: {},
  };
  const text = instructions(p, true);
  assert.match(text, /只在新决定、待决项或实际阻塞尚未落盘时用 checkpoint/);
});
