import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.mjs";
import { saveEntry } from "../src/save.mjs";

test("MOC preserves hand-written overview content, aggregates cross-repo domains into repo overview, and builds _index.md catalog", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wiki-moc-"));
  const globalRoot = path.join(tmp, "wiki");
  const repoRoot = path.join(tmp, "bytenew-smartscene");
  fs.mkdirSync(globalRoot, { recursive: true });
  fs.mkdirSync(path.join(repoRoot, ".git"), { recursive: true });
  const env = { cwd: repoRoot, config: loadConfig({ cwd: repoRoot, overrides: { globalRoot } }).config };

  // Create primary overview with hand-written section
  saveEntry(
    {
      title: "bytenew-smartscene 项目概览",
      type: "overview",
      scope: "repo:bytenew-smartscene",
      role: "primary",
      summary: "智能场景核心服务",
      tags: ["smartscene"],
      body: "## 手写架构说明\n\n这段手写内容绝不能被覆盖！\n",
    },
    env
  );

  // Create dependency repo card (must NOT create empty subdirs)
  saveEntry(
    {
      title: "bytenew-biztable 项目概览",
      type: "overview",
      scope: "repo:bytenew-biztable",
      role: "dependency",
      summary: "业务多维表引擎",
      tags: ["biztable"],
      capabilities: ["动态表元数据", "ONS变更事件"],
      localPath: "/Users/lg/workspace/bytenew-biztable",
      body: "## 一句话定位\n多维表服务。\n",
    },
    env
  );

  assert.equal(fs.existsSync(path.join(globalRoot, "repos/bytenew-biztable/design")), false);

  // Create cross-repo domain design mentioning bytenew-smartscene
  saveEntry(
    {
      title: "评论打标端到端设计",
      type: "design",
      scope: "domain:voc-tagging",
      repos: ["bytenew-smartscene", "tagging-algo-service", "wjb-base-rate"],
      summary: "评价入库经 ONS 触发算法打标。",
      tags: ["tagging", "voc"],
      body: "## 链路\n三仓协同。\n",
    },
    env
  );

  // Check repos/bytenew-smartscene/_overview.md preserved hand-written text AND aggregated cross-repo domain doc
  const smartOv = fs.readFileSync(path.join(globalRoot, "repos/bytenew-smartscene/_overview.md"), "utf8");
  assert.ok(smartOv.includes("这段手写内容绝不能被覆盖！"));
  assert.ok(smartOv.includes("关联的跨仓业务（domains）"));
  assert.ok(smartOv.includes("评论打标端到端设计"));

  // Check _index.md has both primary & dependency tables
  const indexMd = fs.readFileSync(path.join(globalRoot, "_index.md"), "utf8");
  assert.ok(indexMd.includes("主力项目（primary）"));
  assert.ok(indexMd.includes("依赖与参考项目（dependency / reference）"));
  assert.ok(indexMd.includes("bytenew-biztable"));
  assert.ok(indexMd.includes("动态表元数据"));

  // Check _log.md recorded creations
  const logMd = fs.readFileSync(path.join(globalRoot, "_log.md"), "utf8");
  assert.ok(logMd.includes("[create]"));
  assert.ok(logMd.includes("评论打标端到端设计"));
});
