#!/usr/bin/env node
/**
 * Antigravity PreToolUse hook for pi-wiki.
 * Enforces immutable raw/ protection and repo stray-markdown write guard across write_file, edit_file, and run_command.
 */
import fs from "node:fs";
import path from "node:path";
import { loadConfig } from "../../src/config.mjs";
import { resolveLibraries } from "../../src/library.mjs";
import { evaluateMarkdownWriteGuard, extractGuardTargetsFromToolCall } from "../../src/runtime.mjs";

export function runPreToolUseHook(payload = {}, configOverrides = undefined) {
  try {
    const toolCall = payload?.toolCall || {};
    const toolName = String(toolCall.name || "").trim();
    const args = toolCall.args && typeof toolCall.args === "object" ? toolCall.args : {};
    const cwd =
      (typeof payload.cwd === "string" && payload.cwd.trim()) ||
      (Array.isArray(payload.workspacePaths) && payload.workspacePaths[0]) ||
      process.cwd();

    let mappedTool = null;
    let mappedInput = null;
    if (toolName === "write_file" || toolName === "write") {
      mappedTool = "write";
      mappedInput = { path: args.Path || args.path || args.file_path };
    } else if (toolName === "edit_file" || toolName === "edit") {
      mappedTool = "edit";
      mappedInput = { path: args.Path || args.path || args.file_path };
    } else if (toolName === "run_command" || toolName === "bash") {
      mappedTool = "bash";
      mappedInput = { command: args.CommandLine || args.command || args.cmd };
    } else {
      return {};
    }

    const targets = extractGuardTargetsFromToolCall(mappedTool, mappedInput, cwd);
    if (targets.length === 0) return {};

    const preloaded = loadConfig({ cwd, overrides: configOverrides });
    const env = resolveLibraries({ cwd, config: preloaded.config, preloaded });

    for (const target of targets) {
      const verdict = evaluateMarkdownWriteGuard(target.tool, target.path, { cwd }, env);
      if (!verdict) continue;
      if (verdict.mode === "block") {
        return {
          decision: "deny",
          reason: verdict.reason.replace(
            "请改调原生 pi-wiki 工具：",
            "请改调 pi-wiki MCP 工具（调用时传入 cwd）："
          ),
        };
      }
    }
    return {};
  } catch {
    // Fail open on unexpected hook errors
    return {};
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname)) {
  let raw = "";
  try {
    raw = fs.readFileSync(0, "utf8");
  } catch {
    raw = "";
  }
  let payload = {};
  if (raw.trim()) {
    try {
      payload = JSON.parse(raw);
    } catch {
      payload = {};
    }
  }
  const out = runPreToolUseHook(payload);
  process.stdout.write(`${JSON.stringify(out)}\n`);
}
