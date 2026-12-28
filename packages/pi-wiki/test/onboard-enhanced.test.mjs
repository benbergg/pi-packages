import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createWikiRuntime } from "../src/runtime.mjs";
import { scanRepository, formatScanReport } from "../src/scan.mjs";
import { saveEntry, updateEntry } from "../src/save.mjs";
import { lintLibraries } from "../src/lint.mjs";
import { computeHealthAlert } from "../src/query.mjs";
import { loadLibrariesIndexes } from "../src/index-store.mjs";
import { resolveLibraries } from "../src/library.mjs";
import { loadConfig } from "../src/config.mjs";
import { validateOverviewQuality, KEEP_START, KEEP_END } from "../src/entry.mjs";
import { parseIgnorePatterns, isSensitiveFilePath } from "../src/grounding.mjs";

function writeFile(root, rel, content) {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, "utf8");
  return abs;
}

function git(cwd, ...args) {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function initGitRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, "init");
  git(dir, "config", "user.name", "Test Bot");
  git(dir, "config", "user.email", "test@example.com");
}

test("Git incremental onboard: initial -> clean noop -> incremental commit + grounding drift -> forceFull & unreachable base", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wiki-onboard-git-"));
  const globalRoot = path.join(tmp, "wiki");
  const repo = path.join(tmp, "demo-svc");
  fs.mkdirSync(globalRoot, { recursive: true });
  initGitRepo(repo);

  writeFile(repo, ".piwikiignore", "generated/\n*.tmp.js\n");
  writeFile(repo, "package.json", JSON.stringify({ name: "demo-svc", scripts: { test: "node --test" } }, null, 2));
  writeFile(repo, "src/server.js", "import express from 'express';\nconst app = express();\napp.get('/health', () => {});\n");
  writeFile(repo, "src/billing.js", "export function charge() { return 1; }\n");
  writeFile(repo, "generated/noise.js", "export const noisy = true;\n");
  git(repo, "add", ".");
  git(repo, "commit", "-m", "feat: initial service");
  const commit1 = git(repo, "rev-parse", "HEAD");

  const mockCtx = { cwd: repo, ui: { notify() {}, setStatus() {} } };
  const { handlers } = createWikiRuntime({}, { globalRoot });

  // 1. Initial scan (no existing overview yet)
  const scan1 = handlers.tools.wiki_scan({ path: repo }, mockCtx);
  assert.equal(scan1.details.ok, true);
  assert.equal(scan1.details.gitDelta.updateStatus, "initial");
  assert.equal(scan1.details.gitDelta.headCommit, commit1);
  assert.ok(scan1.details.ignoreFilesLoaded.includes(".piwikiignore"));
  assert.equal(
    scan1.details.nodeSignals.entrypoints.some((e) => e.file === "src/server.js"),
    true
  );

  // 2. Save overview with sourceCommit + groundedFiles
  const saved = handlers.tools.wiki_save(
    {
      title: "demo-svc",
      type: "overview",
      scope: "repo:demo-svc",
      role: "primary",
      modules: ["billing"],
      localPath: repo,
      sourceCommit: commit1,
      groundedFiles: [
        { path: "src/server.js", sections: ["公共技术与调研指南"] },
        { path: "src/billing.js", sections: ["billing"] },
      ],
      paths: ["src/billing.js"],
      summary: "示例 Node 服务，提供计费与健康检查接口。",
      tags: ["node", "billing"],
      body: [
        "## 职责与边界",
        "- 负责计费与健康检查。",
        "",
        "## 公共技术与调研指南",
        "- 启动入口 `src/server.js`。",
        "",
        "## 模块总览",
        "- [[#billing]] — 计费逻辑",
        "",
        "## billing",
        "- **入口与路由**：`charge`",
      ].join("\n"),
    },
    mockCtx
  );
  assert.equal(saved.details.ok, true);
  assert.equal(saved.details.groundingUpdated, true);
  assert.equal(saved.details.qualityWarnings.length, 0);

  // 3. Re-scan immediately (and even modify an ignored file!) -> MUST be clean NO-OP
  writeFile(repo, "generated/noise.js", "export const noisy = 2;\n");
  const scanNoop = handlers.tools.wiki_scan({ path: repo }, mockCtx);
  assert.equal(scanNoop.details.gitDelta.updateStatus, "noop");
  assert.ok(scanNoop.content[0].text.includes("CLEAN NO-OP"));

  // 4. Touch mtime of src/billing.js without changing content -> L022 & health alert must stay clean (grounding hash wins!)
  const future = new Date(Date.now() + 20 * 24 * 60 * 60 * 1000);
  fs.utimesSync(path.join(repo, "src/billing.js"), future, future);
  const lintClean = lintLibraries({ cwd: repo, config: { globalRoot } }, { fix: false });
  assert.equal(lintClean.issues.filter((i) => i.rule === "L022").length, 0);

  // 5. Actually modify src/billing.js and commit -> incremental scan + grounding drift + L022 + health alert!
  writeFile(repo, "src/billing.js", "export function charge(amount) { return amount * 2; }\n");
  git(repo, "add", "src/billing.js");
  git(repo, "commit", "-m", "fix: double charge calculation");
  const commit2 = git(repo, "rev-parse", "HEAD");

  const scanInc = handlers.tools.wiki_scan({ path: repo }, mockCtx);
  assert.equal(scanInc.details.gitDelta.updateStatus, "incremental");
  assert.equal(scanInc.details.gitDelta.headCommit, commit2);
  assert.equal(scanInc.details.gitDelta.changedPathCount, 1);
  assert.deepEqual(scanInc.details.gitDelta.changedPaths, ["src/billing.js"]);
  assert.ok(scanInc.details.gitDelta.recentCommits.some((c) => c.subject.includes("double charge")));
  assert.ok(scanInc.details.gitDelta.affectedModules.includes("billing"));
  assert.equal(scanInc.details.gitDelta.groundingDrift.drifted.length, 1);
  assert.equal(scanInc.details.gitDelta.groundingDrift.drifted[0].status, "modified");

  // L022 & computeHealthAlert detect grounding drift
  const lintDrifted = lintLibraries({ cwd: repo, config: { globalRoot } }, { fix: false });
  const l022 = lintDrifted.issues.filter((i) => i.rule === "L022" && i.driftKind === "grounding");
  assert.equal(l022.length, 1);
  assert.ok(l022[0].message.includes("src/billing.js"));
  assert.ok(l022[0].message.includes("billing"));

  const preloaded = loadConfig({ cwd: repo, overrides: { globalRoot } });
  const env = resolveLibraries({ cwd: repo, config: preloaded.config, preloaded });
  const health = computeHealthAlert(loadLibrariesIndexes(env), {
    currentRepo: "demo-svc",
    repoRoot: repo,
    config: preloaded.config,
  });
  assert.equal(health.driftedDocs, 1);

  // 6. Force full review & unreachable base commit
  const scanForce = handlers.tools.wiki_scan({ path: repo, forceFull: true }, mockCtx);
  assert.equal(scanForce.details.gitDelta.updateStatus, "full_review");

  const scanBadBase = handlers.tools.wiki_scan({ path: repo, sinceCommit: "0000000000000000000000000000000000000000" }, mockCtx);
  assert.equal(scanBadBase.details.gitDelta.updateStatus, "full_review");
  assert.equal(scanBadBase.details.gitDelta.baseCommitValid, false);

  // 7. Localized section update refreshes source_commit & grounding -> back to noop & 0 drift!
  const upd = handlers.tools.wiki_update(
    {
      path: "repos/demo-svc/_overview.md",
      section: "billing",
      frontmatter: { sourceCommit: commit2 },
      groundedFiles: [{ path: "src/billing.js", sections: ["billing"] }],
      body: "- **入口与路由**：`charge(amount)`（返回 2 倍金额）",
    },
    mockCtx
  );
  assert.equal(upd.details.ok, true);
  assert.equal(upd.details.unchanged, false);

  const scanAfter = handlers.tools.wiki_scan({ path: repo }, mockCtx);
  assert.equal(scanAfter.details.gitDelta.updateStatus, "noop");
  const lintAfter = lintLibraries({ cwd: repo, config: { globalRoot } }, { fix: false });
  assert.equal(lintAfter.issues.filter((i) => i.rule === "L022").length, 0);
});

