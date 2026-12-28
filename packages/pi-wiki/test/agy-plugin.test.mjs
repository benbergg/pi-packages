import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const PLUGIN_ROOT = path.join(REPO_ROOT, "agy-plugin");

function makeSandbox(repoName = "agy-demo-repo") {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wiki-agy-"));
  const globalRoot = path.join(tmp, "vault");
  const repoRoot = path.join(tmp, repoName);
  fs.mkdirSync(globalRoot, { recursive: true });
  fs.mkdirSync(path.join(repoRoot, ".git"), { recursive: true });
  return { tmp, globalRoot, repoRoot, repoName };
}

function sendMcpSequence(messages, envOverrides = {}) {
  return new Promise((resolve, reject) => {
    const serverPath = path.join(PLUGIN_ROOT, "mcp", "server.mjs");
    const child = spawn(process.execPath, [serverPath], {
      env: { ...process.env, ...envOverrides },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d) => {
      stdout += d;
    });
    child.stderr.on("data", (d) => {
      stderr += d;
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) {
        return reject(new Error(`MCP server exited with code ${code}: ${stderr}`));
      }
      const parsed = stdout
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean)
        .map((l) => JSON.parse(l));
      resolve({ responses: parsed, stderr });
    });
    for (const msg of messages) {
      child.stdin.write(`${JSON.stringify(msg)}\n`);
    }
    child.stdin.end();
  });
}

test("agy-plugin manifest, mcp_config, hooks.json, rules, and skills are valid and well-structured", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, "plugin.json"), "utf8"));
  assert.equal(manifest.name, "pi-wiki");

  const mcpCfg = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, "mcp_config.json"), "utf8"));
  assert.equal(mcpCfg.mcpServers["pi-wiki"].command, "node");
  assert.equal(fs.existsSync(mcpCfg.mcpServers["pi-wiki"].args[0]), true);

  const hooksCfg = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, "hooks.json"), "utf8"));
  assert.ok(Array.isArray(hooksCfg["pi-wiki"].SessionStart));
  assert.ok(Array.isArray(hooksCfg["pi-wiki"].PreToolUse));

  assert.equal(fs.existsSync(path.join(PLUGIN_ROOT, "rules", "AGENTS.md")), true);
  for (const skill of ["pi-wiki-query", "pi-wiki-write", "pi-wiki-task", "pi-wiki-workflows"]) {
    const skillPath = path.join(PLUGIN_ROOT, "skills", skill, "SKILL.md");
    assert.equal(fs.existsSync(skillPath), true, `Missing skill ${skill}`);
    const content = fs.readFileSync(skillPath, "utf8");
    assert.ok(content.startsWith("---\nname: " + skill));
  }
});

test("agy-plugin stdio MCP server handles initialize, tools/list (15 tools), and end-to-end tool calls", async () => {
  const { globalRoot, repoRoot, repoName } = makeSandbox("agy-mcp-repo");

  const { responses, stderr } = await sendMcpSequence(
    [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "wiki_save",
          arguments: {
            cwd: repoRoot,
            title: `${repoName} 项目概览`,
            type: "overview",
            scope: `repo:${repoName}`,
            role: "primary",
            summary: "Antigravity MCP 集成测试仓。",
            tags: ["agy"],
            body: "## 职责与边界\n测试仓。\n",
          },
        },
      },
      {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "wiki_raw_save",
          arguments: {
            cwd: repoRoot,
            title: "MCP 协议笔记",
            sourceUrl: "https://modelcontextprotocol.io/spec",
            origin: "web",
            content: "## Transport\nStdio uses newline-delimited JSON-RPC 2.0.\n",
          },
        },
      },
      {
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: {
          name: "wiki_search",
          arguments: { cwd: repoRoot, query: "newline-delimited", includeRaw: true },
        },
      },
      {
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: {
          name: "wiki_task_write",
          arguments: {
            cwd: repoRoot,
            taskName: "MCP集成任务",
            docType: "design",
            content: "## 方案\n通过 stdio 暴露 15 个工具。\n",
          },
        },
      },
      {
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: {
          name: "wiki_task_close_apply",
          arguments: {
            cwd: repoRoot,
            cancel: true,
            cancelReason: "测试取消后复活",
          },
        },
      },
    ],
    { PI_WIKI_GLOBAL_ROOT: globalRoot }
  );

  assert.equal(stderr, "");
  // Notification produces no response -> 7 responses for ids 1..7
  assert.equal(responses.length, 7);

  const byId = new Map(responses.map((r) => [r.id, r]));
  assert.equal(byId.get(1).result.serverInfo.name, "pi-wiki");
  assert.equal(byId.get(2).result.tools.length, 15);
  assert.ok(byId.get(2).result.tools.some((t) => t.name === "wiki_raw_save"));
  assert.ok(byId.get(2).result.tools.some((t) => t.name === "wiki_task_reopen"));

  assert.equal(byId.get(3).result.isError, undefined);
  assert.ok(byId.get(3).result.content[0].text.includes(`repos/${repoName}/_overview.md`));

  assert.ok(byId.get(4).result.content[0].text.includes("Captured raw source: raw/"));
  assert.ok(byId.get(5).result.content[0].text.includes("MCP 协议笔记"));
  assert.ok(byId.get(6).result.content[0].text.includes("Created task"));

  const closeText = byId.get(7).result.content[0].text;
  assert.ok(closeText.includes("Done (cancel)"));
  const archiveMatch = /workspace\/archive\/\d{4}-\d{2}\/([^\s|]+)/.exec(closeText);
  assert.ok(archiveMatch);
  const taskId = archiveMatch[1];

  // Reopen the cancelled task via wiki_task_reopen
  const { responses: reopenResps } = await sendMcpSequence(
    [
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "wiki_task_reopen",
          arguments: { cwd: repoRoot, taskId },
        },
      },
    ],
    { PI_WIKI_GLOBAL_ROOT: globalRoot }
  );
  assert.equal(reopenResps[0].result.isError, false);
  assert.ok(reopenResps[0].result.content[0].text.includes("Reopened task"));
  assert.equal(fs.existsSync(path.join(globalRoot, "workspace", "active", taskId)), true);
});

