import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, unlinkSync, rmdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import {
  createAgentSession,
  createEventBus,
  DefaultResourceLoader,
  SessionManager,
  ModelRuntime,
} from "@earendil-works/pi-coding-agent";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { getKeybindings } from "@earendil-works/pi-tui";
import { create, dir, list, load, save, summary } from "../src/state.ts";
import { formatAcceptanceCard } from "../src/risk.ts";
import { instructions } from "../src/policy.ts";
import {
  buildAdvisorBrief,
  buildAdvisoryDispatchPrompt,
  buildDynamicCompositionPrompt,
  buildSingleSessionAdvisoryPrompt,
  loadProjectAdvisors,
  normalizeAdvisors,
  resolveAdvisorModels,
} from "../src/advisory.ts";
import { evaluateToolCall } from "../src/runtime/tool-guard.ts";
import { loadAdvisoryState, saveAdvisoryState } from "../src/runtime/advisory-store.ts";
import {
  auditConvergence,
  extractReportLedger,
  formatConvergenceAuditWarning,
} from "../src/ledger.ts";

const sample = [
  { name: "agent-dx", role: "Agent DX 顾问", focus: "MCP 工具易用性与错误自愈" },
  { name: "browser-core", role: "浏览器内核架构师", focus: "MV3 与 CDP 稳定性" },
];

test("loadProjectAdvisors only returns explicit project members", () => {
  const dir = mkdtempSync(join(tmpdir(), "plan-advisors-"));
  const fallback = loadProjectAdvisors(dir);
  assert.deepEqual(fallback.advisors, []);
  assert.match(fallback.warning, /advisors.json/);

  const cfgDir = join(dir, ".pi-plan");
  mkdirSync(cfgDir, { recursive: true });
  writeFileSync(
    join(cfgDir, "advisors.json"),
    JSON.stringify({
      advisors: [
        { name: "Agent DX!", role: "Agent DX 顾问", focus: "工具易用性与 schema 摩擦", inputs: ["packages/mcp/"], thinking: "high" },
        { name: "reviewer", role: "内核架构师", focus: "MV3 与 CDP 稳定性" },
      ],
    }),
  );
  const loaded = loadProjectAdvisors(dir);
  assert.equal(loaded.warning, undefined);
  assert.equal(loaded.advisors.length, 2);
  assert.equal(loaded.advisors[0].name, "agent-dx");
  assert.deepEqual(loaded.advisors[0].inputs, ["packages/mcp/"]);
  assert.equal(loaded.advisors[0].thinking, "high");
  // reserved name "reviewer" is sanitized to advisor-2
  assert.equal(loaded.advisors[1].name, "advisor-2");

  // A damaged project file cannot authorize a substitute team.
  writeFileSync(join(cfgDir, "advisors.json"), "{ invalid json");
  const broken = loadProjectAdvisors(dir);
  assert.deepEqual(broken.advisors, []);
  assert.match(broken.warning ?? "", /解析/);

  // normalizeAdvisors caps at 5 and deduplicates names
  const duped = normalizeAdvisors([
    { name: "arch", role: "R1", focus: "F1" },
    { name: "arch", role: "R2", focus: "F2" },
    { name: "c", role: "R3", focus: "F3" },
    { name: "d", role: "R4", focus: "F4" },
    { name: "e", role: "R5", focus: "F5" },
    { name: "f", role: "R6", focus: "F6" },
  ]);
  assert.equal(duped.length, 5);
  assert.equal(new Set(duped.map((a) => a.name)).size, 5);
});

