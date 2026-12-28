import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.mjs";
import { previewTaskClose } from "../src/close.mjs";
import { checkRepoGroundingDrift, readRepoGrounding, recordOverviewGrounding } from "../src/grounding.mjs";
import { loadLibrariesIndexes } from "../src/index-store.mjs";
import { resolveLibraries } from "../src/library.mjs";
import { lintLibraries } from "../src/lint.mjs";
import { refreshOverviewAutoIndex } from "../src/moc.mjs";
import { buildSessionContext, computeHealthAlert, getEntry } from "../src/query.mjs";
import { saveEntry, updateEntry } from "../src/save.mjs";
import { formatScanReport, scanRepository } from "../src/scan.mjs";
import { writeTaskDoc } from "../src/task.mjs";

function makeEnv(repoName = "repo-a") {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wiki-p2-"));
  const globalRoot = path.join(tmp, "wiki");
  const repoRoot = path.join(tmp, repoName);
  fs.mkdirSync(globalRoot, { recursive: true });
  fs.mkdirSync(path.join(repoRoot, ".git"), { recursive: true });
  const { config } = loadConfig({ cwd: repoRoot, overrides: { globalRoot } });
  return { tmp, globalRoot, repoRoot, cwd: repoRoot, config };
}

function writeFile(root, rel, content) {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, "utf8");
  return abs;
}

test("CAP-03: Grounding v2 ignores comment-only edits, streams >2MB files, and catches added architecture files", () => {
  const env = makeEnv("order-java");
  const ctrlAbs = writeFile(
    env.repoRoot,
    "src/main/java/com/acme/OrderController.java",
    `package com.acme;
@RestController
@RequestMapping("/api/orders")
public class OrderController {
  @GetMapping("/list")
  public String list() { return "https://example.com/ok"; }
}
`
  );
  // Create a 2.2MB large file
  const largeRel = "src/main/resources/big-rules.json";
  writeFile(env.repoRoot, largeRel, `{"data":"${"x".repeat(2_250_000)}"}`);

  const saved = saveEntry(
    {
      title: "order-java 项目概览",
      type: "overview",
      scope: "repo:order-java",
      role: "primary",
      summary: "订单服务",
      tags: ["order"],
      localPath: env.repoRoot,
      sourceCommit: "abc1234",
      groundedFiles: ["src/main/java/com/acme/OrderController.java", largeRel],
      body: "## 职责与边界\n订单服务。\n",
    },
    env
  );
  assert.equal(saved.ok, true);

  const cacheDir = path.join(env.globalRoot, ".wiki");
  const grounding = readRepoGrounding(cacheDir, "order-java");
  assert.ok(grounding);
  assert.ok(grounding.files["src/main/java/com/acme/OrderController.java"].normalizedSha256);
  assert.ok(grounding.files[largeRel]?.sha256, ">2MB file must be hashed via streaming, not silently skipped");
  assert.equal(grounding.files[largeRel].largeFile, true);

  // 1. Comment-only + whitespace edit must NOT trigger grounding drift or healthAlert
  fs.writeFileSync(
    ctrlAbs,
    `package com.acme;
// Added a javadoc comment
/* Multi-line
   comment only */
@RestController
@RequestMapping("/api/orders")
public class OrderController {
  @GetMapping("/list")
  public String list() { return "https://example.com/ok"; } // trailing comment
}
`,
    "utf8"
  );
  const driftAfterComment = checkRepoGroundingDrift(env.repoRoot, grounding);
  assert.equal(driftAfterComment.drifted.length, 0, "Comment-only edit must not trigger grounding drift");

  const libsClean = loadLibrariesIndexes(resolveLibraries(env));
  const healthClean = computeHealthAlert(libsClean, {
    currentRepo: "order-java",
    repoRoot: env.repoRoot,
    config: env.config,
  });
  assert.equal(healthClean.driftedDocs, 0);

  // 2. Adding a brand-new Controller & MQ Consumer outside tracked whitelist MUST trigger added_architecture drift
  writeFile(
    env.repoRoot,
    "src/main/java/com/acme/OrderRefundController.java",
    `@RestController\npublic class OrderRefundController {}\n`
  );
  writeFile(
    env.repoRoot,
    "src/main/java/com/acme/OrderRefundConsumer.java",
    `@RocketMQMessageListener(topic="REFUND", consumerGroup="GID_REFUND")\npublic class OrderRefundConsumer {}\n`
  );
  const driftAfterAdd = checkRepoGroundingDrift(env.repoRoot, grounding);
  assert.equal(driftAfterAdd.addedArchitectureFiles.length, 2);
  assert.ok(driftAfterAdd.drifted.some((d) => d.status === "added_architecture"));

  const healthAfterAdd = computeHealthAlert(libsClean, {
    currentRepo: "order-java",
    repoRoot: env.repoRoot,
    config: env.config,
  });
  assert.equal(healthAfterAdd.driftedDocs, 1, "Added Controller/Consumer must trigger health alert");

  const lintAfterAdd = lintLibraries(env);
  assert.ok(
    lintAfterAdd.issues.some((i) => i.rule === "L022" && i.message.includes("New architecture file")),
    "L022 must report newly added architecture files"
  );
});