test("Ignore boundary (.openwikiignore + .piwikiignore negation), sensitive files, and symlink containment", () => {
  const matcher = parseIgnorePatterns("# comment\nsecrets/\n*.log\n!keep.log\n/root-only.txt\n");
  assert.equal(matcher.ignores("secrets/token.txt"), true);
  assert.equal(matcher.ignores("SECRETS/token.txt"), true);
  assert.equal(matcher.ignores("./secrets/../secrets/token.txt"), true);
  assert.equal(matcher.ignores("a/b/debug.log"), true);
  assert.equal(matcher.ignores("keep.log"), false);
  assert.equal(matcher.ignores("root-only.txt"), true);
  assert.equal(matcher.ignores("nested/root-only.txt"), false);

  assert.equal(isSensitiveFilePath(".env"), true);
  assert.equal(isSensitiveFilePath("config/.env.prod"), true);
  assert.equal(isSensitiveFilePath("certs/server.pem"), true);
  assert.equal(isSensitiveFilePath(".env.example"), false);
  assert.equal(isSensitiveFilePath(".env.sample"), false);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wiki-ignore-sec-"));
  const outsideFile = path.join(tmp, "outside-secret.py");
  fs.writeFileSync(outsideFile, "SECRET = 'escaped'\n", "utf8");
  const repo = path.join(tmp, "sec-repo");
  fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
  writeFile(repo, ".openwikiignore", "generated/\n");
  writeFile(repo, ".piwikiignore", "!generated/keep.py\n");
  writeFile(repo, ".env", "API_KEY=SUPER_SECRET\n");
  writeFile(repo, ".env.example", "API_KEY=placeholder\n");
  writeFile(repo, "generated/drop.py", "def dropped(): pass\n");
  writeFile(repo, "generated/keep.py", "def kept(): pass\n");
  writeFile(repo, "app.py", "def main(): pass\n");
  fs.symlinkSync(outsideFile, path.join(repo, "escaped_link.py"));

  const res = scanRepository(repo);
  assert.equal(res.ok, true);
  assert.deepEqual(res.ignoreFilesLoaded, [".openwikiignore", ".piwikiignore"]);
  assert.ok(res.skippedSensitiveCount >= 1);
  assert.ok(res.skippedSymlinkCount >= 1);
  // Only app.py + generated/keep.py should be counted as code files (not drop.py or escaped_link.py)
  assert.equal(res.counts.pythonFiles, 2);
});

