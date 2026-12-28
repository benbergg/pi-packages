#!/usr/bin/env node
/**
 * Zero-dependency MCP Stdio Server for pi-wiki (Antigravity / MCP clients).
 * Reuses 100% of pi-wiki's core engine (`src/runtime.mjs`, `src/task.mjs`) with zero runtime dependencies.
 */
import path from "node:path";
import { loadConfig } from "../../src/config.mjs";
import { createWikiRuntime } from "../../src/runtime.mjs";
import { reopenTask } from "../../src/task.mjs";

const CWD_PROP = {
  type: "string",
  description: "Optional workspace/repository directory path (defaults to current working directory)",
};

const SCOPE_PROP = {
  type: "string",
  description: "Logical scope: 'global', 'repo:<name>', or 'domain:<name>'",
};

const GROUNDED_FILES_PROP = {
  type: "array",
  description: "For overview: key hub/evidence files whose SHA-256 hashes are tracked for drift detection",
  items: {
    oneOf: [
      { type: "string" },
      {
        type: "object",
        properties: {
          path: { type: "string" },
          sections: { type: "array", items: { type: "string" } },
        },
        required: ["path"],
      },
    ],
  },
};

export const MCP_TOOLS = [
  {
    name: "wiki_search",
    description:
      "Search pi-wiki knowledge base by keyword (BM25), code file path (<repo>:<path> or relative), submodule name, entity (table/ONS/API/ticket), or dependency repo capabilities. Optionally search active tasks or raw/ sources.",
    inputSchema: {
      type: "object",
      properties: {
        cwd: CWD_PROP,
        query: { type: "string", description: "Keyword or natural-language query" },
        codePath: {
          oneOf: [{ type: "string" }, { type: "array", items: { type: "string" } }],
          description: "Code file path(s) to recall linked designs/decisions/incidents",
        },
        entity: { type: "string", description: "Table name, MQ/ONS tag, Dubbo/API name, or ticket ID" },
        repo: { type: "string", description: "Filter by associated repository name" },
        module: { type: "string", description: "Filter/rank by logical submodule name" },
        domain: { type: "string", description: "Filter by business domain name" },
        scope: SCOPE_PROP,
        type: { type: "string", description: "overview|design|decision|howto|reference|incident|note" },
        role: { type: "string", description: "For overview entries: primary|dependency|reference" },
        tags: { type: "array", items: { type: "string" } },
        lib: { type: "string", description: "global|local|all" },
        includeDeprecated: { type: "boolean" },
        includeActiveTasks: { type: "boolean", description: "Also search workspace/active tasks (cards and doc bodies)" },
        includeRaw: { type: "boolean", description: "Also search raw/ captured sources (unprocessed & ingested)" },
        limit: { type: "number" },
      },
    },
  },
  {
    name: "wiki_get",
    description:
      "Read a pi-wiki entry, active/archived workspace task doc (workspace/active/..., workspace/archive/..., or bare taskId), or raw/ source (full or specific ##/### section) with frontmatter, mtimeMs, outlinks, and backlinks.",
    inputSchema: {
      type: "object",
      properties: {
        cwd: CWD_PROP,
        path: { type: "string", description: "Library-relative markdown path (including workspace/... or raw/...)" },
        title: { type: "string", description: "Entry title, alias, or bare taskId" },
        scope: SCOPE_PROP,
        lib: { type: "string", description: "global|local|all" },
        section: { type: "string", description: "Optional ## or ### heading (supports 'H2 > H3')" },
        follow: { type: "boolean", description: "Include related entry summaries (wikilinks + depends_on + cross-repo refs)" },
        followDepth: { type: "number", description: "Graph traversal depth when follow=true (1 or 2, default 1)" },
      },
    },
  },
  {
    name: "wiki_list",
    description:
      "List pi-wiki entries from index (zero disk reads). Supports filtering by scope, repo, module, domain, role, type, tag, status, or since.",
    inputSchema: {
      type: "object",
      properties: {
        cwd: CWD_PROP,
        scope: SCOPE_PROP,
        repo: { type: "string" },
        module: { type: "string" },
        domain: { type: "string" },
        role: { type: "string", description: "primary|dependency|reference" },
        type: { type: "string" },
        tag: { type: "string" },
        status: { type: "string" },
        hasPath: { type: "boolean" },
        since: { type: "string", description: "YYYY-MM-DD" },
        lib: { type: "string" },
        limit: { type: "number" },
      },
    },
  },
  {
    name: "wiki_save",
    description:
      "Save a new conclusion entry (or lightweight dependency repo card) into pi-wiki with exact collision, policy guard, and similarity anti-fragmentation checks.",
    inputSchema: {
      type: "object",
      properties: {
        cwd: CWD_PROP,
        title: { type: "string" },
        type: { type: "string", description: "overview|design|decision|howto|reference|incident|note" },
        scope: SCOPE_PROP,
        repos: { type: "array", items: { type: "string" } },
        modules: { type: "array", items: { type: "string" } },
        role: { type: "string", description: "For overview: primary|dependency|reference" },
        summary: { type: "string", description: "1-2 sentence concise summary (<=120 chars)" },
        tags: { type: "array", items: { type: "string" } },
        body: { type: "string" },
        aliases: { type: "array", items: { type: "string" } },
        capabilities: { type: "array", items: { type: "string" } },
        stack: { type: "array", items: { type: "string" } },
        paths: { type: "array", items: { type: "string" } },
        entities: { type: "array", items: { type: "string" } },
        tickets: { type: "array", items: { type: "string" } },
        localPath: { type: "string" },
        sourceCommit: { type: "string" },
        groundedFiles: GROUNDED_FILES_PROP,
        dependsOn: { type: "array", items: { type: "string" } },
        evergreen: { type: "boolean" },
        status: { type: "string", description: "draft|active|deprecated" },
        supersedes: { type: "string" },
        sources: { type: "array", items: { type: "string" } },
        links: { type: "array", items: { type: "string" } },
        lib: { type: "string", description: "global|local" },
        force: { type: "boolean" },
        ignoreSimilar: { type: "boolean" },
        reason: { type: "string" },
        logAction: { type: "string", description: "create|onboard|query-fileback|ingest" },
      },
      required: ["title", "type", "body"],
    },
  },
  {
    name: "wiki_update",
    description:
      "Update an existing pi-wiki entry by ##/### section or full body, with expectedMtimeMs optimistic lock, before-auto-index insertion on _overview.md, and automatic wikilink rewrite on rename/scope promotion.",
    inputSchema: {
      type: "object",
      properties: {
        cwd: CWD_PROP,
        path: { type: "string" },
        title: { type: "string" },
        scope: SCOPE_PROP,
        lib: { type: "string" },
        frontmatter: { type: "object", additionalProperties: true },
        body: { type: "string" },
        section: { type: "string" },
        sectionMode: { type: "string", description: "replace|append|prepend" },
        createSectionIfMissing: { type: "boolean" },
        append: { type: "boolean" },
        expectedMtimeMs: { type: "number" },
        groundedFiles: GROUNDED_FILES_PROP,
        reason: { type: "string" },
        logAction: { type: "string", description: "update|onboard|query-fileback|ingest" },
      },
    },
  },
  {
    name: "wiki_raw_save",
    description:
      "Append-only capture of online articles, web pages, Yuque/Feishu docs, GitHub RFCs, or pasted snippets into immutable <globalRoot>/raw/ with source_url & SHA-256 deduplication (never overwrites existing raw files).",
    inputSchema: {
      type: "object",
      properties: {
        cwd: CWD_PROP,
        title: { type: "string" },
        content: { type: "string" },
        sourceUrl: { type: "string" },
        origin: { type: "string", description: "web|yuque|feishu|github|paste|file" },
        author: { type: "string" },
        tags: { type: "array", items: { type: "string" } },
        subDir: { type: "string" },
        fileName: { type: "string" },
        updateIfChanged: { type: "boolean" },
      },
      required: ["content"],
    },
  },
  {
    name: "wiki_lint",
    description:
      "Run governance, staleness, and overview quality rules L001-L028 across pi-wiki. With fix: true, safely backs up and auto-fixes with full wikilink rewrite.",
    inputSchema: {
      type: "object",
      properties: {
        cwd: CWD_PROP,
        lib: { type: "string" },
        scope: SCOPE_PROP,
        type: { type: "string" },
        fix: { type: "boolean" },
        fixFilenames: { type: "string", description: "none|sync-title|rename-file" },
        limit: { type: "number" },
      },
    },
  },
  {
    name: "wiki_status",
    description: "Show pi-wiki roots, current repository write route, entry statistics, active tasks, and bound session task.",
    inputSchema: {
      type: "object",
      properties: {
        cwd: CWD_PROP,
        repo: { type: "string" },
        domain: { type: "string" },
      },
    },
  },
  {
    name: "wiki_task_write",
    description:
      "Auto-create (or reuse bound) task workspace under pi-wiki/workspace/active/ and write/update a design, plan, research, verify, or report doc with automatic cross-linking, multi-doc support, and duplicate-rewrite protection.",
    inputSchema: {
      type: "object",
      properties: {
        cwd: CWD_PROP,
        taskId: { type: "string" },
        taskName: { type: "string" },
        title: { type: "string" },
        docType: { type: "string", description: "design|plan|research|verify|report" },
        content: { type: "string" },
        section: { type: "string" },
        sectionMode: { type: "string", description: "replace|append|prepend" },
        overwrite: { type: "boolean" },
        forceNew: { type: "boolean" },
        domain: { type: "string" },
        repos: { type: "array", items: { type: "string" } },
        modules: { type: "array", items: { type: "string" } },
        entities: { type: "array", items: { type: "string" } },
        tickets: { type: "array", items: { type: "string" } },
        kind: { type: "string", description: "task|bug|spike" },
        status: { type: "string", description: "designing|planned|in_progress|verifying" },
      },
      required: ["docType", "content"],
    },
  },
  {
    name: "wiki_task_list",
    description: "List active or archived tasks in pi-wiki/workspace/.",
    inputSchema: {
      type: "object",
      properties: {
        cwd: CWD_PROP,
        status: { type: "string", description: "active|archived|all" },
        repo: { type: "string" },
        domain: { type: "string" },
      },
    },
  },
  {
    name: "wiki_task_reopen",
    description: "Reopen an archived or cancelled task from workspace/archive/YYYY-MM/ back into workspace/active/ and bind it to the current session.",
    inputSchema: {
      type: "object",
      properties: {
        cwd: CWD_PROP,
        taskId: { type: "string", description: "Archived or cancelled taskId to reopen" },
        status: { type: "string", description: "designing|planned|in_progress|verifying (default: in_progress)" },
      },
      required: ["taskId"],
    },
  },
  {
    name: "wiki_task_close_preview",
    description:
      "Scan an active task, immutable raw/ source (including txt/html/json/pdf), or readonly legacy sourcePath and propose Karpathy-style multi-page cascading convergence + impactMap.",
    inputSchema: {
      type: "object",
      properties: {
        cwd: CWD_PROP,
        taskId: { type: "string" },
        sourcePath: { type: "string" },
        include: { type: "array", items: { type: "string" } },
        exclude: { type: "array", items: { type: "string" } },
      },
    },
  },
  {
    name: "wiki_task_close_apply",
    description:
      "Transactionally apply confirmed convergence actions (merge/create/supersede/skip, with optional expectedMtimeMs lock & automatic evidence/ asset migration) and seal task to workspace/archive/YYYY-MM/ (supports cancel + cancelReason + rejected ADR actions), or ingest raw/ / absorb legacy source.",
    inputSchema: {
      type: "object",
      properties: {
        cwd: CWD_PROP,
        taskId: { type: "string" },
        sourcePath: { type: "string" },
        readonlySource: { type: "boolean" },
        cancel: { type: "boolean" },
        cancelReason: { type: "string" },
        actions: {
          type: "array",
          items: {
            type: "object",
            properties: {
              action: { type: "string", description: "merge|create|supersede|skip" },
              sourceDoc: { type: "string" },
              targetPath: { type: "string" },
              targetTitle: { type: "string" },
              section: { type: "string" },
              sectionMode: { type: "string" },
              expectedMtimeMs: { type: "number" },
              title: { type: "string" },
              type: { type: "string" },
              scope: SCOPE_PROP,
              repos: { type: "array", items: { type: "string" } },
              modules: { type: "array", items: { type: "string" } },
              summary: { type: "string" },
              tags: { type: "array", items: { type: "string" } },
              paths: { type: "array", items: { type: "string" } },
              entities: { type: "array", items: { type: "string" } },
              tickets: { type: "array", items: { type: "string" } },
              body: { type: "string" },
              supersededBy: { type: "string" },
              force: { type: "boolean" },
            },
            required: ["action"],
          },
        },
      },
    },
  },
  {
    name: "wiki_gc",
    description:
      "Scan pi-wiki for stale/drifted docs, zombie active tasks, trash candidates, duplicate fragments, and Karpathy semantic graph insights (mode='scan'), or safely move confirmed items to recoverable .wiki/trash/YYYY-MM/ or restore them (mode='apply').",
    inputSchema: {
      type: "object",
      properties: {
        cwd: CWD_PROP,
        mode: { type: "string", description: "scan|apply" },
        lib: { type: "string", description: "global|local|all" },
        scope: SCOPE_PROP,
        type: { type: "string" },
        limit: { type: "number" },
        actions: {
          type: "array",
          items: {
            type: "object",
            properties: {
              action: { type: "string", description: "trash_entry|trash_task|cancel_task|restore" },
              path: { type: "string" },
              taskId: { type: "string" },
              trashPath: { type: "string" },
              lib: { type: "string" },
              reason: { type: "string" },
            },
            required: ["action"],
          },
        },
      },
    },
  },
  {
    name: "wiki_scan",
    description:
      "Fast, zero-dependency, read-only static repository scanner for onboarding (Python/Java-Maven/Node-TS/Go, Git incremental delta & clean no-op status, grounded hub-file SHA-256 drift, routes, MQ hubs, data models, and suggested hub files).",
    inputSchema: {
      type: "object",
      properties: {
        cwd: CWD_PROP,
        path: { type: "string" },
        maxFiles: { type: "number" },
        sinceCommit: { type: "string" },
        forceFull: { type: "boolean" },
      },
    },
  },
];

