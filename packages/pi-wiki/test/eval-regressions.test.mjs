import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../src/config.mjs";
import { validateFrontmatter } from "../src/entry.mjs";
import { INDEX_VERSION, loadLibrariesIndexes } from "../src/index-store.mjs";
import { resolveLibraries } from "../src/library.mjs";
import { lintLibraries } from "../src/lint.mjs";
import { buildSessionContext } from "../src/query.mjs";
import { createWikiRuntime } from "../src/runtime.mjs";
import { saveEntry, updateEntry } from "../src/save.mjs";
import { formatScanReport, scanRepository } from "../src/scan.mjs";
import { writeTaskDoc } from "../src/task.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

function makeSandbox(repoName = "repo-a") {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wiki-eval-reg-"));
  const globalRoot = path.join(tmp, "vault");
  const repoRoot = path.join(tmp, repoName);
  fs.mkdirSync(globalRoot, { recursive: true });
  fs.mkdirSync(path.join(repoRoot, ".git"), { recursive: true });
  const mockPi = { appendEntry() {} };
  const ctx = {
    cwd: repoRoot,
    ui: { notify() {}, setStatus() {} },
    sessionManager: { getBranch: () => [] },
  };
  const runtime = createWikiRuntime(mockPi, { globalRoot });
  return { tmp, globalRoot, repoRoot, repoName, ctx, ...runtime };
}

test("F-01: wiki_task_write reuses bound task when same taskName is passed, and creates new task for distinct taskName", () => {
  const { globalRoot, ctx, handlers } = makeSandbox("order-sync-repo");

  const d = handlers.tools.wiki_task_write(
    { taskName: "订单同步改造", docType: "design", content: "## 方案\nA\n" },
    ctx
  ).details;
  assert.equal(d.ok, true);
  assert.equal(d.createdTask, true);

  // Repeating same taskName in same session must reuse existing task
  const p = handlers.tools.wiki_task_write(
    { taskName: "订单同步改造", docType: "plan", content: "## 计划\nB\n" },
    ctx
  ).details;
  assert.equal(p.ok, true);
  assert.equal(p.taskId, d.taskId);
  assert.equal(p.createdTask, false);
  assert.equal(p.reusedExistingTask, true);

  const r = handlers.tools.wiki_task_write(
    { taskName: "订单同步改造", docType: "research", content: "## 调研\nC\n" },
    ctx
  ).details;
  assert.equal(r.taskId, d.taskId);
  assert.equal(fs.readdirSync(path.join(globalRoot, "workspace", "active")).length, 1);

  // Distinct taskName creates a new task and switches binding
  const other = handlers.tools.wiki_task_write(
    { taskName: "支付回调重试", docType: "design", content: "## 方案\nD\n" },
    ctx
  ).details;
  assert.equal(other.ok, true);
  assert.equal(other.createdTask, true);
  assert.notEqual(other.taskId, d.taskId);
  assert.equal(fs.readdirSync(path.join(globalRoot, "workspace", "active")).length, 2);

  // Stateless writeTaskDoc with same taskName also reuses active task instead of duplicating
  const loaded = loadConfig({ cwd: ctx.cwd, overrides: { globalRoot } });
  const direct = writeTaskDoc(
    { taskName: "订单同步改造", docType: "verify", content: "## 验证\nOK\n" },
    { cwd: ctx.cwd, config: loaded.config, preloaded: loaded }
  );
  assert.equal(direct.ok, true);
  assert.equal(direct.taskId, d.taskId);
  assert.equal(direct.createdTask, false);
});