test("validateOverviewQuality detects all structural/noise defects and stays silent on clean overview", () => {
  const dirtyFm = {
    type: "overview",
    modules: ["order-core", "missing-mod"],
    entities: ["OrderRpcServiceImpl", "TradeDo", "ContentEventDTO", "businessType"],
  };
  const dirtyBody = [
    "# 不该出现的一级标题",
    "",
    "## 模块总览",
    "- [[#order-core]] — 订单",
    "- [[#broken-anchor]] — 断链",
    "代码里的 `[[#ignored-inline-anchor]]` 不应报错。",
    "```markdown",
    "# fenced H1 ignored",
    "[[#ignored-fenced-anchor]]",
    "待核实 inside code block ignored",
    "```",
    "",
    "## order-core",
    "### order-core（空壳重复标题）",
    "- 状态：待核实",
    "- 实测 227 passed / 7 failed",
  ].join("\n");

  const warnings = validateOverviewQuality(dirtyFm, dirtyBody);
  const codes = new Set(warnings.map((w) => w.code));
  assert.ok(codes.has("OV_H1_FORBIDDEN"));
  assert.ok(codes.has("OV_MODULE_HEADING_MISMATCH"));
  assert.ok(codes.has("OV_BROKEN_ANCHOR"));
  assert.ok(codes.has("OV_ENTITY_IMPL_SUFFIX"));
  assert.ok(codes.has("OV_ENTITY_DO_SUFFIX"));
  assert.ok(codes.has("OV_ENTITY_GENERIC"));
  assert.ok(codes.has("OV_PLACEHOLDER_NOISE"));
  assert.ok(codes.has("OV_TRANSIENT_TEST_COUNT"));
  assert.ok(codes.has("OV_DUPLICATE_SUBHEADING"));
  // Ensure inline/fenced anchors were NOT flagged
  assert.equal(warnings.some((w) => w.message.includes("ignored-inline-anchor")), false);
  assert.equal(warnings.some((w) => w.message.includes("ignored-fenced-anchor")), false);

  const cleanFm = {
    type: "overview",
    modules: ["order-core"],
    entities: ["OrderRpcService", "t_order"],
  };
  const cleanBody = [
    "## 职责与边界",
    "- 负责订单核心。",
    "",
    "## 模块总览",
    "- [[#order-core]] — 订单核心",
    "",
    "## order-core",
    "- **入口与路由**：`OrderRpcService`",
  ].join("\n");
  assert.deepEqual(validateOverviewQuality(cleanFm, cleanBody), []);
});

