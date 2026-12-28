import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createWikiRuntime } from "../src/runtime.mjs";
import { loadConfig } from "../src/config.mjs";
import { resolveLibraries } from "../src/library.mjs";
import { loadLibrariesIndexes } from "../src/index-store.mjs";
import { buildSessionContext } from "../src/query.mjs";
import { saveEntry, updateEntry } from "../src/save.mjs";
import { writeTaskDoc } from "../src/task.mjs";
import { applyTaskClose, previewTaskClose } from "../src/close.mjs";
import { lintLibraries } from "../src/lint.mjs";
import { scanWikiGc } from "../src/gc.mjs";
import { analyzeWikiGraph } from "../src/insights.mjs";
import { initWikiSchema, readWikiSchema } from "../src/raw.mjs";

function makeTempEnv(repoName = "order-service") {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wiki-karpathy-v2-"));
  const globalRoot = path.join(tmp, "vault");
  const repoRoot = path.join(tmp, repoName);
  fs.mkdirSync(globalRoot, { recursive: true });
  fs.mkdirSync(path.join(repoRoot, ".git"), { recursive: true });
  const notifications = [];
  const mockPi = { appendEntry() {} };
  const ctx = {
    cwd: repoRoot,
    ui: {
      notify(msg) {
        notifications.push(msg);
      },
      setStatus() {},
    },
    sessionManager: { getBranch: () => [] },
  };
  const runtime = createWikiRuntime(mockPi, { globalRoot });
  return { tmp, globalRoot, repoRoot, repoName, ctx, notifications, ...runtime };
}

test("P0-1: Immutable raw/ layer guard, ingest status tracking, SHA-256 drift, and clean provenance", async () => {
  const { globalRoot, repoRoot, ctx, handlers } = makeTempEnv("billing-service");
  const rawDir = path.join(globalRoot, "raw", "prd");
  fs.mkdirSync(rawDir, { recursive: true });
  const rawFile = path.join(rawDir, "计费扣减PRD.md");
  fs.writeFileSync(
    rawFile,
    "---\ntitle: 计费扣减PRD\nrepos: [billing-service]\nentities: [BillingQuotaRpcService]\n---\n\n## 背景\n扣减必须幂等。\n",
    "utf8"
  );
  const rawData = path.join(rawDir, "metrics.json");
  fs.writeFileSync(rawData, '{"version": 1}\n', "utf8");

  // 1. Editing or overwriting existing raw/ files MUST be blocked (both .md and non-.md)
  const blockEditMd = handlers.onToolCall({ toolName: "edit", input: { path: rawFile } }, ctx);
  assert.equal(blockEditMd?.block, true);
  assert.ok(blockEditMd.reason.includes("raw/"));

  const blockOverwriteMd = handlers.onToolCall({ toolName: "write", input: { path: rawFile } }, ctx);
  assert.equal(blockOverwriteMd?.block, true);

  const blockEditJson = handlers.onToolCall({ toolName: "edit", input: { path: rawData } }, ctx);
  assert.equal(blockEditJson?.block, true);

  const blockBashRedir = handlers.onToolCall(
    { toolName: "bash", input: { command: `echo hi > "${rawFile}"` } },
    ctx
  );
  assert.equal(blockBashRedir?.block, true);

  // Creating a brand-new file inside raw/ is allowed (e.g. saving a clipped raw article)
  const allowNewRaw = handlers.onToolCall(
    { toolName: "write", input: { path: path.join(rawDir, "新剪藏.md") } },
    ctx
  );
  assert.equal(allowNewRaw, undefined);

  // 2. Index tracks unprocessed raw sources & lint does NOT flag raw/ as L024 stray markdown
  const lintBefore = lintLibraries({ cwd: repoRoot, config: { globalRoot } });
  assert.equal(
    lintBefore.issues.some((i) => i.rule === "L024" && i.path.startsWith("raw/")),
    false,
    "raw/ must not be flagged as stray L024"
  );

  // 3. Preview raw/ file enters mode='ingest' with portable relative sourcePath
  const prev = handlers.tools.wiki_task_close_preview({ sourcePath: "raw/prd/计费扣减PRD.md" }, ctx).details;
  assert.equal(prev.ok, true);
  assert.equal(prev.mode, "ingest");
  assert.equal(prev.sourcePath, "raw/prd/计费扣减PRD.md");

  // 4. Apply ingest promotes into wiki, records portable `sources: [raw/prd/计费扣减PRD.md]`, updates raw-state & _log.md
  const applied = handlers.tools.wiki_task_close_apply(
    {
      sourcePath: "raw/prd/计费扣减PRD.md",
      actions: [
        {
          action: "create",
          title: "计费扣减幂等规范",
          type: "design",
          scope: "repo:billing-service",
          summary: "计费扣减必须按 requestId 幂等。",
          tags: ["billing", "idempotency"],
          entities: ["BillingQuotaRpcService"],
          body: "## 幂等约束\n按 requestId 去重。\n",
        },
      ],
    },
    ctx
  ).details;
  assert.equal(applied.ok, true);
  assert.equal(applied.mode, "ingest");
  assert.equal(fs.existsSync(rawFile), true, "raw/ file must remain untouched on disk");

  const promoted = fs.readFileSync(path.join(globalRoot, applied.promotedTo[0]), "utf8");
  assert.ok(promoted.includes("raw/prd/计费扣减PRD.md"));

  const logMd = fs.readFileSync(path.join(globalRoot, "_log.md"), "utf8");
  assert.ok(logMd.includes("[ingest]"));

  // Check raw status is now 'ingested'
  const preloaded = loadConfig({ cwd: repoRoot, overrides: { globalRoot } });
  const env = resolveLibraries({ cwd: repoRoot, config: preloaded.config, preloaded });
  let loaded = loadLibrariesIndexes(env);
  assert.equal(loaded[0].index.rawSources["raw/prd/计费扣减PRD.md"].status, "ingested");

  // 5. Modify raw file externally -> status flips to 'updated_since_ingest'
  fs.appendFileSync(rawFile, "\n## 新增\n支持回滚。\n", "utf8");
  loaded = loadLibrariesIndexes(env);
  assert.equal(loaded[0].index.rawSources["raw/prd/计费扣减PRD.md"].status, "updated_since_ingest");

  // /wiki raw command lists raw sources
  const rawOut = await handlers.handleCommand("raw", ctx);
  assert.ok(rawOut.includes("updated_since_ingest"));
});