test("CAP-07: cross-repo depends_on and repos graph participate in wiki_get(follow:true, depth=2) and cardless lint", () => {
  const env = makeEnv("repo-a");

  saveEntry(
    {
      title: "repo-c 项目概览",
      type: "overview",
      scope: "repo:repo-c",
      role: "dependency",
      summary: "商品目录基础服务",
      tags: ["catalog"],
      modules: ["catalog"],
      entities: ["CatalogRpcService"],
      body: "## 定位\n目录服务\n",
    },
    env
  );
  saveEntry(
    {
      title: "catalog模块契约",
      type: "reference",
      scope: "repo:repo-c",
      modules: ["catalog"],
      summary: "SKU 查询与类目树契约",
      tags: ["catalog"],
      entities: ["CatalogSkuApi"],
      body: "## 契约\nSKU 查询。\n",
    },
    env
  );
  saveEntry(
    {
      title: "repo-b 项目概览",
      type: "overview",
      scope: "repo:repo-b",
      role: "dependency",
      summary: "履约编排服务",
      tags: ["fulfill"],
      dependsOn: ["repo-c/catalog"],
      entities: ["FulfillOrder"],
      body: "## 定位\n履约服务\n",
    },
    env
  );
  saveEntry(
    {
      title: "repo-a 项目概览",
      type: "overview",
      scope: "repo:repo-a",
      role: "primary",
      summary: "下单入口服务",
      tags: ["order"],
      dependsOn: ["repo-b", "unregistered-dep"],
      body: "## 定位\n下单入口\n",
    },
    env
  );
  saveEntry(
    {
      title: "交易主链路设计",
      type: "design",
      scope: "domain:trade",
      repos: ["repo-a", "repo-b"],
      summary: "下单到履约跨仓主链路",
      tags: ["trade"],
      body: "## 链路\n无显式双链的跨仓设计。\n",
    },
    env
  );

  const libs = loadLibrariesIndexes(resolveLibraries(env));
  const gotA = getEntry(libs, { path: "repos/repo-a/_overview.md", follow: true, followDepth: 2 });
  assert.equal(gotA.found, true);
  assert.ok(gotA.dependencies.some((d) => d.status === "found" && d.path === "repos/repo-b/_overview.md"));
  assert.ok(gotA.dependencies.some((d) => d.status === "missing_card" && d.ref === "unregistered-dep"));
  assert.ok(gotA.referencedBy.some((r) => r.path === "domains/trade/design/交易主链路设计.md"));
  assert.ok(
    gotA.followed.some((f) => f.hop === 2 && f.path === "repos/repo-c/reference/catalog模块契约.md"),
    "followDepth=2 must reach 2nd-hop repo-c/catalog contract"
  );

  const lintRes = lintLibraries(env);
  assert.ok(
    lintRes.issues.some((i) => i.code === "OV_CARDLESS_DEPENDENCY" && i.message.includes("unregistered-dep"))
  );
});

