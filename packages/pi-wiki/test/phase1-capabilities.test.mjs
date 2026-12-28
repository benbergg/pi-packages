import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../src/config.mjs";
import { extractRawWikilinks, sanitizeFilename } from "../src/entry.mjs";
import { scanWikiGc } from "../src/gc.mjs";
import { loadLibrariesIndexes, loadOrRefreshIndex } from "../src/index-store.mjs";
import { resolveLibraries } from "../src/library.mjs";
import { lintLibraries } from "../src/lint.mjs";
import { getEntry } from "../src/query.mjs";
import { createWikiRuntime } from "../src/runtime.mjs";
import { saveEntry, updateEntry } from "../src/save.mjs";
import { searchEntries } from "../src/search.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(__dirname, "..");

function makeEnv(repoName = "repo-a") {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wiki-p1-"));
  const globalRoot = path.join(tmp, "wiki");
  const repoRoot = path.join(tmp, repoName);
  fs.mkdirSync(globalRoot, { recursive: true });
  fs.mkdirSync(path.join(repoRoot, ".git"), { recursive: true });
  const { config } = loadConfig({ cwd: repoRoot, overrides: { globalRoot } });
  return { tmp, globalRoot, repoRoot, cwd: repoRoot, config };
}

test("CAP-01: long docs retain low-frequency domain terms (>150 terms) and support synonym recall", () => {
  const env = makeEnv("order-core");

  // Generate a long overview with >400 distinct filler terms plus single-occurrence high-value terms
  const filler = [];
  for (let i = 0; i < 260; i++) {
    filler.push(`模块组件alpha${i} 业务处理服务beta${i} 接口路由gamma${i} 数据对象delta${i}`);
  }
  const longBody = [
    "## 职责与边界",
    filler.join("\n"),
    "",
    "## 关键机制",
    "- 订单历史数据按店铺维度分表存储，避免单表膨胀。",
    "- 高峰期网关启用令牌桶限流保护下游。",
    "- 支付异步回调通过业务单号实现严格幂等，且必须做签名鉴权。",
    "- 延迟消息采用 RocketMQ delay_level 定时触发关闭。",
    "- 热点元数据采用本地缓存最近最少使用淘汰策略。",
  ].join("\n");

  const saved = saveEntry(
    {
      title: "order-core 项目概览",
      type: "overview",
      scope: "repo:order-core",
      role: "primary",
      summary: "核心订单履约服务。",
      tags: ["order"],
      body: longBody,
    },
    env
  );
  assert.equal(saved.ok, true);

  const libs = loadLibrariesIndexes(resolveLibraries(env));
  for (const term of ["分表", "限流", "回调", "幂等", "鉴权"]) {
    const res = searchEntries(libs, { query: term });
    assert.equal(res.total, 1, `Expected low-frequency term '${term}' to be recalled in long doc`);
  }

  // Built-in English -> Chinese synonym recall
  const delayRes = searchEntries(libs, { query: "delayed queue" });
  assert.equal(delayRes.total, 1, "Expected 'delayed queue' to recall 延迟消息/delay_level");
  assert.ok(delayRes.results[0].snippets.length >= 1, "Synonym recall should still extract snippets");

  const lruRes = searchEntries(libs, { query: "LRU" });
  assert.equal(lruRes.total, 1, "Expected 'LRU' to recall 最近最少使用");

  // Custom config synonym recall
  const customRes = searchEntries(libs, {
    query: "token_bucket",
    synonyms: { token_bucket: ["令牌桶"] },
  });
  assert.equal(customRes.total, 1, "Expected custom synonym to recall 令牌桶");
});

test("CAP-05: combined query + exact codePath ranks specific design doc above broad '**' overview", () => {
  const env = makeEnv("repo-a");

  saveEntry(
    {
      title: "repo-a 订单超时总览",
      type: "overview",
      scope: "repo:repo-a",
      role: "primary",
      summary: "包含订单超时关闭、订单超时重试、订单超时监控等全部模块。",
      tags: ["order", "timeout", "订单超时"],
      paths: ["**"],
      body: "## 订单超时\n订单超时关闭、订单超时补偿、订单超时告警、订单超时全链路概览。\n".repeat(4),
    },
    env
  );

  saveEntry(
    {
      title: "关闭处理器设计",
      type: "design",
      scope: "repo:repo-a",
      summary: "订单超时关单具体状态机约束。",
      tags: ["order"],
      paths: ["src/order/TimeoutCloseHandler.java"],
      body: "## 方案\n处理订单超时后的库存回滚。\n",
    },
    env
  );

  const libs = loadLibrariesIndexes(resolveLibraries(env));
  const res = searchEntries(libs, {
    query: "订单超时",
    codePath: "src/order/TimeoutCloseHandler.java",
    repo: "repo-a",
    currentRepo: "repo-a",
  });
  assert.equal(res.results.length, 2);
  assert.equal(
    res.results[0].rawTitle,
    "关闭处理器设计",
    `Expected exact codePath doc to rank #1 over broad '**' overview, got ${res.results.map((r) => `${r.rawTitle}:${r.score}`).join(", ")}`
  );
  assert.ok(res.results[0].score > res.results[1].score);
});

