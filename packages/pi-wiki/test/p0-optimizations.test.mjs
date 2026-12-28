import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

import { checkRepoGroundingDrift, readRepoGrounding, recordOverviewGrounding } from "../src/grounding.mjs";
import { loadLibrariesIndexes, loadOrRefreshIndex } from "../src/index-store.mjs";
import { computeBacklinks, computeHealthAlert, resolveLinkTarget } from "../src/query.mjs";
import { saveEntry } from "../src/save.mjs";
import { scanRepository } from "../src/scan.mjs";
import { writeTaskDoc } from "../src/task.mjs";
import { applyTaskClose } from "../src/close.mjs";
import { createMcpDispatcher } from "../agy-plugin/mcp/server.mjs";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function initGitRepo(repoDir) {
  fs.mkdirSync(repoDir, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: repoDir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: repoDir });
}

test("P0-1: checkRepoGroundingDrift uses mtime+size fast path and git-delta architecture scan", () => {
  const tmp = makeTempDir("pi-wiki-p0-grounding-");
  const globalRoot = path.join(tmp, "wiki");
  const repoDir = path.join(tmp, "demo-repo");
  fs.mkdirSync(globalRoot, { recursive: true });
  initGitRepo(repoDir);
  fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });

  const hubFile = path.join(repoDir, "src", "app.py");
  fs.writeFileSync(hubFile, "from fastapi import FastAPI\napp = FastAPI()\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: repoDir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repoDir });
  const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoDir, encoding: "utf8" }).trim();

  const cacheDir = path.join(globalRoot, ".wiki");
  saveEntry(
    {
      title: "demo-repo",
      type: "overview",
      scope: "repo:demo-repo",
      summary: "Demo repo overview",
      localPath: repoDir,
      sourceCommit: head,
      groundedFiles: [{ path: "src/app.py", sections: ["core"] }],
      body: "## 职责与边界\nDemo\n",
    },
    { cwd: repoDir, config: { globalRoot } }
  );

  // Clean git repo uses git-delta mode with 0 drift and persisted size+mtimeMs fast-path metadata
  const grounding = readRepoGrounding(cacheDir, "demo-repo");
  assert.equal(typeof grounding.files["src/app.py"].size, "number");
  assert.equal(typeof grounding.files["src/app.py"].mtimeMs, "number");
  const cleanDrift = checkRepoGroundingDrift(repoDir, grounding);
  assert.equal(cleanDrift.architectureScanMode, "git-delta");
  assert.equal(cleanDrift.drifted.length, 0);

  // Add a new untracked architecture-significant file -> detected via git-delta without full walk
  fs.writeFileSync(
    path.join(repoDir, "src", "OrderController.java"),
    "@RestController\npublic class OrderController {}\n",
    "utf8"
  );

  const hotDrift = checkRepoGroundingDrift(repoDir, grounding, { includeArchitectureScan: false });
  assert.equal(hotDrift.architectureScanMode, "skipped");
  assert.equal(hotDrift.drifted.length, 0);

  const gitDeltaDrift = checkRepoGroundingDrift(repoDir, grounding);
  assert.equal(gitDeltaDrift.architectureScanMode, "git-delta");
  assert.ok(gitDeltaDrift.drifted.some((d) => d.status === "added_architecture" && d.file === "src/OrderController.java"));

  // computeHealthAlert catches added architecture file via fast git-delta path
  const loadedLibs = loadLibrariesIndexes({
    global: { exists: true, rootDir: globalRoot, cacheDir },
    local: null,
    config: { exclude: [".wiki", "workspace"] },
  });
  const health = computeHealthAlert(loadedLibs, {
    currentRepo: "demo-repo",
    repoRoot: repoDir,
    config: { staleTaskDays: 14, codeDriftDays: 7 },
  });
  assert.equal(health.driftedDocs, 1);
});

test("P0-2: scanRepository truly short-circuits on clean noop without scanning files or running extractors", () => {
  const tmp = makeTempDir("pi-wiki-p0-scan-noop-");
  const repoDir = path.join(tmp, "py-svc");
  initGitRepo(repoDir);
  fs.writeFileSync(path.join(repoDir, "pyproject.toml"), '[project]\nname = "py-svc"\n', "utf8");
  fs.mkdirSync(path.join(repoDir, "app"), { recursive: true });
  fs.writeFileSync(path.join(repoDir, "app", "main.py"), "from fastapi import FastAPI\napp = FastAPI()\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: repoDir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repoDir });
  const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoDir, encoding: "utf8" }).trim();

  const noopScan = scanRepository(repoDir, { sinceCommit: head });
  assert.equal(noopScan.ok, true);
  assert.equal(noopScan.gitDelta.updateStatus, "noop");
  assert.equal(noopScan.noopShortCircuited, true);
  assert.equal(noopScan.counts.codeFiles, 0);
  assert.equal(noopScan.pythonSignals, null);
  assert.equal(noopScan.projectKind, "python-app");

  // forceFull bypasses short-circuit and runs full scan
  const fullScan = scanRepository(repoDir, { sinceCommit: head, forceFull: true });
  assert.equal(fullScan.ok, true);
  assert.equal(fullScan.gitDelta.updateStatus, "full_review");
  assert.equal(fullScan.noopShortCircuited, undefined);
  assert.equal(fullScan.counts.pythonFiles, 1);
  assert.ok(fullScan.pythonSignals);
});

