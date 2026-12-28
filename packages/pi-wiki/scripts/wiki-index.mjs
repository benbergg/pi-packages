#!/usr/bin/env node
import { loadConfig } from "../src/config.mjs";
import { loadLibrariesIndexes } from "../src/index-store.mjs";
import { resolveLibraries } from "../src/library.mjs";
import { refreshGlobalIndexMd } from "../src/moc.mjs";

function parseArgs(argv) {
  const args = { cwd: process.cwd(), json: false, moc: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-h" || a === "--help") args.help = true;
    else if (a === "--cwd" && argv[i + 1]) args.cwd = argv[++i];
    else if (a === "--global-root" && argv[i + 1]) args.globalRoot = argv[++i];
    else if (a === "--json") args.json = true;
    else if (a === "--moc") args.moc = true;
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));
if (args.help) {
  console.log("Usage: wiki-index.mjs [--cwd <dir>] [--global-root <dir>] [--moc] [--json]");
  process.exit(0);
}
const loaded = loadConfig({
  cwd: args.cwd,
  overrides: args.globalRoot ? { globalRoot: args.globalRoot } : undefined,
});
const env = resolveLibraries({ cwd: args.cwd, config: loaded.config, preloaded: loaded });
const libs = loadLibrariesIndexes(env);

if (args.moc) {
  const g = libs.find((l) => l.libKind === "global");
  if (g) refreshGlobalIndexMd(g.rootDir, g.index);
}

const summary = libs.map((l) => ({
  lib: l.libKind,
  rootDir: l.rootDir,
  docCount: l.index.docCount,
  activeTasks: Object.keys(l.index.activeTasks || {}).length,
  stats: l.stats,
}));

if (args.json) {
  console.log(JSON.stringify({ currentRepo: env.currentRepo, libraries: summary, warnings: env.warnings }, null, 2));
} else {
  for (const s of summary) {
    console.log(`[${s.lib}] ${s.rootDir}: ${s.docCount} docs (reused=${s.stats.reused}, added=${s.stats.added}, updated=${s.stats.updated}, removed=${s.stats.removed}), activeTasks=${s.activeTasks}`);
  }
}
