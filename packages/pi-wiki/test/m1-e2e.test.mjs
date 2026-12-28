import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.mjs";
import { saveEntry, updateEntry } from "../src/save.mjs";

const NODE_BIN = process.execPath;
const PKG_ROOT = path.resolve(import.meta.dirname, "..");

test("M1 E2E: multi-repo tagging domain + dependency repo card + CLI index/search/lint", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wiki-m1-e2e-"));
  const globalRoot = path.join(tmp, "wiki");
  const smartRepo = path.join(tmp, "bytenew-smartscene");
  const biztableRepo = path.join(tmp, "bytenew-biztable");
  fs.mkdirSync(globalRoot, { recursive: true });
  fs.mkdirSync(path.join(smartRepo, ".git"), { recursive: true });
  fs.mkdirSync(path.join(smartRepo, "smartscene-voc-rate/src/main/java"), { recursive: true });
  fs.writeFileSync(
    path.join(smartRepo, "smartscene-voc-rate/src/main/java/TaggingConsumer.java"),
    "class TaggingConsumer {}",
    "utf8"
  );
  fs.mkdirSync(biztableRepo, { recursive: true });

  const { config } = loadConfig({ cwd: smartRepo, overrides: { globalRoot } });
  const env = { cwd: smartRepo, config };

  // 1. Dependency repo card for bytenew-biztable
  const dep = saveEntry(
    {
      title: "bytenew-biztable 项目概览",
      type: "overview",
      scope: "repo:bytenew-biztable",
      role: "dependency",
      summary: "业务多维表引擎，负责动态表元数据与表变更后置事件（ONS）。",
      tags: ["biztable", "metadata", "ons"],
      aliases: ["多维表", "biztable"],
      capabilities: ["动态表与字段元数据定义", "表变更后置事件分发"],
      entities: ["ORDER_RATE_CHANGED", "BizTableService"],
      localPath: biztableRepo,
      body: "## 一句话定位\n底层业务多维表服务。\n\n## 什么时候去这个项目调研\n查多维表字段定义或 ONS 变更事件时。\n",
    },
    env
  );
  assert.equal(dep.ok, true);

  // 2. Primary repo overview with dependsOn
  const primary = saveEntry(
    {
      title: "bytenew-smartscene 项目概览",
      type: "overview",
      scope: "repo:bytenew-smartscene",
      role: "primary",
      summary: "智能场景与 VOC 核心业务编排服务。",
      tags: ["smartscene", "voc"],
      dependsOn: ["bytenew-biztable"],
      localPath: smartRepo,
      body: "## 定位\n承接 VOC 评价与中差评业务编排。\n",
    },
    env
  );
  assert.equal(primary.ok, true);

  // 3. Cross-repo 3-project tagging design in domains/voc-tagging/
  const tagging = saveEntry(
    {
      title: "评论打标端到端设计",
      type: "design",
      scope: "domain:voc-tagging",
      repos: ["bytenew-smartscene", "tagging-algo-service", "wjb-base-rate"],
      summary: "评价入库经 ONS 触发算法打标并由 wjb-base-rate 写回。",
      tags: ["tagging", "voc", "cross-repo"],
      paths: [
        "bytenew-smartscene:smartscene-voc-rate/src/main/java/TaggingConsumer.java",
        "tagging-algo-service:app/pipeline/tagger.py",
      ],
      entities: ["voc_order_rate", "ORDER_RATE_TAG_EVENT"],
      body: "## 整体链路\n依托 [[repos/bytenew-biztable/_overview|bytenew-biztable]] 驱动三仓协同。\n\n## bytenew-smartscene\n消费事件并编排规则。\n",
    },
    env
  );
  assert.equal(tagging.ok, true);

  // 4. Section update
  const upd = updateEntry(
    {
      path: tagging.path,
      section: "bytenew-smartscene",
      sectionMode: "append",
      body: "增加店铺白名单校验。",
      expectedMtimeMs: tagging.mtimeMs,
    },
    env
  );
  assert.equal(upd.ok, true);

  // 5. CLI wiki-index.mjs
  const idxOut = execFileSync(
    NODE_BIN,
    [path.join(PKG_ROOT, "scripts/wiki-index.mjs"), "--cwd", smartRepo, "--global-root", globalRoot, "--json"],
    { encoding: "utf8" }
  );
  const idxJson = JSON.parse(idxOut);
  assert.equal(idxJson.libraries[0].docCount, 3);

  // 6. CLI wiki-search.mjs by codePath and by capability query
  const searchByPathOut = execFileSync(
    NODE_BIN,
    [
      path.join(PKG_ROOT, "scripts/wiki-search.mjs"),
      "--cwd",
      smartRepo,
      "--global-root",
      globalRoot,
      "--code-path",
      "smartscene-voc-rate/src/main/java/TaggingConsumer.java",
      "--json",
    ],
    { encoding: "utf8" }
  );
  const searchByPath = JSON.parse(searchByPathOut);
  assert.equal(searchByPath.results[0].rawTitle, "评论打标端到端设计");

  const searchDepOut = execFileSync(
    NODE_BIN,
    [
      path.join(PKG_ROOT, "scripts/wiki-search.mjs"),
      "--cwd",
      smartRepo,
      "--global-root",
      globalRoot,
      "动态表",
      "元数据",
      "--json",
    ],
    { encoding: "utf8" }
  );
  const searchDep = JSON.parse(searchDepOut);
  assert.equal(searchDep.results[0].rawTitle, "bytenew-biztable 项目概览");

  // 7. CLI wiki-lint.mjs -> 0 errors, 0 warnings!
  const lintOut = execFileSync(
    NODE_BIN,
    [path.join(PKG_ROOT, "scripts/wiki-lint.mjs"), "--cwd", smartRepo, "--global-root", globalRoot, "--json"],
    { encoding: "utf8" }
  );
  const lintJson = JSON.parse(lintOut);
  assert.equal(lintJson.summary.errors, 0);
  assert.equal(lintJson.summary.warnings, 0);
});
