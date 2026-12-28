import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { create, save } from "../src/state.ts";
import { findStaleVerifiedMilestones, formatAcceptanceCard } from "../src/risk.ts";
import { logWarpEvent, scorecardReport } from "../src/diagnostics.ts";

test("p1: formatAcceptanceCard flags verified milestones as stale when workspace fingerprint changes", () => {
  const p = create("实现缓存刷新机制", "/tmp/demo", "local");
  p.milestones = [
    { name: "核心逻辑实现", evidence: "npm test passed", verifiedFingerprint: "aaaa1111bbbb2222" },
    { name: "边界回归测试", evidence: "edge tests passed", verifiedFingerprint: "cccc3333dddd4444" },
  ];

  assert.deepEqual(findStaleVerifiedMilestones(p, "aaaa1111bbbb2222"), ["边界回归测试"]);

  const card = formatAcceptanceCard(p, undefined, "eeee5555ffff6666");
  assert.match(card, /验证时效：⚠️ 2 项里程碑在验证通过后工作区代码发生变化/);
  assert.match(card, /核心逻辑实现 — ✓ npm test passed \[⚠️ 验证后代码已变，建议复验\]/);
  assert.match(card, /边界回归测试 — ✓ edge tests passed \[⚠️ 验证后代码已变，建议复验\]/);
});

test("p1: scorecardReport aggregates cross-package warp collaboration telemetry", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-plan-scorecard-"));
  const agentDir = join(dir, "agent");
  mkdirSync(agentDir, { recursive: true });
  const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  t.after(() => {
    if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
    rmSync(dir, { recursive: true, force: true });
  });

  const p = create("多成员调研与评审", "/tmp/demo", "local");
  save(p);

  logWarpEvent(p, "report:reviewer", "ok", "completed", {
    durationMs: 12_000,
    totalTokens: 4500,
    cost: 0.0125,
    toolCalls: 6,
    turns: 3,
  });
  logWarpEvent(p, "report:scout", "error", "失败", {
    durationMs: 8_000,
    totalTokens: 1500,
    cost: 0.0045,
    toolCalls: 2,
    turns: 1,
  });

  const report = scorecardReport();
  assert.match(report, /多 Agent 协作（近 30 天）：共 2 次（正常 1 \/ 异常 1 · 平均耗时 10s · 累计 6,000 tokens · 估算 \$0\.0170）/);
});
