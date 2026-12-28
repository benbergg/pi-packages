import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadOrRefreshIndex } from "../src/index-store.mjs";
import { findSimilarEntries, searchEntries } from "../src/search.mjs";

function writeDoc(root, relPath, content) {
  const abs = path.join(root, relPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, "utf8");
}

function buildFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wiki-search-"));

  writeDoc(
    root,
    "domains/voc-tagging/design/评论打标端到端设计.md",
    `---
title: 评论打标端到端设计
type: design
scope: domain:voc-tagging
repos: [bytenew-smartscene, tagging-algo-service, wjb-base-rate]
summary: 评价入库后经 ONS 触发算法打标并写回评价表。
tags: [tagging, voc, cross-repo]
aliases: [comment-tagging, 评价打标链路]
paths:
  - bytenew-smartscene:smartscene-voc-rate/src/main/java/**/TaggingConsumer.java
  - tagging-algo-service:app/pipeline/tagger.py
entities: [voc_order_rate, ORDER_RATE_TAG_EVENT]
tickets: ["44505"]
status: active
created: 2026-12-20
updated: 2026-12-20
---

## 整体链路

ONS 事件 ORDER_RATE_TAG_EVENT 驱动三仓协同打标。
`
  );

  writeDoc(
    root,
    "repos/bytenew-biztable/_overview.md",
    `---
title: bytenew-biztable 项目概览
type: overview
scope: repo:bytenew-biztable
role: dependency
summary: 业务多维表引擎，负责动态表元数据与表变更后置事件。
tags: [biztable, metadata]
aliases: [多维表, biztable]
capabilities:
  - 动态表与字段元数据定义
  - 表变更后置事件分发（ONS）
entities: [ORDER_RATE_CHANGED, BizTableService]
local_path: /Users/lg/workspace/bytenew-biztable
evergreen: true
status: active
created: 2024-01-01
updated: 2024-01-01
---

## 什么时候去这个项目调研
排查多维表字段变更事件或 behaviorType 校验时查这个仓库。
`
  );

  writeDoc(
    root,
    "domains/voc-rate/design/旧版PG待拉取设计.md",
    `---
title: 旧版PG待拉取设计
type: design
scope: domain:voc-rate
repos: [bytenew-smartscene]
summary: 早期基于 PG 的待拉取评价表设计，已废弃。
tags: [voc, rate]
status: deprecated
superseded_by: domains/voc-rate/design/DRDS待拉取评价表设计
created: 2026-12-16
updated: 2026-12-16
---

## 方案
已迁移至 DRDS 物理删除。
`
  );

  const { index } = loadOrRefreshIndex(root, { libKind: "global" });
  return [{ libKind: "global", rootDir: root, index }];
}

test("searchEntries matches cross-repo codePath with <repo>:<glob>", () => {
  const libs = buildFixture();
  const res = searchEntries(libs, {
    codePath: "app/pipeline/tagger.py",
    currentRepo: "tagging-algo-service",
  });
  assert.equal(res.results.length, 1);
  assert.equal(res.results[0].rawTitle, "评论打标端到端设计");
  assert.ok(res.results[0].signals.includes("path:exact"));
});

test("searchEntries matches entities and dependency capabilities for repo discovery", () => {
  const libs = buildFixture();
  const byEntity = searchEntries(libs, { entity: "ORDER_RATE_CHANGED" });
  assert.equal(byEntity.results[0].rawTitle, "bytenew-biztable 项目概览");
  assert.equal(byEntity.results[0].localPath, "/Users/lg/workspace/bytenew-biztable");

  const byCapability = searchEntries(libs, { query: "多维表 变更事件" });
  assert.equal(byCapability.results[0].rawTitle, "bytenew-biztable 项目概览");
  assert.ok(byCapability.results[0].signals.includes("capabilities"));
  assert.ok(byCapability.results[0].snippets.length >= 1);
});

test("searchEntries downranks deprecated entries and surfaces supersededBy", () => {
  const libs = buildFixture();
  const res = searchEntries(libs, { query: "待拉取" });
  assert.equal(res.results[0].status, "deprecated");
  assert.ok(res.results[0].title.startsWith("[已废弃]"));
  assert.equal(res.results[0].supersededBy, "domains/voc-rate/design/DRDS待拉取评价表设计");

  const filtered = searchEntries(libs, { query: "待拉取", includeDeprecated: false });
  assert.equal(filtered.results.length, 0);
});

test("findSimilarEntries catches near-duplicate titles/tags in same scope", () => {
  const libs = buildFixture();
  const sim = findSimilarEntries(libs, {
    title: "评论打标链路设计",
    scope: "domain:voc-tagging",
    repos: ["bytenew-smartscene"],
    tags: ["tagging", "voc"],
  });
  assert.ok(sim.length >= 1);
  assert.equal(sim[0].title, "评论打标端到端设计");
});