test("F-02: resolveLibraries honors explicit config override and close rollback restores _overview, _index, and _log byte-for-byte", () => {
  const { globalRoot, repoRoot, ctx, handlers } = makeSandbox("repo-a");

  // 1. Direct unit check: explicit config must override preloaded.config
  const preloaded = loadConfig({ cwd: repoRoot, overrides: { globalRoot } });
  const quiet = resolveLibraries({
    cwd: repoRoot,
    config: { ...preloaded.config, autoUpdateMoc: false, autoAppendLog: false },
    preloaded,
  });
  assert.equal(quiet.config.autoUpdateMoc, false);
  assert.equal(quiet.config.autoAppendLog, false);

  // 2. Rollback completeness check
  handlers.tools.wiki_save(
    {
      title: "repo-a 项目概览",
      type: "overview",
      scope: "repo:repo-a",
      role: "primary",
      summary: "概览",
      tags: ["repo-a"],
      localPath: repoRoot,
      modules: ["core"],
      body: "## 职责与边界\nx\n\n## core\ny\n",
    },
    ctx
  );

  const t = handlers.tools.wiki_task_write(
    {
      taskName: "回滚副作用",
      docType: "design",
      domain: "order-sync",
      repos: ["repo-a"],
      content: "## 设计\nx\n",
    },
    ctx
  ).details;

  const ovPath = path.join(globalRoot, "repos/repo-a/_overview.md");
  const idxPath = path.join(globalRoot, "_index.md");
  const logPath = path.join(globalRoot, "_log.md");
  const ovBefore = fs.readFileSync(ovPath, "utf8");
  const idxBefore = fs.readFileSync(idxPath, "utf8");
  const logBefore = fs.readFileSync(logPath, "utf8");

  const failed = handlers.tools.wiki_task_close_apply(
    {
      taskId: t.taskId,
      actions: [
        {
          action: "create",
          title: "回滚条目X",
          type: "note",
          scope: "domain:order-sync",
          repos: ["repo-a"],
          tags: ["tmp"],
          body: "## x\ny\n",
        },
        { action: "merge", targetPath: "domains/order-sync/不存在.md" },
      ],
    },
    ctx
  ).details;

  assert.equal(failed.ok, false);
  assert.equal(failed.rolledBack, true);
  assert.equal(fs.readFileSync(ovPath, "utf8"), ovBefore, "_overview.md must be restored byte-for-byte");
  assert.equal(fs.readFileSync(idxPath, "utf8"), idxBefore, "_index.md must be restored byte-for-byte");
  assert.equal(fs.readFileSync(logPath, "utf8"), logBefore, "_log.md must be restored byte-for-byte");

  // 3. Normal close suppresses intermediate [create] log noise and reports refreshed _overview.md in updatedMocs
  const closed = handlers.tools.wiki_task_close_apply(
    {
      taskId: t.taskId,
      actions: [
        {
          action: "create",
          title: "正式收敛条目Y",
          type: "design",
          scope: "domain:order-sync",
          repos: ["repo-a"],
          tags: ["sync"],
          body: "## 方案\nok\n",
        },
      ],
    },
    ctx
  ).details;

  assert.equal(closed.ok, true);
  assert.ok(closed.updatedMocs.includes("repos/repo-a/_overview.md"));
  const logAfter = fs.readFileSync(logPath, "utf8").slice(logBefore.length);
  assert.equal(logAfter.includes("[create]"), false, "Intermediate create log must be suppressed during close");
  assert.ok(logAfter.includes("[close-task]"));
});

test("F-03: codePath search ranks specific file glob design above broad-glob overview and reference", () => {
  const { ctx, handlers } = makeSandbox("repo-a");
  const save = (p) => handlers.tools.wiki_save(p, ctx);

  save({
    title: "repo-a 项目概览",
    type: "overview",
    scope: "repo:repo-a",
    role: "primary",
    summary: "概览",
    tags: ["repo-a"],
    modules: ["smartscene-voc-rate"],
    paths: ["smartscene-voc-rate/**"],
    body: "## 职责与边界\nx\n\n## smartscene-voc-rate\ny\n",
  });
  save({
    title: "无关参考",
    type: "reference",
    scope: "repo:repo-a",
    summary: "宽泛参考",
    tags: ["ref"],
    paths: ["smartscene-voc-rate/**"],
    body: "## x\ny\n",
  });
  save({
    title: "评论打标端到端设计",
    type: "design",
    scope: "domain:voc-tagging",
    repos: ["repo-a", "repo-b"],
    summary: "精准打标设计",
    tags: ["tagging"],
    paths: ["repo-a:smartscene-voc-rate/src/main/java/**/TaggingConsumer.java"],
    body: "## 链路\nx\n",
  });

  const res = handlers.tools.wiki_search(
    { codePath: "repo-a:smartscene-voc-rate/src/main/java/com/x/TaggingConsumer.java" },
    ctx
  ).details;

  assert.equal(res.results.length, 3);
  assert.equal(res.results[0].rawTitle, "评论打标端到端设计");
  assert.ok(res.results[0].score > res.results[1].score);
});