export function createMcpDispatcher(configOverrides = undefined) {
  const mockPi = { appendEntry() {} };
  const runtimesByCwd = new Map();
  const MAX_MCP_RUNTIMES = 32;

  const getRuntimeForCwd = (cwd) => {
    const key = path.resolve(cwd || process.cwd());
    let rt = runtimesByCwd.get(key);
    if (!rt) {
      if (runtimesByCwd.size >= MAX_MCP_RUNTIMES) {
        const oldestKey = runtimesByCwd.keys().next().value;
        runtimesByCwd.delete(oldestKey);
      }
      rt = createWikiRuntime(mockPi, configOverrides);
      runtimesByCwd.set(key, rt);
    }
    return rt;
  };
  const defaultRuntime = getRuntimeForCwd(process.env.PI_WIKI_CWD || process.cwd());

  const handleRequest = (req) => {
    if (!req || typeof req !== "object") return null;
    const { id, method, params } = req;

    // Notifications (no id) require no JSON-RPC response
    if (id === undefined || id === null) {
      return null;
    }

    if (method === "initialize") {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: params?.protocolVersion || "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "pi-wiki", version: "0.1.0" },
        },
      };
    }

    if (method === "ping") {
      return { jsonrpc: "2.0", id, result: {} };
    }

    if (method === "tools/list") {
      return {
        jsonrpc: "2.0",
        id,
        result: { tools: MCP_TOOLS },
      };
    }

    if (method === "tools/call") {
      const toolName = params?.name;
      const rawArgs = params?.arguments && typeof params.arguments === "object" ? { ...params.arguments } : {};
      const cwd =
        typeof rawArgs.cwd === "string" && rawArgs.cwd.trim()
          ? path.resolve(rawArgs.cwd.trim())
          : process.env.PI_WIKI_CWD
            ? path.resolve(process.env.PI_WIKI_CWD)
            : process.cwd();
      delete rawArgs.cwd;
      const ctx = { cwd, ui: { notify() {}, setStatus() {} } };
      const runtime = getRuntimeForCwd(cwd);

      try {
        if (toolName === "wiki_task_reopen") {
          const preloaded = loadConfig({ cwd, overrides: configOverrides });
          const res = reopenTask(
            rawArgs.taskId,
            { status: rawArgs.status || "in_progress" },
            { cwd, config: preloaded.config, preloaded }
          );
          if (!res.ok) {
            return {
              jsonrpc: "2.0",
              id,
              result: {
                content: [{ type: "text", text: `Error: ${res.error}` }],
                isError: true,
              },
            };
          }
          runtime.bindTask(res.taskId, res.status, ctx);
          const msg = res.alreadyActive
            ? `Task '${res.taskId}' is already active (bound to current session).`
            : `Reopened task '${res.taskId}' from ${res.from} -> ${res.to} [${res.status}] (bound to current session).`;
          return {
            jsonrpc: "2.0",
            id,
            result: { content: [{ type: "text", text: msg }], isError: false },
          };
        }

        const handler = runtime.handlers.tools[toolName];
        if (!handler) {
          return {
            jsonrpc: "2.0",
            id,
            error: { code: -32601, message: `Unknown tool: '${toolName}'` },
          };
        }

        const out = handler(rawArgs, ctx);
        const text = out?.content?.[0]?.text ?? JSON.stringify(out?.details ?? {});
        const isError = out?.details?.ok === false;
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text }],
            ...(isError ? { isError: true } : {}),
          },
        };
      } catch (err) {
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: `Error: ${err instanceof Error ? err.message : String(err)}` }],
            isError: true,
          },
        };
      }
    }

    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: '${method}'` },
    };
  };

  return { handleRequest, runtime: defaultRuntime, getRuntimeForCwd };
}

function startStdioServer() {
  const { handleRequest } = createMcpDispatcher();
  let buffer = "";

  const writeResponse = (resp) => {
    if (!resp) return;
    process.stdout.write(`${JSON.stringify(resp)}\n`);
  };

  const processLine = (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      const req = JSON.parse(trimmed);
      writeResponse(handleRequest(req));
    } catch (err) {
      writeResponse({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: `Parse error: ${err instanceof Error ? err.message : String(err)}` },
      });
    }
  };

  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    buffer += chunk;
    // Handle both newline-delimited JSON-RPC (standard MCP stdio) and Content-Length framed messages
    while (buffer.length > 0) {
      if (/^Content-Length:\s*\d+/i.test(buffer)) {
        const sepIdx = buffer.indexOf("\r\n\r\n");
        if (sepIdx === -1) break;
        const header = buffer.slice(0, sepIdx);
        const m = /Content-Length:\s*(\d+)/i.exec(header);
        const len = m ? Number(m[1]) : 0;
        const bodyStart = sepIdx + 4;
        if (Buffer.byteLength(buffer.slice(bodyStart), "utf8") < len) break;
        const restBuf = Buffer.from(buffer.slice(bodyStart), "utf8");
        const jsonPart = restBuf.subarray(0, len).toString("utf8");
        buffer = restBuf.subarray(len).toString("utf8");
        processLine(jsonPart);
        continue;
      }

      const nlIdx = buffer.indexOf("\n");
      if (nlIdx === -1) break;
      const line = buffer.slice(0, nlIdx);
      buffer = buffer.slice(nlIdx + 1);
      processLine(line);
    }
  });

  process.stdin.on("end", () => {
    if (buffer.trim()) processLine(buffer);
    process.exit(0);
  });
}

// Run stdio server only when executed directly
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname)) {
  startStdioServer();
}
