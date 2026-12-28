#!/usr/bin/env node
import path from "node:path";
import { findGitRepoRoot, loadConfig, normalizeRepoName } from "../src/config.mjs";
import { readRepoGrounding } from "../src/grounding.mjs";
import { loadLibrariesIndexes } from "../src/index-store.mjs";
import { resolveLibraries } from "../src/library.mjs";
import { formatScanReport, scanRepository } from "../src/scan.mjs";

const USAGE = `Usage: wiki-scan.mjs [targetPath] [options]
Options:
  --cwd <dir>           Working directory / default target path
  --global-root <dir>   Override global wiki root (for incremental baseline lookup)
  --since <commit>      Override Git baseline commit SHA
  --max-files <n>       Maximum code files to scan (default: 2000)
  --force-full          Force full review instead of incremental/noop
  --json                Output JSON
  -h, --help            Show this help`;

function parseArgs(argv) {
  const args = { cwd: process.cwd(), target: null, json: false, forceFull: false, help: false };
  const valueFlags = new Set(["--cwd", "--global-root", "--since", "--max-files"]);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-h" || a === "--help") {
      args.help = true;
    } else if (a === "--json") {
      args.json = true;
    } else if (a === "--force-full") {
      args.forceFull = true;
    } else if (valueFlags.has(a)) {
      if (i + 1 >= argv.length) return { error: `Option '${a}' requires a value.` };
      const val = argv[++i];
      if (a === "--cwd") args.cwd = val;
      else if (a === "--global-root") args.globalRoot = val;
      else if (a === "--since") args.sinceCommit = val;
      else if (a === "--max-files") args.maxFiles = Number(val);
    } else if (a.startsWith("-")) {
      return { error: `Unknown option '${a}'.` };
    } else if (!args.target) {
      args.target = a;
    }
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));
if (args.error) {
  console.error(`${args.error}\n${USAGE}`);
  process.exit(1);
}
if (args.help) {
  console.log(USAGE);
  process.exit(0);
}

const targetPath = args.target ? path.resolve(args.cwd, args.target) : path.resolve(args.cwd);

// Auto-hydrate incremental baseline from existing _overview.md & grounding sidecar when available
let sinceCommit = args.sinceCommit || null;
let existingModules = [];
let existingPaths = [];
let grounding = null;

try {
  const loaded = loadConfig({
    cwd: targetPath,
    overrides: args.globalRoot ? { globalRoot: args.globalRoot } : undefined,
  });
  const env = resolveLibraries({ cwd: targetPath, config: loaded.config, preloaded: loaded });
  if (env.global.exists || env.local?.exists) {
    const gitRoot = findGitRepoRoot(targetPath);
    const rawRepoName = path.basename(gitRoot || targetPath);
    const repoName = normalizeRepoName(rawRepoName, env.config);
    const loadedLibs = loadLibrariesIndexes(env);
    let existingOv = null;
    let existingLibObj = null;
    for (const libObj of loadedLibs) {
      for (const entry of Object.values(libObj.index.entries || {})) {
        if (entry.type === "overview" && entry.scope === `repo:${repoName}`) {
          existingOv = entry;
          existingLibObj = libObj;
          break;
        }
      }
      if (existingOv) break;
    }
    if (existingOv) {
      if (!sinceCommit && !args.forceFull && existingOv.sourceCommit) {
        sinceCommit = existingOv.sourceCommit;
      }
      existingModules = existingOv.modules || [];
      existingPaths = existingOv.paths || [];
    }
    const cacheDir = existingLibObj?.cacheDir || env.global.cacheDir;
    if (cacheDir && repoName) {
      grounding = readRepoGrounding(cacheDir, repoName);
    }
  }
} catch {
  // Baseline lookup is best-effort
}

const res = scanRepository(targetPath, {
  ...(args.maxFiles ? { maxFiles: args.maxFiles } : {}),
  ...(sinceCommit ? { sinceCommit } : {}),
  ...(args.forceFull ? { forceFull: true } : {}),
  existingModules,
  existingPaths,
  grounding,
});

if (!res.ok) {
  console.error(res.error);
  process.exit(1);
}

if (args.json) {
  console.log(JSON.stringify(res, null, 2));
} else {
  console.log(formatScanReport(res));
}
