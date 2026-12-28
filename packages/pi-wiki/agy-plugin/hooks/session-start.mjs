#!/usr/bin/env node
/**
 * Antigravity SessionStart hook for pi-wiki.
 * Injects compact (<=900 chars) current repo overview, dependency radar, active tasks, domains, and health alert.
 */
import fs from "node:fs";
import path from "node:path";
import { loadConfig } from "../../src/config.mjs";
import { loadLibrariesIndexes } from "../../src/index-store.mjs";
import { resolveLibraries } from "../../src/library.mjs";
import { buildSessionContext } from "../../src/query.mjs";
import { listTasks } from "../../src/task.mjs";

export function runSessionStartHook(payload = {}, configOverrides = undefined) {
  try {
    const cwd =
      (typeof payload.cwd === "string" && payload.cwd.trim()) ||
      (Array.isArray(payload.workspacePaths) && payload.workspacePaths[0]) ||
      process.cwd();

    const preloaded = loadConfig({ cwd, overrides: configOverrides });
    const env = resolveLibraries({ cwd, config: preloaded.config, preloaded });
    if (!env.config.autoInjectProjectContext || !env.global.exists) {
      return {};
    }

    const relToRoot =
      cwd && env.repoRoot
        ? path.relative(path.resolve(env.repoRoot), path.resolve(cwd)).replace(/\\/g, "/")
        : "";
    const currentModule =
      relToRoot && !relToRoot.startsWith("..") ? relToRoot.split("/")[0] || null : null;

    let inferredTaskId = null;
    if (env.currentRepo) {
      try {
        const repoTasks = listTasks(env.global.rootDir, { status: "active", repo: env.currentRepo });
        if (repoTasks.length === 1) inferredTaskId = repoTasks[0].taskId;
      } catch {
        inferredTaskId = null;
      }
    }

    const loadedLibs = loadLibrariesIndexes(env);
    const built = buildSessionContext(loadedLibs, {
      currentRepo: env.currentRepo,
      currentModule,
      repoRoot: env.repoRoot,
      config: env.config,
      activeTaskId: inferredTaskId,
      isInferredTask: Boolean(inferredTaskId),
    });

    if (!built?.text) return {};
    const msg =
      `[pi-wiki context | cwd=${cwd}]\n${built.text}\n` +
      `MCP note: Always pass cwd="${cwd}" (or the target repo path) when calling pi-wiki MCP tools.`;

    return {
      injectSteps: [
        {
          systemMessage: {
            systemMessage: msg,
          },
        },
      ],
    };
  } catch {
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
  const out = runSessionStartHook(payload);
  process.stdout.write(`${JSON.stringify(out)}\n`);
}
