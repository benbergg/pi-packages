import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.mjs";
import { saveEntry, updateEntry } from "../src/save.mjs";

function makeEnv() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wiki-save-"));
  const globalRoot = path.join(tmp, "wiki");
  const repoRoot = path.join(tmp, "order-service");
  fs.mkdirSync(globalRoot, { recursive: true });
  fs.mkdirSync(path.join(repoRoot, ".git"), { recursive: true });
  const { config } = loadConfig({ cwd: repoRoot, overrides: { globalRoot } });
  return { tmp, globalRoot, repoRoot, cwd: repoRoot, config };
}

test("saveEntry catches similar entries, allows ignoreSimilar, and updateEntry supports section edit, optimistic lock, and scope promotion with wikilink rewrite", () => {
  const env = makeEnv();

  const s1 = saveEntry(
    {
      title: "订单服务重试策略",
      type: "decision",
      scope: "repo:order-service",
      summary: "支付超时采用指数退避重试 3 次。",
      tags: ["retry", "resilience"],
      body: "## 上下文\n支付网关偶发超时。\n\n## 决定\n最多重试 3 次。\n",
    },
    env
  );
  assert.equal(s1.ok, true);

  // Similar entry blocked by default
  const sim = saveEntry(
    {
      title: "订单服务重试机制",
      type: "decision",
      scope: "repo:order-service",
      summary: "重复尝试",
      tags: ["retry", "resilience"],
      body: "## 内容\n测试\n",
    },
    env
  );
  assert.equal(sim.ok, false);
  assert.equal(sim.status, "similar_found");
  assert.equal(sim.similarEntries[0].title, "订单服务重试策略");

  // Entry referencing 订单服务重试策略
  const ref = saveEntry(
    {
      title: "支付网关接入指南",
      type: "howto",
      scope: "repo:order-service",
      summary: "接入步骤",
      tags: ["payment", "howto"],
      ignoreSimilar: true,
      body: "## 步骤\n重试细节见 [[订单服务重试策略]]。\n",
    },
    env
  );
  assert.equal(ref.ok, true);

  // Optimistic lock mismatch rejected
  const badLock = updateEntry(
    {
      path: s1.path,
      section: "决定",
      body: "新决定",
      expectedMtimeMs: s1.mtimeMs - 1000,
    },
    env
  );
  assert.equal(badLock.ok, false);
  assert.equal(badLock.status, "mtime_conflict");

  // Section append with valid optimistic lock
  const u1 = updateEntry(
    {
      path: s1.path,
      section: "决定",
      sectionMode: "append",
      body: "仅对 502/503/504 重试。",
      expectedMtimeMs: s1.mtimeMs,
    },
    env
  );
  assert.equal(u1.ok, true);
  const contentAfter = fs.readFileSync(u1.absPath, "utf8");
  assert.ok(contentAfter.includes("最多重试 3 次。\n\n仅对 502/503/504 重试。"));

  // Promote scope from repo:order-service to domain:trade-core -> moves file & rewrites wikilink in 支付网关接入指南
  const u2 = updateEntry(
    {
      path: u1.path,
      frontmatter: {
        scope: "domain:trade-core",
        repos: ["order-service", "pay-service"],
      },
    },
    env
  );
  assert.equal(u2.ok, true);
  assert.equal(u2.path, "domains/trade-core/decision/订单服务重试策略.md");
  assert.equal(fs.existsSync(path.join(env.globalRoot, s1.path)), false);
  assert.ok(u2.rewrittenLinks.includes(ref.path));

  const refText = fs.readFileSync(path.join(env.globalRoot, ref.path), "utf8");
  assert.ok(refText.includes("[[domains/trade-core/decision/订单服务重试策略]]"));
});