test("CAP-06: section matching supports full/half-width, English inner, H2 > H3, duplicate disambiguation, and safe update default", () => {
  const env = makeEnv("order-svc");
  const { handlers } = createWikiRuntime(null, { globalRoot: env.globalRoot });
  const ctx = { cwd: env.repoRoot };

  const saved = saveEntry(
    {
      title: "order-svc 架构",
      type: "design",
      scope: "repo:order-svc",
      summary: "订单与支付模块设计",
      tags: ["order", "payment"],
      body: [
        "## 订单模块（Order Module）",
        "订单主流程说明。",
        "",
        "### 数据表与契约",
        "表 t_order_main。",
        "",
        "## 支付模块（Payment Module）",
        "支付主流程说明。",
        "",
        "### 数据表与契约",
        "表 t_pay_record。",
      ].join("\n"),
    },
    env
  );
  assert.equal(saved.ok, true);

  const libs = loadLibrariesIndexes(resolveLibraries(env));

  // Half-width parens
  const half = getEntry(libs, { path: saved.path, section: "订单模块(Order Module)" });
  assert.equal(half.sectionFound, true);
  assert.ok(half.body.includes("订单主流程说明"));

  // English inner match
  const eng = getEntry(libs, { path: saved.path, section: "Order Module" });
  assert.equal(eng.sectionFound, true);
  assert.ok(eng.body.includes("订单主流程说明"));

  // Unique substring match
  const sub = getEntry(libs, { path: saved.path, section: "订单" });
  assert.equal(sub.sectionFound, true);
  assert.ok(sub.body.includes("订单主流程说明"));

  // Parent-qualified H2 > H3 picks the exact second duplicate
  const qualified = getEntry(libs, { path: saved.path, section: "支付模块 > 数据表与契约" });
  assert.equal(qualified.sectionFound, true);
  assert.ok(qualified.body.includes("t_pay_record"));

  // Ambiguous duplicate H3 returns first + duplicate candidates notice in wiki_get
  const dupGet = handlers.tools.wiki_get({ path: saved.path, section: "数据表与契约" }, ctx);
  assert.equal(dupGet.details.sectionFound, true);
  assert.equal(dupGet.details.sectionDuplicates.length, 2);
  assert.match(dupGet.content[0].text, /matched 2 headings/);

  // Missing section explicitly reported in wiki_get text
  const missingGet = handlers.tools.wiki_get({ path: saved.path, section: "FAQ" }, ctx);
  assert.equal(missingGet.details.sectionFound, false);
  assert.match(missingGet.content[0].text, /Warning: Section 'FAQ' not found/);
  assert.match(missingGet.content[0].text, /Available sections/);

  // wiki_update with misspelled section refuses to create junk section by default
  const badUpd = updateEntry(
    { path: saved.path, section: "章节名写错了", body: "不应写入" },
    env
  );
  assert.equal(badUpd.ok, false);
  assert.equal(badUpd.status, "section_not_found");
  assert.ok(badUpd.candidates.length >= 2);

  // wiki_update with duplicate H3 refuses ambiguous edit
  const ambUpd = updateEntry(
    { path: saved.path, section: "数据表与契约", body: "模糊更新" },
    env
  );
  assert.equal(ambUpd.ok, false);
  assert.equal(ambUpd.status, "ambiguous_section");

  // wiki_update with H2 > H3 succeeds on exact duplicate
  const okUpd = updateEntry(
    { path: saved.path, section: "支付模块 > 数据表与契约", sectionMode: "append", body: "表 t_pay_refund。" },
    env
  );
  assert.equal(okUpd.ok, true);
  const afterText = fs.readFileSync(okUpd.absPath, "utf8");
  assert.ok(afterText.includes("t_pay_refund"));
  assert.ok(!afterText.includes("章节名写错了"));

  // Explicit createSectionIfMissing: true creates the section
  const createdUpd = updateEntry(
    { path: saved.path, section: "FAQ", createSectionIfMissing: true, body: "常见问题。" },
    env
  );
  assert.equal(createdUpd.ok, true);
  assert.ok(fs.readFileSync(createdUpd.absPath, "utf8").includes("## FAQ\n\n常见问题。"));
});