test("advisory brief and dispatch prompts enforce evidence-first, read-only, and set_goal convergence", () => {
  const p = create("探索 vortex 下一阶段高 ROI 迭代方向", "/tmp/vortex", "local");
  const advisor = sample[0];
  const brief = buildAdvisorBrief(p, advisor, "评估核心链路与体验短板");
  assert.match(brief, /纯只读顾问/);
  assert.match(brief, /无证据不提案/);
  assert.match(brief, /反证和未知/);
  assert.doesNotMatch(brief, /最多提出|Top 3/);
  assert.match(brief, /评估核心链路与体验短板/);

  const dispatch = buildAdvisoryDispatchPrompt(p, [{ ...advisor, model: "gpt-6.2-sol", thinking: "medium", inputs: ["src/core.ts"] }, sample[1]], "全局体检");
  assert.match(dispatch, /task: "从 src\/core.ts 切入/);
  assert.match(dispatch, /不要求重读 AGENTS.md/);
  assert.doesNotMatch(brief, /无则写无/);
  assert.match(dispatch, /并发派发全部专家/);
  assert.match(dispatch, /不要传 base/);
  assert.match(dispatch, /autoClose: true/);
  assert.match(dispatch, /model: "gpt-6\.2-sol"/);
  assert.match(dispatch, /plan_document\(kind: "research"/);
  assert.match(dispatch, /plan_record\(action: "set_goal"/);

  assert.match(dispatch, /finish_advisory/);
  assert.doesNotMatch(dispatch, /Top 3/);
  const single = buildSingleSessionAdvisoryPrompt(p, [{ ...advisor, inputs: ["src/"], exclude: ["界面"], deliverable: "redteam" }], "全局体检");
  assert.match(single, /src\//);
  assert.match(single, /界面/);
  assert.match(single, /止损线/);
  assert.doesNotMatch(single, /finish_advisory/);
  assert.match(single, /单会话|当前只读会话/);
  assert.match(single, /set_goal/);

  const policyText = instructions(p, false);
  assert.match(policyText, /discovery/);
  assert.match(policyText, /request_advisory/);
  assert.match(policyText, /set_goal/);
});

async function setupSession(t, { withWarp, withUI = true }) {
  const tmp = mkdtempSync(join(tmpdir(), "plan-advisory-sess-"));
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
  const eventBus = createEventBus();
  const resourceLoader = new DefaultResourceLoader({
    agentDir,
    cwd,
    eventBus,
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
    mode: withUI ? "tui" : "print",
    uiContext: withUI ? {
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
    } : undefined,
  });

  const toolResults = [];
  session.subscribe((ev) => {
    if (ev.type === "tool_execution_end") toolResults.push({ tool: ev.toolName, isError: ev.isError, result: ev.result });
  });
  return { session, cwd, agentDir, panels, answers, notes, toolResults, eventBus };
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

test("request_advisory falls back to single-session advisory without pi-warp and plan_guide loads discovery", async (t) => {
  const f = await setupSession(t, { withWarp: false });
  const p = create("不知道下一轮迭代什么", f.cwd, "local");
  save(p);
  await f.session.prompt(`/plan resume ${p.id.slice(0, 8)}`);

  mockTurns(f.session, [
    {
      content: [
        { type: "toolCall", id: "g1", name: "plan_guide", arguments: { topics: ["discovery"] } },
        { type: "toolCall", id: "a1", name: "plan_record", arguments: { action: "request_advisory", scope: "全局体检" } },
      ],
    },
    { content: [{ type: "text", text: "single session advisory ready" }] },
  ]);
  await f.session.prompt("帮我做迭代探索");
  await new Promise((r) => setImmediate(r));
  await f.session.waitForIdle();

  assert.equal(f.toolResults[0].isError, false);
  assert.match(f.toolResults[0].result.content[0].text, /动态研究：从问题到决定/);
  assert.equal(f.toolResults[1].isError, false);
  assert.match(f.toolResults[1].result.content[0].text, /未加载 pi-warp/);
  assert.match(f.toolResults[1].result.content[0].text, /简单事实自行查证/);
  assert.doesNotMatch(f.toolResults[1].result.content[0].text, /架构与稳定性专家/);
});

async function record(f, args) {
  const id = `call-${f.toolResults.length}`;
  mockTurns(f.session, [{ content: [{ type: "toolCall", id, name: "plan_record", arguments: args }] }]);
  await f.session.prompt(id);
  await f.session.waitForIdle();
  return f.toolResults.at(-1);
}

function policy(f) {
  const snapshot = {};
  f.eventBus.emit("pi-plan:warp-policy", snapshot);
  return snapshot;
}

test("dynamic teams mix available models without inheriting a foreign provider or thinking", () => {
  const primary = { provider: "a", id: "main", reasoning: false };
  const review = { provider: "b", id: "review", reasoning: true };
  const defaults = { provider: "b", model: "review", thinking: "high" };
  const resolve = (members, dynamic = true, models = [primary, review]) =>
    resolveAdvisorModels(members, defaults, models, primary, dynamic).map(x => x.spec);
  assert.deepEqual(resolve(sample), [{ ...sample[0], ...defaults }, { ...sample[1], provider: "a", model: "main" }]);
  assert.deepEqual(resolve(sample, false), sample.map(a => ({ ...a, ...defaults })));
  assert.deepEqual(resolve(sample, true, [review]), resolve(sample, false));
  assert.equal(resolve([{ ...sample[0], model: "main" }], false)[0].provider, "a");
  assert.throws(() => resolve([{ ...sample[0], model: "main" }], true, [primary, { ...primary, provider: "c" }]), /多个模型/);
  assert.throws(() => resolve([{ ...sample[0], model: "missing" }]), /不可用/);
});

test("advisory approval pins all three spawn arguments across resume without upgrading old ledgers", async t => {
  const f = await setupSession(t, { withWarp: true });
  const p = create("模型授权", f.cwd, "local");
  save(p);
  const resume = `/plan resume ${p.id.slice(0, 8)}`;
  await f.session.prompt(resume);
  const args = { provider: "openai", model: "gpt-4o", thinking: "off" };
  const advisors = [{ ...sample[0], ...args }, sample[1], { ...sample[0], name: "third", model: args.model }];
  f.answers.push("允许并发专家会诊（Warp 只读成员）");
  const result = await record(f, { action: "request_advisory", advisors, scope: "核对授权" });
  assert.equal(result.isError, false, result.result.content[0].text);
  assert.match(f.panels.at(-1), /openai\/gpt-4o/);
  assert.match(f.panels.at(-1), /使用默认，不显式覆盖/);
  const launch = t.mock.fn();
  async function spawn(grant, name, config, allowed) {
    const input = { name, task: "audit", ...config };
    const decision = await evaluateToolCall({ toolName: "agent_spawn", input }, { cwd: f.cwd, sessionManager: f.session.sessionManager }, {
      state: { current: p, advisoryGrant: grant }, writer: { allows: () => false },
    });
    launch.mock.resetCalls();
    if (!decision?.block) launch(input);
    assert.equal(launch.mock.callCount(), Number(allowed), JSON.stringify(input));
    if (!allowed) assert.match(decision.reason, /与授权不符/);
  }
  async function matrix(grant) {
    assert.equal(grant.strictModelArgs, true);
    for (const [key, value] of Object.entries({ provider: "other", model: "other", thinking: "high" })) {
      const missing = { ...args };
      delete missing[key];
      await spawn(grant, sample[0].name, missing, false);
      await spawn(grant, sample[0].name, { ...args, [key]: value }, false);
      await spawn(grant, sample[1].name, { [key]: value }, false);
    }
    await spawn(grant, "third", { ...args, thinking: "high" }, false);
    await spawn(grant, "third", { provider: args.provider, model: args.model }, true);
    await spawn(grant, sample[0].name, args, true);
    await spawn(grant, sample[1].name, {}, true);
  }
  await matrix(policy(f).grant);
  await f.session.prompt(resume);
  await matrix(policy(f).grant);
  writeFileSync(join(dir(p.id), "advisory-ledger.json"), JSON.stringify({
    version: 1, cwd: f.cwd, scope: "old", mode: "advisory", tools: [], barrier: false, updatedAt: Date.now(),
    members: [[sample[0].name, { spec: advisors[0], brief: "old", status: "approved" }]],
  }));
  const old = loadAdvisoryState(p.id, f.cwd);
  await spawn(old, sample[0].name, {}, true);
  saveAdvisoryState(p.id, old);
  await spawn(loadAdvisoryState(p.id, f.cwd), sample[0].name, {}, true);
});

test("finish_advisory restores Watchdog reasons and isolates them by task", async t => {
  const f = await setupSession(t, { withWarp: true });
  const p = create("核对中止原因", f.cwd, "local");
  save(p);
  const resume = `/plan resume ${p.id.slice(0, 8)}`;
  await f.session.prompt(resume);
  f.answers.push("允许并发专家会诊（Warp 只读成员）");
  const advisors = [...sample, { name: "retry", role: "复核", focus: "复核结论" }, { name: "cost", role: "成本", focus: "比较成本" }];
  assert.equal((await record(f, { action: "request_advisory", scope: "核对中止原因", advisors })).isError, false);
  for (const [name, reason] of [["agent-dx", "timeout"], ["browser-core", "crashed"], ["retry", "timeout"]]) {
    const task = { name, taskId: name };
    f.eventBus.emit("pi-warp:dispatched", task);
    f.eventBus.emit("pi-warp:aborted", { ...task, reason });
    f.eventBus.emit("pi-warp:reported", { ...task, status: "失败" });
    f.eventBus.emit("pi-warp:aborted", { ...task, reason: "closed" });
  }
  const retry = { name: "retry", taskId: "new" };
  f.eventBus.emit("pi-warp:dispatched", retry);
  f.eventBus.emit("pi-warp:aborted", { ...retry, taskId: "retry", reason: "closed" });
  f.eventBus.emit("pi-warp:reported", { ...retry, status: "失败", text: "Watchdog 超时" });
  const success = { name: "cost", taskId: "done" };
  f.eventBus.emit("pi-warp:dispatched", success);
  f.eventBus.emit("pi-warp:reported", { ...success, status: "已回报" });
  await f.session.prompt(resume);
  const text = (await record(f, { action: "finish_advisory" })).result.content[0].text;
  assert.match(text, /agent-dx：无进展超时/);
  assert.match(text, /browser-core：离线或进程异常退出/);
  assert.match(text, /retry：失败、中止或未完成/);
  assert.match(text, /cost：已回报/);
  assert.match(text, /失败不算证据/);
  assert.match(text, /不自动重派/);
  assert.equal(policy(f).grant, undefined);
});

test("finish_advisory waits for matching terminal events, retries failed cleanup and preserves the plan", async t => {
  const f = await setupSession(t, { withWarp: true });
  const p = create("只验证假设", f.cwd, "local");
  p.decisions = ["不立项"];
  save(p);
  await f.session.prompt(`/plan resume ${p.id.slice(0, 8)}`);
  const finish = { action: "finish_advisory" };
  const request = { action: "request_advisory", scope: "对照用例与失败轨迹", tools: ["mcp__vortex"] };
  const before = f.panels.length;
  assert.match((await record(f, request)).result.content[0].text, /尚未授权/);
  assert.equal(f.panels.length, before);
  assert.equal(policy(f).grant, undefined);
  f.answers.push("允许并发专家会诊（Warp 只读成员）");
  const team = { ...request, advisors: [...sample, { name: "unused", role: "成本", focus: "比较成本" }] };
  assert.equal((await record(f, team)).isError, false);
  const baseline = load(p.id);
  const closed = [];
  f.eventBus.on("pi-plan:close-advisory", e => closed.push(e.names));
  const first = { name: "agent-dx", taskId: "current", mode: "shared" };
  const second = { name: "browser-core", taskId: "other", mode: "shared" };
  for (const entry of [first, second]) f.eventBus.emit("pi-warp:dispatched", entry);
  f.eventBus.emit("pi-warp:aborted", { ...first, reason: "manual" });
  f.eventBus.emit("pi-warp:reported", { ...first, taskId: "old", status: "已回报", text: "过时结论" });
  f.eventBus.emit("pi-warp:aborted", { ...second, reason: "closed" });
  assert.match((await record(f, finish)).result.content[0].text, /仍有未回报成员：agent-dx/);
  assert.match((await record(f, team)).result.content[0].text, /已有会诊授权/);
  assert.equal(policy(f).grant.members.get(first.name).extracted, undefined);
  f.eventBus.emit("pi-warp:reported", { ...first, status: "失败", text: "Watchdog" });
  const path = join(dir(p.id), "advisory-ledger.json");
  unlinkSync(path);
  mkdirSync(path);
  assert.match((await record(f, finish)).result.content[0].text, /清理失败/);
  assert.deepEqual(closed, []);
  assert.ok(policy(f).grant);
  rmdirSync(path);
  const summaryText = (await record(f, finish)).result.content[0].text;
  assert.match(summaryText, /unused：未派发/);
  assert.match(summaryText, /browser-core：成员已关闭/);
  assert.match(summaryText, /agent-dx：失败、中止或未完成/);
  assert.deepEqual(closed, [[first.name, second.name]]);
  assert.equal(policy(f).grant, undefined);
  assert.equal(policy(f).allowedTools, undefined);
  assert.deepEqual(load(p.id), baseline);
  assert.match((await record(f, finish)).result.content[0].text, /无活动会诊/);
  f.answers.push("允许单人只读研究（Warp）");
  assert.equal((await record(f, { ...request, advisors: [sample[0]] })).isError, false);
  assert.equal(policy(f).barrier, undefined);
  f.eventBus.emit("pi-warp:dispatched", first);
  f.eventBus.emit("pi-warp:reported", { ...first, status: "已回报", text: "无需调整" });
  assert.equal((await record(f, finish)).isError, false);
  await f.session.prompt(`/plan resume ${p.id.slice(0, 8)}`);
  assert.equal(policy(f).grant, undefined);
});

test("request_advisory with pi-warp gates agent_spawn strictly to approved read-only advisors and set_goal locks direction & revokes grant", async (t) => {
  const f = await setupSession(t, { withWarp: true });
  mkdirSync(join(f.cwd, ".pi-plan"), { recursive: true });
  writeFileSync(
    join(f.cwd, ".pi-plan", "advisors.json"),
    JSON.stringify({
      advisors: [
        { name: "agent-dx", role: "Agent DX 顾问", focus: "MCP 工具易用性与错误自愈" },
        { name: "browser-core", role: "浏览器内核架构师", focus: "MV3 与 CDP 稳定性" },
      ],
    }),
  );

  const p = create("探索 vortex 下一轮高 ROI 迭代方向", f.cwd, "local");
  save(p);
  await f.session.prompt(`/plan resume ${p.id.slice(0, 8)}`);

  // Approve advisory panel, then test gates:
  // 1. agent_spawn with base -> blocked
  // 2. agent_spawn with unapproved name -> blocked
  // 3. write -> still blocked
  // 4. set_goal -> locks goal, preserves originalGoal, revokes advisoryGrant
  // 5. agent_spawn after set_goal -> blocked again
  f.answers.push("允许并发专家会诊（Warp 只读成员）");
  mockTurns(f.session, [
    {
      content: [
        { type: "toolCall", id: "adv1", name: "plan_record", arguments: { action: "request_advisory", scope: "评估 vortex 最大短板", advisors: sample } },
        { type: "toolCall", id: "sp_base", name: "agent_spawn", arguments: { name: "agent-dx", task: "audit", base: "HEAD", headless: true } },
        { type: "toolCall", id: "sp_bad", name: "agent_spawn", arguments: { name: "unapproved-bot", task: "audit", headless: true } },
        { type: "toolCall", id: "w1", name: "write", arguments: { path: "hack.txt", content: "nope" } },
        { type: "toolCall", id: "sg1", name: "plan_record", arguments: { action: "set_goal", goal: "实现 MCP TAB_NOT_FOUND 自动恢复与友好报错引导", taskName: "MCP断链自愈优化" } },
        { type: "toolCall", id: "sp_after", name: "agent_spawn", arguments: { name: "agent-dx", task: "audit again", headless: true } },
      ],
    },
    { content: [{ type: "text", text: "locked goal" }] },
  ]);
  await f.session.prompt("发起专家会诊并拍板目标");
  await new Promise((r) => setImmediate(r));
  await f.session.waitForIdle();

  assert.equal(f.toolResults[0].isError, false, JSON.stringify(f.toolResults[0]));
  assert.match(f.toolResults[0].result.content[0].text, /Agent DX 顾问/);
  assert.match(f.toolResults[0].result.content[0].text, /浏览器内核架构师/);

  // base forbidden
  assert.equal(f.toolResults[1].isError, true);
  assert.match(f.toolResults[1].result.content[0].text, /禁止传入 base/);

  // unapproved advisor name forbidden
  assert.equal(f.toolResults[2].isError, true);
  assert.match(f.toolResults[2].result.content[0].text, /已批准的专家成员/);

  // write remains forbidden
  assert.equal(f.toolResults[3].isError, true);
  assert.match(f.toolResults[3].result.content[0].text, /规划只读/);

  // set_goal succeeds and preserves originalGoal
  assert.equal(f.toolResults[4].isError, false, JSON.stringify(f.toolResults[4]));
  const updated = load(p.id);
  assert.equal(updated.goal, "实现 MCP TAB_NOT_FOUND 自动恢复与友好报错引导");
  assert.equal(updated.originalGoal, "探索 vortex 下一轮高 ROI 迭代方向");
  assert.equal(updated.taskName, "MCP断链自愈优化");
  assert.match(summary(updated), /原始探索：探索 vortex 下一轮高 ROI 迭代方向/);

  // advisoryGrant revoked after set_goal
  assert.equal(f.toolResults[5].isError, true);
  assert.match(f.toolResults[5].result.content[0].text, /规划只读/);
});

test("dynamic commands bypass broken configuration; project choices are explicit and cancellable", async t => {
  const f = await setupSession(t, { withWarp: true });
  const p = create("核对任务结果", f.cwd, "local");
  save(p);
  await f.session.prompt(`/plan resume ${p.id.slice(0, 8)}`);
  const file = join(f.cwd, ".pi-plan", "advisors.json");
  mkdirSync(join(f.cwd, ".pi-plan"), { recursive: true });
  writeFileSync(file, "{bad");
  const before = f.panels.length;
  async function command(text) {
    mockTurns(f.session, []);
    await f.session.prompt(text);
    await new Promise(r => setImmediate(r));
    await f.session.waitForIdle();
  }
  await command("/plan consult 主题 --project");
  assert.match(JSON.stringify(f.session.messages), /动态研判：主题 --project/);
  assert.equal(f.panels.length, before);
  await command("/plan scout --project");
  assert.match(f.notes.at(-1), /去掉 --project/);
  writeFileSync(file, JSON.stringify({ advisors: sample, researchers: [sample[1]] }));
  await command("/plan consult");
  assert.match(JSON.stringify(f.session.messages), /动态研判：核对任务结果/);
  assert.equal(f.panels.length, before);
  f.answers.push("指定 1 位项目专家", "• Agent DX 顾问 (agent-dx) — MCP 工具易用性与错误自愈 · Warp 环境默认 · thinking：使用默认，不显式覆盖");
  await command("/plan consult --project");
  assert.match(f.panels.at(-1), /1 位.*默认模型/);
  assert.doesNotMatch(f.panels.at(-1), /browser-core/);
  assert.equal(policy(f).grant, undefined);
  f.answers.push("改为当前会话只读研究");
  await command("/plan scout --project");
  assert.match(f.panels.at(-1), /browser-core/);
  assert.match(JSON.stringify(f.session.messages), /不算独立验证/);
  assert.equal(policy(f).grant, undefined);
});

test("explicit advisory without UI stays in the current session", async t => {
  const f = await setupSession(t, { withWarp: true, withUI: false });
  const p = create("无需交互", f.cwd, "local");
  save(p);
  await f.session.prompt(`/plan resume ${p.id.slice(0, 8)}`);
  const res = await record(f, { action: "request_advisory", advisors: sample, scope: "无交互" });
  assert.match(res.result.content[0].text, /无交互界面/);
  assert.equal(policy(f).grant, undefined);
});

test("/plan consult command triggers project advisor panel via Warp", async (t) => {
  const f = await setupSession(t, { withWarp: true });
  mkdirSync(join(f.cwd, ".pi-plan"), { recursive: true });
  writeFileSync(
    join(f.cwd, ".pi-plan", "advisors.json"),
    JSON.stringify({
      advisors: [
        { name: "agent-dx", role: "Agent DX 顾问", focus: "工具面摩擦" },
      ],
    }),
  );

  const p = create("vortex 探索", f.cwd, "local");
  save(p);
  await f.session.prompt(`/plan resume ${p.id.slice(0, 8)}`);

  mockTurns(f.session, [
    {
      content: [
        { type: "toolCall", id: "sp_base", name: "agent_spawn", arguments: { name: "agent-dx", task: "audit", base: "HEAD", headless: true } },
      ],
    },
    { content: [{ type: "text", text: "consult dispatched" }] },
  ]);
  f.answers.push("允许单人只读研究（Warp）");
  await f.session.prompt("/plan consult --project 排查工具面痛点");
  await new Promise((r) => setImmediate(r));
  await f.session.waitForIdle();

  assert.match(f.panels.at(-1) ?? "", /专家会诊/);
  assert.match(f.panels.at(-1) ?? "", /排查工具面痛点/);
  const spawnErr = f.toolResults.find((r) => r.tool === "agent_spawn");
  assert.equal(spawnErr?.isError, true);
  assert.match(spawnErr.result.content[0].text, /禁止传入 base/);
});

test("loadProjectAdvisors supports research mode, researchers config, and dynamic composition prompts", () => {
  const dir = mkdtempSync(join(tmpdir(), "plan-researchers-"));
  const fallback = loadProjectAdvisors(dir, "research");
  assert.deepEqual(fallback.advisors, []);
  assert.match(fallback.warning, /advisors.json/);

  const cfgDir = join(dir, ".pi-plan");
  mkdirSync(cfgDir, { recursive: true });
  // The wrong group must not be substituted.
  writeFileSync(
    join(cfgDir, "advisors.json"),
    JSON.stringify({
      advisors: [{ name: "arch", role: "架构师", focus: "稳定性" }],
    }),
  );
  const silentFallback = loadProjectAdvisors(dir, "research");
  assert.deepEqual(silentFallback.advisors, []);
  assert.match(silentFallback.warning, /researchers/);

  // Both advisors and researchers configured
  writeFileSync(
    join(cfgDir, "advisors.json"),
    JSON.stringify({
      advisors: [{ name: "arch", role: "架构师", focus: "稳定性" }],
      researchers: [
        { name: "paper-scout", role: "前沿论文调研员", focus: "追踪 Agent Memory 论文", inputs: ["README.md"] },
      ],
    }),
  );
  const loadedResearch = loadProjectAdvisors(dir, "research");
  assert.equal(loadedResearch.advisors.length, 1);
  assert.equal(loadedResearch.advisors[0].name, "paper-scout");

  const p = create("调研前沿 Agent Memory 方案", dir, "local");
  const brief = buildAdvisorBrief(p, loadedResearch.advisors[0], "Agent Memory 选型", "research", ["mcp__vortex"]);
  assert.match(brief, /纯只读前沿调研员/);
  assert.match(brief, /mcp__vortex/);
  assert.match(brief, /一手来源/);

  const dispatch = buildAdvisoryDispatchPrompt(p, loadedResearch.advisors, "Agent Memory 选型", "research", ["mcp__vortex"]);
  assert.match(dispatch, /前沿技术只读调研团/);
  assert.match(dispatch, /agent_send/);
  assert.match(dispatch, /frontier-rd/);

  const dynamic = buildDynamicCompositionPrompt(p, "Agent Memory 选型", "research", ["mcp__vortex"]);
  assert.match(dynamic, /动态研判/);
  assert.match(dynamic, /单个问题可委托一人/);
  assert.doesNotMatch(dynamic, /3–5|至少一位/);
  assert.match(dynamic, /mcp__vortex/);
  assert.match(dynamic, /mode: "research"/);
  assert.doesNotMatch(dynamic, /读取已有文档/);

  const withDoc = { ...p, documents: { research: "/tmp/research.md" } };
  const dynamicWithDoc = buildDynamicCompositionPrompt(withDoc, "Agent Memory 立项", "advisory");
  assert.match(dynamicWithDoc, /读取已有文档：\/tmp\/research\.md/);
});

test("request_advisory research mode gates external tools, agent_send, warp-policy allowedTools, charter set_goal, and frontier-rd template", async (t) => {
  const f = await setupSession(t, { withWarp: true });
  const p = create("收集并立项前沿 Agent 评测框架", f.cwd, "local");
  save(p);
  await f.session.prompt(`/plan resume ${p.id.slice(0, 8)}`);

  f.answers.push("允许并发前沿调研团（Warp 只读成员）");
  mockTurns(f.session, [
    {
      content: [
        // 1. Forbidden tool in tools array -> rejected
        {
          type: "toolCall",
          id: "bad_tools",
          name: "plan_record",
          arguments: { action: "request_advisory", mode: "research", scope: "调研", tools: ["powershell"] },
        },
        // 2. Valid dynamic research squad with external read-only tool
        {
          type: "toolCall",
          id: "ok_scout",
          name: "plan_record",
          arguments: {
            action: "request_advisory",
            mode: "research",
            scope: "调研 Agent 评测框架与基准",
            tools: ["mcp__vortex"],
            advisors: [
              { name: "eval-scout", role: "评测框架调研员", focus: "追踪开源评测框架与基准" },
              { name: "fit-redteam", role: "适配与反方质询员", focus: "评估本仓接入代价与止损线" },
            ],
          },
        },
        // 3. agent_send to unapproved member -> blocked
        {
          type: "toolCall",
          id: "send_bad",
          name: "agent_send",
          arguments: { to: "stranger", message: "hi" },
        },
        // 4. set_goal with frontier charter metadata
        {
          type: "toolCall",
          id: "sg_charter",
          name: "plan_record",
          arguments: {
            action: "set_goal",
            goal: "基于 EvalBench 做本仓回归评测 PoC",
            taskName: "EvalBench预研PoC",
            adoptionMode: "poc",
            sources: ["https://example.com/evalbench-v2"],
            successCriteria: ["核心回归用例覆盖率 >= 90%", "单次评测耗时 < 60s"],
            killCriteria: ["接入改造成本超过 3 人日或误报率 > 15%"],
          },
        },
        // 5. Load frontier-rd design template
        {
          type: "toolCall",
          id: "guide_frd",
          name: "plan_guide",
          arguments: { topics: ["design"], template: "frontier-rd" },
        },
      ],
    },
    { content: [{ type: "text", text: "frontier charter locked" }] },
  ]);
  await f.session.prompt("启动前沿调研并立项");
  await new Promise((r) => setImmediate(r));
  await f.session.waitForIdle();

  assert.equal(f.toolResults[0].isError, true);
  assert.match(f.toolResults[0].result.content[0].text, /仅限外部只读工具/);

  assert.equal(f.toolResults[1].isError, false, JSON.stringify(f.toolResults[1]));
  assert.match(f.toolResults[1].result.content[0].text, /前沿技术只读调研团/);
  assert.match(f.toolResults[1].result.content[0].text, /mcp__vortex/);

  assert.equal(f.toolResults[2].isError, true);
  assert.match(f.toolResults[2].result.content[0].text, /已批准成员/);

  assert.equal(f.toolResults[3].isError, false, JSON.stringify(f.toolResults[3]));
  const updated = load(p.id);
  assert.equal(updated.charter?.mode, "poc");
  assert.deepEqual(updated.charter?.sources, ["https://example.com/evalbench-v2"]);
  assert.deepEqual(updated.charter?.successCriteria, ["核心回归用例覆盖率 >= 90%", "单次评测耗时 < 60s"]);
  assert.deepEqual(updated.charter?.killCriteria, ["接入改造成本超过 3 人日或误报率 > 15%"]);
  assert.match(summary(updated), /立项模式：PoC 预研验证/);
  assert.match(summary(updated), /止损线：接入改造成本超过 3 人日/);

  const card = formatAcceptanceCard({
    ...updated,
    charter: { ...updated.charter, verdict: "adopt", verdictNote: "覆盖率 94%，耗时 38s，建议推广" },
  });
  assert.match(card, /立项预期与采纳核对/);
  assert.match(card, /采纳结论：采纳推广（覆盖率 94%，耗时 38s，建议推广）/);

  assert.equal(f.toolResults[4].isError, false, JSON.stringify(f.toolResults[4]));
  assert.match(f.toolResults[4].result.content[0].text, /立项成功指标与止损线/);
});

test("/plan scout command supports dynamic research team composition", async (t) => {
  const f = await setupSession(t, { withWarp: true });
  const p = create("前沿技术跟踪", f.cwd, "local");
  save(p);
  await f.session.prompt(`/plan resume ${p.id.slice(0, 8)}`);

  mockTurns(f.session, [{ content: [{ type: "text", text: "ready to design dynamic squad" }] }]);
  const before = f.panels.length;
  await f.session.prompt("/plan scout 调研最新上下文压缩方案");
  await new Promise((r) => setImmediate(r));
  await f.session.waitForIdle();

  assert.equal(f.panels.length, before);
  assert.match(JSON.stringify(f.session.messages), /动态研判：调研最新上下文压缩方案/);
});

test("accept persists frontier verdict and verdictNote on charter and displays in acceptance panel", async (t) => {
  const f = await setupSession(t, { withWarp: false });
  const p = create("基于 EvalBench 做本仓回归评测 PoC", f.cwd, "local");
  p.status = "acceptance_pending";
  p.milestones = [{ name: "完成 PoC 对比评测并产出数据报告", evidence: "基准测试完成，误报率 24%" }];
  p.autoReviewed = { execution: true };
  p.charter = {
    mode: "poc",
    successCriteria: ["核心回归用例覆盖率 >= 90%"],
    killCriteria: ["改造成本 > 3 人日"],
  };
  save(p);
  await f.session.prompt(`/plan resume ${p.id.slice(0, 8)}`);

  f.answers.push("验收并结项并应用以上变更");
  mockTurns(f.session, [
    {
      content: [
        {
          type: "toolCall",
          id: "acc1",
          name: "plan_record",
          arguments: {
            action: "accept",
            verdict: "drop",
            verdictNote: "实测误报率 24% 触发止损线，归档实验结论",
          },
        },
      ],
    },
    { content: [{ type: "text", text: "archived with drop verdict" }] },
  ]);
  await f.session.prompt("发起验收并记录止损结论");
  await new Promise((r) => setImmediate(r));
  await f.session.waitForIdle();

  assert.equal(f.toolResults[0].isError, false, JSON.stringify(f.toolResults[0]));
  assert.match(f.panels.at(-1) ?? "", /立项预期与采纳核对/);
  assert.match(f.panels.at(-1) ?? "", /采纳结论：终止止损（实测误报率 24% 触发止损线，归档实验结论）/);
  const archived = load(p.id, true);
  assert.equal(archived.status, "completed");
  assert.equal(archived.charter?.verdict, "drop");
  assert.equal(archived.charter?.verdictNote, "实测误报率 24% 触发止损线，归档实验结论");
});

test("set_goal clears stale checkpoint questions so design save and request_design do not stall", async (t) => {
  const f = await setupSession(t, { withWarp: false });
  const p = create("探索前沿定位与压缩方案", f.cwd, "local");
  save(p);
  await f.session.prompt(`/plan resume ${p.id.slice(0, 8)}`);

  f.answers.push("暂不继续");
  mockTurns(f.session, [
    {
      content: [
        { type: "toolCall", id: "cp1", name: "plan_record", arguments: { action: "checkpoint", questions: ["待专家回报后由用户拍板首轮 PoC"] } },
        { type: "toolCall", id: "sg1", name: "plan_record", arguments: { action: "set_goal", goal: "VXE 行身份影子核验 PoC", adoptionMode: "poc" } },
        { type: "toolCall", id: "d1", name: "plan_document", arguments: { kind: "design", content: "# 方案\n\n## 1. 目标\n\n只做影子核验" } },
        { type: "toolCall", id: "rd1", name: "plan_record", arguments: { action: "request_design", scope: "隔离本地 PoC，不派发点击" } },
      ],
    },
    { content: [{ type: "text", text: "done" }] },
  ]);
  await f.session.prompt("锁定目标并提交方案确认");
  await new Promise((r) => setImmediate(r));
  await f.session.waitForIdle();

  assert.equal(f.toolResults[1].isError, false, JSON.stringify(f.toolResults[1]));
  assert.equal(f.toolResults[2].isError, false, JSON.stringify(f.toolResults[2]));
  assert.match(f.toolResults[2].result.content[0].text, /plan_record\(action: "request_design"/);
  assert.equal(f.toolResults[3].isError, false, JSON.stringify(f.toolResults[3]));
  assert.equal(load(p.id).questions.length, 0);
  assert.equal(load(p.id).status, "design_pending");
});

test("accept with verdict=iterate supports archiving and starting next iteration plan seamlessly", async (t) => {
  const f = await setupSession(t, { withWarp: false });
  const p = create("VXE 行身份影子核验 PoC", f.cwd, "local");
  p.originalGoal = "调研前沿浏览器 Agent 原语";
  p.status = "acceptance_pending";
  p.milestones = [{ name: "完成影子配对评测", evidence: "44/44 通过，恢复 100%，误绑 0" }];
  p.autoReviewed = { execution: true };
  p.charter = { mode: "poc" };
  save(p);
  await f.session.prompt(`/plan resume ${p.id.slice(0, 8)}`);

  f.answers.push("验收归档并开启下一轮迭代规划");
  mockTurns(f.session, [
    {
      content: [
        {
          type: "toolCall",
          id: "acc_iter",
          name: "plan_record",
          arguments: {
            action: "accept",
            verdict: "iterate",
            verdictNote: "补齐固定列样本并验证真实点击派发",
          },
        },
      ],
    },
    { content: [{ type: "text", text: "started next iteration" }] },
  ]);
  await f.session.prompt("验收并开启下一轮迭代");
  await new Promise((r) => setImmediate(r));
  await f.session.waitForIdle();

  assert.equal(f.toolResults[0].isError, false, JSON.stringify(f.toolResults[0]));
  assert.match(f.toolResults[0].result.content[0].text, /自动开启下一轮迭代规划/);
  const archived = load(p.id, true);
  assert.equal(archived.status, "completed");
  assert.equal(archived.charter?.verdict, "iterate");

  const active = list(false).filter((item) => item.cwd === f.cwd);
  assert.equal(active.length, 1);
  assert.notEqual(active[0].id, p.id);
  assert.equal(active[0].status, "planning");
  assert.equal(active[0].originalGoal, "调研前沿浏览器 Agent 原语");
  assert.match(active[0].goal, /补齐固定列样本并验证真实点击派发/);
  assert.ok(active[0].decisions.some((d) => d.includes("承接上轮验收结论（继续迭代）")));
});

test("buildAdvisorBrief supports deliverable types, exclude, peer roster, and checklist; ledger catches omitted findings", () => {
  const p = create("调研 Hybrid AX + Marks / 富文本编辑器定位", "/tmp/vortex", "local");
  const roster = normalizeAdvisors([
    {
      name: "marks",
      role: "视觉定位调研",
      focus: "核实 SoM 与 DOM 叠标",
      inputs: ["packages/extension/src/handlers/capture.ts"],
      deliverable: "candidates",
      exclude: ["坐标系缩放与鼠标派发"],
    },
    {
      name: "coords",
      role: "坐标契约调研",
      focus: "核实 CDP 坐标契约与偏移风险",
      inputs: ["packages/extension/src/handlers/mouse.ts"],
      deliverable: "contract-audit",
      exclude: ["SoM 论文对比"],
    },
    {
      name: "verify",
      role: "视觉校验调研",
      focus: "核实视觉断言与反例矩阵",
      deliverable: "verification-eval",
    },
  ]);

  const coordsBrief = buildAdvisorBrief(p, roster[1], "坐标与偏移审计", "research", ["mcp__vortex"], roster);
  assert.match(coordsBrief, /强制输出格式（契约与偏差审计）/);
  assert.match(coordsBrief, /明确不负责（避免重复）：SoM 论文对比/);
  assert.match(coordsBrief, /同组其他成员分工（避免重复展开）/);
  assert.match(coordsBrief, /视觉定位调研/);
  assert.match(coordsBrief, /## 核验清单（供主控收敛，不可省略）/);

  const verifyBrief = buildAdvisorBrief(p, roster[2], "校验与反例", "research", undefined, roster);
  assert.match(verifyBrief, /强制输出格式（校验、评测与成本模型）/);

  const dispatch = buildAdvisoryDispatchPrompt(p, roster, "混合定位调研", "research", ["mcp__vortex"]);
  assert.match(dispatch, /权威上下文自动注入/);
  assert.match(dispatch, /软屏障汇合/);
  assert.match(dispatch, /无需抄写长任务包/);

  const reportText = [
    "结论：需要核查 verify.ts 真值陷阱。",
    "## 核验清单（供主控收敛，不可省略）",
    "- 关键源码证据：`packages/extension/src/handlers/verify.ts:35-67` — 按旧 index 查新快照",
    "- 风险与陷阱：`packages/extension/src/handlers/verify.ts:142-153` 跨快照未绑定文档身份导致假阳",
    "- 一手来源：https://arxiv.org/abs/2310.11441",
    "- 未核实项：无",
  ].join("\n");
  const ledger = extractReportLedger("verify", reportText);
  assert.deepEqual(ledger.sources, ["https://arxiv.org/abs/2310.11441"]);
  assert.ok(ledger.codeRefs.some((r) => r.includes("verify.ts:35-67")));
  assert.equal(ledger.risks.length, 1);

  const missingAudit = auditConvergence([ledger], "# 调研报告\n\n仅讨论了 capture.ts。");
  const warning = formatConvergenceAuditWarning(missingAudit);
  assert.match(warning, /verify\.ts/);
  assert.match(warning, /2310\.11441/);

  const coveredAudit = auditConvergence(
    [ledger],
    "# 调研报告\n\n已核实 verify.ts 跨快照陷阱，来源 https://arxiv.org/abs/2310.11441。",
  );
  assert.equal(formatConvergenceAuditWarning(coveredAudit), "");
});

test("advisory barrier blocks premature research/ask/set_goal & external tools, audits convergence, archives exploration decisions, and emits close-advisory", async (t) => {
  const f = await setupSession(t, { withWarp: true });
  const p = create("探索 Hybrid AX + Marks 与富文本视觉校验", f.cwd, "local");
  p.decisions = ["本轮只做调研，核实已有 Marks 与校验边界，不实施。"];
  save(p);
  await f.session.prompt(`/plan resume ${p.id.slice(0, 8)}`);

  // Approve 2-member research team with mcp__vortex
  f.answers.push("允许并发前沿调研团（Warp 只读成员）");
  mockTurns(f.session, [
    {
      content: [
        {
          type: "toolCall",
          id: "req_adv",
          name: "plan_record",
          arguments: {
            action: "request_advisory",
            mode: "research",
            scope: "只读调研混合定位与富文本校验",
            tools: ["mcp__vortex"],
            advisors: [
              { name: "marks", role: "视觉定位调研", focus: "核实 Marks 叠标", deliverable: "candidates" },
              { name: "verify", role: "校验调研", focus: "核实视觉断言与反例", deliverable: "verification-eval" },
            ],
          },
        },
      ],
    },
    { content: [{ type: "text", text: "approved" }] },
  ]);
  await f.session.prompt("发起调研团");
  await new Promise((r) => setImmediate(r));
  await f.session.waitForIdle();
  assert.equal(f.toolResults[0].isError, false, JSON.stringify(f.toolResults[0]));

  // Verify pi-plan:warp-policy exposes memberBriefs & barrier: true
  const policyState = { ready: false };
  f.eventBus.emit("pi-plan:warp-policy", policyState);
  assert.equal(policyState.ready, true);
  assert.equal(policyState.barrier, true);
  assert.ok(policyState.memberBriefs?.marks?.includes("富文本视觉校验"));
  assert.ok(policyState.memberBriefs?.verify?.includes("强制输出格式（校验、评测与成本模型）"));

  // Simulate both members dispatched
  f.eventBus.emit("pi-warp:dispatched", { name: "marks", taskId: "t1", mode: "shared" });
  f.eventBus.emit("pi-warp:dispatched", { name: "verify", taskId: "t2", mode: "shared" });

  // While members are pending, premature research write / ask / set_goal must be blocked
  mockTurns(f.session, [
    {
      content: [
        { type: "toolCall", id: "doc_early", name: "plan_document", arguments: { kind: "research", content: "# 提前写" } },
        { type: "toolCall", id: "ask_early", name: "plan_record", arguments: { action: "ask", question: "立项？", options: ["A", "B"] } },
        { type: "toolCall", id: "sg_early", name: "plan_record", arguments: { action: "set_goal", goal: "提前锁定" } },
      ],
    },
    { content: [{ type: "text", text: "blocked while running" }] },
  ]);
  await f.session.prompt("尝试抢跑");
  await new Promise((r) => setImmediate(r));
  await f.session.waitForIdle();
  const recentBlocked = f.toolResults.slice(-3);
  assert.equal(recentBlocked[0].isError, true);
  assert.match(recentBlocked[0].result.content[0].text, /仍有未回报成员/);
  assert.equal(recentBlocked[1].isError, true);
  assert.match(recentBlocked[1].result.content[0].text, /仍有未回报成员/);
  assert.equal(recentBlocked[2].isError, true);
  assert.match(recentBlocked[2].result.content[0].text, /仍有未回报成员/);

  // Simulate both members reported
  f.eventBus.emit("pi-warp:reported", {
    name: "marks",
    taskId: "t1",
    status: "已回报",
    text: "来源 https://arxiv.org/abs/2310.11441",
  });
  f.eventBus.emit("pi-warp:reported", {
    name: "verify",
    taskId: "t2",
    status: "已回报",
    text: "## 核验清单（供主控收敛，不可省略）\n- 风险与陷阱：`packages/extension/src/handlers/verify.ts:35-67` 旧 index 查新快照",
  });

  // Listen for pi-plan:close-advisory when set_goal runs
  let closedNames;
  f.eventBus.on("pi-plan:close-advisory", (data) => {
    closedNames = data?.names;
  });

  // Now research save succeeds (with convergence warning for omitted verify.ts) and set_goal archives exploration decisions
  mockTurns(f.session, [
    {
      content: [
        { type: "toolCall", id: "doc_ok", name: "plan_document", arguments: { kind: "research", content: "# 调研汇总\n\n已参考 https://arxiv.org/abs/2310.11441。" } },
        {
          type: "toolCall",
          id: "sg_ok",
          name: "plan_record",
          arguments: {
            action: "set_goal",
            goal: "本地夹具验证 Hybrid AX + Marks PoC",
            adoptionMode: "poc",
            sources: ["https://arxiv.org/abs/2310.11441"],
          },
        },
      ],
    },
    { content: [{ type: "text", text: "converged" }] },
  ]);
  await f.session.prompt("汇合归并并锁定目标");
  await new Promise((r) => setImmediate(r));
  await f.session.waitForIdle();
  const finalResults = f.toolResults.slice(-2);
  assert.equal(finalResults[0].isError, false, JSON.stringify(finalResults[0]));
  assert.match(finalResults[0].result.content[0].text, /收敛核对提示/);
  assert.match(finalResults[0].result.content[0].text, /verify\.ts/);
  assert.equal(finalResults[1].isError, false, JSON.stringify(finalResults[1]));
  assert.match(finalResults[1].result.content[0].text, /探索期旧决策已归档/);

  const updated = load(p.id);
  assert.deepEqual(updated.explorationDecisions, ["本轮只做调研，核实已有 Marks 与校验边界，不实施。"]);
  assert.equal(updated.decisions.length, 1);
  assert.match(updated.decisions[0], /锁定本轮目标：本地夹具验证 Hybrid AX \+ Marks PoC/);
  assert.doesNotMatch(summary(updated), /本轮只做调研/);
  assert.deepEqual(closedNames?.sort(), ["marks", "verify"]);
});

test("buildAdvisorBrief includes budget discipline, ledger extracts H3 & fallback risks, and /plan scout auto-creates plan when unfocused", async (t) => {
  const brief = buildAdvisorBrief(
    {
      id: "00000000-0000-0000-0000-000000000099",
      goal: "调研浏览器自动化",
      cwd: "/tmp/repo",
      updated: Date.now(),
      depth: "standard",
      status: "planning",
      decisions: [],
      questions: [],
      next: "",
      milestones: [],
      storage: "local",
      documents: {},
    },
    { name: "scout", role: "前沿调研员", focus: "核对官方资料" },
    "浏览器自动化",
    "research",
  );
  assert.match(brief, /工具调用 ≤ 25 次/);

  const h3Ledger = extractReportLedger(
    "agent-interface",
    [
      "### 核验清单",
      "- **风险与陷阱**：同名节点引用换代导致误点击",
      "- **一手来源**：https://playwright.dev/docs/mcp",
    ].join("\n"),
  );
  assert.deepEqual(h3Ledger.risks, ["同名节点引用换代导致误点击"]);

  const fallbackLedger = extractReportLedger(
    "workflow",
    [
      "## 结论",
      "- **主要风险**：翻页筛选重置未重新读取",
      "- **止损线**：净收益低于 10% 即放弃",
    ].join("\n"),
  );
  assert.equal(fallbackLedger.risks.length, 2);

  // /plan scout <topic> auto-creates and focuses a plan when no plan is active
  const f = await setupSession(t, { withWarp: true });
  mockTurns(f.session, [{ content: [{ type: "text", text: "ready to scout" }] }]);
  await f.session.prompt("/plan scout 调研浏览器自动化前沿方案");
  await new Promise((r) => setImmediate(r));
  await f.session.waitForIdle();
  const plans = list(false);
  assert.equal(plans.length, 1);
  assert.equal(plans[0].goal, "调研浏览器自动化前沿方案");
});