test("agy-plugin SessionStart and PreToolUse hooks obey strict protojson contracts", () => {
  const { globalRoot, repoRoot, repoName } = makeSandbox("agy-hook-repo");

  // Seed an overview so SessionStart injects rich context
  const ovDir = path.join(globalRoot, "repos", repoName);
  fs.mkdirSync(ovDir, { recursive: true });
  fs.writeFileSync(
    path.join(ovDir, "_overview.md"),
    `---\ntitle: ${repoName}\ntype: overview\nscope: repo:${repoName}\nrole: primary\nsummary: Hook 测试仓库概览。\ntags: [hook]\nstatus: active\ncreated: 2026-12-21\nupdated: 2026-12-21\n---\n\n## 职责与边界\n测试。\n`,
    "utf8"
  );

  // 1. SessionStart hook
  const ssOut = execFileSync(process.execPath, ["./hooks/session-start.mjs"], {
    cwd: PLUGIN_ROOT,
    env: { ...process.env, PI_WIKI_GLOBAL_ROOT: globalRoot },
    input: JSON.stringify({
      conversationId: "conv-1",
      workspacePaths: [repoRoot],
      cwd: repoRoot,
      hookEventName: "SessionStart",
    }),
    encoding: "utf8",
  });
  const ssJson = JSON.parse(ssOut);
  assert.ok(Array.isArray(ssJson.injectSteps));
  assert.equal(ssJson.injectSteps.length, 1);
  const sysMsg = ssJson.injectSteps[0].systemMessage.systemMessage;
  assert.ok(sysMsg.includes(`Current repo: ${repoName}`));
  assert.ok(sysMsg.includes(`cwd="${repoRoot}"`));

  // 2. PreToolUse hook blocks stray repo .md via write_file
  const blockWrite = JSON.parse(
    execFileSync(process.execPath, ["./hooks/pre-tool-use.mjs"], {
      cwd: PLUGIN_ROOT,
      env: { ...process.env, PI_WIKI_GLOBAL_ROOT: globalRoot },
      input: JSON.stringify({
        cwd: repoRoot,
        hookEventName: "PreToolUse",
        toolCall: {
          id: "t1",
          name: "write_file",
          args: { Path: path.join(repoRoot, "docs", "plans", "draft.md"), Content: "# Draft" },
        },
      }),
      encoding: "utf8",
    })
  );
  assert.equal(blockWrite.decision, "deny");
  assert.ok(blockWrite.reason.includes("wiki_task_write"));

  // 3. PreToolUse hook allows README.md
  const allowReadme = JSON.parse(
    execFileSync(process.execPath, ["./hooks/pre-tool-use.mjs"], {
      cwd: PLUGIN_ROOT,
      env: { ...process.env, PI_WIKI_GLOBAL_ROOT: globalRoot },
      input: JSON.stringify({
        cwd: repoRoot,
        hookEventName: "PreToolUse",
        toolCall: {
          id: "t2",
          name: "write_file",
          args: { Path: path.join(repoRoot, "README.md"), Content: "# Readme" },
        },
      }),
      encoding: "utf8",
    })
  );
  assert.deepEqual(allowReadme, {});

  // 4. PreToolUse hook blocks editing immutable raw/ file
  const rawFile = path.join(globalRoot, "raw", "immutable.md");
  fs.mkdirSync(path.dirname(rawFile), { recursive: true });
  fs.writeFileSync(rawFile, "# Raw\n", "utf8");
  const blockRaw = JSON.parse(
    execFileSync(process.execPath, ["./hooks/pre-tool-use.mjs"], {
      cwd: PLUGIN_ROOT,
      env: { ...process.env, PI_WIKI_GLOBAL_ROOT: globalRoot },
      input: JSON.stringify({
        cwd: repoRoot,
        hookEventName: "PreToolUse",
        toolCall: {
          id: "t3",
          name: "edit_file",
          args: { Path: rawFile },
        },
      }),
      encoding: "utf8",
    })
  );
  assert.equal(blockRaw.decision, "deny");
  assert.ok(blockRaw.reason.includes("raw/"));

  // 5. PreToolUse hook blocks shell redirection creating stray repo .md via run_command
  const blockCmd = JSON.parse(
    execFileSync(process.execPath, ["./hooks/pre-tool-use.mjs"], {
      cwd: PLUGIN_ROOT,
      env: { ...process.env, PI_WIKI_GLOBAL_ROOT: globalRoot },
      input: JSON.stringify({
        cwd: repoRoot,
        hookEventName: "PreToolUse",
        toolCall: {
          id: "t4",
          name: "run_command",
          args: { CommandLine: "echo '# hack' > notes.md" },
        },
      }),
      encoding: "utf8",
    })
  );
  assert.equal(blockCmd.decision, "deny");
});