test("F-04: L022 handles nested Maven modules and Maven logical domain modules without false positives while catching real drift", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wiki-f04-"));
  const globalRoot = path.join(tmp, "vault");
  fs.mkdirSync(globalRoot, { recursive: true });

  // Case 1: Nested Maven aggregator (like banniu-user -> wjb-base-user/wjb-app-user)
  const nestedRepo = path.join(tmp, "banniu-user");
  fs.mkdirSync(path.join(nestedRepo, ".git"), { recursive: true });
  fs.mkdirSync(path.join(nestedRepo, "wjb-base-user", "wjb-app-user"), { recursive: true });
  fs.mkdirSync(path.join(nestedRepo, "wjb-base-user", "wjb-data-user"), { recursive: true });
  fs.writeFileSync(
    path.join(nestedRepo, "pom.xml"),
    "<project><modules><module>wjb-base-user</module></modules></project>",
    "utf8"
  );

  saveEntry(
    {
      title: "banniu-user",
      type: "overview",
      scope: "repo:banniu-user",
      role: "primary",
      localPath: nestedRepo,
      modules: ["wjb-app-user", "wjb-data-user"],
      paths: ["wjb-base-user/**"],
      summary: "用户域仓",
      tags: ["user"],
      body: "## 职责与边界\nx\n\n## wjb-app-user\na\n\n## wjb-data-user\nb\n",
    },
    { cwd: nestedRepo, config: { globalRoot } }
  );

  // Case 2: Maven multi-module repo using logical domain module names with grounded physical paths
  const logicalRepo = path.join(tmp, "banniu-engine-workflow");
  fs.mkdirSync(path.join(logicalRepo, ".git"), { recursive: true });
  fs.mkdirSync(path.join(logicalRepo, "banniu-engine-workflow-system"), { recursive: true });
  fs.mkdirSync(path.join(logicalRepo, "banniu-engine-workflow-fsm"), { recursive: true });
  fs.writeFileSync(
    path.join(logicalRepo, "pom.xml"),
    "<project><modules><module>banniu-engine-workflow-system</module><module>banniu-engine-workflow-fsm</module></modules></project>",
    "utf8"
  );

  saveEntry(
    {
      title: "banniu-engine-workflow",
      type: "overview",
      scope: "repo:banniu-engine-workflow",
      role: "primary",
      localPath: logicalRepo,
      modules: ["workflow-config", "workflow-runtime"],
      paths: ["banniu-engine-workflow-system/**", "banniu-engine-workflow-fsm/**"],
      summary: "工作流引擎仓",
      tags: ["workflow"],
      body: "## 职责与边界\nx\n\n## workflow-config\na\n\n## workflow-runtime\nb\n",
    },
    { cwd: logicalRepo, config: { globalRoot } }
  );

  const lintClean = lintLibraries({ cwd: nestedRepo, config: { globalRoot } }, { fix: false });
  const l022Clean = lintClean.issues.filter((i) => i.rule === "L022" && i.driftKind === "module");
  assert.equal(l022Clean.length, 0);

  // Deleting one of the nested physical modules MUST still trigger real drift L022!
  fs.rmdirSync(path.join(nestedRepo, "wjb-base-user", "wjb-data-user"));
  const lintDrifted = lintLibraries({ cwd: nestedRepo, config: { globalRoot } }, { fix: false });
  const l022Drifted = lintDrifted.issues.filter((i) => i.rule === "L022" && i.driftKind === "module");
  assert.equal(l022Drifted.length, 1);
  assert.equal(l022Drifted[0].driftRef, "wjb-data-user");
});

