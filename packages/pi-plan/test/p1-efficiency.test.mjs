import test from "node:test";
import assert from "node:assert/strict";
import { create } from "../src/state.ts";
import {
  DEFAULT_COMPACT_THRESHOLD_RATIO,
  formatUnstructuredReviewReminder,
  resolveGovernancePolicy,
  shouldStageCompact,
} from "../src/governance.ts";
import { instructions } from "../src/policy.ts";
import { record } from "../src/record.ts";
import { buildDeepReviewDispatchPrompt } from "../src/review.ts";

test("P1-1: shouldStageCompact skips premature compaction below 55% context window and triggers above threshold", () => {
  assert.equal(DEFAULT_COMPACT_THRESHOLD_RATIO, 0.55);

  // Production setting (keep=20K, window=200K -> 55% = 110K): 88K tokens must skip compaction
  assert.equal(
    shouldStageCompact({
      totalTokens: 88_000,
      nonSummaryTailTokens: 25_000,
      keepRecentTokens: 20_000,
      contextWindow: 200_000,
    }),
    false,
  );

  // Above 55% (115K / 200K) with enough tail tokens: triggers compaction
  assert.equal(
    shouldStageCompact({
      totalTokens: 115_000,
      nonSummaryTailTokens: 25_000,
      keepRecentTokens: 20_000,
      contextWindow: 200_000,
    }),
    true,
  );

  // Custom threshold ratio (0.70): 120K / 200K (60%) skips
  assert.equal(
    shouldStageCompact({
      totalTokens: 120_000,
      nonSummaryTailTokens: 25_000,
      keepRecentTokens: 20_000,
      contextWindow: 200_000,
      thresholdRatio: 0.7,
    }),
    false,
  );

  // Micro keepRecentTokens (< 1000, e.g. synthetic tests) still triggers when tail >= keep
  assert.equal(
    shouldStageCompact({
      totalTokens: 400,
      nonSummaryTailTokens: 100,
      keepRecentTokens: 30,
      contextWindow: 128_000,
    }),
    true,
  );

  // Not enough tail tokens to compact: always skips
  assert.equal(
    shouldStageCompact({
      totalTokens: 180_000,
      nonSummaryTailTokens: 10_000,
      keepRecentTokens: 20_000,
      contextWindow: 200_000,
    }),
    false,
  );
});

test("P1-4: buildDeepReviewDispatchPrompt defaults to headless for PoC, respects launchMode override, and hints warm agent_assign reuse", () => {
  const poc = create("PoC 视觉定位", "/tmp/demo", "local");
  poc.charter = { mode: "poc" };
  const pocPrompt = buildDeepReviewDispatchPrompt(poc, "design", undefined, { autoMode: true });
  assert.match(pocPrompt, /headless: true/);
  assert.doesNotMatch(pocPrompt, /split: true/);

  const std = create("常规业务改造", "/tmp/demo", "local");
  const stdDefault = buildDeepReviewDispatchPrompt(std, "design", undefined, { autoMode: true });
  assert.match(stdDefault, /split: true/);

  const stdHeadless = buildDeepReviewDispatchPrompt(std, "plan", undefined, {
    autoMode: true,
    launchMode: "headless",
    replanFocus: "调整单测步骤",
  });
  assert.match(stdHeadless, /headless: true/);
  assert.match(stdHeadless, /agent_assign/);
});

test("P1-5: L1 PoC/轻量 exempts execution auto-review and unstructured review fallback enforces PoC redlines", () => {
  const poc = create("PoC 视觉定位", "/tmp/demo", "local");
  poc.charter = { mode: "poc" };
  const pocPolicy = resolveGovernancePolicy(poc);
  assert.equal(pocPolicy.tier, "L1");
  assert.equal(pocPolicy.allowExecutionAutoReview, false);

  const l1Reminder = formatUnstructuredReviewReminder(pocPolicy);
  assert.match(l1Reminder, /agent_review_verdict/);
  assert.match(l1Reminder, /实验结论失真/);
  assert.match(l1Reminder, /Defer/);

  const std = create("常规业务改造", "/tmp/demo", "local");
  const stdPolicy = resolveGovernancePolicy(std);
  assert.equal(stdPolicy.tier, "L2");
  assert.equal(stdPolicy.allowExecutionAutoReview, true);

  const l2Reminder = formatUnstructuredReviewReminder(stdPolicy);
  assert.match(l2Reminder, /四分诊/);
  assert.match(l2Reminder, /\[defense\]/);
});

