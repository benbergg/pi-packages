#!/usr/bin/env node
import { loadConfig } from "../src/config.mjs";
import { loadLibrariesIndexes } from "../src/index-store.mjs";
import { resolveLibraries } from "../src/library.mjs";
import { searchEntries } from "../src/search.mjs";

function parseArgs(argv) {
  const args = { cwd: process.cwd(), json: false, help: false, queryParts: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-h" || a === "--help") args.help = true;
    else if (a === "--cwd" && argv[i + 1]) args.cwd = argv[++i];
    else if (a === "--global-root" && argv[i + 1]) args.globalRoot = argv[++i];
    else if (a === "--code-path" && argv[i + 1]) args.codePath = argv[++i];
    else if (a === "--entity" && argv[i + 1]) args.entity = argv[++i];
    else if (a === "--repo" && argv[i + 1]) args.repo = argv[++i];
    else if (a === "--domain" && argv[i + 1]) args.domain = argv[++i];
    else if (a === "--type" && argv[i + 1]) args.type = argv[++i];
    else if (a === "--role" && argv[i + 1]) args.role = argv[++i];
    else if (a === "--limit" && argv[i + 1]) args.limit = Number(argv[++i]);
    else if (a === "--include-tasks") args.includeActiveTasks = true;
    else if (a === "--no-deprecated") args.includeDeprecated = false;
    else if (a === "--json") args.json = true;
    else if (!a.startsWith("-")) args.queryParts.push(a);
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));
if (args.help) {
  console.log("Usage: wiki-search.mjs [query...] [--cwd <dir>] [--global-root <dir>] [--code-path <p>] [--entity <e>] [--repo <r>] [--domain <d>] [--type <t>] [--role <r>] [--limit <n>] [--include-tasks] [--no-deprecated] [--json]");
  process.exit(0);
}
const loaded = loadConfig({
  cwd: args.cwd,
  overrides: args.globalRoot ? { globalRoot: args.globalRoot } : undefined,
});
const env = resolveLibraries({ cwd: args.cwd, config: loaded.config, preloaded: loaded });
const libs = loadLibrariesIndexes(env);

const res = searchEntries(libs, {
  query: args.queryParts.join(" "),
  codePath: args.codePath,
  entity: args.entity,
  repo: args.repo,
  domain: args.domain,
  type: args.type,
  role: args.role,
  includeDeprecated: args.includeDeprecated ?? true,
  includeActiveTasks: Boolean(args.includeActiveTasks),
  currentRepo: env.currentRepo,
  synonyms: env.config.synonyms,
  limit: args.limit || env.config.maxResults,
});

if (args.json) {
  console.log(JSON.stringify(res, null, 2));
} else if (res.results.length === 0) {
  console.log("No matching wiki entries found.");
} else {
  for (const r of res.results) {
    console.log(`[${r.score}] (${r.lib}:${r.path}) ${r.title}`);
    if (r.summary) console.log(`  summary: ${r.summary}`);
    if (r.localPath) console.log(`  local_path: ${r.localPath}`);
    for (const s of r.snippets || []) {
      console.log(`  > ${s.heading ? `[${s.heading}] ` : ""}${s.text}`);
    }
  }
}
