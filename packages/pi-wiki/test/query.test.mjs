import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.mjs";
import { loadLibrariesIndexes } from "../src/index-store.mjs";
import { resolveLibraries } from "../src/library.mjs";
import { buildSessionContext, getEntry, getStatus, listEntries } from "../src/query.mjs";
import { saveEntry } from "../src/save.mjs";

function setupEnv() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wiki-query-"));
  const globalRoot = path.join(tmp, "wiki");
  const repoRoot = path.join(tmp, "bytenew-smartscene");
  fs.mkdirSync(globalRoot, { recursive: true });
  fs.mkdirSync(path.join(repoRoot, ".git"), { recursive: true });
  const { config } = loadConfig({ cwd: repoRoot, overrides: { globalRoot } });
  return { tmp, globalRoot, repoRoot, cwd: repoRoot, config };
}

test("getEntry, listEntries, backlinks, and buildSessionContext with dependency radar work end-to-end", () => {
  const ctx = setupEnv();

  // Save dependency card for bytenew-biztable
  saveEntry(
    {
      title: "bytenew-biztable 项目概览",
      type: "overview",
      scope: "repo:bytenew-biztable",
      role: "dependency",
      summary: "业务多维表引擎，提供动态表元数据与ONS后置事件。",
      tags: ["biztable", "metadata"],
      capabilities: ["动态表元数据", "ONS后置事件"],
      localPath: ctx.tmp,
      body: "## 一句话定位\n底层多维表服务。\n",
    },
    ctx
  );

  // Save primary repo overview with dependsOn
  saveEntry(
    {
      title: "bytenew-smartscene 项目概览",
      type: "overview",
      scope: "repo:bytenew-smartscene",
      role: "primary",
      summary: "智能场景与VOC核心业务服务。",
      tags: ["smartscene"],
      dependsOn: ["bytenew-biztable"],
      body: "## 定位\nVOC 核心业务。\n",
    },
    ctx
  );

  // Save cross-repo domain design linking to bytenew-biztable
  saveEntry(
    {
      title: "评论打标端到端设计",
      type: "design",
      scope: "domain:voc-tagging",
      repos: ["bytenew-smartscene", "tagging-algo-service", "wjb-base-rate"],
      summary: "三仓协同打标链路。",
      tags: ["tagging", "voc"],
      entities: ["ORDER_RATE_TAG_EVENT"],
      body: "## 整体链路\n依赖 [[repos/bytenew-biztable/_overview|bytenew-biztable]] 的事件能力。\n\n## 规则细节\n白名单过滤。\n",
    },
    ctx
  );

  const env = resolveLibraries(ctx);
  const loaded = loadLibrariesIndexes(env);

  // Dependency filter
  const deps = listEntries(loaded, { type: "overview", role: "dependency" });
  assert.equal(deps.length, 1);
  assert.equal(deps[0].title, "bytenew-biztable 项目概览");

  // Backlinks on bytenew-biztable
  const biz = getEntry(loaded, { path: "repos/bytenew-biztable/_overview.md", follow: true });
  assert.equal(biz.found, true);
  assert.equal(biz.backlinks.length, 1);
  assert.equal(biz.backlinks[0].title, "评论打标端到端设计");

  // Section read
  const sec = getEntry(loaded, { title: "评论打标端到端设计", section: "规则细节" });
  assert.equal(sec.found, true);
  assert.equal(sec.body, "白名单过滤。");

  // Session context includes dependency radar & cross-repo domain entry
  const sessionCtx = buildSessionContext(loaded, { currentRepo: "bytenew-smartscene", config: ctx.config });
  assert.ok(sessionCtx);
  assert.ok(sessionCtx.text.includes("Upstream/Dependency repos: bytenew-biztable"));
  assert.ok(sessionCtx.text.includes("评论打标端到端设计"));

  // Status summary
  const status = getStatus(loaded, env);
  assert.equal(status.totalEntries, 3);
  assert.equal(status.dependencyRepoCount, 1);
});
