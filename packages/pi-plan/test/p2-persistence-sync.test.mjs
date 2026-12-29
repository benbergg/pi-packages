import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { create, createChild, load, save, summary, syncChildCompletionToParent } from "../src/state.ts";
import { clearAdvisoryState, loadAdvisoryState, saveAdvisoryState } from "../src/runtime/advisory-store.ts";

test("p2: advisory-store persists and restores advisoryGrant with extracted ledgers", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-plan-advisory-store-"));
  const agentDir = join(dir, "agent");
  mkdirSync(agentDir, { recursive: true });
  const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  t.after(() => {
    if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
    rmSync(dir, { recursive: true, force: true });
  });

  const p = create("探索多代理编排演进", "/tmp/repo", "local");
  save(p);

  const members = new Map([
    [
      "architect",
      {
        spec: { name: "architect", role: "架构专家", focus: "稳定性与协议" },
        brief: "brief-body",
        status: "reported",
        taskId: "t-1",
        extracted: {
          member: "architect",
          sources: ["https://example.com/rfc"],
          codeRefs: ["packages/pi-warp/src/team.ts:10-20"],
          risks: ["屏障无超时可能死锁"],
          unverified: [],
        },
      },
    ],
  ]);

  saveAdvisoryState(p.id, {
    cwd: "/tmp/repo",
    scope: "全仓架构会诊",
    mode: "advisory",
    names: new Set(["architect"]),
    tools: new Set(["mcp__vortex"]),
    members,
    barrier: false,
  });

  const restored = loadAdvisoryState(p.id, "/tmp/repo");
  assert.ok(restored);
  assert.equal(restored.mode, "advisory");
  assert.equal(restored.tools.has("mcp__vortex"), true);
  assert.equal(restored.members.get("architect")?.extracted?.sources[0], "https://example.com/rfc");
  assert.equal(loadAdvisoryState(p.id, "/tmp/other-repo"), undefined);

  clearAdvisoryState(p.id);
  assert.equal(loadAdvisoryState(p.id, "/tmp/repo"), undefined);
});

test("p2: syncChildCompletionToParent flows child decisions & verdict back to active parent and summary shows child questions", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-plan-parent-sync-"));
  const agentDir = join(dir, "agent");
  mkdirSync(agentDir, { recursive: true });
  const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  t.after(() => {
    if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
    rmSync(dir, { recursive: true, force: true });
  });

  const parent = create("平台架构升级", "/tmp/repo", "local");
  parent.decisions = ["保留旧协议 v1 兼容"];
  save(parent);

  const child1 = createChild(parent, { title: "网关改造", goal: "拆分网关鉴权层" });
  child1.questions = ["是否开启灰度开关？"];
  save(child1);

  parent.workstreams = [{ title: "网关改造", goal: "拆分网关鉴权层", planId: child1.id }];
  save(parent);

  assert.match(summary(parent), /待决 1/);

  child1.questions = [];
  child1.decisions.push("鉴权层改用无状态 JWT + 短期吊销黑名单");
  child1.charter = { verdict: "adopt", verdictNote: "压测 P99 降低 35%" };
  child1.status = "completed";
  save(child1);

  assert.equal(syncChildCompletionToParent(child1), true);
  // Idempotent on duplicate sync
  assert.equal(syncChildCompletionToParent(child1), false);

  const reloadedParent = load(parent.id);
  assert.equal(reloadedParent.decisions.length, 2);
  assert.match(reloadedParent.decisions[1], /子规划「网关改造」.*已完成/);
  assert.match(reloadedParent.decisions[1], /采纳推广（压测 P99 降低 35%）/);
  assert.match(reloadedParent.decisions[1], /鉴权层改用无状态 JWT/);
});