test("Keep-block preservation and updateEntry no-op debounce avoid churn", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wiki-keep-noop-"));
  const globalRoot = path.join(tmp, "wiki");
  fs.mkdirSync(globalRoot, { recursive: true });

  const keepBlock = `${KEEP_START}\n## 人工关注重点\n- 重点盯紧补偿队列幂等性。\n${KEEP_END}`;
  const initialBody = [
    "## 职责与边界",
    "- 核心服务。",
    "",
    keepBlock,
    "",
    "## 知识索引",
    "<!-- pi-wiki:auto-index:start -->",
    "_暂无活跃条目_",
    "<!-- pi-wiki:auto-index:end -->",
  ].join("\n");

  const s = saveEntry(
    {
      title: "keep-demo",
      type: "overview",
      scope: "repo:keep-demo",
      role: "primary",
      summary: "Keep demo repo",
      tags: ["demo"],
      body: initialBody,
    },
    { config: { globalRoot } }
  );
  assert.equal(s.ok, true);

  const logBefore = fs.readFileSync(path.join(globalRoot, "_log.md"), "utf8");

  // 1. No-op update (same body & no frontmatter change) -> unchanged: true, no _log.md append
  const noopRes = updateEntry(
    {
      path: s.path,
      body: initialBody,
    },
    { config: { globalRoot } }
  );
  assert.equal(noopRes.ok, true);
  assert.equal(noopRes.unchanged, true);
  assert.equal(fs.readFileSync(path.join(globalRoot, "_log.md"), "utf8"), logBefore);

  // 2. Full-body rewrite that forgets the keep block -> keep block MUST be preserved automatically!
  const rewriteRes = updateEntry(
    {
      path: s.path,
      body: "## 职责与边界\n- 更新后的职责。\n\n## 知识索引\n<!-- pi-wiki:auto-index:start -->\n_暂无活跃条目_\n<!-- pi-wiki:auto-index:end -->\n",
    },
    { config: { globalRoot } }
  );
  assert.equal(rewriteRes.ok, true);
  assert.equal(rewriteRes.unchanged, false);
  assert.equal(rewriteRes.keepBlocksPreserved, true);

  const disk = fs.readFileSync(rewriteRes.absPath, "utf8");
  assert.ok(disk.includes("重点盯紧补偿队列幂等性"));
  assert.ok(disk.indexOf(KEEP_START) < disk.indexOf("## 知识索引"));
});

test("scanRepository deeply profiles Node/TS and Go repositories", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wiki-scan-node-go-"));

  // 1. Node/TS repo
  const nodeRepo = path.join(tmp, "demo-node-api");
  fs.mkdirSync(path.join(nodeRepo, ".git"), { recursive: true });
  writeFile(
    nodeRepo,
    "package.json",
    JSON.stringify({
      name: "demo-node-api",
      main: "src/index.ts",
      bin: { demo: "src/cli.ts" },
      scripts: { build: "tsc", test: "vitest run", typecheck: "tsc --noEmit" },
    })
  );
  writeFile(nodeRepo, "pnpm-lock.yaml", "lockfileVersion: '9.0'\n");
  writeFile(
    nodeRepo,
    "src/index.ts",
    [
      "import express from 'express';",
      "const app = express();",
      "const port = process.env.API_PORT;",
      "app.get('/api/v1/orders', () => {});",
      "app.post('/api/v1/orders', () => {});",
    ].join("\n")
  );
  writeFile(
    nodeRepo,
    "src/cli.ts",
    "pi.registerTool({ name: 'demo_query', description: 'query' });\nprogram.command('sync');\n"
  );

  const nodeRes = scanRepository(nodeRepo);
  assert.equal(nodeRes.ok, true);
  assert.equal(nodeRes.projectKind, "node-app");
  assert.ok(nodeRes.nodeSignals.httpRoutes.some((r) => r.method === "GET" && r.path === "/api/v1/orders"));
  assert.ok(nodeRes.nodeSignals.registeredTools.includes("demo_query"));
  assert.ok(nodeRes.nodeSignals.registeredCommands.includes("sync"));
  assert.ok(nodeRes.nodeSignals.envSwitches.includes("API_PORT"));
  assert.ok(nodeRes.nodeSignals.staticCommands.includes("pnpm run test"));
  assert.ok(nodeRes.nodeSignals.suggestedReads.length >= 1);
  assert.ok(formatScanReport(nodeRes).includes("## Node / TS Profile"));

  // 2. Go repo
  const goRepo = path.join(tmp, "demo-go-svc");
  fs.mkdirSync(path.join(goRepo, ".git"), { recursive: true });
  writeFile(goRepo, "go.mod", "module example.com/demo-go-svc\n\ngo 1.22\n");
  writeFile(
    goRepo,
    "cmd/server/main.go",
    [
      "package main",
      "import \"os\"",
      "func main() {",
      "  _ = os.Getenv(\"SERVICE_ENV\")",
      "  r.GET(\"/healthz\", health)",
      "  r.POST(\"/v1/jobs\", createJob)",
      "  pb.RegisterJobServiceServer(s, impl)",
      "}",
    ].join("\n")
  );

  const goRes = scanRepository(goRepo);
  assert.equal(goRes.ok, true);
  assert.equal(goRes.projectKind, "go-app");
  assert.ok(goRes.goSignals.entrypoints.some((e) => e.file === "cmd/server/main.go"));
  assert.ok(goRes.goSignals.httpRoutes.some((r) => r.method === "POST" && r.path === "/v1/jobs"));
  assert.ok(goRes.goSignals.grpcServices.includes("JobServiceServer"));
  assert.ok(goRes.goSignals.envSwitches.includes("SERVICE_ENV"));
  assert.ok(goRes.goSignals.suggestedReads.some((h) => h.file === "cmd/server/main.go"));
  assert.ok(formatScanReport(goRes).includes("## Go Profile"));
});