test("CAP-08: multi-language static scan covers Java Feign/DubboRef/Scheduled/@Select/send/routes/hubs, Python Celery/subscribe, Node Prisma/BullMQ, Go Gin Group/GORM", () => {
  // 1. Java
  const javaRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wiki-scan-java-"));
  writeFile(javaRoot, "pom.xml", `<project><groupId>com.acme</groupId><artifactId>order-app</artifactId></project>`);
  writeFile(
    javaRoot,
    "src/main/java/com/acme/api/OrderRpcService.java",
    `package com.acme.api; public interface OrderRpcService { void cancel(); }`
  );
  writeFile(
    javaRoot,
    "src/main/java/com/acme/service/OrderRpcServiceImpl.java",
    `package com.acme.service;
@DubboService
public class OrderRpcServiceImpl implements OrderRpcService {
  @DubboReference
  private InventoryRpcService inventoryRpc;
  public void cancel() {
    rocketMQTemplate.syncSend("ORDER_EVENTS:ORDER_CANCELLED", "msg");
  }
}`
  );
  writeFile(
    javaRoot,
    "src/main/java/com/acme/client/PayFeignClient.java",
    `package com.acme.client;
@FeignClient(name = "pay-service", path = "/internal/pay")
public interface PayFeignClient {}`
  );
  writeFile(
    javaRoot,
    "src/main/java/com/acme/web/OrderController.java",
    `package com.acme.web;
@RestController
@RequestMapping("/api/v1/orders")
public class OrderController {
  @PostMapping("/cancel")
  public void cancel() {}
  @Scheduled(cron = "0 */5 * * * ?")
  public void sweepExpiredOrders() {}
}`
  );
  writeFile(
    javaRoot,
    "src/main/java/com/acme/mapper/OrderMapper.java",
    `package com.acme.mapper;
public interface OrderMapper {
  @Select("SELECT * FROM t_order_archive WHERE id = #{id}")
  Object findById(long id);
}`
  );

  const javaScan = scanRepository(javaRoot);
  const js = javaScan.javaSignals;
  assert.ok(js.feignClients.some((c) => c.client === "PayFeignClient" && c.serviceName === "pay-service"));
  assert.ok(js.dubboReferences.some((r) => r.interface === "InventoryRpcService"));
  assert.ok(js.dubboServices.some((s) => s.implClass === "OrderRpcServiceImpl"));
  assert.ok(js.jobs.some((j) => j.name === "sweepExpiredOrders" && j.kind === "spring-scheduled"));
  assert.ok(js.httpRoutes.some((r) => r.method === "POST" && r.path === "/api/v1/orders/cancel"));
  assert.ok(js.mq.topics.includes("ORDER_EVENTS"));
  assert.ok(js.mq.tags.includes("ORDER_CANCELLED"));
  assert.ok(js.dataModels.byModule.some((m) => m.tables.some((t) => t.table === "t_order_archive")));
  assert.ok(js.suggestedReads.length > 0, "Java scanner must output suggestedReads");

  // 2. Python (Celery + subscribe)
  const pyRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wiki-scan-py-"));
  writeFile(pyRoot, "requirements.txt", "celery\nfastapi\n");
  writeFile(
    pyRoot,
    "mq/order_consumer.py",
    `class OrderConsumer:
    def start(self, consumer):
        consumer.subscribe("TOPIC_ORDER_PY", "TAG_CREATED || TAG_PAID")
`
  );
  writeFile(
    pyRoot,
    "tasks/billing.py",
    `@app.task(name="billing.reconcile_daily")
def reconcile_daily():
    pass
`
  );
  const pyScan = scanRepository(pyRoot);
  assert.ok(pyScan.pythonSignals.mq.topics.includes("TOPIC_ORDER_PY"));
  assert.ok(pyScan.pythonSignals.mq.tags.includes("TAG_CREATED"));
  assert.ok(pyScan.pythonSignals.scheduledJobs.some((j) => j.target === "billing.reconcile_daily"));

  // 3. Node/TS (Prisma + BullMQ)
  const nodeRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wiki-scan-node-"));
  writeFile(nodeRoot, "package.json", JSON.stringify({ name: "node-orders", dependencies: { bullmq: "^5.0.0" } }));
  writeFile(
    nodeRoot,
    "prisma/schema.prisma",
    `model OrderItem {
  id Int @id
  @@map("t_order_item")
}
`
  );
  writeFile(
    nodeRoot,
    "src/queues/email.ts",
    `import { Queue, Worker } from "bullmq";
export const emailQueue = new Queue("email-dispatch");
export const emailWorker = new Worker("email-dispatch", async () => {});
`
  );
  const nodeScan = scanRepository(nodeRoot);
  assert.ok(nodeScan.nodeSignals.dataModels.prismaModels.some((m) => m.model === "OrderItem" && m.table === "t_order_item"));
  assert.ok(nodeScan.nodeSignals.queues.some((q) => q.name === "email-dispatch" && q.kind === "queue"));
  assert.ok(nodeScan.nodeSignals.queues.some((q) => q.name === "email-dispatch" && q.kind === "worker"));

  // 4. Go (Gin Group prefix stack + GORM)
  const goRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wiki-scan-go-"));
  writeFile(goRoot, "go.mod", "module example.com/orders\ngo 1.22\n");
  writeFile(
    goRoot,
    "cmd/server/main.go",
    `package main
func main() {
  r := gin.Default()
  v1 := r.Group("/api/v1")
  orders := v1.Group("/orders")
  orders.GET("/list", listOrders)
  orders.POST("/:id/cancel", cancelOrder)
  db.AutoMigrate(&Order{}, &Payment{})
}
type Order struct{}
func (Order) TableName() string { return "t_go_order" }
`
  );
  const goScan = scanRepository(goRoot);
  assert.ok(goScan.goSignals.httpRoutes.some((r) => r.method === "GET" && r.path === "/api/v1/orders/list"));
  assert.ok(goScan.goSignals.httpRoutes.some((r) => r.method === "POST" && r.path === "/api/v1/orders/:id/cancel"));
  assert.ok(goScan.goSignals.dataModels.gormModels.some((m) => m.model === "Order" && m.table === "t_go_order"));
  assert.ok(goScan.goSignals.dataModels.gormModels.some((m) => m.model === "Payment"));
  const report = formatScanReport(goScan);
  assert.ok(report.includes("/api/v1/orders/list"));
  assert.ok(report.includes("t_go_order"));
});

