import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { readOnly } from "../src/policy.ts";
import { resolveWikiDocPath, resolveWikiGlobalRoot } from "../src/config.ts";
import { allowsResearchTool } from "../src/runtime/tool-guard.ts";
import { canSimplify, create, projectTaskReadModel } from "../src/state.ts";
import { formalPlanRequirement } from "../src/actions.ts";

test("旧深度保留简案资格，要求正式计划及高风险授权均不能无正文执行", () => {
  const p = create("修复导出", process.cwd(), "local");
  for (const depth of ["auto", "light", "standard", "deep"]) {
    const legacy = { ...p, depth };
    const task = projectTaskReadModel(legacy);
    assert.equal(canSimplify(legacy), depth === "auto" || depth === "light");
    assert.equal(formalPlanRequirement(task).allowed, depth !== "deep");
    assert.equal(formalPlanRequirement(task, { externalPolicy: "budgeted" }).allowed, false);
  }
});

test("config: readOnly supports project-level .pi-plan/config.json MCP allowlists", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-plan-cfg-"));
  const agentDir = join(dir, "agent");
  const cwd = join(dir, "repo");
  mkdirSync(join(cwd, ".pi-plan"), { recursive: true });
  mkdirSync(agentDir, { recursive: true });
  const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  t.after(() => {
    if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
    rmSync(dir, { recursive: true, force: true });
  });

  writeFileSync(
    join(cwd, ".pi-plan", "config.json"),
    JSON.stringify({
      readOnlyMcpServers: ["metrics-ro"],
      readOnlyMcpNamespaces: ["mcp__docs_ro"],
      readOnlyMcpTools: ["custom_readonly_query"],
    }),
  );

  assert.equal(readOnly({ toolName: "mcp__docs_ro__search", input: {} }, cwd), true);
  assert.equal(readOnly({ toolName: "custom_readonly_query", input: {} }, cwd), true);
  assert.equal(readOnly({ toolName: "mcp", input: { server: "metrics-ro" } }, cwd), true);
  assert.equal(readOnly({ toolName: "mcp__other__write", input: {} }, cwd), false);
});

test("config: resolveWikiGlobalRoot respects env, settings, and falls back to agentDir without hardcoded user path", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-plan-wiki-root-"));
  const agentDir = join(dir, "agent");
  mkdirSync(join(agentDir, "pi-plan"), { recursive: true });
  const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  const prevWikiRoot = process.env.PI_WIKI_GLOBAL_ROOT;
  const prevWikiCfg = process.env.PI_WIKI_CONFIG;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  delete process.env.PI_WIKI_GLOBAL_ROOT;
  process.env.PI_WIKI_CONFIG = join(dir, "nonexistent-wiki.json");
  t.after(() => {
    if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
    if (prevWikiRoot === undefined) delete process.env.PI_WIKI_GLOBAL_ROOT;
    else process.env.PI_WIKI_GLOBAL_ROOT = prevWikiRoot;
    if (prevWikiCfg === undefined) delete process.env.PI_WIKI_CONFIG;
    else process.env.PI_WIKI_CONFIG = prevWikiCfg;
    rmSync(dir, { recursive: true, force: true });
  });

  assert.equal(resolveWikiGlobalRoot(), join(agentDir, "pi-wiki"));

  writeFileSync(
    join(agentDir, "pi-plan", "settings.json"),
    JSON.stringify({ wikiGlobalRoot: "/custom/wiki/root" }),
  );
  assert.equal(resolveWikiGlobalRoot(), "/custom/wiki/root");

  process.env.PI_WIKI_GLOBAL_ROOT = "/env/wiki/root";
  assert.equal(resolveWikiGlobalRoot(), "/env/wiki/root");
});

test("config: readOnly includes vortex MCP server, namespace, and tools in built-in allowlist", () => {
  assert.equal(readOnly({ toolName: "mcp__vortex", input: {} }), true);
  assert.equal(readOnly({ toolName: "mcp__vortex__vortex_navigate", input: {} }), true);
  assert.equal(readOnly({ toolName: "vortex_navigate", input: {} }), true);
  assert.equal(readOnly({ toolName: "mcp", input: { server: "vortex" } }), true);
  assert.equal(readOnly({ toolName: "mcp", input: { tool: "vortex_extract" } }), true);
  assert.equal(readOnly({ toolName: "mcp", input: { describe: "vortex_query" } }), true);
  assert.equal(readOnly({ toolName: "mcp", input: { tool: "unknown_write_tool" } }), false);
});

test("tool-guard: allowsResearchTool matches exact tool names and mcp namespaces", () => {
  const granted = new Set(["web_search", "mcp__vortex"]);
  assert.equal(allowsResearchTool(granted, "web_search"), true);
  assert.equal(allowsResearchTool(granted, "mcp__vortex"), true);
  assert.equal(allowsResearchTool(granted, "mcp__vortex__extract"), true);
  assert.equal(allowsResearchTool(granted, "mcp__other__extract"), false);
});

test("config: resolveWikiDocPath locates active & archived wiki docs and falls back to pi-wiki config", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-plan-wiki-doc-"));
  const wikiRoot = join(dir, "wiki-root");
  const activeDoc = join(wikiRoot, "workspace", "active", "20261228-01-demo", "demo-技术方案.md");
  const archivedDoc = join(wikiRoot, "workspace", "archive", "2026-12", "20261201-01-old", "old-技术方案.md");
  mkdirSync(join(wikiRoot, "workspace", "active", "20261228-01-demo"), { recursive: true });
  mkdirSync(join(wikiRoot, "workspace", "archive", "2026-12", "20261201-01-old"), { recursive: true });
  writeFileSync(activeDoc, "# active");
  writeFileSync(archivedDoc, "# archived");

  const prevWikiRoot = process.env.PI_WIKI_GLOBAL_ROOT;
  process.env.PI_WIKI_GLOBAL_ROOT = wikiRoot;
  t.after(() => {
    if (prevWikiRoot === undefined) delete process.env.PI_WIKI_GLOBAL_ROOT;
    else process.env.PI_WIKI_GLOBAL_ROOT = prevWikiRoot;
    rmSync(dir, { recursive: true, force: true });
  });

  const foundActive = await resolveWikiDocPath("workspace/active/20261228-01-demo/demo-技术方案.md");
  assert.equal(foundActive.absPath, activeDoc);

  const foundArchived = await resolveWikiDocPath("workspace/active/20261201-01-old/old-技术方案.md");
  assert.equal(foundArchived.absPath, archivedDoc);

  const missing = await resolveWikiDocPath("workspace/active/20261228-99-none/none.md");
  assert.equal(missing.absPath, undefined);
  assert.ok(missing.checked.length >= 1);
});
