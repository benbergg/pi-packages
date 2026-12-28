#!/usr/bin/env node
import { loadConfig } from "../src/config.mjs";
import { lintLibraries } from "../src/lint.mjs";

function parseArgs(argv) {
  const args = { cwd: process.cwd(), fix: false, json: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-h" || a === "--help") args.help = true;
    else if (a === "--cwd" && argv[i + 1]) args.cwd = argv[++i];
    else if (a === "--global-root" && argv[i + 1]) args.globalRoot = argv[++i];
    else if (a === "--lib" && argv[i + 1]) args.lib = argv[++i];
    else if (a === "--scope" && argv[i + 1]) args.scope = argv[++i];
    else if (a === "--type" && argv[i + 1]) args.type = argv[++i];
    else if (a === "--fix") args.fix = true;
    else if (a === "--json") args.json = true;
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));
if (args.help) {
  console.log("Usage: wiki-lint.mjs [--cwd <dir>] [--global-root <dir>] [--lib <global|local|all>] [--scope <s>] [--type <t>] [--fix] [--json]");
  process.exit(0);
}
const loaded = loadConfig({
  cwd: args.cwd,
  overrides: args.globalRoot ? { globalRoot: args.globalRoot } : undefined,
});
const res = lintLibraries(
  { cwd: args.cwd, config: loaded.config, preloaded: loaded },
  { lib: args.lib, scope: args.scope, type: args.type, fix: args.fix }
);

if (args.json) {
  console.log(JSON.stringify(res, null, 2));
} else {
  console.log(
    `Lint summary: ${res.summary.errors} errors, ${res.summary.warnings} warnings, ${res.summary.infos} info (fixed=${res.summary.fixedCount})`
  );
  if (res.backupDir) console.log(`Backup: ${res.backupDir}`);
  for (const i of res.issues) {
    console.log(`  [${i.severity.toUpperCase()}] ${i.rule} (${i.lib}:${i.path}) ${i.message}`);
  }
}

if (res.summary.errors > 0 && !args.fix) {
  process.exitCode = 1;
}