test("CAP-09: buildSessionContext reserves Key entries budget, prioritizes incidents/decisions, and always reports omitted count", () => {
  const env = makeEnv("dense-repo");
  for (let i = 1; i <= 7; i++) {
    saveEntry(
      {
        title: `dep-${i}`,
        type: "overview",
        scope: `repo:dep-${i}`,
        role: "dependency",
        summary: `上游依赖仓库 ${i} 提供长摘要描述信息用于挤压上下文预算空间`,
        tags: [`dep-${i}`],
        body: "## 定位\ndep\n",
      },
      env
    );
  }
  saveEntry(
    {
      title: "dense-repo 项目概览",
      type: "overview",
      scope: "repo:dense-repo",
      role: "primary",
      summary: "高密度核心业务仓库，包含十个模块与八个上游依赖。",
      modules: ["m1", "m2", "m3", "m4", "m5", "m6", "m7", "m8", "m9", "order-mq"],
      dependsOn: ["dep-1", "dep-2", "dep-3", "dep-4", "dep-5", "dep-6", "dep-7", "dep-8"],
      tags: ["dense"],
      localPath: env.repoRoot,
      body: "## 定位\ndense\n",
    },
    env
  );

  for (let i = 1; i <= 20; i++) {
    saveEntry(
      {
        title: `普通参考文档-${i}`,
        type: "reference",
        scope: "repo:dense-repo",
        summary: `参考 ${i}`,
        tags: [`ref-${i}`],
        ignoreSimilar: true,
        body: `## 内容\n参考 ${i}\n`,
      },
      env
    );
  }
  for (let i = 1; i <= 4; i++) {
    saveEntry(
      {
        title: `线上故障复盘-${i}`,
        type: "incident",
        scope: "repo:dense-repo",
        modules: i === 1 ? ["order-mq"] : ["m1"],
        summary: `致命踩坑 ${i}`,
        tags: [`inc-${i}`],
        ignoreSimilar: true,
        body: `## 复盘\n踩坑 ${i}\n`,
      },
      env
    );
  }
  for (let i = 1; i <= 3; i++) {
    writeTaskDoc({ taskName: `活跃任务${i}`, docType: "design", content: "## 设计\nx\n" }, env);
  }

  const libs = loadLibrariesIndexes(resolveLibraries(env));
  const rootCtx = buildSessionContext(libs, { currentRepo: "dense-repo", config: env.config });
  assert.ok(rootCtx.text.length <= 920, `Context too long: ${rootCtx.text.length}`);
  assert.ok(rootCtx.text.includes("[incident]"), "High-priority incidents must be surfaced in Key entries");
  assert.match(rootCtx.text, /\+\d+ more; use wiki_search/, "Omitted entry count must always be reported");

  const modCtx = buildSessionContext(libs, {
    currentRepo: "dense-repo",
    currentModule: "order-mq",
    config: env.config,
  });
  assert.ok(modCtx.text.includes("线上故障复盘-1"), "Current module incident must rank #1 in module mode");
  assert.match(modCtx.text, /\+\d+ more; use wiki_search/);
});

