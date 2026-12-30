import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import {
  createAgentSession,
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
  ModelRuntime,
} from "@earendil-works/pi-coding-agent";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { getKeybindings } from "@earendil-works/pi-tui";
import { create, load, localDocument, recordReview, save } from "../src/state.ts";
import { instructions } from "../src/policy.ts";
import {
  buildDeepReviewBrief,
  buildDeepReviewDispatchPrompt,
  formatReviewModelConfig,
  parseReviewModelSpec,
} from "../src/review.ts";

test("parseReviewModelSpec and formatReviewModelConfig handle model, provider/model, and thinking", () => {
  assert.deepEqual(parseReviewModelSpec("gpt-6.2-sol"), { model: "gpt-6.2-sol" });
  assert.deepEqual(parseReviewModelSpec("openai/gpt-6.2-sol"), { provider: "openai", model: "gpt-6.2-sol" });
  assert.throws(() => parseReviewModelSpec("   "), /不能为空/);
  assert.throws(() => parseReviewModelSpec("bad\nmodel"), /非法控制字符/);

  assert.equal(formatReviewModelConfig(undefined), "跟随当前模型");
  assert.equal(formatReviewModelConfig({ model: "gpt-6.2-sol" }), "gpt-6.2-sol");
  assert.equal(
    formatReviewModelConfig({ provider: "openai", model: "gpt-6.2-sol", thinking: "high" }),
    "openai/gpt-6.2-sol (thinking=high)",
  );
});

test("buildDeepReviewBrief and buildDeepReviewDispatchPrompt enforce anti-scope-creep and 4-bucket triage", () => {
  const p = create("优化订单查询接口性能", "/tmp/demo", "local");
  p.decisions = ["保持现有返回结构不变，不新增分库分表"];
  p.documents.design = "/tmp/demo/design.md";
  p.documents.plan = "/tmp/demo/plan.md";

  const designBrief = buildDeepReviewBrief(p, "design");
  assert.match(designBrief, /只打靶不扩靶/);
  assert.match(designBrief, /后续正常操作会否推翻结果/);
  assert.match(designBrief, /没有可达路径就不要求新增机制或章节/);
  assert.doesNotMatch(buildDeepReviewBrief(p, "plan"), /优先用真实操作序列检验业务承诺/);
  assert.match(designBrief, /\[fact\]/);
  assert.match(designBrief, /\[gap\]/);
  assert.match(designBrief, /\[bug\]/);
  assert.match(designBrief, /\[defense\]/);
  assert.match(designBrief, /严禁将 `\[defense\]` 标为阻断级/);
  assert.match(designBrief, /保持现有返回结构不变/);
  assert.match(designBrief, /\/tmp\/demo\/design\.md/);

  const dispatch = buildDeepReviewDispatchPrompt(p, "plan", {
    model: "gpt-6.2-sol",
    thinking: "medium",
  });
  assert.match(dispatch, /agent_spawn/);
  assert.match(dispatch, /split: true/);
  assert.match(dispatch, /autoClose: true/);
  assert.match(dispatch, /不要传 base/);
  assert.match(dispatch, /model: "gpt-6\.2-sol"/);
  assert.match(dispatch, /thinking: "medium"/);
  assert.match(dispatch, /agent_close/);
  assert.match(dispatch, /三步独立核实/);
  assert.match(dispatch, /采纳修改（Accept）/);
  assert.match(dispatch, /降级留痕（Defer）/);
  assert.match(dispatch, /明确驳回（Reject）/);
  assert.match(dispatch, /升级问人（Escalate）/);
});