test("CAP-02: corrupted frontmatter is refused on updateEntry instead of silently wiping metadata", () => {
  const env = makeEnv("safe-repo");
  const badRel = "repos/safe-repo/note/坏条目.md";
  const badAbs = path.join(env.globalRoot, badRel);
  fs.mkdirSync(path.dirname(badAbs), { recursive: true });
  const badContent = [
    "---",
    'title: "坏条目',
    "type: note",
    "scope: repo:safe-repo",
    "tags: [critical]",
    "status: active",
    "created: 2026-12-21",
    "updated: 2026-12-21",
    "---",
    "",
    "## 内容",
    "原始正文。",
    "",
  ].join("\n");
  fs.writeFileSync(badAbs, badContent, "utf8");

  const res = updateEntry(
    {
      path: badRel,
      section: "内容",
      sectionMode: "append",
      body: "新增内容",
    },
    env
  );
  assert.equal(res.ok, false);
  assert.equal(res.status, "frontmatter_parse_error");
  // Original file must remain completely untouched
  assert.equal(fs.readFileSync(badAbs, "utf8"), badContent);
});

test("CAP-15: special character titles sanitize cleanly, resolve by title, and pass wikilink lint", () => {
  const env = makeEnv("special-repo");
  assert.equal(sanitizeFilename("版本#2 幂等方案"), "版本2-幂等方案");
  assert.equal(sanitizeFilename("草稿[1] 设计"), "草稿1-设计");

  const titles = [
    "支付/回调: 设计 *测试*?",
    "版本#2 幂等方案",
    "草稿[1] 设计",
    "标题 带 空格 与 emoji 🚀",
  ];
  for (const t of titles) {
    const r = saveEntry(
      {
        title: t,
        type: "design",
        scope: "repo:special-repo",
        summary: `测试 ${t}`,
        tags: ["special"],
        ignoreSimilar: true,
        body: `## 详情\n内容：${t}\n`,
      },
      env
    );
    assert.equal(r.ok, true, `Failed to save '${t}': ${r.error}`);
  }

  // Entry referencing all 4 via wikilinks (including sanitized form without punctuation)
  const linker = saveEntry(
    {
      title: "索引聚合页",
      type: "reference",
      scope: "repo:special-repo",
      summary: "引用全部特殊标题",
      tags: ["index"],
      ignoreSimilar: true,
      body: [
        "## 链接",
        "- [[支付/回调: 设计 *测试*?]]",
        "- [[支付回调 设计 测试]]",
        "- [[版本#2 幂等方案]]",
        "- [[草稿[1] 设计]]",
        "- [[标题 带 空格 与 emoji 🚀]]",
      ].join("\n"),
    },
    env
  );
  assert.equal(linker.ok, true);

  const rawExtracted = extractRawWikilinks(fs.readFileSync(linker.absPath, "utf8"));
  assert.ok(rawExtracted.includes("草稿[1] 设计"));
  assert.ok(rawExtracted.includes("版本#2 幂等方案"));

  const libs = loadLibrariesIndexes(resolveLibraries(env));
  for (const t of titles) {
    const got = getEntry(libs, { title: t });
    assert.equal(got.found, true, `getEntry by title failed for '${t}'`);
    assert.equal(got.frontmatter.title, t);
  }

  const lintRes = lintLibraries(env);
  const brokenLinks = lintRes.issues.filter((i) => i.rule === "L008");
  assert.deepEqual(brokenLinks, [], `Expected 0 L008 broken links, got: ${JSON.stringify(brokenLinks)}`);
});

test("CAP-04: global index skips no-op rewrites and L025/gc stay fast and bounded on large template vaults", () => {
  const env = makeEnv("scale-repo");

  // 1. Clean global index must NOT be rewritten on subsequent read-only loads
  saveEntry(
    {
      title: "单一测试条目",
      type: "note",
      scope: "repo:scale-repo",
      summary: "测试索引脏写",
      tags: ["scale"],
      body: "## 内容\n正文\n",
    },
    env
  );
  const first = loadOrRefreshIndex(env.globalRoot, { libKind: "global" });
  const stat1 = fs.statSync(first.indexPath);
  const second = loadOrRefreshIndex(env.globalRoot, { libKind: "global" });
  assert.equal(second.stats.wroteIndex, false, "Clean global load should not rewrite index.json");
  assert.equal(second.index.generatedAt, first.index.generatedAt);
  assert.equal(fs.statSync(first.indexPath).mtimeMs, stat1.mtimeMs);

  // 2. Create 180 similar template docs across 3 scopes (60 per scope -> naive O(N^2) would emit 3 * 1770 = 5310 L025 issues)
  for (let s = 0; s < 3; s++) {
    const dir = path.join(env.globalRoot, `repos/svc-${s}/design`);
    fs.mkdirSync(dir, { recursive: true });
    for (let i = 0; i < 60; i++) {
      const title = `订单服务重试设计模板${i}`;
      fs.writeFileSync(
        path.join(dir, `${title}.md`),
        `---\ntitle: ${title}\ntype: design\nscope: repo:svc-${s}\nsummary: 模板条目\ntags: [order, retry, template]\nstatus: active\ncreated: 2026-12-21\nupdated: 2026-12-21\n---\n\n## 方案\n内容 ${i}\n`,
        "utf8"
      );
    }
  }

  const t0 = Date.now();
  const lintRes = lintLibraries(env, { limit: 80 });
  const elapsedMs = Date.now() - t0;
  assert.ok(elapsedMs < 3000, `Expected scalable lint to finish quickly, took ${elapsedMs}ms`);
  assert.ok(lintRes.issues.length <= 80, `Expected paginated lint issues <= 80, got ${lintRes.issues.length}`);
  const l025Total = lintRes.summary.infos;
  assert.ok(l025Total < 200, `Expected L025 to stay bounded (<200 instead of 5310), got ${l025Total}`);

  const gcRes = scanWikiGc(env, { limit: 15 });
  assert.ok(gcRes.duplicateFragments.length <= 15);
  assert.ok(gcRes.summary.duplicateFragments >= gcRes.duplicateFragments.length);
});

