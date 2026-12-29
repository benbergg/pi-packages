import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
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
import { create, load, localDocument, save } from "../src/state.ts";
import {
  checkWriteCapability,
  evaluateGovernanceBudget,
  formatCapabilityGrant,
  formatNormalizedVerdictBanner,
  matchGrantPath,
  normalizeReviewVerdict,
  resolveGovernancePolicy,
} from "../src/governance.ts";
import { PI_EVENTS, PROTOCOL_VERSION } from "../../pi-protocol/index.ts";

async function setupSession(t, { withWarp = true } = {}) {
  const tmp = mkdtempSync(join(tmpdir(), "plan-p0-gov-"));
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
    if (ev.type === "tool_execution_end") toolResults.push({ id: ev.toolCallId, tool: ev.toolName, isError: ev.isError, result: ev.result });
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

test("P0-1: resolveGovernancePolicy classifies L1 (PoC/light), L2 (standard), and L3 (deep/sensitive)", () => {
  const poc = create("视觉定位 PoC", "/tmp/demo", "local");
  poc.charter = { mode: "poc" };
  assert.equal(resolveGovernancePolicy(poc).tier, "L1");
  assert.equal(resolveGovernancePolicy(poc).maxDesignPlanReviews, 1);
  assert.equal(resolveGovernancePolicy(poc).allowReplanAutoReview, false);

  const std = create("常规功能开发", "/tmp/demo", "local");
  assert.equal(resolveGovernancePolicy(std).tier, "L2");
  assert.equal(resolveGovernancePolicy(std).maxDesignPlanReviews, 3);

  const sensitive = create("支付权限改造", "/tmp/demo", "local");
  sensitive.grantSpec = { writeGlobs: ["packages/auth/**"] };
  assert.equal(resolveGovernancePolicy(sensitive).tier, "L3");

  const deep = create("深度重构", "/tmp/demo", "local");
  deep.depth = "deep";
  assert.equal(resolveGovernancePolicy(deep).tier, "L3");
});

test("P0-2: matchGrantPath and checkWriteCapability enforce writeGlobs, forbiddenPaths, and cwd bounds", () => {
  assert.equal(matchGrantPath("packages/vortex-bench/src/a.ts", "packages/vortex-bench/**"), true);
  assert.equal(matchGrantPath("packages/mcp/src/server.ts", "packages/vortex-bench/**"), false);
  assert.equal(matchGrantPath("packages/vortex-bench/src/a.ts", "packages/vortex-bench"), true);

  const grant = {
    writeGlobs: ["packages/vortex-bench/**"],
    forbiddenPaths: ["packages/vortex-bench/baseline/**"],
    allowBash: true,
    externalPolicy: "none",
  };
  assert.equal(checkWriteCapability("/repo", "packages/vortex-bench/src/hybrid/run.ts", grant), undefined);
  assert.match(checkWriteCapability("/repo", "packages/mcp/src/server.ts", grant) ?? "", /超出已授权写入目录/);
  assert.match(checkWriteCapability("/repo", "packages/vortex-bench/baseline/b.json", grant) ?? "", /命中禁止修改路径/);
  assert.match(checkWriteCapability("/repo", "../outside.txt", grant) ?? "", /授权工作目录/);
  assert.match(formatCapabilityGrant(grant), /写入白名单.*禁止路径.*外发策略/);
});

test("P0-3: normalizeReviewVerdict downgrades non-redline PoC blocking items and forces pass when 0 remain", () => {
  const raw = {
    verdict: "revise",
    summary: "发现 1 项极端断链防御建议",
    blocking: [
      {
        category: "gap",
        fileLine: "browser.ts:120",
        counterexample: "桥静默断开后以同一 ID 恢复可能漏检",
        minFix: "改造生产 MCP 客户端透传 notice",
      },
    ],
  };

  const l1 = normalizeReviewVerdict(raw, "L1");
  assert.equal(l1.effectiveVerdict, "pass");
  assert.equal(l1.blocking.length, 0);
  assert.equal(l1.downgraded.length, 1);
  assert.match(formatNormalizedVerdictBanner(l1), /已自动归一为通过/);

  const l2 = normalizeReviewVerdict(raw, "L2");
  assert.equal(l2.effectiveVerdict, "revise");
  assert.equal(l2.blocking.length, 1);

  const l1WithRedline = normalizeReviewVerdict(
    {
      verdict: "revise",
      summary: "会破坏生产代码",
      blocking: [
        {
          category: "bug",
          fileLine: "server.ts:42",
          counterexample: "修改了生产默认路由",
          minFix: "移回 bench 内部",
          pocRedline: "breaks_prod",
        },
      ],
    },
    "L1",
  );
  assert.equal(l1WithRedline.effectiveVerdict, "revise");
  assert.equal(l1WithRedline.blocking.length, 1);
});

test("P0 end-to-end: CapabilityGrant deterministically enforces writeGlobs/forbiddenPaths/allowBash during execution", async (t) => {
  const f = await setupSession(t, { withWarp: false });
  const p = create("结构化权限守卫测试", f.cwd, "local");
  p.status = "ready";
  p.milestones = [{ name: "M1：在 bench 内实现并验证" }];
  save(p);
  await f.session.prompt(`/plan resume ${p.id.slice(0, 8)}`);

  f.answers.push("确认并执行");
  mockTurns(f.session, [
    {
      content: [
        {
          type: "toolCall",
          id: "req1",
          name: "plan_record",
          arguments: {
            action: "request_execution",
            scope: "仅在 packages/bench 内开发，禁止修改 packages/prod 且禁止 Bash",
            grantSpec: {
              writeGlobs: ["packages/bench/**"],
              forbiddenPaths: ["packages/bench/frozen/**"],
              allowBash: false,
              externalPolicy: "none",
            },
          },
        },
      ],
    },
    {
      content: [
        { type: "toolCall", id: "w_ok", name: "write", arguments: { path: "packages/bench/exp.ts", content: "export const ok = 1;\n" } },
        { type: "toolCall", id: "w_out", name: "write", arguments: { path: "packages/prod/app.ts", content: "bad" } },
        { type: "toolCall", id: "w_forb", name: "write", arguments: { path: "packages/bench/frozen/lock.json", content: "{}" } },
        { type: "toolCall", id: "b_no", name: "bash", arguments: { command: "echo hi" } },
      ],
    },
    { content: [{ type: "text", text: "done" }] },
  ]);

  await f.session.prompt("申请结构化执行授权并测试边界");
  await new Promise((r) => setImmediate(r));
  await f.session.waitForIdle();

  assert.match(f.panels[0], /结构化权限边界：写入白名单：packages\/bench\/\*\*/);
  const byId = new Map(f.toolResults.map((r) => [r.id, r]));
  assert.equal(byId.get("req1")?.isError, false, "request_execution should succeed");
  assert.equal(byId.get("w_ok")?.isError, false, `write inside writeGlobs must succeed: ${JSON.stringify(byId.get("w_ok"))}`);
  assert.equal(byId.get("w_out")?.isError, true, "write outside writeGlobs must be blocked");
  assert.match(byId.get("w_out")?.result.content[0].text ?? "", /超出已授权写入目录/);
  assert.equal(byId.get("w_forb")?.isError, true, "write to forbiddenPaths must be blocked");
  assert.match(byId.get("w_forb")?.result.content[0].text ?? "", /命中禁止修改路径/);
  assert.equal(byId.get("b_no")?.isError, true, "bash must be blocked when allowBash=false");
  assert.match(byId.get("b_no")?.result.content[0].text ?? "", /未允许执行 Bash/);
});

test("P0 end-to-end: L1 PoC caps total auto-reviews at 1 and replan circuit breaker prevents infinite loops", async (t) => {
  const f = await setupSession(t, { withWarp: true });
  const p = create("PoC 评审上限与熔断测试", f.cwd, "local");
  p.charter = { mode: "poc" };
  p.status = "plan_ready";
  p.governance = { autoReviewCount: 1, replanCount: 2, totalCostUsd: 9.5 };
  await localDocument(p, "design", "# PoC Design\n\n## 1. 目标\n\n验证 Marks\n");
  await localDocument(
    p,
    "plan",
    "# 实施计划\n\n## 1. 里程碑\n\n- M1：本地验证\n\n## 2. 改动\n\n- `src/a.ts`\n\n## 3. 验证\n\n```sh\nnode --test\n```\n\n## 4. 回滚边界\n\n仅 bench。\n",
  );
  p.milestones = [{ name: "M1：本地验证" }];
  save(p);
  assert.equal(evaluateGovernanceBudget(p).exceeded, true);

  await f.session.prompt(`/plan resume ${p.id.slice(0, 8)}`);

  // 1. Because autoReviewCount is already 1 (L1 cap = 1), propose must skip auto-review and go straight to human panel
  f.answers.push("确认计划并执行");
  mockTurns(f.session, [
    {
      content: [
        {
          type: "toolCall",
          id: "p1",
          name: "plan_record",
          arguments: { action: "propose", milestones: ["M1：本地验证"], scope: "仅修改 src/a.ts" },
        },
      ],
    },
    { content: [{ type: "text", text: "executed" }] },
  ]);
  await f.session.prompt("提交计划");
  await new Promise((r) => setImmediate(r));
  await f.session.waitForIdle();
  assert.equal(f.panels.length, 1, "L1 PoC at 1 auto-review must skip second auto-review");
  assert.match(f.panels[0], /实施计划评审/);
  assert.equal(load(p.id).status, "executing");

  // 2. Now replanCount=2 (>= L1 maxTotalReplans=2): calling replan triggers convergence circuit breaker panel!
  f.panels.length = 0;
  f.toolResults.length = 0;
  f.answers.push("冻结当前方案，按现有计划继续推进");
  mockTurns(f.session, [
    {
      content: [
        {
          type: "toolCall",
          id: "rp_cb",
          name: "plan_record",
          arguments: { action: "replan", target: "design", next: "再改一版方案" },
        },
      ],
    },
    { content: [{ type: "text", text: "frozen" }] },
  ]);
  await f.session.prompt("再次尝试 replan");
  await new Promise((r) => setImmediate(r));
  await f.session.waitForIdle();

  assert.equal(f.panels.length, 1, "circuit breaker panel should appear");
  assert.match(f.panels[0], /治理预算与收敛熔断/);
  assert.match(f.toolResults[0].result.content[0].text, /已冻结当前方案/);
  assert.equal(load(p.id).status, "executing", "freezing must keep current plan status");
});