test("CAP-10 & CAP-17: close preview filters transient docs, suggests merge section, and recursively absorbs nested dirs", () => {
  const env = makeEnv("pay-svc");
  saveEntry(
    {
      title: "支付回调幂等",
      type: "design",
      scope: "repo:pay-svc",
      summary: "支付回调防重与状态机设计",
      tags: ["payment", "idempotent"],
      entities: ["t_pay_callback"],
      body: "## 幂等校验机制\n使用唯一流水号。\n\n## 重试与告警\n告警阈值。\n",
    },
    env
  );

  // Create active task with design + noisy scratch/meeting docs
  const t = writeTaskDoc(
    {
      taskName: "支付回调幂等优化",
      docType: "design",
      entities: ["t_pay_callback"],
      content: "## 幂等校验机制\n新增分布式锁兜底。\n",
    },
    env
  );
  const taskDir = path.join(env.globalRoot, t.taskDir);
  fs.writeFileSync(path.join(taskDir, "临时排查流水账.md"), "## 日志\n10:00 查日志\n", "utf8");
  fs.writeFileSync(path.join(taskDir, "会议纪要.md"), "## 讨论\n周三评审\n", "utf8");

  const preview = previewTaskClose({ taskId: t.taskId }, env);
  assert.equal(preview.ok, true);
  const scratchAct = preview.recommendedActions.find((a) => a.sourceDoc.includes("临时排查流水账"));
  const meetingAct = preview.recommendedActions.find((a) => a.sourceDoc.includes("会议纪要"));
  const designAct = preview.recommendedActions.find((a) => a.docType === "design");
  assert.equal(scratchAct.action, "skip", "Transient scratch log must default to skip");
  assert.equal(meetingAct.action, "skip", "Meeting minutes must default to skip");
  assert.equal(designAct.action, "merge");
  assert.equal(designAct.suggestedSection, "幂等校验机制");
  assert.ok(designAct.sectionConfidence >= 0.8);

  // CAP-17: nested readonly directory absorb
  const legacyDir = path.join(env.tmp, "legacy-docs");
  writeFile(
    legacyDir,
    "旧方案-设计.md",
    `---\ntitle: 旧方案设计\nrepos: [repo-top]\n---\n\n| 字段 | 说明 |\n|---|---|\n| id | 主键 |\n\n正文首句摘要。\n`
  );
  writeFile(
    legacyDir,
    "nested/深层调研报告.md",
    `---\ntitle: 深层调研\nrepos: [repo-nested]\nentities: [t_deep_entity]\n---\n\n## 结论\n深层调研结论。\n`
  );
  writeFile(legacyDir, "nested/deeper/更深设计.md", "## 架构\n三层嵌套文档。\n");
  writeFile(legacyDir, "evidence/ignore-me.md", "不应被收集的附件目录。\n");

  const absorb = previewTaskClose({ sourcePath: legacyDir }, env);
  assert.equal(absorb.ok, true);
  assert.equal(absorb.docs.length, 3, "Must recursively collect top + nested + deeper docs while skipping evidence/");
  assert.ok(absorb.meta.repos.includes("repo-top") && absorb.meta.repos.includes("repo-nested"));
  assert.ok(absorb.meta.entities.includes("t_deep_entity"));
  const topDoc = absorb.docs.find((d) => d.fileName === "旧方案-设计.md");
  assert.equal(topDoc.tableCount, 1);
  assert.ok(topDoc.charCount > 20);
});