test("P0-2 & P0-3: _schema.md init/injection + _index.md full content catalog + multi-page impactMap", async () => {
  const { globalRoot, repoRoot, repoName, ctx, handlers } = makeTempEnv("svc-core");

  // 1. /wiki init-schema creates _schema.md and raw/, and is not flagged by L024
  const initOut = await handlers.handleCommand("init-schema", ctx);
  assert.ok(initOut.includes("Initialized vault schema"));
  assert.equal(readWikiSchema(globalRoot).exists, true);
  assert.equal(fs.existsSync(path.join(globalRoot, "raw")), true);

  // 2. Populate repo overview, dependent downstream repo overview, domain design, and backlink peer
  saveEntry(
    {
      title: "svc-core",
      type: "overview",
      scope: `repo:${repoName}`,
      role: "primary",
      summary: "核心订单服务",
      modules: ["order-core"],
      entities: ["OrderCoreRpcService"],
      tags: ["order"],
      body: "## 职责与边界\n核心服务。\n\n## order-core\n订单模块。\n",
    },
    { cwd: repoRoot, config: { globalRoot } }
  );

  saveEntry(
    {
      title: "svc-downstream",
      type: "overview",
      scope: "repo:svc-downstream",
      role: "dependency",
      summary: "下游履约服务",
      dependsOn: [repoName],
      tags: ["fulfillment"],
      body: "## 职责与边界\n消费订单事件。\n",
    },
    { cwd: repoRoot, config: { globalRoot } }
  );

  const domDesign = saveEntry(
    {
      title: "订单履约跨仓链路",
      type: "design",
      scope: "domain:order-flow",
      repos: [repoName, "svc-downstream"],
      entities: ["OrderCoreRpcService"],
      summary: "核心订单到履约的端到端链路。",
      tags: ["order", "cross-repo"],
      body: "## 链路\n跨仓协作。\n",
    },
    { cwd: repoRoot, config: { globalRoot } }
  );

  const peerNote = saveEntry(
    {
      title: "订单超时排查指南",
      type: "howto",
      scope: `repo:${repoName}`,
      summary: "排查订单超时步骤。",
      tags: ["timeout"],
      links: [domDesign.path.replace(/\.md$/, "")],
      body: `## 步骤\n先看 [[${domDesign.path.replace(/\.md$/, "")}]]。\n`,
    },
    { cwd: repoRoot, config: { globalRoot } }
  );
  assert.equal(peerNote.ok, true);

  // 3. Check _index.md contains _schema.md reference AND full Catalog listing non-overview entries!
  const indexMd = fs.readFileSync(path.join(globalRoot, "_index.md"), "utf8");
  assert.ok(indexMd.includes("_schema.md"));
  assert.ok(indexMd.includes("## 条目目录（Catalog）"));
  assert.ok(indexMd.includes("订单履约跨仓链路"));
  assert.ok(indexMd.includes("订单超时排查指南"));

  // 4. Session context injects Schema hint within budget
  const preloaded = loadConfig({ cwd: repoRoot, overrides: { globalRoot } });
  const env = resolveLibraries({ cwd: repoRoot, config: preloaded.config, preloaded });
  const sessionCtx = buildSessionContext(loadLibrariesIndexes(env), {
    currentRepo: repoName,
    repoRoot,
    config: preloaded.config,
  });
  assert.equal(sessionCtx.stats.hasSchema, true);
  assert.ok(sessionCtx.text.includes("Schema: _schema.md"));
  assert.ok(sessionCtx.text.length <= 900);

  // 5. Active task close preview builds multi-page impactMap (domain + dependentRepo + sharedEntity)
  const tw = writeTaskDoc(
    {
      taskName: "订单契约升级",
      docType: "design",
      domain: "order-flow",
      repos: [repoName],
      entities: ["OrderCoreRpcService", "OrderCancelEvent"],
      content: "## 变更\n新增取消事件。\n",
    },
    { cwd: repoRoot, config: { globalRoot } }
  );
  const prevRes = handlers.tools.wiki_task_close_preview({ taskId: tw.taskId }, ctx);
  assert.equal(prevRes.details.ok, true);
  const im = prevRes.details.impactMap;
  assert.ok(im.repoOverviews.some((x) => x.targetPath === `repos/${repoName}/_overview.md`));
  assert.ok(im.domainEntries.some((x) => x.path === domDesign.path));
  assert.ok(im.dependentRepoOverviews.some((x) => x.repo === "svc-downstream"));
  assert.ok(prevRes.content[0].text.includes("Cascading impact map"));

  // Lint must NOT complain about _schema.md as stray
  const lint = lintLibraries({ cwd: repoRoot, config: { globalRoot } });
  assert.equal(lint.issues.some((i) => i.path === "_schema.md"), false);
});

