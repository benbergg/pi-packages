import test from "node:test";
import assert from "node:assert/strict";
import { parseFrontmatter, stringifyFrontmatter } from "../src/frontmatter.mjs";

test("parseFrontmatter parses standard scalars, inline arrays, block arrays, booleans, numbers, dates", () => {
  const input = `---
title: "API: 鉴权与重试"
type: decision
scope: domain:voc-tagging
repos: [bytenew-smartscene, tagging-algo-service]
tags:
  - retry
  - "resilience-v2"
aliases: []
tickets: ["69123"]
evergreen: true
retries: 3
created: 2026-12-20
updated: 2026-12-20
# comment line
---

## 上下文

正文内容。
`;
  const res = parseFrontmatter(input);
  assert.equal(res.parseError, undefined);
  assert.equal(res.hasFrontmatter, true);
  assert.equal(res.data.title, "API: 鉴权与重试");
  assert.equal(res.data.scope, "domain:voc-tagging");
  assert.deepEqual(res.data.repos, ["bytenew-smartscene", "tagging-algo-service"]);
  assert.deepEqual(res.data.tags, ["retry", "resilience-v2"]);
  assert.deepEqual(res.data.aliases, []);
  assert.deepEqual(res.data.tickets, ["69123"]);
  assert.equal(res.data.evergreen, true);
  assert.equal(res.data.retries, 3);
  assert.equal(res.data.created, "2026-12-20");
  assert.equal(res.body.trim(), "## 上下文\n\n正文内容。");
});

test("parseFrontmatter supports block scalars (| and >) and 1-level flat maps", () => {
  const input = `---
task_id: 20261220-01-测试任务
summary: |-
  第一行摘要
  第二行摘要
docs:
  design: 测试任务-设计.md
  plan: 测试任务-计划.md
---

正文
`;
  const res = parseFrontmatter(input);
  assert.equal(res.parseError, undefined);
  assert.equal(res.data.summary, "第一行摘要\n第二行摘要");
  assert.deepEqual(res.data.docs, {
    design: "测试任务-设计.md",
    plan: "测试任务-计划.md",
  });

  const roundtrip = stringifyFrontmatter(res.data, res.body, {
    keyOrder: res.keyOrder,
    rawBlocks: res.rawBlocks,
  });
  const reparsed = parseFrontmatter(roundtrip);
  assert.equal(reparsed.parseError, undefined);
  assert.deepEqual(reparsed.data, res.data);
});

test("parseFrontmatter preserves unknown fields and deeply nested YAML blocks losslessly", () => {
  const input = `---
title: 订单设计
type: design
custom_nested:
  level1:
    level2: value
cssclasses: [wide-page]
---

## 内容
`;
  const res = parseFrontmatter(input);
  assert.equal(res.parseError, undefined);
  assert.equal(res.parseWarnings.length, 1);
  assert.ok(res.rawBlocks.custom_nested.includes("level2: value"));
  assert.deepEqual(res.data.cssclasses, ["wide-page"]);

  res.data.updated = "2026-12-20";
  const out = stringifyFrontmatter(res.data, res.body, {
    keyOrder: res.keyOrder,
    rawBlocks: res.rawBlocks,
  });
  assert.ok(out.includes("level2: value"));
  assert.ok(out.includes("cssclasses: [wide-page]"));
  assert.ok(out.includes("updated: 2026-12-20"));
});

test("parseFrontmatter reports parseError on unclosed delimiter or bad syntax", () => {
  const unclosed = `---\ntitle: test\nno closing`;
  const res1 = parseFrontmatter(unclosed);
  assert.ok(res1.parseError);

  const badQuote = `---\ntitle: "unclosed\n---\nbody`;
  const res2 = parseFrontmatter(badQuote);
  assert.ok(res2.parseError);
});

test("parseFrontmatter handles markdown without frontmatter", () => {
  const res = parseFrontmatter("# Just markdown\n\nHello");
  assert.equal(res.hasFrontmatter, false);
  assert.equal(res.parseError, undefined);
  assert.deepEqual(res.data, {});
  assert.equal(res.body, "# Just markdown\n\nHello");
});
