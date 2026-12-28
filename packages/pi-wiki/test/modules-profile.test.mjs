import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createWikiRuntime } from "../src/runtime.mjs";

test("modules, stack, frontmatter denoising, repo/module depends_on radar, and submodule cwd prioritization", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wiki-mod-"));
  const globalRoot = path.join(tmp, "wiki");
  const engineRepo = path.join(tmp, "bytenew-basic-engine");
  const traderateDir = path.join(engineRepo, "basic-engine-traderate");
  const smartRepo = path.join(tmp, "bytenew-smartscene");

  fs.mkdirSync(globalRoot, { recursive: true });
  fs.mkdirSync(path.join(engineRepo, ".git"), { recursive: true });
  fs.mkdirSync(traderateDir, { recursive: true });
  fs.mkdirSync(path.join(smartRepo, ".git"), { recursive: true });

  const mockPi = { appendEntry() {} };
  const makeCtx = (cwd) => ({ cwd, ui: { notify() {} }, sessionManager: { getBranch: () => [] } });
  const { handlers } = createWikiRuntime(mockPi, { globalRoot });
  const engineCtx = makeCtx(engineRepo);
  const traderateCtx = makeCtx(traderateDir);
  const smartCtx = makeCtx(smartRepo);

  // 1. Save multi-module dependency repo overview -> denoises redundant repos & default evergreen: true
  const engOv = handlers.tools.wiki_save(
    {
      title: "bytenew-basic-engine",
      type: "overview",
      scope: "repo:bytenew-basic-engine",
      repos: ["bytenew-basic-engine"], // redundant self -> should be omitted from frontmatter
      modules: ["basic-engine-traderate", "basic-engine-worktable", "basic-engine-event"],
      role: "dependency",
      summary: "班牛基础引擎聚合仓，涵盖评价推送、工作表、事件中心与批处理。",
      tags: ["basic-engine"],
      capabilities: ["评价统一推送", "工作表引擎", "事件订阅与分发"],
      stack: ["java8", "dubbo", "mysql"],
      evergreen: true, // matches default for overview -> should be omitted from frontmatter
      localPath: engineRepo,
      body: "## 一句话定位\n基础引擎聚合仓。\n",
    },
    engineCtx
  );
  assert.equal(engOv.details.ok, true);

  const engRaw = fs.readFileSync(engOv.details.absPath, "utf8");
  assert.equal(engRaw.includes("\nrepos:"), false, "Single-repo entry must omit redundant repos: [self]");
  assert.equal(engRaw.includes("\nevergreen:"), false, "Overview must omit redundant default evergreen: true");
  assert.ok(engRaw.includes("modules:"));
  assert.ok(engRaw.includes("basic-engine-traderate"));
  assert.ok(engRaw.includes("stack:"));

  // 2. Save dedicated submodule reference for basic-engine-traderate
  const modDoc = handlers.tools.wiki_save(
    {
      title: "basic-engine-traderate模块档案",
      type: "reference",
      scope: "repo:bytenew-basic-engine",
      modules: ["basic-engine-traderate"],
      summary: "评价新/旧版统一推送入口，直连 wjb-data-rate 执行待拉取物理删除。",
      tags: ["traderate", "voc"],
      paths: ["basic-engine-traderate/**"],
      entities: ["TradeRateRpcService"],
      body: "## 模块定位\n评价统一推送服务。\n",
    },
    engineCtx
  );
  assert.equal(modDoc.details.ok, true);

  // Save another unrelated submodule doc (worktable) to test filtering & prioritization
  const wtDoc = handlers.tools.wiki_save(
    {
      title: "basic-engine-worktable模块档案",
      type: "reference",
      scope: "repo:bytenew-basic-engine",
      modules: ["basic-engine-worktable"],
      summary: "工作表核心引擎与权限。",
      tags: ["worktable"],
      ignoreSimilar: true,
      body: "## 模块定位\n工作表引擎。\n",
    },
    engineCtx
  );
  assert.equal(wtDoc.details.ok, true);

  // 3. Cross-repo domain design tagging basic-engine-traderate
  const crossDoc = handlers.tools.wiki_save(
    {
      title: "抖音评价拉取校验链路",
      type: "design",
      scope: "domain:voc-rate",
      repos: ["bytenew-smartscene", "bytenew-basic-engine"],
      modules: ["smartscene-voc-rate", "basic-engine-traderate"],
      summary: "抖音评价事件订阅、DRDS待拉取与统一推送物理删除闭环。",
      tags: ["voc", "douyin"],
      entities: ["t_seller_traderate_pending_pull"],
      body: "## 整体链路\n三仓协同。\n",
    },
    smartCtx
  );
  assert.equal(crossDoc.details.ok, true);

  // Cross-repo aggregation inside repos/bytenew-basic-engine/_overview.md should annotate modules
  const engOvAfter = fs.readFileSync(engOv.details.absPath, "utf8");
  assert.ok(engOvAfter.includes("[voc-rate · smartscene-voc-rate, basic-engine-traderate]"));

  // 4. Primary repo declares module-granular depends_on: bytenew-basic-engine/basic-engine-traderate
  const smartOv = handlers.tools.wiki_save(
    {
      title: "bytenew-smartscene",
      type: "overview",
      scope: "repo:bytenew-smartscene",
      modules: ["smartscene-voc-rate", "smartscene-voc-analysis"],
      role: "primary",
      summary: "智能场景与 VOC 核心业务编排服务。",
      tags: ["voc"],
      dependsOn: ["bytenew-basic-engine/basic-engine-traderate"],
      localPath: smartRepo,
      body: "## 定位\nVOC 业务编排。\n",
    },
    smartCtx
  );
  assert.equal(smartOv.details.ok, true);

  // Verify before_agent_start in smartscene resolves module-level summary for depends_on!
  const smartStart = { systemPromptOptions: { sections: {} } };
  handlers.onBeforeAgentStart(smartStart, smartCtx);
  const smartInjected = smartStart.systemPromptOptions.sections["pi-wiki"];
  assert.ok(smartInjected.includes("bytenew-basic-engine/basic-engine-traderate"));
  assert.ok(smartInjected.includes("评价新/旧版统一推送入口"));

  // 5. Verify module filtering in wiki_search & wiki_list excludes worktable noise
  const searchMod = handlers.tools.wiki_search({ module: "basic-engine-traderate" }, engineCtx);
  const titles = searchMod.details.results.map((r) => r.rawTitle);
  assert.ok(titles.includes("basic-engine-traderate模块档案"));
  assert.ok(titles.includes("抖音评价拉取校验链路"));
  assert.equal(titles.includes("basic-engine-worktable模块档案"), false);

  const listMod = handlers.tools.wiki_list({ module: "basic-engine-traderate" }, engineCtx);
  assert.equal(listMod.details.items.some((i) => i.title === "basic-engine-worktable模块档案"), false);

  // 6. Verify cwd inside submodule prioritizes basic-engine-traderate docs in before_agent_start
  const subStart = { systemPromptOptions: { sections: {} } };
  handlers.onBeforeAgentStart(subStart, traderateCtx);
  const subInjected = subStart.systemPromptOptions.sections["pi-wiki"];
  assert.ok(subInjected.includes("module: basic-engine-traderate"));
  assert.ok(
    subInjected.includes("Modules: basic-engine-traderate, basic-engine-worktable, basic-engine-event"),
    "Session context must list overview modules for targeted wiki_get(section)"
  );
  const trIdx = subInjected.indexOf("basic-engine-traderate模块档案");
  const wtIdx = subInjected.indexOf("basic-engine-worktable模块档案");
  assert.ok(trIdx !== -1 && (wtIdx === -1 || trIdx < wtIdx));

  // 7. Verify wiki_update denoises empty optional arrays (depends_on: []) and wiki_get exposes LocalPath/Modules/Stack
  const updRes = handlers.tools.wiki_update(
    {
      path: "repos/bytenew-basic-engine/_overview.md",
      frontmatter: { depends_on: [], aliases: [] },
      section: "basic-engine-traderate",
      createSectionIfMissing: true,
      body: "- **职责与边界**：交易评价统一推送服务。",
    },
    engineCtx
  );
  assert.equal(updRes.details.ok, true);
  const engRawAfterUpd = fs.readFileSync(engOv.details.absPath, "utf8");
  assert.equal(engRawAfterUpd.includes("\ndepends_on:"), false, "Empty depends_on: [] must be denoised");
  assert.equal(engRawAfterUpd.includes("\naliases:"), false, "Empty aliases: [] must be denoised");

  const getSec = handlers.tools.wiki_get(
    { title: "bytenew-basic-engine", section: "basic-engine-traderate" },
    smartCtx
  );
  const getText = getSec.content[0].text;
  assert.ok(getText.includes(`LocalPath: ${engineRepo}`), "wiki_get section read must include LocalPath");
  assert.ok(getText.includes("Modules: basic-engine-traderate"), "wiki_get must include Modules");
  assert.ok(getText.includes("Stack: java8, dubbo, mysql"), "wiki_get must include Stack");
  assert.ok(getText.includes("交易评价统一推送服务"), "wiki_get must return requested module section");

  const getSmart = handlers.tools.wiki_get({ title: "bytenew-smartscene" }, smartCtx);
  assert.ok(
    getSmart.content[0].text.includes("DependsOn: bytenew-basic-engine/basic-engine-traderate"),
    "wiki_get must include DependsOn when present"
  );

  // 8. Verify defensive unwrapping of { item: ... } gateway wrappers & ### submodule section read/update
  const wrappedUpd = handlers.tools.wiki_update(
    {
      path: "repos/bytenew-basic-engine/_overview.md",
      frontmatter: {
        modules: { item: ["basic-engine-traderate", "basic-engine-worktable"] },
        depends_on: { item: "bytenew-smartscene/smartscene-voc-rate" },
      },
      section: "basic-engine-traderate",
      body: [
        "> 定位与边界：交易评价接入。",
        "",
        "### basic-engine-traderate-interfaces（对外契约包）",
        "- **Dubbo RPC 接口**：",
        "  - `TradeRateRpcService`：RPA 评价接入",
        "",
        "### basic-engine-traderate-service（独立部署服务）",
        "- **服务名**：`basic-engine-traderate-service`",
      ].join("\n"),
    },
    engineCtx
  );
  assert.equal(wrappedUpd.details.ok, true);
  const rawAfterWrap = fs.readFileSync(engOv.details.absPath, "utf8");
  assert.equal(rawAfterWrap.includes("item:"), false, "{ item: ... } wrapper must be unwrapped into plain YAML array");
  assert.ok(rawAfterWrap.includes("bytenew-smartscene/smartscene-voc-rate"));

  // Reading ## returns both ### submodules
  const getH2 = handlers.tools.wiki_get(
    { title: "bytenew-basic-engine", section: "basic-engine-traderate" },
    smartCtx
  );
  assert.ok(getH2.content[0].text.includes("### basic-engine-traderate-interfaces"));
  assert.ok(getH2.content[0].text.includes("### basic-engine-traderate-service"));

  // Reading ### returns ONLY the target physical submodule (matching prefix before （...）)
  const getH3 = handlers.tools.wiki_get(
    { title: "bytenew-basic-engine", section: "basic-engine-traderate-interfaces" },
    smartCtx
  );
  assert.ok(getH3.content[0].text.includes("TradeRateRpcService"));
  assert.equal(getH3.content[0].text.includes("basic-engine-traderate-service"), false);

  // Updating ### replaces ONLY that submodule without touching sibling ###
  const updH3 = handlers.tools.wiki_update(
    {
      path: "repos/bytenew-basic-engine/_overview.md",
      section: "basic-engine-traderate-interfaces",
      body: "- **Dubbo RPC 接口**：\n  - `TradeRateRpcService`：更新后的描述",
    },
    engineCtx
  );
  assert.equal(updH3.details.ok, true);
  const getH2After = handlers.tools.wiki_get(
    { title: "bytenew-basic-engine", section: "basic-engine-traderate" },
    smartCtx
  );
  assert.ok(getH2After.content[0].text.includes("更新后的描述"));
  assert.ok(getH2After.content[0].text.includes("### basic-engine-traderate-service"));

  // 9. Verify depRadar prioritizes documented wiki cards over undocumented strings (even past index 6)
  const manyDepsUpd = handlers.tools.wiki_update(
    {
      path: "repos/bytenew-basic-engine/_overview.md",
      frontmatter: {
        depends_on: [
          "undoc-repo-1",
          "undoc-repo-2",
          "undoc-repo-3",
          "undoc-repo-4",
          "undoc-repo-5",
          "undoc-repo-6",
          "bytenew-smartscene",
        ],
      },
    },
    engineCtx
  );
  assert.equal(manyDepsUpd.details.ok, true);
  const engStart = { systemPromptOptions: { sections: {} } };
  handlers.onBeforeAgentStart(engStart, engineCtx);
  const engInjected = engStart.systemPromptOptions.sections["pi-wiki"];
  assert.ok(
    engInjected.includes("bytenew-smartscene (智能场景与 VOC 核心业务编排服务。)"),
    "Documented wiki dependency card must be prioritized ahead of undocumented entries"
  );
});