test("P1-6: verify and pure-next checkpoint return actionable anti-micro-stop guidance", async () => {
  const p = create("PoC 验证", "/tmp/demo", "local");
  p.status = "executing";
  p.milestones = [{ name: "M1 最小垂直切片" }, { name: "M2 批量对比" }];
  const fakeCtx = { cwd: "/tmp/demo", hasUI: false };
  const noopSave = () => {};
  const noopAsk = async () => undefined;

  const failedMsg = await record(
    p,
    { action: "verify", index: 1, outcome: "failed", evidence: "首轮点击偏差" },
    fakeCtx,
    true,
    noopSave,
    noopAsk,
  );
  assert.match(failedMsg, /继续原地排障并复验/);
  assert.match(failedMsg, /勿按单轮调试停下索要许可/);

  const partialPassMsg = await record(
    p,
    { action: "verify", index: 1, outcome: "passed", evidence: "M1 实测通过" },
    fakeCtx,
    true,
    noopSave,
    noopAsk,
  );
  assert.match(partialPassMsg, /已完成 1\/2/);
  assert.match(partialPassMsg, /下一项：M2 批量对比/);
  assert.match(partialPassMsg, /约定停点.*等待.*否则.*继续/);
  assert.ok(partialPassMsg.includes(p.next));

  const allPassMsg = await record(
    p,
    { action: "verify", index: 2, outcome: "passed", evidence: "M2 实测通过" },
    fakeCtx,
    true,
    noopSave,
    noopAsk,
  );
  assert.match(allPassMsg, /待验收/);
  assert.match(allPassMsg, /plan_record accept/);

  const pureNextMsg = await record(
    p,
    { action: "checkpoint", next: "继续下一步" },
    fakeCtx,
    true,
    noopSave,
    noopAsk,
  );
  assert.match(pureNextMsg, /无需每步单独调用 checkpoint 更新 next/);

  const decisionCheckpointMsg = await record(
    p,
    { action: "checkpoint", decisionsAppend: ["采用垂直切片"], next: "进入实现" },
    fakeCtx,
    true,
    noopSave,
    noopAsk,
  );
  assert.doesNotMatch(decisionCheckpointMsg, /无需每步单独调用 checkpoint/);
});

test("部分通过后恢复：停点优先，后续任务不是失败项；重授仅保留新范围", async () => {
  const p = create("逐项交接", "/tmp/demo", "local");
  p.status = "executing";
  p.scope = "每项完成后停下汇报评审";
  p.milestones = ["输入", "选靶", "测量"].map(name => ({ name }));
  let saved;
  const verify = (index, outcome) => record(p, { action: "verify", index, outcome, evidence: "实测记录" },
    { cwd: p.cwd }, true, value => { saved = structuredClone(value); }, async () => undefined);
  for (const index of [1, 2]) {
    const msg = await verify(index, "passed");
    assert.match(saved.next, /约定停点.*等待.*否则.*继续/);
    assert.ok(saved.next.includes(p.milestones[index].name));
    assert.ok(msg.includes(saved.next));
    assert.ok(instructions(saved, true).includes(saved.next));
    assert.doesNotMatch(saved.next, /未通过|复验/);
  }
  p.scope = "仅执行测量";
  const msg = await verify(3, "unverified");
  assert.match(msg, /未验证/);
  assert.doesNotMatch(instructions(saved, false), /每项完成后停下汇报评审/);
  assert.equal(saved.status, "executing");
});

test("P1-7: policy instructions enforce PoC MVP-first vertical slice, parallel reads, and anti-micro-stop debugging", () => {
  const poc = create("PoC 视觉定位", "/tmp/demo", "local");
  poc.charter = { mode: "poc" };

  const designPrompt = instructions(poc, false);
  assert.match(designPrompt, /最小垂直切片优先（MVP-First）/);
  assert.match(designPrompt, /并行批量发起/);

  poc.status = "plan_drafting";
  const planPrompt = instructions(poc, false);
  assert.match(planPrompt, /最小垂直切片优先（MVP-First）/);

  poc.status = "executing";
  const execPrompt = instructions(poc, true);
  assert.match(execPrompt, /不要每跑失败一次就调用 verify/);
  assert.match(execPrompt, /不要为更新 next 单独调用 checkpoint/);
});
