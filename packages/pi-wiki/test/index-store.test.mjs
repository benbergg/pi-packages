import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { INDEX_VERSION, loadOrRefreshIndex, tokenize } from "../src/index-store.mjs";

function writeDoc(root, relPath, content) {
  const abs = path.join(root, relPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, "utf8");
  return abs;
}

test("tokenize extracts CJK phrases/bigrams and identifier subparts", () => {
  const toks = tokenize("PaymentClient 调用 voc_order_rate 评论打标");
  assert.ok(toks.includes("paymentclient"));
  assert.ok(toks.includes("payment"));
  assert.ok(toks.includes("voc_order_rate"));
  assert.ok(toks.includes("评论打标"));
  assert.ok(toks.includes("打标"));
});

test("loadOrRefreshIndex builds index v2, computes repoBackrefs, reuses unchanged files, and recovers corrupted index", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wiki-idx-"));

  writeDoc(
    root,
    "domains/voc-tagging/design/评论打标端到端设计.md",
    `---
title: 评论打标端到端设计
type: design
scope: domain:voc-tagging
repos: [bytenew-smartscene, tagging-algo-service, wjb-base-rate]
summary: 评价入库后触发算法打标并回写。
tags: [tagging, voc]
entities: [voc_order_rate, ORDER_RATE_TAG_EVENT]
status: active
created: 2026-12-20
updated: 2026-12-20
---

## 整体链路

通过 ONS 与 Dubbo 联动三仓。
`
  );

  // Single-file dependency repo card (no subdirs)
  writeDoc(
    root,
    "repos/bytenew-biztable/_overview.md",
    `---
title: bytenew-biztable 项目概览
type: overview
scope: repo:bytenew-biztable
role: dependency
summary: 业务多维表引擎
tags: [biztable]
capabilities: [动态表元数据管理, ONS后置事件分发]
local_path: /Users/lg/workspace/bytenew-biztable
status: active
created: 2026-12-20
updated: 2026-12-20
---

## 一句话定位
底层多维表引擎。
`
  );

  // Active task card
  writeDoc(
    root,
    "workspace/active/20261220-01-打标优化/打标优化-任务卡.md",
    `---
task_id: 20261220-01-打标优化
title: 打标优化
status: in_progress
domain: voc-tagging
repos: [bytenew-smartscene]
created: 2026-12-20
updated: 2026-12-20
docs:
  design: 打标优化-设计.md
---
`
  );

  // First build
  const r1 = loadOrRefreshIndex(root, { libKind: "global" });
  assert.equal(r1.index.version, INDEX_VERSION);
  assert.equal(r1.index.docCount, 2);
  assert.equal(r1.stats.added, 2);
  assert.deepEqual(r1.index.repoBackrefs["bytenew-smartscene"], [
    "domains/voc-tagging/design/评论打标端到端设计.md",
  ]);
  assert.deepEqual(r1.index.repoBackrefs["wjb-base-rate"], [
    "domains/voc-tagging/design/评论打标端到端设计.md",
  ]);
  assert.equal(r1.index.entries["repos/bytenew-biztable/_overview.md"].role, "dependency");
  assert.equal(r1.index.entries["repos/bytenew-biztable/_overview.md"].localPath, "/Users/lg/workspace/bytenew-biztable");
  assert.ok(r1.index.activeTasks["20261220-01-打标优化"]);

  // Second run reuses both unchanged files
  const r2 = loadOrRefreshIndex(root, { libKind: "global" });
  assert.equal(r2.stats.reused, 2);
  assert.equal(r2.stats.updated, 0);

  // Corrupt index.json -> auto rebuild
  fs.writeFileSync(r2.indexPath, "{corrupt", "utf8");
  const r3 = loadOrRefreshIndex(root, { libKind: "global" });
  assert.equal(r3.stats.fullRebuild, true);
  assert.equal(r3.index.docCount, 2);
});
