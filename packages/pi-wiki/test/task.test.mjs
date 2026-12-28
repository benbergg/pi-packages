import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.mjs";
import { loadLibrariesIndexes } from "../src/index-store.mjs";
import { resolveLibraries } from "../src/library.mjs";
import { searchEntries } from "../src/search.mjs";
import { allocateTaskId, getTask, listTasks, writeTaskDoc } from "../src/task.mjs";

function setupEnv() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wiki-task-"));
  const globalRoot = path.join(tmp, "wiki");
  const repoRoot = path.join(tmp, "bytenew-smartscene");
  fs.mkdirSync(globalRoot, { recursive: true });
  fs.mkdirSync(path.join(repoRoot, ".git"), { recursive: true });
  const { config } = loadConfig({ cwd: repoRoot, overrides: { globalRoot } });
  return { tmp, globalRoot, repoRoot, cwd: repoRoot, config };
}

test("allocateTaskId increments sequentially across active and archive and fails at 99", () => {
  const { globalRoot } = setupEnv();
  const a1 = allocateTaskId(globalRoot, "中差评投诉人字段", "2026-12-20");
  assert.equal(a1.taskId, "20261220-01-中差评投诉人字段");

  // Simulate an archived task at sequence 05 on the same day
  fs.mkdirSync(path.join(globalRoot, "workspace/archive/2026-12/20261220-05-已归档任务"), { recursive: true });
  const a2 = allocateTaskId(globalRoot, "新任务", "2026-12-20");
  assert.equal(a2.taskId, "20261220-06-新任务");

  // Simulate sequence 99 occupied -> must throw
  fs.mkdirSync(path.join(globalRoot, "workspace/active/20261220-99-最后一个"), { recursive: true });
  assert.throws(() => allocateTaskId(globalRoot, "溢出任务", "2026-12-20"), /exhausted/);
});

test("writeTaskDoc auto-creates directory/card, reuses taskId for plan, cross-links docs, edits sections in-place, and isolates from default search", () => {
  const ctx = setupEnv();

  // 1. Write design -> auto-allocates task dir + card
  const d1 = writeTaskDoc(
    {
      taskName: "中差评投诉人字段变更",
      docType: "design",
      domain: "voc-rate",
      repos: ["bytenew-smartscene"],
      entities: ["voc_neg_rate_track"],
      tickets: ["69123"],
      dateStr: "2026-12-20",
      content: "## 背景\n\nreplier_id 同名覆盖。\n\n## 方案\n\n新增 complain_id。\n",
    },
    ctx
  );
  assert.equal(d1.ok, true);
  assert.equal(d1.createdTask, true);
  assert.equal(d1.taskId, "20261220-01-中差评投诉人字段变更");
  assert.equal(d1.status, "designing");

  // 2. Write plan reusing taskId -> auto cross-links design <-> plan & advances status to planned
  const p1 = writeTaskDoc(
    {
      taskId: d1.taskId,
      docType: "plan",
      dateStr: "2026-12-20",
      content: "## Task 1\n\n修改 NegRateTrackFieldMapper。\n",
    },
    ctx
  );
  assert.equal(p1.ok, true);
  assert.equal(p1.createdTask, false);
  assert.equal(p1.status, "planned");

  const designText = fs.readFileSync(path.join(ctx.globalRoot, d1.docPath), "utf8");
  const planText = fs.readFileSync(path.join(ctx.globalRoot, p1.docPath), "utf8");
  assert.ok(designText.includes("中差评投诉人字段变更-计划"));
  assert.ok(planText.includes("中差评投诉人字段变更-设计"));

  // 3. Section edit in-place on design (no v2 file!)
  const d2 = writeTaskDoc(
    {
      taskId: d1.taskId,
      docType: "design",
      section: "方案",
      sectionMode: "append",
      dateStr: "2026-12-20",
      content: "同时补齐历史数据同步脚本。",
    },
    ctx
  );
  assert.equal(d2.ok, true);
  const designAfter = fs.readFileSync(path.join(ctx.globalRoot, d1.docPath), "utf8");
  assert.ok(designAfter.includes("同时补齐历史数据同步脚本。"));

  // 4. Default search excludes workspace/active, includeActiveTasks includes it
  const env = resolveLibraries(ctx);
  const loaded = loadLibrariesIndexes(env);
  const defaultSearch = searchEntries(loaded, { query: "complain_id" });
  assert.equal(defaultSearch.results.length, 0);

  const withTasks = searchEntries(loaded, { query: "中差评投诉人", includeActiveTasks: true });
  assert.equal(withTasks.results.length, 1);
  assert.equal(withTasks.results[0].isActiveTask, true);

  // 5. listTasks and getTask work cleanly
  const active = listTasks(ctx.globalRoot, { status: "active" });
  assert.equal(active.length, 1);
  const full = getTask(ctx.globalRoot, d1.taskId);
  assert.equal(full.documents.length, 2);
});