test("P1: Karpathy semantic graph insights detect contradictions, missing cross-refs, missing synthesis pages, and gaps", async () => {
  const { globalRoot, repoRoot, ctx, handlers } = makeTempEnv("repo-alpha");
  const envInput = { cwd: repoRoot, config: { globalRoot } };

  // Two repos sharing an entity with NO domain:* synthesis page + cardless dependency
  saveEntry(
    {
      title: "repo-alpha",
      type: "overview",
      scope: "repo:repo-alpha",
      role: "primary",
      summary: "上游服务 A",
      entities: ["SHARED_ORDER_TOPIC"],
      dependsOn: ["repo-beta", "repo-gamma", "unmapped-dep"],
      tags: ["alpha"],
      body: "## 职责与边界\n发送 SHARED_ORDER_TOPIC，下游由 repo-beta 消费。\n",
    },
    envInput
  );
  saveEntry(
    {
      title: "repo-beta",
      type: "overview",
      scope: "repo:repo-beta",
      role: "primary",
      summary: "下游服务 B",
      entities: ["SHARED_ORDER_TOPIC"],
      tags: ["beta"],
      body: "## 职责与边界\n消费 SHARED_ORDER_TOPIC。\n",
    },
    envInput
  );
  saveEntry(
    {
      title: "repo-gamma",
      type: "overview",
      scope: "repo:repo-gamma",
      role: "dependency",
      summary: "基础服务 C",
      tags: ["gamma"],
      body: "## 职责与边界\n基础能力。\n",
    },
    envInput
  );

  // Two active entries sharing entity `OrderSyncService` (contradiction candidate)
  // AND Doc B mentions Doc A's exact title without [[wikilink]] (missing cross-reference)
  saveEntry(
    {
      title: "订单同步架构方案",
      type: "design",
      scope: "repo:repo-alpha",
      entities: ["OrderSyncService"],
      summary: "同步模式方案。",
      tags: ["sync"],
      body: "## 方案\n使用同步调用 OrderSyncService。\n",
    },
    envInput
  );
  saveEntry(
    {
      title: "订单异步补偿策略",
      type: "decision",
      scope: "repo:repo-beta",
      entities: ["OrderSyncService"],
      summary: "异步补偿替代同步。",
      tags: ["compensation"],
      body: "## 决定\n相比 订单同步架构方案，本仓改为异步重试。\n",
    },
    envInput
  );

  const gcScan = scanWikiGc(envInput);
  assert.equal(gcScan.ok, true);
  assert.ok(gcScan.insights.contradictionCandidates.length >= 1);
  assert.ok(
    gcScan.insights.missingCrossReferences.some(
      (m) => m.fromPath.includes("订单异步补偿策略") && m.targetTitle === "订单同步架构方案"
    )
  );
  assert.ok(
    gcScan.insights.missingSynthesisPages.some(
      (s) => s.kind === "cross_repo_entity" && s.entity === "SHARED_ORDER_TOPIC"
    )
  );
  assert.ok(
    gcScan.insights.missingSynthesisPages.some((s) => s.kind === "coupled_repo_cluster")
  );
  assert.ok(
    gcScan.insights.knowledgeGaps.cardlessDependencies.some((d) => d.repo === "unmapped-dep")
  );

  // /wiki insights command outputs readable summary
  const out = await handlers.handleCommand("insights", ctx);
  assert.ok(out.includes("Karpathy 语义图谱体检"));
  assert.ok(out.includes("SHARED_ORDER_TOPIC"));
});