test("CAP-11: lint detects cross-page broken anchors, SimHash body duplicates, and code-recap notes", () => {
  const env = makeEnv("decay-repo");

  const target = saveEntry(
    {
      title: "支付回调幂等",
      type: "design",
      scope: "repo:decay-repo",
      summary: "幂等设计",
      tags: ["payment"],
      body: "## 幂等实现\n通过唯一键保障幂等。\n",
    },
    env
  );
  assert.equal(target.ok, true);

  // 1. Cross-page broken anchor vs valid anchor
  saveEntry(
    {
      title: "调用方说明",
      type: "howto",
      scope: "repo:decay-repo",
      summary: "接入指南",
      tags: ["client"],
      ignoreSimilar: true,
      body: "## 参考\n- 有效：[[支付回调幂等#幂等实现]]\n- 无效：[[支付回调幂等#不存在的章节]]\n",
    },
    env
  );

  // 2. Identical body with completely different title & tags (metadata Jaccard = 0, caught by SimHash)
  const sharedBody = [
    "## 核心流程与约束",
    "当下游支付网关发生网络超时或返回未知状态时，系统必须在本地事务表写入待核对任务记录，",
    "并通过定时补偿任务每分钟向渠道发起主动查询，确认终态后再推进订单状态机避免资损。",
    "所有写操作均采用业务流水号与渠道单号双唯一索引兜底，确保并发回调场景下严格单次入账。",
  ].join("\n");
  saveEntry(
    {
      title: "渠道终态核对机制",
      type: "design",
      scope: "repo:decay-repo",
      summary: "摘要甲",
      tags: ["alpha"],
      ignoreSimilar: true,
      body: sharedBody,
    },
    env
  );
  saveEntry(
    {
      title: "账务异步补偿记录",
      type: "note",
      scope: "repo:decay-repo",
      summary: "摘要乙",
      tags: ["omega"],
      ignoreSimilar: true,
      body: sharedBody,
    },
    env
  );

  // 3. Pure code-recap note with high identifier density and zero rationale/decision cues
  saveEntry(
    {
      title: "类清单速记",
      type: "note",
      scope: "repo:decay-repo",
      summary: "类列表",
      tags: ["misc"],
      ignoreSimilar: true,
      body: [
        "## 清单",
        "OrderController.createOrder OrderServiceImpl.saveOrder OrderMapper.insertOrder",
        "PaymentFacade.executePay PaymentGatewayClient.postRequest BillingDao.updateRow",
        "src/order/OrderHandler.java src/pay/PaymentClient.java src/dao/OrderRepo.java",
        "user_order_info order_item_record pay_channel_config trade_snapshot_log",
        "InventoryManager.deductStock WarehouseClient.lockSku ShippingService.dispatchJob",
      ].join("\n"),
    },
    env
  );

  const lintRes = lintLibraries(env);
  assert.ok(
    lintRes.issues.some((i) => i.rule === "L008" && i.message.includes("Broken wikilink anchor") && i.message.includes("不存在的章节")),
    "Must detect cross-page broken wikilink anchor"
  );
  assert.equal(
    lintRes.issues.some((i) => i.rule === "L008" && i.message.includes("幂等实现")),
    false,
    "Valid cross-page anchor must not raise L008"
  );
  assert.ok(
    lintRes.issues.some((i) => i.rule === "L025" && i.message.includes("Near-duplicate body content")),
    "Must detect body-only duplicate via SimHash"
  );
  assert.ok(
    lintRes.issues.some((i) => i.rule === "L028" && i.path.includes("类清单速记")),
    "Must flag pure code-recap entry with L028 info"
  );
});