test("F-05, F-06, F-07, F-12: strict input validation (gc empty actions, sectionMode, lib) and lowercase tag normalization", () => {
  const { globalRoot, repoRoot, ctx, handlers } = makeSandbox("repo-val");

  // F-05: wiki_gc apply with empty actions returns clear business error, never TypeError
  const gcEmpty = handlers.tools.wiki_gc({ mode: "apply", actions: [] }, ctx).details;
  assert.equal(gcEmpty.ok, false);
  assert.match(gcEmpty.error, /Provide at least one confirmed GC action/);

  // F-07: unknown lib rejected across save/search/list/get/lint/gc
  const badSave = handlers.tools.wiki_save(
    {
      title: "坏库测试",
      type: "note",
      scope: "repo:repo-val",
      tags: ["test"],
      body: "## x\ny\n",
      lib: "unknown",
    },
    ctx
  ).details;
  assert.equal(badSave.ok, false);
  assert.match(badSave.error, /Invalid 'lib'/);

  for (const [tool, params] of [
    ["wiki_search", { query: "test", lib: "unknown" }],
    ["wiki_list", { lib: "unknown" }],
    ["wiki_get", { title: "x", lib: "unknown" }],
    ["wiki_lint", { lib: "unknown" }],
    ["wiki_gc", { mode: "scan", lib: "unknown" }],
  ]) {
    const r = handlers.tools[tool](params, ctx).details;
    assert.equal(r.ok, false, `${tool} must reject unknown lib`);
    assert.match(r.error, /Invalid 'lib'/);
  }

  // F-12: tags normalized to lowercase & deduplicated on save and update
  const saved = handlers.tools.wiki_save(
    {
      title: "标签归一测试",
      type: "howto",
      scope: "repo:repo-val",
      tags: ["Denoise", "denoise", "VOC-Rate"],
      summary: "测试标签",
      body: "## 常见坑\n初始内容\n",
    },
    ctx
  ).details;
  assert.equal(saved.ok, true);
  assert.deepEqual(saved.frontmatter.tags, ["denoise", "voc-rate"]);

  // F-06: invalid sectionMode rejected on updateEntry and writeTaskDoc
  const badMode = handlers.tools.wiki_update(
    {
      path: saved.path,
      section: "常见坑",
      sectionMode: "invalidmode",
      body: "不应写入",
    },
    ctx
  ).details;
  assert.equal(badMode.ok, false);
  assert.match(badMode.error, /Invalid 'sectionMode'/);

  const badTaskMode = handlers.tools.wiki_task_write(
    {
      taskName: "校验任务",
      docType: "design",
      section: "方案",
      sectionMode: "bogus",
      content: "x",
    },
    ctx
  ).details;
  assert.equal(badTaskMode.ok, false);
  assert.match(badTaskMode.error, /Invalid sectionMode/);

  // F-12 on updateEntry + validateFrontmatter info hint on raw uppercase tags
  const upd = updateEntry(
    { path: saved.path, frontmatter: { tags: ["NewTag", "newtag"] } },
    { cwd: repoRoot, config: { globalRoot } }
  );
  assert.equal(upd.ok, true);
  assert.deepEqual(upd.frontmatter.tags, ["newtag"]);

  const fmIssues = validateFrontmatter({
    title: "x",
    type: "note",
    scope: "global",
    tags: ["UpperCase"],
    status: "active",
    created: "2026-12-21",
    updated: "2026-12-21",
  });
  assert.ok(fmIssues.some((i) => i.severity === "info" && i.message.includes("Non-lowercase tags")));
});