test("CAP-12: concurrent multi-process section updates serialize safely without lost writes", async () => {
  const env = makeEnv("conc-repo");
  const saved = saveEntry(
    {
      title: "并发更新测试",
      type: "design",
      scope: "repo:conc-repo",
      summary: "测试并发写入",
      tags: ["concurrency"],
      body: "## 章节A\n初始A\n\n## 章节B\n初始B\n",
    },
    env
  );
  assert.equal(saved.ok, true);

  const workerScript = path.join(env.tmp, "worker.mjs");
  const saveModuleUrl = new URL("../src/save.mjs", import.meta.url).href;
  fs.writeFileSync(
    workerScript,
    `import { updateEntry } from ${JSON.stringify(saveModuleUrl)};
const payload = JSON.parse(process.argv[2]);
const res = updateEntry(payload.params, payload.env);
process.stdout.write(JSON.stringify({ ok: res.ok, status: res.status || null, mtimeMs: res.mtimeMs || null }));
`,
    "utf8"
  );

  const runWorker = (params) =>
    new Promise((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [workerScript, JSON.stringify({ params, env: { cwd: env.repoRoot, config: env.config } })],
        { cwd: PKG_ROOT, stdio: ["ignore", "pipe", "pipe"] }
      );
      let out = "";
      let err = "";
      child.stdout.on("data", (d) => (out += d));
      child.stderr.on("data", (d) => (err += d));
      child.on("close", (code) => {
        if (code !== 0) return reject(new Error(`Worker exited ${code}: ${err}`));
        resolve(JSON.parse(out));
      });
    });

  // Case 1: Concurrent updates to different sections without expectedMtimeMs -> both succeed & neither write is lost
  const [rA, rB] = await Promise.all([
    runWorker({ path: saved.path, section: "章节A", sectionMode: "append", body: "并发写入A" }),
    runWorker({ path: saved.path, section: "章节B", sectionMode: "append", body: "并发写入B" }),
  ]);
  assert.equal(rA.ok, true);
  assert.equal(rB.ok, true);
  const mergedContent = fs.readFileSync(saved.absPath, "utf8");
  assert.ok(mergedContent.includes("并发写入A"), "Write A must not be lost");
  assert.ok(mergedContent.includes("并发写入B"), "Write B must not be lost");

  // Case 2: 5 rounds of dual-process updates sharing the SAME old expectedMtimeMs -> strictly 1 ok + 1 mtime_conflict
  for (let round = 1; round <= 5; round++) {
    const currentMtimeMs = Math.trunc(fs.statSync(saved.absPath).mtimeMs);
    const [w1, w2] = await Promise.all([
      runWorker({
        path: saved.path,
        section: "章节A",
        sectionMode: "append",
        body: `轮次${round}-A`,
        expectedMtimeMs: currentMtimeMs,
      }),
      runWorker({
        path: saved.path,
        section: "章节B",
        sectionMode: "append",
        body: `轮次${round}-B`,
        expectedMtimeMs: currentMtimeMs,
      }),
    ]);
    const okCount = [w1, w2].filter((w) => w.ok).length;
    const conflictCount = [w1, w2].filter((w) => w.status === "mtime_conflict").length;
    assert.equal(okCount, 1, `Round ${round}: expected exactly 1 ok, got ${JSON.stringify([w1, w2])}`);
    assert.equal(conflictCount, 1, `Round ${round}: expected exactly 1 mtime_conflict, got ${JSON.stringify([w1, w2])}`);
  }
});