test("CAP-13: lossless frontmatter preserves comments/| chomp/block lists, full-body warns on dropped callout, and L007 protects Obsidian external renames", () => {
  const env = makeEnv("obs-repo");
  const docRel = "repos/obs-repo/design/订单设计.md";
  const docAbs = writeFile(
    env.globalRoot,
    docRel,
    `---
# 人工顶部注释
title: 订单设计 # 标题行内注释
type: design
scope: repo:obs-repo
description: |
  第一行说明
  第二行说明
aliases:
  - 订单模块
  - order-core
tags: [order]
status: active
created: 2026-12-20
updated: 2026-12-20
# 人工底部注释
---

## 方案

> [!warning] 人工提示
> 请勿随意修改状态机。

%% 内部备注 %%

![[assets/flow.png]]
`
  );

  // 1. Section append must preserve YAML comments, `description: |`, and block list `aliases:`
  const u1 = updateEntry(
    { path: docRel, section: "方案", sectionMode: "append", body: "补充一条说明。" },
    env
  );
  assert.equal(u1.ok, true);
  const afterSec = fs.readFileSync(docAbs, "utf8");
  assert.ok(afterSec.includes("# 人工顶部注释"));
  assert.ok(afterSec.includes("title: 订单设计 # 标题行内注释"));
  assert.ok(afterSec.includes("description: |\n  第一行说明"));
  assert.ok(afterSec.includes("aliases:\n  - 订单模块\n  - order-core"));
  assert.ok(afterSec.includes("# 人工底部注释"));

  // 2. Full-body rewrite dropping Callout / %%comment%% / embed emits explicit warning
  const u2 = updateEntry({ path: docRel, body: "## 方案\n全新简洁内容。\n" }, env);
  assert.equal(u2.ok, true);
  assert.ok(u2.warnings.length >= 1 && u2.warnings[0].includes("Obsidian Callout"));

  // 3. Obsidian external rename: rename file on disk without changing frontmatter title
  const renamedAbs = path.join(env.globalRoot, "repos/obs-repo/design/订单领域设计.md");
  fs.renameSync(docAbs, renamedAbs);

  // Default lint --fix must NOT revert the external rename!
  const fixDefault = lintLibraries(env, { fix: true });
  assert.equal(fs.existsSync(renamedAbs), true, "Default lint --fix must preserve Obsidian external rename");
  assert.equal(fs.existsSync(docAbs), false);
  assert.ok(fixDefault.issues.some((i) => i.rule === "L007"));

  // Explicit fixFilenames='sync-title' syncs title to filename and preserves old title in aliases
  const fixSync = lintLibraries(env, { fix: true, fixFilenames: "sync-title" });
  assert.equal(fs.existsSync(renamedAbs), true);
  const syncedText = fs.readFileSync(renamedAbs, "utf8");
  assert.ok(syncedText.includes("title: 订单领域设计"));
  assert.ok(syncedText.includes("订单设计"), "Old title must be preserved in aliases");
  assert.ok(fixSync.fixed.some((f) => f.syncedTitle === "订单领域设计"));
});