test("F-08: Java static scanner extracts ONS/RocketMQ Topic, Group, and Tag constants symmetrically with Python", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wiki-f08-"));
  const repo = path.join(tmp, "demo-java-mq");
  fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
  fs.mkdirSync(path.join(repo, "order-service", "src", "main", "java", "com", "x"), { recursive: true });
  fs.writeFileSync(
    path.join(repo, "pom.xml"),
    "<project><artifactId>demo-java-mq</artifactId><modules><module>order-service</module></modules></project>",
    "utf8"
  );
  fs.writeFileSync(
    path.join(repo, "order-service", "src", "main", "java", "com", "x", "OrderConsumer.java"),
    `
@ONS
public class OrderConsumer {
  public static final String TOPIC = "ORDER_SYNC_TOPIC";
  public static final String GROUP = "GID_ORDER_SYNC_CONSUMER";
  public static final String TAG = "ORDER_CREATE || ORDER_PAID";
}
`,
    "utf8"
  );
  fs.writeFileSync(
    path.join(repo, "order-service", "src", "main", "java", "com", "x", "RefundListener.java"),
    `
@RocketMQMessageListener(topic = "REFUND_EVENT_TOPIC", consumerGroup = "GID_REFUND_HANDLER", selectorExpression = "REFUND_DONE")
public class RefundListener implements RocketMQListener<String> {}
`,
    "utf8"
  );

  const res = scanRepository(repo);
  assert.equal(res.ok, true);
  assert.ok(res.javaSignals.mq.topics.includes("ORDER_SYNC_TOPIC"));
  assert.ok(res.javaSignals.mq.topics.includes("REFUND_EVENT_TOPIC"));
  assert.ok(res.javaSignals.mq.groups.includes("GID_ORDER_SYNC_CONSUMER"));
  assert.ok(res.javaSignals.mq.groups.includes("GID_REFUND_HANDLER"));
  assert.ok(res.javaSignals.mq.tags.includes("ORDER_CREATE"));
  assert.ok(res.javaSignals.mq.tags.includes("ORDER_PAID"));
  assert.ok(res.javaSignals.mq.tags.includes("REFUND_DONE"));

  const report = formatScanReport(res);
  assert.ok(report.includes("- MQ: topics=["));
  assert.ok(report.includes("ORDER_SYNC_TOPIC"));
});

test("F-09: buildSessionContext enforces default 900-char budget (~300 tokens) in a rich vault", () => {
  const { globalRoot, repoRoot, ctx, handlers } = makeSandbox("rich-repo");

  // Dependency repo cards
  for (let i = 1; i <= 4; i++) {
    handlers.tools.wiki_save(
      {
        title: `dep-repo-${i}`,
        type: "overview",
        scope: `repo:dep-repo-${i}`,
        role: "dependency",
        summary: `依赖仓库 ${i} 提供核心交易与履约元数据查询接口和事件能力，支持高并发调用。`,
        tags: [`dep-${i}`],
        body: "## 职责与边界\ndep\n",
      },
      ctx
    );
  }

  handlers.tools.wiki_save(
    {
      title: "rich-repo 项目概览",
      type: "overview",
      scope: "repo:rich-repo",
      role: "primary",
      summary: "富库测试仓，包含大量模块、上游依赖和活跃条目，用于验证会话上下文预算严格受控在 300 tokens 以内。",
      modules: ["mod-alpha", "mod-beta", "mod-gamma", "mod-delta", "mod-epsilon", "mod-zeta"],
      dependsOn: ["dep-repo-1", "dep-repo-2", "dep-repo-3", "dep-repo-4"],
      tags: ["rich"],
      localPath: repoRoot,
      body: "## 职责与边界\nrich\n",
    },
    ctx
  );

  for (let i = 1; i <= 8; i++) {
    handlers.tools.wiki_save(
      {
        title: `核心设计方案条目编号${i}-跨仓链路与状态机规范`,
        type: i % 2 === 0 ? "design" : "decision",
        scope: "repo:rich-repo",
        summary: `第 ${i} 条核心设计摘要`,
        tags: [`tag-${i}`],
        modules: ["mod-alpha", "mod-beta"],
        paths: [`mod-alpha/src/main/java/com/bytenew/Service${i}.java`],
        entities: [`EntityContract${i}`, `TABLE_NAME_${i}`],
        ignoreSimilar: true,
        body: `## 方案\n正文 ${i}\n`,
      },
      ctx
    );
  }

  handlers.tools.wiki_task_write(
    { taskName: "富库预算测试任务", docType: "design", content: "## 方案\nx\n" },
    ctx
  );

  const preloaded = loadConfig({ cwd: repoRoot, overrides: { globalRoot } });
  const env = resolveLibraries({ cwd: repoRoot, config: preloaded.config, preloaded });
  const built = buildSessionContext(loadLibrariesIndexes(env), {
    currentRepo: "rich-repo",
    repoRoot,
    config: preloaded.config,
  });

  assert.ok(built);
  assert.ok(
    built.text.length <= 900,
    `Expected session context <= 900 chars, got ${built.text.length}:\n${built.text}`
  );
  assert.equal(built.stats.charLength, built.text.length);
  assert.ok(built.text.includes("Current repo: rich-repo"));
  assert.ok(built.text.includes("Overview: repos/rich-repo/_overview.md"));
  assert.ok(built.text.includes("Upstream/Dependency repos:"));
  assert.ok(built.text.includes("Active tasks:"));
  assert.ok(built.text.includes("Docs routing:"));
});