async function setupSession(t, { withWarp, enabledModels }) {
  const tmp = mkdtempSync(join(tmpdir(), "plan-deep-review-"));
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
    ...(enabledModels ? { settingsManager: SettingsManager.inMemory({ enabledModels }) } : {}),
  });
  t.after(() => session.dispose());

  const panels = [];
  const answers = [];
  const inputs = [];
  const notes = [];
  await session.bindExtensions({
    mode: "tui",
    uiContext: {
      setWidget() {},
      setStatus() {},
      notify(m) { notes.push(m); },
      async input() { return inputs.shift(); },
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
    if (ev.type === "tool_execution_end") toolResults.push({ tool: ev.toolName, isError: ev.isError, result: ev.result });
  });
  return { session, cwd, agentDir, panels, answers, inputs, notes, toolResults };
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

test("deep review option hidden without pi-warp and gated strictly to shared read-only with pi-warp", async (t) => {
  // 1. Without pi-warp: option should not appear in /plan review
  const noWarp = await setupSession(t, { withWarp: false });
  const p1 = create("测试无 warp 评审菜单", noWarp.cwd, "local");
  p1.documents.design = join(noWarp.cwd, "design.md");
  writeFileSync(p1.documents.design, "# Design\n");
  save(p1);
  noWarp.answers.push(undefined); // cancel /plan review menu
  await noWarp.session.prompt(`/plan resume ${p1.id.slice(0, 8)}`);
  await noWarp.session.prompt("/plan review");
  assert.doesNotMatch(noWarp.panels.at(-1) ?? "", /深度源码评审/);

  // 2. With pi-warp: configure gpt-6.2-sol via /plan settings, then trigger deep review and verify gates
  const withWarp = await setupSession(t, { withWarp: true });
  const p2 = create("测试深度源码评审门禁", withWarp.cwd, "local");
  p2.documents.design = join(withWarp.cwd, "design.md");
  writeFileSync(p2.documents.design, "# Design\n");
  save(p2);

  withWarp.answers.push(
    "深度评审模型：跟随当前模型",
    "选择评审模型（从可用模型中选择或手输）",
    "手动输入模型名...",
  );
  withWarp.inputs.push("gpt-6.2-sol");
  await withWarp.session.prompt("/plan settings");
  assert.match(withWarp.panels.at(-1) ?? "", /openai\/gpt-4o/);
  assert.match(withWarp.notes.at(-1) ?? "", /gpt-6\.2-sol/);

  await withWarp.session.prompt(`/plan resume ${p2.id.slice(0, 8)}`);

  // During deep review turn, model attempts forbidden worktree spawn + forbidden write, both must be blocked by pi-plan
  mockTurns(withWarp.session, [
    {
      content: [
        { type: "toolCall", id: "call_1", name: "agent_spawn", arguments: { name: "reviewer", task: "review", base: "HEAD", headless: true } },
        { type: "toolCall", id: "call_2", name: "write", arguments: { path: "hack.txt", content: "x" } },
      ],
    },
    { content: [{ type: "text", text: "已收到门禁提示" }] },
  ]);
  withWarp.answers.push("深度源码评审（Warp 只读成员，gpt-6.2-sol）");
  await withWarp.session.prompt("/plan review");
  await new Promise((r) => setImmediate(r));
  await withWarp.session.waitForIdle();

  const spawnErr = withWarp.toolResults.find((r) => r.tool === "agent_spawn");
  assert.ok(spawnErr?.isError, "agent_spawn with base must be rejected in deep review mode");
  assert.match(spawnErr.result.content[0].text, /禁止传入 base/);

  const writeErr = withWarp.toolResults.find((r) => r.tool === "write");
  assert.ok(writeErr?.isError, "write tool must remain blocked in deep review mode");
  assert.match(writeErr.result.content[0].text, /规划只读/);
});

test("3-stage auto-review pipeline: design -> plan -> execution auto-triggers once per round and respects settings/lightweight", async (t) => {
  const f = await setupSession(t, { withWarp: true });

  // 1. Design stage: first request_design triggers auto-review; second goes directly to human review panel
  const p = create("全自动三阶段评审流水线", f.cwd, "local");
  p.status = "design_pending";
  p.documents.design = join(f.cwd, "design.md");
  writeFileSync(p.documents.design, "# Design\n");
  save(p);
  await f.session.prompt(`/plan resume ${p.id.slice(0, 8)}`);

  mockTurns(f.session, [
    { content: [{ type: "toolCall", id: "d1", name: "plan_record", arguments: { action: "request_design", scope: "核心方案" } }] },
    { content: [{ type: "text", text: "auto review triggered" }] },
  ]);
  await f.session.prompt("提交技术方案");
  await new Promise((r) => setImmediate(r));
  await f.session.waitForIdle();
  assert.equal(f.panels.length, 0, "first request_design should trigger auto-review instead of human panel");
  const d1Res = f.toolResults.find((r) => r.tool === "plan_record");
  assert.match(d1Res.result.content[0].text, /自动深度源码评审（技术方案）/);
  assert.match(d1Res.result.content[0].text, /方案 A/);

  // Second request_design goes straight to human panel (no loop)
  f.toolResults.length = 0;
  f.answers.push("确认方案并编写实施计划");
  mockTurns(f.session, [
    { content: [{ type: "toolCall", id: "d2", name: "plan_record", arguments: { action: "request_design", scope: "核心方案" } }] },
    { content: [{ type: "text", text: "design approved" }] },
  ]);
  await f.session.prompt("完成自动评审后提审");
  await new Promise((r) => setImmediate(r));
  await f.session.waitForIdle();
  assert.equal(f.panels.length, 1, "second request_design should open human approval panel");

  // 2. Plan stage: first propose triggers auto-review; second opens human review panel
  const planContent = [
    "# 实施计划",
    "## 1. 前置核对与非目标红线",
    "- 仅修改 `src/a.ts` 与测试，不改线上数据，异常即回退。",
    "## 2. 里程碑总览",
    "| 序号 | 里程碑 | 范围 | 证据 |",
    "|---|---|---|---|",
    "| 1 | 完成核心实现 | Step 1 | 单测通过 |",
    "## 3. 分步骤改动",
    "### Step 1：核心改动",
    "- 修改 `src/a.ts`",
    "## 4. 验证命令",
    "```bash",
    "node --test",
    "```",
  ].join("\n");
  f.toolResults.length = 0;
  mockTurns(f.session, [
    {
      content: [
        { type: "toolCall", id: "g1", name: "plan_guide", arguments: { topics: ["plan"] } },
        { type: "toolCall", id: "p0", name: "plan_document", arguments: { kind: "plan", content: planContent } },
        { type: "toolCall", id: "p1", name: "plan_record", arguments: { action: "propose", milestones: ["完成核心实现"], scope: "修改 src/a.ts 并运行单测" } },
      ],
    },
    { content: [{ type: "text", text: "plan auto review triggered" }] },
  ]);
  await f.session.prompt("保存并提交计划");
  await new Promise((r) => setImmediate(r));
  await f.session.waitForIdle();
  assert.equal(f.panels.length, 1, "first propose should trigger auto-review instead of human panel");
  const p1Res = f.toolResults.filter((r) => r.tool === "plan_record").at(-1);
  assert.match(p1Res.result.content[0].text, /自动深度源码评审（实施计划）/);

  // Second propose opens human review panel -> approve & execute
  f.toolResults.length = 0;
  f.answers.push("确认计划并执行");
  mockTurns(f.session, [
    { content: [{ type: "toolCall", id: "p2", name: "plan_record", arguments: { action: "propose", milestones: ["完成核心实现"], scope: "修改 src/a.ts 并运行单测" } }] },
    { content: [{ type: "text", text: "executing" }] },
  ]);
  await f.session.prompt("自动评审后重新提审计划");
  await new Promise((r) => setImmediate(r));
  await f.session.waitForIdle();
  assert.equal(f.panels.length, 2, "second propose should open human review panel");

  // 3. Execution stage: verify completing all milestones auto-triggers execution Code Review immediately (no need to wait for accept)
  f.toolResults.length = 0;
  mockTurns(f.session, [
    {
      content: [
        { type: "toolCall", id: "v1", name: "plan_record", arguments: { action: "verify", index: 1, evidence: "node --test passed" } },
      ],
    },
    { content: [{ type: "text", text: "execution code review triggered" }] },
  ]);
  await f.session.prompt("完成验证");
  await new Promise((r) => setImmediate(r));
  await f.session.waitForIdle();
  assert.equal(f.panels.length, 2, "verify completing all milestones should trigger execution auto Code Review instead of human accept panel");
  const v1Res = f.toolResults.filter((r) => r.tool === "plan_record").at(-1);
  assert.match(v1Res.result.content[0].text, /自动深度源码评审（实施结果（验收前 Code Review））/);
  assert.match(v1Res.result.content[0].text, /当前主控仍保留原执行授权/);

  // Second accept opens human acceptance panel — and before that, execution write + re-verify remain permitted for review fixes
  f.toolResults.length = 0;
  f.answers.push("验收并结项并应用以上变更");
  mockTurns(f.session, [
    {
      content: [
        { type: "toolCall", id: "fix1", name: "write", arguments: { path: "fix-after-review.txt", content: "fixed" } },
        { type: "toolCall", id: "v2", name: "plan_record", arguments: { action: "verify", index: 1, evidence: "node --test passed after review fix" } },
        { type: "toolCall", id: "a2", name: "plan_record", arguments: { action: "accept" } },
      ],
    },
    { content: [{ type: "text", text: "accepted" }] },
  ]);
  await f.session.prompt("自动 Code Review 后原地补修并复验，再发起人工验收");
  await new Promise((r) => setImmediate(r));
  await f.session.waitForIdle();
  assert.equal(f.toolResults.find((r) => r.tool === "write")?.isError, false, "write must remain allowed during execution auto-review fix window");
  assert.equal(f.toolResults.find((r) => r.tool === "plan_record")?.isError, false, "verify must remain allowed during execution auto-review fix window");
  assert.equal(f.panels.length, 3, "second accept should open human acceptance panel");

  // 4. Turning off autoReview via /plan settings skips auto-review
  const pLight = create("关闭自动评审测试", f.cwd, "local");
  pLight.status = "design_pending";
  pLight.documents.design = join(f.cwd, "design2.md");
  writeFileSync(pLight.documents.design, "# Design 2\n");
  save(pLight);
  f.answers.push("阶段自动评审：开启（Warp 只读成员）", "关闭阶段自动评审");
  await f.session.prompt("/plan settings");
  await f.session.prompt(`/plan resume ${pLight.id.slice(0, 8)}`);
  f.panels.length = 0;
  f.answers.push("暂不继续");
  mockTurns(f.session, [
    { content: [{ type: "toolCall", id: "d3", name: "plan_record", arguments: { action: "request_design", scope: "跳过自动评审" } }] },
    { content: [{ type: "text", text: "ok" }] },
  ]);
  await f.session.prompt("直接人工评审");
  await new Promise((r) => setImmediate(r));
  await f.session.waitForIdle();
  assert.equal(f.panels.length, 1, "turning off autoReview should go directly to human panel");
});

test("/plan settings review model dropdown prefers scoped-models (enabledModels)", async (t) => {
  const f = await setupSession(t, {
    withWarp: true,
    enabledModels: ["openai-codex/gpt-6.2-sol", "openai-codex/gpt-6.3-astra:high"],
  });
  f.answers.push(
    "深度评审模型：跟随当前模型",
    "选择评审模型（从可用模型中选择或手输）",
    "openai-codex/gpt-6.2-sol",
  );
  await f.session.prompt("/plan settings");
  const modelPanel = f.panels.at(-1) ?? "";
  assert.match(modelPanel, /scoped-models/);
  assert.match(modelPanel, /openai-codex\/gpt-6\.2-sol/);
  assert.match(modelPanel, /openai-codex\/gpt-6\.3-astra:high/);
  assert.doesNotMatch(modelPanel, /openai\/gpt-4o/);
  assert.match(f.notes.at(-1) ?? "", /openai-codex\/gpt-6\.2-sol/);
});

test("plan_document 支持 sections 批量更新多个章节并只递增一次设计版本", async (t) => {
  const f = await setupSession(t, { withWarp: false });
  const p = create("批量改章节测试", f.cwd, "local");
  p.status = "planning";
  save(p);
  await f.session.prompt(`/plan resume ${p.id.slice(0, 8)}`);

  mockTurns(f.session, [
    {
      content: [
        {
          type: "toolCall",
          id: "b1",
          name: "plan_document",
          arguments: { kind: "design", content: "# 方案\n\n## 1. 背景\n\n旧背景\n\n## 2. 接口\n\n旧接口\n" },
        },
        {
          type: "toolCall",
          id: "b2",
          name: "plan_document",
          arguments: {
            kind: "design",
            sections: [
              { section: "1. 背景", content: "新背景" },
              { section: "2. 接口", content: "新接口" },
            ],
          },
        },
      ],
    },
    { content: [{ type: "text", text: "updated" }] },
  ]);
  await f.session.prompt("保存并批量修订两节");
  await new Promise((r) => setImmediate(r));
  await f.session.waitForIdle();

  const errs = f.toolResults.filter((r) => r.isError);
  assert.equal(errs.length, 0, JSON.stringify(errs));
  const saved = readFileSync(join(f.agentDir, "pi-plan", "active", p.id, "design.md"), "utf8");
  assert.match(saved, /新背景/);
  assert.match(saved, /新接口/);
  assert.doesNotMatch(saved, /旧背景|旧接口/);
});

test("验收前 Code Review 补修闭环：checkpoint 不清零执行权、手动 /plan review 不重复触发自动评审", async (t) => {
  const f = await setupSession(t, { withWarp: true });
  const p = create("验收前评审补修闭环", f.cwd, "local");
  p.status = "ready";
  p.scope = "仅修改本地文件并验证";
  p.milestones = [{ name: "实现核心逻辑" }];
  save(p);
  await f.session.prompt(`/plan resume ${p.id.slice(0, 8)}`);

  // 1. 授权执行并完成里程碑 -> 进入待验收
  f.answers.push("确认并执行");
  mockTurns(f.session, [
    {
      content: [
        { type: "toolCall", id: "e1", name: "plan_record", arguments: { action: "request_execution", scope: "仅修改本地文件并验证" } },
        { type: "toolCall", id: "v1", name: "plan_record", arguments: { action: "verify", index: 1, evidence: "首次验证通过" } },
      ],
    },
    { content: [{ type: "text", text: "verified" }] },
  ]);
  await f.session.prompt("执行并验证");
  await new Promise((r) => setImmediate(r));
  await f.session.waitForIdle();
  assert.equal(load(p.id).status, "acceptance_pending");

  // 2. 用户手动触发 /plan review -> 深度源码评审（execution）
  // 应同步标记 autoReviewed.execution = true，且保留执行权；随后 checkpoint 不得清零 executing
  f.toolResults.length = 0;
  f.panels.length = 0;
  f.answers.push("深度源码评审（Warp 只读成员）");
  mockTurns(f.session, [
    {
      content: [
        { type: "toolCall", id: "c1", name: "plan_record", arguments: { action: "checkpoint", next: "核实评审意见并直接补修" } },
        { type: "toolCall", id: "w1", name: "write", arguments: { path: "patched.txt", content: "ok" } },
        { type: "toolCall", id: "v2", name: "plan_record", arguments: { action: "verify", index: 1, evidence: "补修后复验通过" } },
      ],
    },
    { content: [{ type: "text", text: "fixed after manual review" }] },
  ]);
  await f.session.prompt("/plan review");
  await new Promise((r) => setImmediate(r));
  await f.session.waitForIdle();

  assert.equal(load(p.id).autoReviewed?.execution, true, "manual /plan review should set autoReviewed.execution");
  const writeRes = f.toolResults.find((r) => r.tool === "write");
  assert.equal(writeRes?.isError, false, `write should succeed after checkpoint in 待验收 review fix window: ${JSON.stringify(writeRes)}`);
  const verifyRes = f.toolResults.filter((r) => r.tool === "plan_record").at(-1);
  assert.equal(verifyRes?.isError, false, `verify should succeed in 待验收 review fix window: ${JSON.stringify(verifyRes)}`);

  // 3. 补修后调用 accept：直接打开人工验收面板，不再重复触发自动 Code Review
  f.toolResults.length = 0;
  f.panels.length = 0;
  f.answers.push("验收并结项并应用以上变更");
  mockTurns(f.session, [
    { content: [{ type: "toolCall", id: "a1", name: "plan_record", arguments: { action: "accept" } }] },
    { content: [{ type: "text", text: "accepted" }] },
  ]);
  await f.session.prompt("发起验收");
  await new Promise((r) => setImmediate(r));
  await f.session.waitForIdle();
  assert.equal(f.panels.length, 1, "accept after manual /plan review must open human panel directly");
  assert.match(f.toolResults[0].result.content[0].text, /已验收并归档本地规划/);
});

test("无原会话授权时从待验收恢复执行不死锁，且执行中暂停态提示词不诱导重写计划", async (t) => {
  // 1. 校验 instructions(p, false) 在 status=执行中 时给出恢复执行提示，而非编写实施计划提示
  const paused = create("恢复执行提示校验", "/tmp/demo", "local");
  paused.status = "executing";
  paused.milestones = [{ name: "M1", evidence: "已验" }];
  const pausedPrompt = instructions(paused, false);
  assert.match(pausedPrompt, /request_execution/);
  assert.doesNotMatch(pausedPrompt, /作为实施负责人，按已确认的技术方案组织可验证的实施计划/);

  // 2. 模拟会话重启（无 grant）后恢复一个处于待验收、全部里程碑已验证的规划
  const f = await setupSession(t, { withWarp: false });
  const p = create("重启后待验收补修", f.cwd, "local");
  p.status = "acceptance_pending";
  p.scope = "仅修改本地测试与源码";
  p.milestones = [{ name: "核心实现", evidence: "原验证通过" }];
  save(p);
  await f.session.prompt(`/plan resume ${p.id.slice(0, 8)}`);

  // 路径 A：通过 accept 选择「回到执行模式补充验证」后，无原 grant 时直接二次确认原 scope 并进入执行模式
  f.answers.push("回到执行模式补充验证", "确认并执行");
  mockTurns(f.session, [
    {
      content: [
        { type: "toolCall", id: "a1", name: "plan_record", arguments: { action: "accept" } },
        { type: "toolCall", id: "w1", name: "write", arguments: { path: "after-resume.txt", content: "ok" } },
      ],
    },
    { content: [{ type: "text", text: "resumed and fixed" }] },
  ]);
  await f.session.prompt("回到执行模式补修");
  await new Promise((r) => setImmediate(r));
  await f.session.waitForIdle();
  assert.equal(f.toolResults[0].isError, false, JSON.stringify(f.toolResults[0]));
  assert.match(f.toolResults[0].result.content[0].text, /已重新核对范围并回到执行模式/);
  assert.equal(f.toolResults[1].isError, false, `write should succeed after reconfirming scope: ${JSON.stringify(f.toolResults[1])}`);

  // 路径 B：再次模拟重启（无 grant）且全部里程碑已验证，直接调用 request_execution 也能恢复执行
  const p2 = create("重启后直接 request_execution", f.cwd, "local");
  p2.status = "acceptance_pending";
  p2.scope = "仅修改本地测试与源码";
  p2.milestones = [{ name: "核心实现", evidence: "原验证通过" }];
  save(p2);
  await f.session.prompt(`/plan resume ${p2.id.slice(0, 8)}`);

  f.toolResults.length = 0;
  f.answers.push("确认并执行");
  mockTurns(f.session, [
    {
      content: [
        { type: "toolCall", id: "r1", name: "plan_record", arguments: { action: "request_execution", scope: "补修评审问题并复验" } },
        { type: "toolCall", id: "w2", name: "write", arguments: { path: "after-req.txt", content: "ok" } },
      ],
    },
    { content: [{ type: "text", text: "fixed via request_execution" }] },
  ]);
  await f.session.prompt("申请恢复执行补修");
  await new Promise((r) => setImmediate(r));
  await f.session.waitForIdle();
  assert.equal(f.toolResults[0].isError, false, JSON.stringify(f.toolResults[0]));
  assert.equal(f.toolResults[1].isError, false, JSON.stringify(f.toolResults[1]));
});

test("方案 B：design 允许 intent=revise、驳回后 ask 提示清理冲突决策、评审通过不因非阻断建议改稿", async (t) => {
  // 1. buildDeepReviewDispatchPrompt 包含无阻断通过不改稿提示
  const sample = create("提示词校验", "/tmp/demo", "local");
  sample.documents.design = "/tmp/demo/design.md";
  const autoPrompt = buildDeepReviewDispatchPrompt(sample, "design", undefined, { autoMode: true });
  assert.match(autoPrompt, /若评审结论为「通过」且无阻断级问题，原则上不因非阻断建议反复改稿/);

  // 2. design 已有正文时传入 intent: "revise" 不再报错，且驳回后 ask 附带冲突决策清理提示
  const f = await setupSession(t, { withWarp: false });
  const p = create("修订设计 intent 兼容", f.cwd, "local");
  p.decisions = ["旧决策：force 顺便清理角色绑定"];
  p.documents.design = join(f.agentDir, "pi-plan", "active", p.id, "design.md");
  mkdirSync(join(f.agentDir, "pi-plan", "active", p.id), { recursive: true });
  writeFileSync(p.documents.design, "# 旧方案\n");
  recordReview(p, "design", "rejected", "职责边界需调整");
  save(p);
  await f.session.prompt(`/plan resume ${p.id.slice(0, 8)}`);

  f.answers.push("仅移出目录，不动角色绑定");
  mockTurns(f.session, [
    {
      content: [
        {
          type: "toolCall",
          id: "ask1",
          name: "plan_record",
          arguments: {
            action: "ask",
            question: "确认 force 行为？",
            options: ["仅移出目录，不动角色绑定", "代调公司接口"],
          },
        },
        {
          type: "toolCall",
          id: "doc1",
          name: "plan_document",
          arguments: { kind: "design", intent: "revise", content: "# 修订后方案\n" },
        },
      ],
    },
    { content: [{ type: "text", text: "revised" }] },
  ]);
  await f.session.prompt("澄清并修订技术方案");
  await new Promise((r) => setImmediate(r));
  await f.session.waitForIdle();

  assert.equal(f.toolResults[0].isError, false, JSON.stringify(f.toolResults[0]));
  assert.match(f.toolResults[0].result.content[0].text, /替换清理冲突旧条目/);
  assert.equal(f.toolResults[1].isError, false, `design intent=revise should succeed: ${JSON.stringify(f.toolResults[1])}`);
  assert.match(readFileSync(p.documents.design, "utf8"), /修订后方案/);
});

test("三项交付：先派审，补修后先核对旧证据，显式沿用后仅增量复审一次", async (t) => {
  const f = await setupSession(t, { withWarp: true });
  execFileSync("git", ["init", "-q"], { cwd: f.cwd });
  const p = create("分项交付", f.cwd, "local");
  p.status = "ready";
  p.scope = "仅修改 app.ts 并验证";
  p.milestones = ["输入", "选靶", "测量"].map(name => ({ name }));
  save(p);
  await f.session.prompt(`/plan resume ${p.id.slice(0, 8)}`);
  const run = async (...args) => {
    f.toolResults.length = 0;
    mockTurns(f.session, [
      { content: args.map((input, i) => ({ type: "toolCall", id: `${input.action}-${i}`, name: "plan_record", arguments: input })) },
      { content: [{ type: "text", text: "done" }] },
    ]);
    await f.session.prompt(args[0].action);
    await f.session.waitForIdle();
    return f.toolResults.at(-1).result.content[0].text;
  };
  f.answers.push("确认并执行");
  assert.match(await run({ action: "request_execution", scope: p.scope }), /约定停点/);
  writeFileSync(join(f.cwd, "app.ts"), "v1");
  await run({ action: "verify", results: [1, 2].map(index => ({ index, evidence: "通过" })) });
  writeFileSync(join(f.cwd, "app.ts"), "v1.1");
  const first = await run({ action: "verify", index: 3, evidence: "测量通过" });
  assert.match(first, /自动深度源码评审/);
  assert.doesNotMatch(first.split("已触发阶段")[0], /accept/);
  assert.match(load(p.id).next, /评审.*输入、选靶.*verify\(reuse\)/);
  writeFileSync(join(f.cwd, "app.ts"), "v2");
  const fixed = await run({ action: "verify", affected: ["测量"], index: 3, evidence: "补修通过" });
  assert.match(fixed, /输入、选靶.*verify\(reuse\)/);
  assert.doesNotMatch(fixed, /plan_record accept/);
  const restored = load(p.id);
  assert.ok(instructions(restored, true).includes(restored.next));
  assert.ok(fixed.includes(restored.next));
  assert.equal(restored.milestones[0].reuse, undefined);
  assert.match(await run({ action: "verify", reuse: [1, 2].map(index => ({ index, reason: "仅测量脚本变更" })) }), /plan_record accept/);
  assert.match(await run({ action: "accept" }), /补修增量复审/);
  assert.equal(load(p.id).executionReviewRound, 2);
  f.panels.length = 0;
  f.answers.push("提出修改意见并补修");
  f.inputs.push("核对公共依赖");
  await run({ action: "accept" });
  assert.equal(f.panels.length, 1);
});

test("验收增强：代码变更触发增量复审、未变更不重审；支持提出修改意见原地补修与仅通过代码验收", async (t) => {
  const f = await setupSession(t, { withWarp: true });
  const git = (args) => execFileSync("git", args, { cwd: f.cwd, stdio: "ignore" });
  git(["init"]);
  git(["config", "user.email", "test@example.com"]);
  git(["config", "user.name", "Test"]);
  writeFileSync(join(f.cwd, "app.ts"), "export const v = 1;\n");
  git(["add", "."]);
  git(["commit", "-m", "init"]);

  const p = create("验收增量复审与解耦结项", f.cwd, "local");
  p.status = "ready";
  p.scope = "仅修改 app.ts 并验证";
  p.milestones = [{ name: "完成改动" }];
  save(p);
  await f.session.prompt(`/plan resume ${p.id.slice(0, 8)}`);

  // 1. 执行并完成验证 -> verify 完成全部里程碑直接触发首轮 Code Review
  f.answers.push("确认并执行");
  mockTurns(f.session, [
    {
      content: [
        { type: "toolCall", id: "e1", name: "plan_record", arguments: { action: "request_execution", scope: "仅修改 app.ts 并验证" } },
        { type: "toolCall", id: "w1", name: "write", arguments: { path: "app.ts", content: "export const v = 2;\n" } },
        { type: "toolCall", id: "v1", name: "plan_record", arguments: { action: "verify", index: 1, evidence: "首次通过" } },
      ],
    },
    { content: [{ type: "text", text: "round 1 review" }] },
  ]);
  await f.session.prompt("执行并完成验证");
  await new Promise((r) => setImmediate(r));
  await f.session.waitForIdle();
  assert.match(f.toolResults.at(-1).result.content[0].text, /自动深度源码评审（实施结果（验收前 Code Review））/);
  assert.equal(load(p.id).executionReviewRound, 1);

  // 2. 补修代码后再次 accept -> 检测到 diff 指纹变化，自动触发增量复审（第 2 轮）
  f.toolResults.length = 0;
  mockTurns(f.session, [
    {
      content: [
        { type: "toolCall", id: "w2", name: "write", arguments: { path: "app.ts", content: "export const v = 3;\n" } },
        { type: 'toolCall', id: 'stale', name: 'plan_record', arguments: {action:'accept'} },
        { type: 'toolCall', id: 'check-v3', name: 'plan_record', arguments: {action:'verify',index:1,evidence:'回读 v=3'} },
        { type: "toolCall", id: "a2", name: "plan_record", arguments: { action: "accept" } },
      ],
    },
    { content: [{ type: "text", text: "incremental review" }] },
  ]);
  await f.session.prompt("补修后再次验收");
  await new Promise((r) => setImmediate(r));
  await f.session.waitForIdle();
  assert.match(f.toolResults[1].result.content[0].text, /验证后代码已变/);
  assert.match(f.toolResults.at(-1).result.content[0].text, /补修增量复审/);
  assert.equal(load(p.id).executionReviewRound, 2);

  // 3. 增量复审无改动后 accept -> 直接进入人工验收面板，选择「提出修改意见并补修」原地回执行态
  f.toolResults.length = 0;
  f.panels.length = 0;
  f.answers.push("提出修改意见并补修");
  f.inputs.push("把 v 改成 4");
  mockTurns(f.session, [
    {
      content: [
        { type: "toolCall", id: "a3", name: "plan_record", arguments: { action: "accept" } },
        { type: "toolCall", id: "w3", name: "write", arguments: { path: "app.ts", content: "export const v = 4;\n" } },
        { type: "toolCall", id: "v3", name: "plan_record", arguments: { action: "verify", index: 1, affected: ['完成改动'], evidence: "改为 4 后通过" } },
      ],
    },
    { content: [{ type: "text", text: "fixed human feedback" }] },
  ]);
  await f.session.prompt("人工提修改意见并原地补修");
  await new Promise((r) => setImmediate(r));
  await f.session.waitForIdle();
  assert.equal(f.panels.length, 1, "human acceptance panel should open when diff unchanged");
  assert.equal(f.toolResults[1].isError, false, "write must succeed after human feedback without replan");
  assert.equal(load(p.id).status, "acceptance_pending");

  // 4. 修改 v=4 后再次 accept 触发第 3 轮增量复审；复审后无改动 accept -> 选择「通过代码验收（暂不归档）」
  f.toolResults.length = 0;
  mockTurns(f.session, [
    { content: [{ type: "toolCall", id: "a4", name: "plan_record", arguments: { action: "accept" } }] },
    { content: [{ type: "text", text: "round 3 incremental review" }] },
  ]);
  await f.session.prompt("触发第 3 轮增量复审");
  await new Promise((r) => setImmediate(r));
  await f.session.waitForIdle();
  assert.equal(load(p.id).executionReviewRound, 3);

  f.toolResults.length = 0;
  f.panels.length = 0;
  f.answers.push("通过代码验收（暂不归档，可继续提交/联调）");
  mockTurns(f.session, [
    { content: [{ type: "toolCall", id: "a5", name: "plan_record", arguments: { action: "accept" } }] },
    { content: [{ type: "text", text: "code accepted" }] },
  ]);
  await f.session.prompt("仅通过代码验收暂不归档");
  await new Promise((r) => setImmediate(r));
  await f.session.waitForIdle();
  assert.equal(f.panels.length, 1);
  assert.equal(load(p.id).codeAccepted, true);
  assert.equal(load(p.id).status, "acceptance_pending", "code-only acceptance keeps plan active for commit/staging");
  assert.match(f.toolResults[0].result.content[0].text, /已通过代码验收/);
});

test("防回归：/plan done 不提前锁死已完成态、终态提示不误导、/plan reopen 可退回补修、手动评审显式告知保留执行权", async (t) => {
  // 1. 终态 instructions() 不应 fall-through 到实施计划编写提示
  const donePlan = create("终态提示校验", "/tmp/demo", "local");
  donePlan.status = "completed";
  const donePrompt = instructions(donePlan, false);
  assert.match(donePrompt, /完成\/结项态/);
  assert.doesNotMatch(donePrompt, /作为实施负责人，按已确认的技术方案组织可验证的实施计划/);

  // 2. 手动执行期深度评审在保留执行权时明确禁止宣称只读态
  const manualPrompt = buildDeepReviewDispatchPrompt(donePlan, "execution", undefined, {
    autoMode: false,
    hasExecutionGrant: true,
  });
  assert.match(manualPrompt, /当前主控仍保留原执行授权/);
  assert.match(manualPrompt, /请勿宣称当前处于只读态/);

  // 3. 待验收态执行 /plan done：走 plan_record accept 而不直接写死 已完成（暂不结项后仍为待验收）
  const f = await setupSession(t, { withWarp: false });
  const p = create("done 不提前锁死测试", f.cwd, "local");
  p.status = "acceptance_pending";
  p.scope = "仅修改本地文件并验证";
  p.milestones = [{ name: "核心实现", evidence: "已通过" }];
  save(p);
  await f.session.prompt(`/plan resume ${p.id.slice(0, 8)}`);

  f.answers.push("暂不结项");
  mockTurns(f.session, [
    { content: [{ type: "toolCall", id: "a1", name: "plan_record", arguments: { action: "accept" } }] },
    { content: [{ type: "text", text: "deferred" }] },
  ]);
  await f.session.prompt("/plan done");
  await new Promise((r) => setImmediate(r));
  await f.session.waitForIdle();
  assert.equal(load(p.id).status, "acceptance_pending", "/plan done in 待验收 must not prematurely set status=已完成");

  // 4. 历史未归档的 已完成 任务：request_execution 给出明确提示，/plan reopen 确认后退回待验收并可恢复执行
  const stuck = create("未归档已完成任务恢复", f.cwd, "local");
  stuck.status = "completed";
  stuck.scope = "仅修改本地文件并验证";
  stuck.milestones = [{ name: "核心实现", evidence: "已通过" }];
  save(stuck);
  await f.session.prompt(`/plan resume ${stuck.id.slice(0, 8)}`);

  f.toolResults.length = 0;
  mockTurns(f.session, [
    { content: [{ type: "toolCall", id: "r1", name: "plan_record", arguments: { action: "request_execution", scope: "补修 P1" } }] },
    { content: [{ type: "text", text: "blocked clearly" }] },
  ]);
  await f.session.prompt("尝试在已完成态申请执行");
  await new Promise((r) => setImmediate(r));
  await f.session.waitForIdle();
  assert.equal(f.toolResults[0].isError, true);
  assert.match(f.toolResults[0].result.content[0].text, /当前规划已完成/);
  assert.match(f.toolResults[0].result.content[0].text, /\/plan reopen/);

  f.answers.push("确认");
  await f.session.prompt("/plan reopen");
  assert.equal(load(stuck.id).status, "acceptance_pending", "/plan reopen should restore unarchived completed plan to 待验收");

  f.toolResults.length = 0;
  f.answers.push("确认并执行");
  mockTurns(f.session, [
    {
      content: [
        { type: "toolCall", id: "r2", name: "plan_record", arguments: { action: "request_execution", scope: "补修 P1 并复验" } },
        { type: "toolCall", id: "w2", name: "write", arguments: { path: "reopened-fix.txt", content: "ok" } },
      ],
    },
    { content: [{ type: "text", text: "fixed after reopen" }] },
  ]);
  await f.session.prompt("退回后恢复执行并补修");
  await new Promise((r) => setImmediate(r));
  await f.session.waitForIdle();
  assert.equal(f.toolResults[0].isError, false, JSON.stringify(f.toolResults[0]));
  assert.equal(f.toolResults[1].isError, false, JSON.stringify(f.toolResults[1]));
});

test("request_design 精确区分未决问题与缺文档报错，且 replan 自动复审注入局部修订聚焦护栏", async (t) => {
  const f = await setupSession(t, { withWarp: true });
  const p = create("局部修订复审与精准报错测试", f.cwd, "local");
  p.status = "planning";
  p.questions = ["是否保留旧接口兼容？"];
  save(p);
  await f.session.prompt(`/plan resume ${p.id.slice(0, 8)}`);

  mockTurns(f.session, [
    {
      content: [
        { type: "toolCall", id: "d1", name: "plan_document", arguments: { kind: "design", content: "# 方案\n\n## 1. 目标\n\n改造入口" } },
        { type: "toolCall", id: "rd1", name: "plan_record", arguments: { action: "request_design", scope: "提交确认" } },
      ],
    },
    { content: [{ type: "text", text: "blocked by open questions" }] },
  ]);
  await f.session.prompt("有未决问题时保存方案并尝试发起确认");
  await new Promise((r) => setImmediate(r));
  await f.session.waitForIdle();

  assert.equal(f.toolResults[0].isError, false);
  assert.match(f.toolResults[0].result.content[0].text, /当前仍有 1 条未决问题（如：是否保留旧接口兼容？）/);
  assert.equal(f.toolResults[1].isError, true);
  assert.match(f.toolResults[1].result.content[0].text, /当前仍有 1 条未决问题（如：是否保留旧接口兼容？）/);

  // 模拟执行中 replan(target: "plan") 后重新 propose，自动复审提示包应携带局部修订复审聚焦说明
  const p2 = create("replan 聚焦复审测试", f.cwd, "local");
  p2.status = "executing";
  await localDocument(p2, "design", "# Design\n\n## 1. 目标\n\n验证探针\n");
  await localDocument(
    p2,
    "plan",
    "# 实施计划\n\n## 1. 里程碑\n\n- M1：验证指针释放探针\n\n## 2. 改动\n\n- `src/probe.ts`\n\n## 3. 验证\n\n```sh\nnode --test\n```\n\n## 4. 回滚边界\n\n仅测试文件改动。\n",
  );
  p2.milestones = [{ name: "M1：验证指针释放探针" }];
  p2.autoReviewed = { design: true, plan: true };
  save(p2);
  await f.session.prompt(`/plan resume ${p2.id.slice(0, 8)}`);

  f.toolResults.length = 0;
  mockTurns(f.session, [
    {
      content: [
        { type: "toolCall", id: "rp1", name: "plan_record", arguments: { action: "replan", target: "plan", next: "仅修订 Step 1 指针释放探针验证方法" } },
        { type: "toolCall", id: "pl1", name: "plan_document", arguments: { kind: "plan", intent: "revise", section: "2. 改动", content: "- `src/probe.ts`：改用真实 pointerId 探针" } },
        { type: "toolCall", id: "pr1", name: "plan_record", arguments: { action: "propose", milestones: ["M1：验证指针释放探针"], scope: "仅运行隔离探针测试" } },
      ],
    },
    { content: [{ type: "text", text: "focused replan review triggered" }] },
  ]);
  await f.session.prompt("replan 后重新提交实施计划");
  await new Promise((r) => setImmediate(r));
  await f.session.waitForIdle();

  const proposeRes = f.toolResults.at(-1);
  assert.equal(proposeRes.isError, false, JSON.stringify(proposeRes));
  assert.match(proposeRes.result.content[0].text, /实施计划（局部修订复审）/);
  assert.match(proposeRes.result.content[0].text, /局部修订复审聚焦.*仅修订 Step 1 指针释放探针验证方法/);
});

test("PoC 预研模式注入防膨胀护栏，且执行期多次 replan 达到自动评审上限后直达人工面板", async (t) => {
  const f = await setupSession(t, { withWarp: true });
  const p = create("PoC 防膨胀与自动评审熔断测试", f.cwd, "local");
  p.charter = { mode: "poc" };
  p.status = "executing";
  p.hasExecuted = true;
  p.autoReviewed = { design: true, plan: true };
  p.autoReviewRounds = { design: 2, plan: 2 };
  await localDocument(p, "design", "# PoC Design\n\n## 1. 目标\n\n本地对照实验\n");
  await localDocument(
    p,
    "plan",
    "# 实施计划\n\n## 1. 里程碑\n\n- M1：本地实验验证\n\n## 2. 改动\n\n- `src/exp.ts`\n\n## 3. 验证\n\n```sh\nnode --test\n```\n\n## 4. 回滚边界\n\n仅实验目录。\n",
  );
  p.milestones = [{ name: "M1：本地实验验证" }];
  save(p);

  // 1. 验证 PoC 模式在评审任务包与派发提示中均注入防膨胀护栏
  const brief = buildDeepReviewBrief(p, "design", { replanFocus: "切换至共享浏览器" });
  assert.match(brief, /PoC 预研防膨胀护栏/);
  assert.match(brief, /严禁以生产级安全加固/);
  const dispatch = buildDeepReviewDispatchPrompt(p, "design", undefined, { autoMode: true, replanFocus: "切换至共享浏览器" });
  assert.match(dispatch, /PoC 防膨胀守则/);

  // 2. 验证执行期已达 2 轮自动评审上限时，再次 replan(target=plan) + propose 跳过自动外部评审，直达人工审核面板
  await f.session.prompt(`/plan resume ${p.id.slice(0, 8)}`);
  f.answers.push("确认计划并执行");
  f.toolResults.length = 0;
  f.panels.length = 0;
  mockTurns(f.session, [
    {
      content: [
        { type: "toolCall", id: "rp_cap", name: "plan_record", arguments: { action: "replan", target: "plan", next: "再次局部调整探针参数", docImpact:[{docPath:p.documents.design,unchangedReason:'设计不变'},{docPath:p.documents.plan,sections:['2. 改动']}] } },
        { type: "toolCall", id: "pl_cap", name: "plan_document", arguments: { kind: "plan", intent: "revise", section: "2. 改动", content: "- `src/exp.ts`：补充探针字段" } },
        { type: "toolCall", id: "pr_cap", name: "plan_record", arguments: { action: "propose", milestones: ["M1：本地实验验证"], scope: "仅修改 src/exp.ts 并运行单测" } },
      ],
    },
    { content: [{ type: "text", text: "human panel reached directly" }] },
  ]);
  await f.session.prompt("二次局部 replan 后重新提审");
  await new Promise((r) => setImmediate(r));
  await f.session.waitForIdle();

  assert.equal(f.toolResults.at(-1).isError, false, JSON.stringify(f.toolResults.at(-1)));
  assert.equal(f.panels.length, 1, "repeated mid-execution replan beyond cap should go directly to human panel");
  assert.match(f.panels[0], /实施计划评审/);
  assert.equal(load(p.id).status, "executing");
});
