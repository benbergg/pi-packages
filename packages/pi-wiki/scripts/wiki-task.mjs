#!/usr/bin/env node
import { loadConfig } from "../src/config.mjs";
import { resolveLibraries } from "../src/library.mjs";
import { previewTaskClose } from "../src/close.mjs";
import { listTasks, writeTaskDoc } from "../src/task.mjs";

const USAGE = `Usage: wiki-task.mjs [list | write | preview] [options]
Options:
  --cwd <dir>           Working directory (default: cwd)
  --global-root <dir>   Override global wiki root
  --task <taskId>       Existing active taskId
  --name <taskName>     Short task name (<=20 chars)
  --doc-type <type>     design | plan | research | verify | report
  --domain <domain>     Associated business domain
  --repo <repo>         Associated repository (repeatable)
  --status <status>     Filter/set task status
  --source <path>       Readonly legacy sourcePath for preview
  --content <text>      Markdown content for write
  --json                Output JSON
  -h, --help            Show this help`;

function parseArgs(argv) {
  const args = {
    cmd: null,
    cwd: process.cwd(),
    json: false,
    help: false,
    repos: [],
    entities: [],
    tickets: [],
    positionals: [],
  };
  const valueFlags = new Set([
    "--cwd",
    "--global-root",
    "--task",
    "--name",
    "--doc-type",
    "--domain",
    "--repo",
    "--status",
    "--source",
    "--content",
  ]);

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-h" || a === "--help") {
      args.help = true;
    } else if (a === "--json") {
      args.json = true;
    } else if (valueFlags.has(a)) {
      if (i + 1 >= argv.length) {
        return { error: `Option '${a}' requires a value.` };
      }
      const val = argv[++i];
      if (a === "--cwd") args.cwd = val;
      else if (a === "--global-root") args.globalRoot = val;
      else if (a === "--task") args.taskId = val;
      else if (a === "--name") args.taskName = val;
      else if (a === "--doc-type") args.docType = val;
      else if (a === "--domain") args.domain = val;
      else if (a === "--repo") args.repos.push(val);
      else if (a === "--status") args.status = val;
      else if (a === "--source") args.sourcePath = val;
      else if (a === "--content") args.content = val;
    } else if (a.startsWith("-")) {
      return { error: `Unknown option '${a}'.` };
    } else {
      args.positionals.push(a);
    }
  }
  args.cmd = args.positionals[0] || "list";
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

const loaded = loadConfig({
  cwd: args.cwd,
  overrides: args.globalRoot ? { globalRoot: args.globalRoot } : undefined,
});
const env = resolveLibraries({ cwd: args.cwd, config: loaded.config, preloaded: loaded });

if (args.cmd === "list") {
  const tasks = listTasks(env.global.rootDir, {
    status: args.status || "active",
    repo: args.repos[0],
    domain: args.domain,
  });
  console.log(
    args.json
      ? JSON.stringify(tasks, null, 2)
      : tasks.map((t) => `[${t.status}] ${t.taskId} (${t.repos.join(",")})`).join("\n") || "No tasks."
  );
} else if (args.cmd === "write") {
  const res = writeTaskDoc(
    {
      taskId: args.taskId,
      taskName: args.taskName,
      docType: args.docType || "design",
      domain: args.domain,
      repos: args.repos,
      content: args.content || "",
    },
    { cwd: args.cwd, config: loaded.config, preloaded: loaded }
  );
  console.log(JSON.stringify(res, null, 2));
  if (!res.ok) process.exitCode = 1;
} else if (args.cmd === "preview") {
  const res = previewTaskClose(
    { taskId: args.taskId, sourcePath: args.sourcePath },
    { cwd: args.cwd, config: loaded.config, preloaded: loaded }
  );
  console.log(JSON.stringify(res, null, 2));
  if (!res.ok) process.exitCode = 1;
} else {
  console.error(`Unknown subcommand '${args.cmd}'. Use: list | write | preview\n${USAGE}`);
  process.exitCode = 1;
}
