import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createWikiRuntime } from "../src/runtime.mjs";

test("Full M4 lifecycle: dependency card -> active task -> 3-repo domain convergence -> cross-repo recall -> readonly absorb -> zero-warning lint", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wiki-m4-full-"));
  const globalRoot = path.join(tmp, "wiki");
  const smartRepo = path.join(tmp, "bytenew-smartscene");
  const algoRepo = path.join(tmp, "tagging-algo-service");
  const rateRepo = path.join(tmp, "wjb-base-rate");
  const biztableRepo = path.join(tmp, "bytenew-biztable");

  for (const dir of [globalRoot, smartRepo, algoRepo, rateRepo, biztableRepo]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  for (const r of [smartRepo, algoRepo, rateRepo]) {
    fs.mkdirSync(path.join(r, ".git"), { recursive: true });
  }
  fs.mkdirSync(path.join(algoRepo, "app/pipeline"), { recursive: true });
  fs.writeFileSync(path.join(algoRepo, "app/pipeline/tagger.py"), "# tagger", "utf8");

  const sessionEntries = [];
  const mockPi = {
    appendEntry(customType, data) {
      sessionEntries.push({ type: "custom", customType, data });
    },
  };
  const makeCtx = (cwd) => ({
    cwd,
    ui: { notify() {} },
    sessionManager: { getBranch: () => sessionEntries },
  });

  const { handlers } = createWikiRuntime(mockPi, { globalRoot });
  const smartCtx = makeCtx(smartRepo);
  const algoCtx = makeCtx(algoRepo);

  // 1. Create dependency repo card (single file, zero subdirs) + 3 participating repo overviews
  assert.equal(
    handlers.tools.wiki_save(
      {
        title: "bytenew-biztable 项目概览",
        type: "overview",
        scope: "repo:bytenew-biztable",
        role: "dependency",
        summary: "业务多维表引擎，提供动态表元数据与表变更后置事件（ONS）。",
        tags: ["biztable", "metadata"],
        aliases: ["多维表", "biztable"],
        capabilities: ["动态表与字段元数据定义", "表变更后置事件分发"],
        entities: ["ORDER_RATE_CHANGED", "BizTableService"],
        localPath: biztableRepo,
        body: "## 一句话定位\n底层多维表服务。\n\n## 什么时候去这个项目调研\n排查表变更事件和字段元数据校验。\n",
      },
      smartCtx
    ).details.ok,
    true
  );

  for (const [repoName, repoDir, deps] of [
    ["bytenew-smartscene", smartRepo, ["bytenew-biztable", "wjb-base-rate"]],
    ["tagging-algo-service", algoRepo, []],
    ["wjb-base-rate", rateRepo, []],
  ]) {
    assert.equal(
      handlers.tools.wiki_save(
        {
          title: `${repoName} 项目概览`,
          type: "overview",
          scope: `repo:${repoName}`,
          role: "primary",
          summary: `${repoName} 服务概览`,
          tags: [repoName, "overview"],
          dependsOn: deps,
          localPath: repoDir,
          body: `## 定位\n${repoName} 核心服务。\n`,
        },
        smartCtx
      ).details.ok,
      true
    );
  }

  // Existing VOC reference doc to be merged during task close
  const vocRef = handlers.tools.wiki_save(
    {
      title: "评价表与事件契约",
      type: "reference",
      scope: "domain:voc-tagging",
      repos: ["bytenew-smartscene", "wjb-base-rate"],
      summary: "评价入库与打标事件基础字段契约。",
      tags: ["voc", "contract"],
      entities: ["voc_order_rate"],
      body: "## 事件契约\n基础评价入库事件。\n",
    },
    smartCtx
  );
  assert.equal(vocRef.details.ok, true);

  // 2. Start cross-repo task in bytenew-smartscene -> auto-create dir, card, design, plan
  const td = handlers.tools.wiki_task_write(
    {
      taskName: "评论打标三仓升级",
      docType: "design",
      domain: "voc-tagging",
      repos: ["bytenew-smartscene", "tagging-algo-service", "wjb-base-rate"],
      entities: ["ORDER_RATE_TAG_EVENT", "TaggingRpcService"],
      tickets: ["44505"],
      content: "## 整体链路\nONS 触发算法服务打标并由 wjb-base-rate 落库。\n",
    },
    smartCtx
  );
  assert.equal(td.details.ok, true);

  const tp = handlers.tools.wiki_task_write(
    {
      docType: "plan",
      content: "## Task 1\n新增 TaggingConsumer。\n",
    },
    smartCtx
  );
  assert.equal(tp.details.ok, true);
  assert.equal(tp.details.taskId, td.details.taskId);

  // Verify before_agent_start injects dependency radar + active task in smartscene
  const startEv = { systemPromptOptions: { sections: {} } };
  handlers.onBeforeAgentStart(startEv, smartCtx);
  assert.ok(startEv.systemPromptOptions.sections["pi-wiki"].includes("bytenew-biztable"));
  assert.ok(startEv.systemPromptOptions.sections["pi-wiki"].includes(td.details.taskId));

  // 3. Preview & apply task close -> create 3-repo design + merge contract + skip plan
  const preview = handlers.tools.wiki_task_close_preview({}, smartCtx);
  assert.equal(preview.details.ok, true);
  assert.equal(preview.details.docs.length, 2);

  const closed = handlers.tools.wiki_task_close_apply(
    {
      actions: [
        {
          action: "create",
          title: "评论打标端到端设计",
          type: "design",
          scope: "domain:voc-tagging",
          repos: ["bytenew-smartscene", "tagging-algo-service", "wjb-base-rate"],
          summary: "评价入库经 ONS 触发算法打标，结果由 wjb-base-rate 持久化。",
          tags: ["tagging", "voc", "cross-repo"],
          paths: ["tagging-algo-service:app/pipeline/tagger.py"],
          entities: ["ORDER_RATE_TAG_EVENT", "TaggingRpcService"],
          body: "## 整体链路\n依托 [[repos/bytenew-biztable/_overview|bytenew-biztable]] 驱动三仓协同，契约见 [[domains/voc-tagging/reference/评价表与事件契约]]。\n",
        },
        {
          action: "merge",
          targetPath: vocRef.details.path,
          section: "事件契约",
          sectionMode: "append",
          body: "新增 ORDER_RATE_TAG_EVENT 打标回调事件。",
          entities: ["ORDER_RATE_TAG_EVENT"],
        },
        { action: "skip", sourceDoc: "plan" },
      ],
    },
    smartCtx
  );
  assert.equal(closed.details.ok, true);
  assert.ok(closed.details.archivedTo.startsWith("workspace/archive/"));

  // 4. Enter 2nd repo (tagging-algo-service): verify cross-repo codePath recall AND _overview.md auto-aggregation!
  const algoSearch = handlers.tools.wiki_search({ codePath: "app/pipeline/tagger.py" }, algoCtx);
  assert.equal(algoSearch.details.results[0].rawTitle, "评论打标端到端设计");

  for (const repoName of ["bytenew-smartscene", "tagging-algo-service", "wjb-base-rate"]) {
    const ov = fs.readFileSync(path.join(globalRoot, `repos/${repoName}/_overview.md`), "utf8");
    assert.ok(ov.includes("关联的跨仓业务（domains）"));
    assert.ok(ov.includes("评论打标端到端设计"));
  }

  // 5. Readonly /wiki-absorb from a legacy Atlas-style doc
  const legacyDir = path.join(tmp, "Atlas-old-task");
  fs.mkdirSync(legacyDir, { recursive: true });
  const legacyFile = path.join(legacyDir, "老SOP.md");
  const legacyContent = "## 步骤\n使用 mvn -pl module test 运行定向单测。\n";
  fs.writeFileSync(legacyFile, legacyContent, "utf8");

  const absorbed = handlers.tools.wiki_task_close_apply(
    {
      sourcePath: legacyDir,
      readonlySource: true,
      actions: [
        {
          action: "create",
          title: "Java定向单测执行指南",
          type: "howto",
          scope: "global",
          summary: "使用 mvn -pl 快速运行指定模块单测。",
          tags: ["java", "maven", "howto"],
          body: "## 操作步骤\n运行 `mvn -pl <module> test`。\n",
        },
      ],
    },
    smartCtx
  );
  assert.equal(absorbed.details.ok, true);
  assert.equal(fs.readFileSync(legacyFile, "utf8"), legacyContent);

  // 6. Global _index.md contains both primary & dependency repo tables
  const indexMd = fs.readFileSync(path.join(globalRoot, "_index.md"), "utf8");
  assert.ok(indexMd.includes("依赖与参考项目（dependency / reference）"));
  assert.ok(indexMd.includes("bytenew-biztable"));

  // 7. Full wiki_lint must report 0 errors and 0 warnings!
  const lint = handlers.tools.wiki_lint({}, algoCtx);
  assert.equal(lint.details.summary.errors, 0, JSON.stringify(lint.details.issues, null, 2));
  assert.equal(lint.details.summary.warnings, 0, JSON.stringify(lint.details.issues, null, 2));
});