test("scanRepository extracts Java data models from @TableName, @Table, @Document, @DS, and MyBatis Mapper XML", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wiki-scan-java-dm-"));
  const repo = path.join(tmp, "demo-java-data");
  fs.mkdirSync(path.join(repo, ".git"), { recursive: true });

  writeFile(
    repo,
    "pom.xml",
    `<project>
      <groupId>com.bytenew.demo</groupId>
      <artifactId>demo-data-parent</artifactId>
      <modules>
        <module>demo-trade</module>
      </modules>
    </project>`
  );
  writeFile(
    repo,
    "demo-trade/pom.xml",
    `<project>
      <modules>
        <module>demo-data-trade</module>
      </modules>
    </project>`
  );
  writeFile(
    repo,
    "demo-trade/demo-data-trade/src/main/java/com/bytenew/trade/entity/MetaAppDO.java",
    `@TableName(value = "meta_app", schema = "banniu_global")
public class MetaAppDO {}`
  );
  writeFile(
    repo,
    "demo-trade/demo-data-trade/src/main/java/com/bytenew/trade/entity/ChatMsgDoc.java",
    `@Document(collection = "chat_messages")
public class ChatMsgDoc {}`
  );
  writeFile(
    repo,
    "demo-trade/demo-data-trade/src/main/java/com/bytenew/trade/service/TradeQueryService.java",
    `@DS("pgDataSource")
public class TradeQueryService {}`
  );
  writeFile(
    repo,
    "demo-trade/demo-data-trade/src/main/resources/mybatis/mapper/TradeMapper.xml",
    `<?xml version="1.0" encoding="UTF-8" ?>
<mapper namespace="com.bytenew.trade.mapper.TradeMapper">
  <resultMap id="BaseResultMap" type="com.bytenew.trade.model.TradeDo" />
  <select id="selectById">
    SELECT * FROM \`t_trade\` t LEFT JOIN t_order_ext e ON t.id = e.trade_id WHERE t.id = #{id}
  </select>
  <insert id="insertTrade">
    INSERT INTO t_trade (id) VALUES (#{id}) ON DUPLICATE KEY UPDATE gmt_modified = NOW()
  </insert>
  <update id="updateTradeStatus">
    UPDATE t_trade SET status = #{status} WHERE id = #{id}
  </update>
</mapper>`
  );

  const res = scanRepository(repo);
  assert.equal(res.ok, true);
  const dm = res.javaSignals.dataModels;
  assert.ok(dm.datasources.includes("pgDataSource"));
  assert.equal(dm.byModule.length, 1);
  const mod = dm.byModule[0];
  assert.equal(mod.module, "demo-trade/demo-data-trade");
  assert.ok(mod.datasources.includes("pgDataSource"));
  assert.ok(mod.tables.some((t) => t.table === "banniu_global.meta_app" && t.entity === "MetaAppDO" && t.engine === "sql"));
  assert.ok(mod.tables.some((t) => t.table === "chat_messages" && t.entity === "ChatMsgDoc" && t.engine === "mongo"));
  assert.ok(mod.tables.some((t) => t.table === "t_trade" && t.entity === "TradeDo" && t.source === "xml"));
  assert.ok(mod.tables.some((t) => t.table === "t_order_ext" && t.source === "xml"));
  assert.equal(mod.tables.some((t) => t.table === "id" || t.table === "gmt_modified"), false);

  const report = formatScanReport(res);
  assert.ok(report.includes("Data sources (@DS): pgDataSource"));
  assert.ok(report.includes("`banniu_global.meta_app`(MetaAppDO)"));
  assert.ok(report.includes("`mongo:chat_messages`(ChatMsgDoc)"));
  assert.ok(report.includes("`t_trade`(TradeDo)"));
});