test("F-10: CLI scripts accept order-independent flags, --global-root/--cwd, and --help", () => {
  const { globalRoot, repoRoot } = makeSandbox("cli-repo");
  const taskCli = path.join(REPO_ROOT, "scripts/wiki-task.mjs");
  const scanCli = path.join(REPO_ROOT, "scripts/wiki-scan.mjs");

  // --global-root before subcommand must succeed
  const listOut = execFileSync(process.execPath, [taskCli, "--global-root", globalRoot, "list"], {
    encoding: "utf8",
  });
  assert.match(listOut, /No tasks/);

  // wiki-scan accepts --global-root and --cwd
  const scanOut = execFileSync(
    process.execPath,
    [scanCli, "--global-root", globalRoot, "--cwd", repoRoot, "--json"],
    { encoding: "utf8" }
  );
  const parsed = JSON.parse(scanOut);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.repoName, "cli-repo");

  // --help exits 0
  const helpOut = execFileSync(process.execPath, [scanCli, "--help"], { encoding: "utf8" });
  assert.match(helpOut, /Usage: wiki-scan\.mjs/);
});

test("F-11: docs/design.md stays aligned with registered tools, prompts, rules, and INDEX_VERSION", () => {
  const designMd = fs.readFileSync(path.join(REPO_ROOT, "docs/design.md"), "utf8");
  const extTs = fs.readFileSync(path.join(REPO_ROOT, "extensions/wiki/index.ts"), "utf8");

  const registeredTools = [...extTs.matchAll(/name:\s*"(wiki_[a-z_]+)"/g)].map((m) => m[1]);
  assert.equal(registeredTools.length, 14);
  assert.ok(designMd.includes("14 个正交工具"), "design.md must reflect 14 tools");
  for (const tool of registeredTools) {
    assert.ok(designMd.includes(`\`${tool}\``), `design.md missing tool '${tool}'`);
  }

  const workflowPromptFiles = fs
    .readdirSync(path.join(REPO_ROOT, "templates/prompts"))
    .filter((f) => f.endsWith(".md"))
    .sort();
  assert.equal(fs.existsSync(path.join(REPO_ROOT, "prompts")), false, "Legacy top-level prompts/ must be removed in favor of unified /wiki");
  for (const pf of workflowPromptFiles) {
    assert.ok(designMd.includes(pf), `design.md missing workflow template '${pf}'`);
  }
  assert.equal(designMd.includes("wiki-task.md"), false, "design.md must not list removed wiki-task.md");
  assert.equal(designMd.includes("wiki-review.md"), false, "design.md must not list removed wiki-review.md");

  assert.ok(designMd.includes(`"version": ${INDEX_VERSION}`), `design.md must reflect INDEX_VERSION=${INDEX_VERSION}`);
  assert.ok(designMd.includes("L001–L028"), "design.md must cover L001–L028");
  assert.ok(designMd.includes("| L026 |"), "design.md rules table must document L026");
  assert.ok(designMd.includes("| L027 |"), "design.md rules table must document L027");
  assert.ok(designMd.includes("| L028 |"), "design.md rules table must document L028");
});