test("P0-3: compact index.json + memoized lookupGraph resolveLinkTarget and computeBacklinks accurately", () => {
  const tmp = makeTempDir("pi-wiki-p0-index-");
  const globalRoot = path.join(tmp, "wiki");
  fs.mkdirSync(globalRoot, { recursive: true });

  saveEntry(
    {
      title: "目标契约",
      type: "reference",
      scope: "global",
      summary: "Target reference",
      tags: ["contract"],
      aliases: ["TargetContract"],
      body: "## 详情\nTarget body\n",
    },
    { cwd: tmp, config: { globalRoot } }
  );
  saveEntry(
    {
      title: "调用方设计",
      type: "design",
      scope: "global",
      summary: "Caller design",
      tags: ["design"],
      body: "## 依赖\n参考 [[TargetContract]] 与 [[global/reference/目标契约]]。\n",
    },
    { cwd: tmp, config: { globalRoot } }
  );

  const indexPath = path.join(globalRoot, ".wiki", "index.json");
  const rawJson = fs.readFileSync(indexPath, "utf8");
  // Compact JSON should be single-line (no pretty-print indentation)
  assert.equal(rawJson.trim().includes("\n"), false);

  const { index } = loadOrRefreshIndex(globalRoot, { libKind: "global", cacheDir: path.join(globalRoot, ".wiki") });
  const loadedLibs = [{ libKind: "global", rootDir: globalRoot, cacheDir: path.join(globalRoot, ".wiki"), index }];

  const resolved = resolveLinkTarget("TargetContract", { lib: "global", scope: "global" }, loadedLibs);
  assert.equal(resolved.status, "found");
  assert.equal(resolved.target.relPath, "global/reference/目标契约.md");

  const backlinks = computeBacklinks("global", "global/reference/目标契约.md", loadedLibs);
  assert.equal(backlinks.length, 1);
  assert.equal(backlinks[0].path, "global/design/调用方设计.md");
});

test("P0-4: MCP dispatcher isolates runtime session task state per cwd to prevent cross-repo bleed", () => {
  const tmp = makeTempDir("pi-wiki-p0-mcp-iso-");
  const globalRoot = path.join(tmp, "wiki");
  const repoA = path.join(tmp, "repo-alpha");
  const repoB = path.join(tmp, "repo-beta");
  fs.mkdirSync(globalRoot, { recursive: true });
  initGitRepo(repoA);
  initGitRepo(repoB);

  const { handleRequest } = createMcpDispatcher({ globalRoot });

  // Repo A writes a task (binds taskA to repoA's runtime)
  const writeA = handleRequest({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: {
      name: "wiki_task_write",
      arguments: {
        cwd: repoA,
        taskName: "Alpha设计任务",
        docType: "design",
        content: "## 方案\nAlpha design",
      },
    },
  });
  assert.equal(writeA.result.isError, undefined);
  assert.match(writeA.result.content[0].text, /Alpha设计任务/);

  // Repo B checks status -> must NOT see repoA's bound task!
  const statusB = handleRequest({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: {
      name: "wiki_status",
      arguments: { cwd: repoB },
    },
  });
  assert.match(statusB.result.content[0].text, /Bound session task: \(none\)/);

  // Repo B creates its own task without passing taskId -> must create a separate task, NOT overwrite repoA's task
  const writeB = handleRequest({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: {
      name: "wiki_task_write",
      arguments: {
        cwd: repoB,
        taskName: "Beta独立任务",
        docType: "design",
        content: "## 方案\nBeta design",
      },
    },
  });
  assert.equal(writeB.result.isError, undefined);
  assert.match(writeB.result.content[0].text, /Created task .*Beta独立任务/);
});

test("P0-5: applyTaskClose never produces invalid 'repo:null' scope when currentRepo is absent", () => {
  const tmp = makeTempDir("pi-wiki-p0-scope-fallback-");
  const globalRoot = path.join(tmp, "wiki");
  fs.mkdirSync(globalRoot, { recursive: true });

  const w = writeTaskDoc(
    {
      taskName: "无仓归档测试",
      docType: "design",
      repos: [],
      content: "## 结论\n通用方法论",
    },
    { cwd: tmp, config: { globalRoot } }
  );
  assert.equal(w.ok, true);

  // Simulate empty currentRepo by passing cwd="/" (path.basename("/") === "")
  const res = applyTaskClose(
    {
      taskId: w.taskId,
      actions: [
        {
          action: "create",
          sourceDoc: w.docRelToTask,
          title: "通用归档验证",
          type: "note",
          body: "## 结论\n通用方法论",
        },
      ],
    },
    { cwd: "/", config: { globalRoot } }
  );
  assert.equal(res.ok, true);
  assert.equal(res.promotedTo[0].includes("repo:null"), false);
  assert.ok(res.promotedTo[0].startsWith("global/") || res.promotedTo[0].startsWith("repos/"));
});