test("P1-2: Pure deep-research session (0 devToolCalls) triggers Query File-Back reminder", () => {
  const { globalRoot, repoRoot, ctx, notifications } = makeTempEnv("research-repo");
  const mockPi = { appendEntry() {} };
  const { handlers } = createWikiRuntime(mockPi, {
    globalRoot,
    remindMinTotalToolCalls: 6,
    remindMinDevToolCalls: 6,
    remindMinResearchToolCalls: 5,
    remindMaxPerSession: 2,
    remindMinGap: 3,
  });

  for (let i = 0; i < 6; i++) {
    handlers.onToolCall({ toolName: i % 2 === 0 ? "read" : "wiki_search", input: {} }, ctx);
  }
  handlers.onAgentSettled({ aborted: false }, ctx);
  assert.equal(notifications.length, 1);
  assert.ok(notifications[0].includes("Query File-Back"));
});

test("P2: Greppable _log.md with micro-edit coalescing, updateSection duplicate heading fix, pre-write policy guard, L028 lint, and workspace provenance L008 info", () => {
  const { globalRoot, repoRoot, repoName, ctx, handlers } = makeTempEnv("demo-app");
  const envInput = { cwd: repoRoot, config: { globalRoot } };

  // 1a. Pre-write policy_rejected guard blocks ticket-prefixed titles (e.g. 禅道85041-..., bug85034-...) BEFORE writing to disk
  const ticketBlocked = handlers.tools.wiki_save(
    {
      title: "禅道85041-回评未发送至平台根因诊断（生成回评只生成文案）",
      type: "reference",
      scope: `repo:${repoName}`,
      summary: "非 bug 设计如此",
      tags: ["rate"],
      body: "## 案例现场\n租户长拓，订单 id 123，13:13 自动生成，13:58 点击生成回评，客服口径如下。\n",
    },
    ctx
  );
  assert.equal(ticketBlocked.details.ok, false);
  assert.equal(ticketBlocked.details.status, "policy_rejected");
  assert.equal(ticketBlocked.details.policyCode, "TICKET_PREFIX_TITLE");
  assert.ok(ticketBlocked.content[0].text.includes("policy_rejected"));
  assert.equal(
    fs.existsSync(path.join(globalRoot, `repos/${repoName}/reference/禅道85041-回评未发送至平台根因诊断（生成回评只生成文案）.md`)),
    false,
    "Blocked ticket-prefixed entry must not be written to disk"
  );

  const bugBlocked = handlers.tools.wiki_save(
    {
      title: "bug85034-打标回评永久停留生成中诊断",
      type: "incident",
      scope: `repo:${repoName}`,
      summary: "卡死",
      tags: ["rate"],
      body: "## 根因\nx\n",
    },
    ctx
  );
  assert.equal(bugBlocked.details.ok, false);
  assert.equal(bugBlocked.details.status, "policy_rejected");
  assert.equal(bugBlocked.details.policyCode, "TICKET_PREFIX_TITLE");

  // 1b. Pre-write policy_rejected guard also blocks dated point-in-time reports unless force=true
  const reportBlocked = handlers.tools.wiki_save(
    {
      title: "系统评测报告-2026-12-21",
      type: "reference",
      scope: `repo:${repoName}`,
      summary: "一次评测快照",
      tags: ["eval"],
      body: "## 结果\n通过率 90%。\n",
    },
    ctx
  );
  assert.equal(reportBlocked.details.ok, false);
  assert.equal(reportBlocked.details.status, "policy_rejected");
  assert.equal(reportBlocked.details.policyCode, "PROCESS_REPORT_TITLE");

  // 1c. Explicit force=true bypasses pre-write block while still emitting warnings & L028 lint + gc surfacing
  const reportForced = handlers.tools.wiki_save(
    {
      title: "系统评测报告-2026-12-21",
      type: "reference",
      scope: `repo:${repoName}`,
      summary: "一次评测快照",
      tags: ["eval"],
      body: "## 案例现场\n租户长拓，订单 id 123，评价 id 456，13:13 自动生成，13:58 点击触发，客服口径见下。\n",
      force: true,
      logAction: "query-fileback",
    },
    ctx
  );
  assert.equal(reportForced.details.ok, true);
  assert.ok(reportForced.details.warnings.some((w) => w.includes("PROCESS_REPORT_TITLE")));
  assert.ok(reportForced.details.warnings.some((w) => w.includes("Case-dump hygiene hint")));

  // L028 lint & wiki_gc catch the forced non-evergreen report
  const lintPre = lintLibraries(envInput);
  assert.ok(
    lintPre.issues.some((i) => i.rule === "L028" && i.severity === "warning" && i.code === "PROCESS_REPORT_TITLE")
  );
  const gcPre = scanWikiGc(envInput);
  assert.ok(gcPre.staleRefresh.some((s) => s.rule === "L028" && s.suggestedAction === "distill_and_trash"));

  // Verify custom logAction + Karpathy greppable `## [YYYY-MM-DD]` header in _log.md
  let logMd = fs.readFileSync(path.join(globalRoot, "_log.md"), "utf8");
  assert.match(logMd, /^## \[\d{4}-\d{2}-\d{2}\] \[query-fileback\]/m);

  // 2. updateSection strips redundant leading heading matching target section (prevents duplicate ## Heading)
  const doc = saveEntry(
    {
      title: "服务路由规范",
      type: "design",
      scope: `repo:${repoName}`,
      summary: "路由规范。",
      tags: ["routing"],
      body: "## 路由规则\n旧规则。\n\n## 其他\n保留。\n",
    },
    envInput
  );
  const upd1 = updateEntry(
    {
      path: doc.path,
      section: "路由规则",
      sectionMode: "replace",
      body: "## 路由规则\n\n新规则 A。",
      reason: "更新内容",
    },
    envInput
  );
  assert.equal(upd1.ok, true);
  const diskBody = fs.readFileSync(path.join(globalRoot, doc.path), "utf8");
  assert.equal((diskBody.match(/^## 路由规则$/gm) || []).length, 1, "Must not duplicate ## 路由规则");
  assert.ok(diskBody.includes("新规则 A。"));

  // 3. Same-day consecutive update micro-edit coalescing in _log.md
  const upd2 = updateEntry(
    {
      path: doc.path,
      section: "路由规则",
      sectionMode: "replace",
      body: "新规则 B。",
      reason: "更新内容", // generic noise -> suppressed!
    },
    envInput
  );
  assert.equal(upd2.ok, true);
  const upd3 = updateEntry(
    {
      path: doc.path,
      section: "路由规则",
      sectionMode: "replace",
      body: "新规则 C。",
      reason: "补充超时阈值约束", // meaningful -> coalesced as sub-bullet under same heading!
    },
    envInput
  );
  assert.equal(upd3.ok, true);

  logMd = fs.readFileSync(path.join(globalRoot, "_log.md"), "utf8");
  const updateHeaders = (logMd.match(/^## \[\d{4}-\d{2}-\d{2}\] \[update\] `repo:demo-app` \| \[\[.*服务路由规范/gm) || []);
  assert.equal(updateHeaders.length, 1, "Same-day consecutive updates on same file should coalesce under 1 heading");
  assert.ok(logMd.includes("- 补充超时阈值约束"));

  // 4. Linking to an existing workspace/archive or raw/ file produces L008 info (not broken warning)
  fs.mkdirSync(path.join(globalRoot, "raw"), { recursive: true });
  fs.writeFileSync(path.join(globalRoot, "raw", "orig.md"), "# Orig\n", "utf8");
  saveEntry(
    {
      title: "引用原件说明",
      type: "note",
      scope: `repo:${repoName}`,
      summary: "测试原件引用。",
      tags: ["provenance"],
      links: ["raw/orig.md"],
      body: "## 说明\n参见 [[raw/orig.md]]。\n",
    },
    envInput
  );
  const lintRes = lintLibraries(envInput);
  const provL008 = lintRes.issues.filter((i) => i.rule === "L008" && i.path.includes("引用原件说明"));
  assert.equal(provL008.length, 1);
  assert.equal(provL008[0].severity, "info");
  assert.ok(provL008[0].message.includes("sources"));
});

test("Domain inference avoids domain:shared fallback, and insights flag shared_bucket_domain + incident_cluster_synthesis", () => {
  const { globalRoot, repoRoot, ctx, handlers } = makeTempEnv("svc-a");
  const envInput = { cwd: repoRoot, config: { globalRoot } };

  // 1. Cross-repo task with NO existing domain -> must ask for domain choice, NEVER default to domain:shared
  const tUnmatched = writeTaskDoc(
    {
      taskName: "跨仓评价回评链路改造",
      docType: "design",
      repos: ["svc-a", "svc-b"],
      content: "## 方案\n两仓协同。\n",
    },
    envInput
  );
  const prevUnmatched = handlers.tools.wiki_task_close_preview({ taskId: tUnmatched.taskId }, ctx);
  assert.equal(prevUnmatched.details.ok, true);
  assert.equal(prevUnmatched.details.domainChoiceHint.needsDomainChoice, true);
  assert.equal(
    prevUnmatched.details.recommendedActions.some((a) => a.suggestedScope === "domain:shared"),
    false,
    "Must never silently fall back to domain:shared"
  );
  assert.ok(prevUnmatched.content[0].text.includes("Domain required:"));

  // 2. Once a real domain exists overlapping svc-a & svc-b, cross-repo task infers it automatically
  saveEntry(
    {
      title: "评价回评域概览",
      type: "overview",
      scope: "domain:voc-rate",
      repos: ["svc-a", "svc-b"],
      summary: "评价回评业务域。",
      tags: ["voc"],
      body: "## 职责与边界\n评价域。\n",
    },
    envInput
  );
  const prevMatched = handlers.tools.wiki_task_close_preview({ taskId: tUnmatched.taskId }, ctx);
  assert.equal(prevMatched.details.domainChoiceHint.needsDomainChoice, false);
  assert.equal(prevMatched.details.domainChoiceHint.inferredDomain, "voc-rate");
  assert.ok(
    prevMatched.details.recommendedActions.some((a) => a.suggestedScope === "domain:voc-rate")
  );

  // 3. Insights detect entries sitting in domain:shared AND incident clusters lacking a design/reference guide
  saveEntry(
    {
      title: "历史遗留跨仓契约",
      type: "reference",
      scope: "domain:shared",
      repos: ["svc-a", "svc-b"],
      summary: "旧兜底域条目。",
      tags: ["legacy"],
      body: "## 契约\n旧。\n",
    },
    envInput
  );
  saveEntry(
    {
      title: "打标回评卡在生成中排查",
      type: "incident",
      scope: "repo:svc-a",
      modules: ["voc-rate"],
      entities: ["voc_order_rate"],
      summary: "V3 建单失败无回写。",
      tags: ["incident-a"],
      body: "## 根因\n过滤导致无回写。\n",
    },
    envInput
  );
  saveEntry(
    {
      title: "回评队列积压超时排查",
      type: "incident",
      scope: "repo:svc-a",
      modules: ["voc-rate"],
      entities: ["voc_order_rate"],
      summary: "队列积压。",
      tags: ["incident-b"],
      ignoreSimilar: true,
      body: "## 根因\n消费并发不足。\n",
    },
    envInput
  );

  const gc = scanWikiGc(envInput);
  assert.ok(
    gc.insights.missingSynthesisPages.some((s) => s.kind === "shared_bucket_domain"),
    "Expected shared_bucket_domain insight"
  );
  assert.ok(
    gc.insights.missingSynthesisPages.some(
      (s) => s.kind === "incident_cluster_synthesis" && s.scope === "repo:svc-a"
    ),
    "Expected incident_cluster_synthesis insight"
  );
});
