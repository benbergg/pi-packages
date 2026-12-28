import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { createWikiRuntime } from "../../src/runtime.mjs";

const ScopeParam = Type.Optional(
  Type.String({ description: "Logical scope: 'global', 'repo:<name>', or 'domain:<name>'" })
);

export default function (pi: ExtensionAPI) {
  const { handlers } = createWikiRuntime(pi);

  pi.on("session_start", async (event, ctx) => {
    handlers.onSessionStart(event, ctx);
  });

  pi.on("session_shutdown", async (event, ctx) => {
    handlers.onSessionShutdown(event, ctx);
  });

  pi.on("before_agent_start", async (event, ctx) => {
    handlers.onBeforeAgentStart(event, ctx);
  });

  pi.on("tool_call", async (event, ctx) => {
    return handlers.onToolCall(event, ctx);
  });

  pi.on("agent_settled", async (event, ctx) => {
    handlers.onAgentSettled(event, ctx);
  });

  pi.registerTool({
    name: "wiki_search",
    label: "Wiki Search",
    description:
      "Search pi-wiki knowledge base by keyword (BM25), code file path (<repo>:<path> or relative), submodule name, entity (table/ONS/API/ticket), or dependency repo capabilities.",
    promptSnippet: "Search pi-wiki by keyword, codePath, module, entity, or dependency repo capabilities",
    promptGuidelines: [
      "Use wiki_search (native pi tool, not MCP) before modifying code or designing solutions to recall existing designs, constraints, and dependency repo cards.",
    ],
    parameters: Type.Object({
      query: Type.Optional(Type.String({ description: "Keyword or natural-language query" })),
      codePath: Type.Optional(
        Type.Union([Type.String(), Type.Array(Type.String())], {
          description: "Code file path(s) to recall linked designs/decisions/incidents",
        })
      ),
      entity: Type.Optional(Type.String({ description: "Table name, MQ/ONS tag, Dubbo/API name, or ticket ID" })),
      repo: Type.Optional(Type.String({ description: "Filter by associated repository name" })),
      module: Type.Optional(Type.String({ description: "Filter/rank by logical submodule name (e.g. basic-engine-traderate)" })),
      domain: Type.Optional(Type.String({ description: "Filter by business domain name" })),
      scope: ScopeParam,
      type: Type.Optional(Type.String({ description: "overview|design|decision|howto|reference|incident|note" })),
      role: Type.Optional(Type.String({ description: "For overview entries: primary|dependency|reference" })),
      tags: Type.Optional(Type.Array(Type.String())),
      lib: Type.Optional(Type.String({ description: "global|local|all" })),
      includeDeprecated: Type.Optional(Type.Boolean()),
      includeActiveTasks: Type.Optional(Type.Boolean({ description: "Also search workspace/active tasks (cards and doc bodies)" })),
      includeRaw: Type.Optional(Type.Boolean({ description: "Also search raw/ captured sources (unprocessed & ingested)" })),
      limit: Type.Optional(Type.Number()),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      return handlers.tools.wiki_search(params, ctx);
    },
  });

  pi.registerTool({
    name: "wiki_get",
    label: "Wiki Get",
    description:
      "Read a pi-wiki entry, active/archived workspace task doc (workspace/active/..., workspace/archive/..., or bare taskId), or raw/ source (full or specific ## section) with frontmatter, mtimeMs, outlinks, and backlinks.",
    promptSnippet: "Read a pi-wiki entry, task doc, or raw/ source (full or ## section) with links and mtimeMs",
    parameters: Type.Object({
      path: Type.Optional(Type.String({ description: "Library-relative markdown path" })),
      title: Type.Optional(Type.String({ description: "Entry title or alias" })),
      scope: ScopeParam,
      lib: Type.Optional(Type.String({ description: "global|local|all" })),
      section: Type.Optional(
        Type.String({ description: "Optional ## or ### heading name (supports 'H2 > H3' parent-qualified path and full/half-width normalization)" })
      ),
      follow: Type.Optional(Type.Boolean({ description: "Include related entry summaries (wikilinks + depends_on + cross-repo refs)" })),
      followDepth: Type.Optional(Type.Number({ description: "Graph traversal depth when follow=true (1 or 2, default 1)" })),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      return handlers.tools.wiki_get(params, ctx);
    },
  });

  pi.registerTool({
    name: "wiki_list",
    label: "Wiki List",
    description: "List pi-wiki entries from index (zero disk reads). Supports filtering by scope, repo, domain, role, type, tag, status, or since.",
    promptSnippet: "List pi-wiki entries or dependency repo cards from index",
    parameters: Type.Object({
      scope: ScopeParam,
      repo: Type.Optional(Type.String()),
      module: Type.Optional(Type.String({ description: "Filter by logical submodule name" })),
      domain: Type.Optional(Type.String()),
      role: Type.Optional(Type.String({ description: "primary|dependency|reference" })),
      type: Type.Optional(Type.String()),
      tag: Type.Optional(Type.String()),
      status: Type.Optional(Type.String()),
      hasPath: Type.Optional(Type.Boolean()),
      since: Type.Optional(Type.String({ description: "YYYY-MM-DD" })),
      lib: Type.Optional(Type.String()),
      limit: Type.Optional(Type.Number()),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      return handlers.tools.wiki_list(params, ctx);
    },
  });

  pi.registerTool({
    name: "wiki_save",
    label: "Wiki Save",
    description:
      "Save a new conclusion entry (or lightweight dependency repo card) into pi-wiki with exact collision + similarity anti-fragmentation checks.",
    promptSnippet: "Save a new conclusion entry or lightweight repo overview card into pi-wiki",
    promptGuidelines: [
      "Call wiki_save directly as a native pi tool (never via MCP) to write permanent wiki entries or lightweight dependency repo cards.",
      "Never name permanent wiki entries after ticket/bug IDs (e.g. '禅道85041-...', 'bug85034-...', 'JIRA-xxx'), never dump concrete customer/tenant/order/person/same-day HH:MM timelines or CS/ZenTao reply scripts into permanent wiki, and never create a standalone diagnosis page for 'working as designed' findings—merge durable mechanism/caveats into repos/<repo>/_overview.md or a topic reference/design page via wiki_update, save reusable real bug root causes under a sanitized symptom/mechanism title (type='incident', ticket ID in frontmatter 'tickets'), and put single-ticket case details in workspace/active/ via wiki_task_write(docType='report') or ZenTao.",
      "Never call wiki_save directly for point-in-time evaluation/test/audit reports, dated snapshots, or outputs of an active task—write them via wiki_task_write (docType: 'report'|'research'|'verify') under workspace/active/ first, and only promote distilled evergreen conclusions during /wiki finish after user confirmation (unless the user explicitly asks to save directly).",
      "After high-value ad-hoc codebase investigations (non-task Q&A), proactively offer to file back the synthesized conclusion into pi-wiki so knowledge compounds.",
    ],
    parameters: Type.Object({
      title: Type.String(),
      type: Type.String({ description: "overview|design|decision|howto|reference|incident|note" }),
      scope: ScopeParam,
      repos: Type.Optional(Type.Array(Type.String(), { description: "Only needed for cross-repo entries; omitted for single-repo entries" })),
      modules: Type.Optional(Type.Array(Type.String(), { description: "Logical submodule names (e.g. basic-engine-traderate, smartscene-voc-rate)" })),
      role: Type.Optional(Type.String({ description: "For overview: primary|dependency|reference" })),
      summary: Type.Optional(Type.String({ description: "1-2 sentence concise summary (<=120 chars)" })),
      tags: Type.Optional(Type.Array(Type.String(), { description: "Lowercase hyphenated tags (do not repeat type/role/repo name)" })),
      body: Type.String(),
      aliases: Type.Optional(Type.Array(Type.String())),
      capabilities: Type.Optional(Type.Array(Type.String(), { description: "For overview: business/platform capabilities (no framework names)" })),
      stack: Type.Optional(Type.Array(Type.String(), { description: "For overview: tech stack tags (e.g. java8, dubbo, mysql)" })),
      paths: Type.Optional(Type.Array(Type.String(), { description: "Associated code paths or <repo>:<glob>" })),
      entities: Type.Optional(Type.Array(Type.String(), { description: "High-signal contracts only: DB tables, MQ/ONS tags, core Dubbo/OpenAPI services" })),
      tickets: Type.Optional(Type.Array(Type.String())),
      localPath: Type.Optional(Type.String({ description: "For overview: local repo absolute path" })),
      sourceCommit: Type.Optional(Type.String({ description: "For overview: verified Git HEAD commit SHA from wiki_scan" })),
      groundedFiles: Type.Optional(
        Type.Array(
          Type.Union([
            Type.String(),
            Type.Object({
              path: Type.String({ description: "Repo-relative hub/evidence file path" }),
              sections: Type.Optional(Type.Array(Type.String({ description: "Affected ## module/section names" }))),
            }),
          ]),
          { description: "For overview: key hub/evidence files whose SHA-256 hashes are tracked for drift detection" }
        )
      ),
      dependsOn: Type.Optional(Type.Array(Type.String(), { description: "For overview: upstream repos or repo/module (e.g. bytenew-basic-engine/basic-engine-traderate)" })),
      evergreen: Type.Optional(Type.Boolean()),
      status: Type.Optional(Type.String({ description: "draft|active|deprecated" })),
      supersedes: Type.Optional(Type.String()),
      sources: Type.Optional(Type.Array(Type.String())),
      links: Type.Optional(Type.Array(Type.String())),
      lib: Type.Optional(Type.String({ description: "global|local" })),
      force: Type.Optional(Type.Boolean()),
      ignoreSimilar: Type.Optional(Type.Boolean()),
      reason: Type.Optional(Type.String()),
      logAction: Type.Optional(
        Type.String({ description: "Optional _log.md operation tag: create|onboard|query-fileback|ingest" })
      ),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      return handlers.tools.wiki_save(params, ctx);
    },
  });

  pi.registerTool({
    name: "wiki_update",
    label: "Wiki Update",
    description:
      "Update an existing pi-wiki entry by ## section or full body, with optional expectedMtimeMs optimistic lock and automatic wikilink rewrite on rename/scope promotion.",
    promptSnippet: "Update an existing pi-wiki entry by ## section or frontmatter with optimistic lock",
    parameters: Type.Object({
      path: Type.Optional(Type.String()),
      title: Type.Optional(Type.String()),
      scope: ScopeParam,
      lib: Type.Optional(Type.String()),
      frontmatter: Type.Optional(
        Type.Object(
          {
            title: Type.Optional(Type.String()),
            type: Type.Optional(Type.String()),
            scope: ScopeParam,
            repos: Type.Optional(Type.Array(Type.String())),
            modules: Type.Optional(Type.Array(Type.String())),
            role: Type.Optional(Type.String()),
            summary: Type.Optional(Type.String()),
            tags: Type.Optional(Type.Array(Type.String())),
            aliases: Type.Optional(Type.Array(Type.String())),
            capabilities: Type.Optional(Type.Array(Type.String())),
            stack: Type.Optional(Type.Array(Type.String())),
            paths: Type.Optional(Type.Array(Type.String())),
            entities: Type.Optional(Type.Array(Type.String())),
            tickets: Type.Optional(Type.Array(Type.String())),
            local_path: Type.Optional(Type.String()),
            localPath: Type.Optional(Type.String()),
            source_commit: Type.Optional(Type.String()),
            sourceCommit: Type.Optional(Type.String()),
            depends_on: Type.Optional(Type.Array(Type.String())),
            dependsOn: Type.Optional(Type.Array(Type.String())),
            evergreen: Type.Optional(Type.Boolean()),
            status: Type.Optional(Type.String()),
            supersedes: Type.Optional(Type.String()),
            superseded_by: Type.Optional(Type.String()),
            supersededBy: Type.Optional(Type.String()),
            sources: Type.Optional(Type.Array(Type.String())),
            links: Type.Optional(Type.Array(Type.String())),
          },
          {
            additionalProperties: true,
            description: "Frontmatter fields to update (list fields must be string arrays)",
          }
        )
      ),
      body: Type.Optional(Type.String()),
      section: Type.Optional(Type.String({ description: "Target ## or ### heading for localized section update" })),
      sectionMode: Type.Optional(Type.String({ description: "replace|append|prepend" })),
      createSectionIfMissing: Type.Optional(
        Type.Boolean({ description: "Create a new ## section if target section is not found (default: false)" })
      ),
      append: Type.Optional(Type.Boolean()),
      expectedMtimeMs: Type.Optional(Type.Number()),
      groundedFiles: Type.Optional(
        Type.Array(
          Type.Union([
            Type.String(),
            Type.Object({
              path: Type.String({ description: "Repo-relative hub/evidence file path" }),
              sections: Type.Optional(Type.Array(Type.String({ description: "Affected ## module/section names" }))),
            }),
          ]),
          { description: "For overview: key hub/evidence files to record/refresh in grounding sidecar" }
        )
      ),
      reason: Type.Optional(Type.String()),
      logAction: Type.Optional(
        Type.String({ description: "Optional _log.md operation tag: update|onboard|query-fileback|ingest" })
      ),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      return handlers.tools.wiki_update(params, ctx);
    },
  });

  pi.registerTool({
    name: "wiki_lint",
    label: "Wiki Lint",
    description:
      "Run governance, staleness, and overview quality rules L001-L028 across pi-wiki (including zombie tasks, grounding/code/module drift, stale deprecated/drafts, stray .md, duplicates, deprecated references, and overview structural hygiene). With fix: true, safely backs up and auto-fixes with full wikilink rewrite.",
    promptSnippet: "Check or safely auto-fix pi-wiki rules L001-L028 (including staleness, grounding drift, and overview quality)",
    parameters: Type.Object({
      lib: Type.Optional(Type.String()),
      scope: ScopeParam,
      type: Type.Optional(Type.String()),
      fix: Type.Optional(Type.Boolean()),
      fixFilenames: Type.Optional(
        Type.String({ description: "How --fix handles L007 filename mismatch: none (default, protects Obsidian renames) | sync-title | rename-file" })
      ),
      limit: Type.Optional(Type.Number({ description: "Max issues to return (default: 100; summary always shows exact totals)" })),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      return handlers.tools.wiki_lint(params, ctx);
    },
  });

  pi.registerTool({
    name: "wiki_status",
    label: "Wiki Status",
    description: "Show pi-wiki roots, current repository write route, entry statistics, active tasks, and bound session task.",
    promptSnippet: "Show pi-wiki roots, write route, entry counts, and active tasks",
    parameters: Type.Object({
      repo: Type.Optional(Type.String()),
      domain: Type.Optional(Type.String()),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      return handlers.tools.wiki_status(params, ctx);
    },
  });

  pi.registerTool({
    name: "wiki_task_write",
    label: "Wiki Task Write",
    description:
      "Auto-create (or reuse bound) task workspace under pi-wiki/workspace/active/ and write/update a design, plan, research, verify, or report doc with automatic cross-linking.",
    promptSnippet: "Auto-create/reuse pi-wiki/workspace/active/ task and write design/plan docs",
    promptGuidelines: [
      "Use wiki_task_write (never write stray .md files in code repos, and never bypass workspace/active/ via wiki_save) when drafting task design docs, implementation plans, investigations, evaluation/test/audit reports, or verification reports. When pi-plan is active or the user asks for a formal technical design / implementation plan, prefer /plan + plan_document so design-first and plan quality gates apply.",
    ],
    parameters: Type.Object({
      taskId: Type.Optional(Type.String({ description: "Existing active taskId; omitted to reuse bound task or create new" })),
      bindSession: Type.Optional(Type.Boolean({ description: "Bind after writing (default true). With false, specify taskId or taskName + forceNew:true; never use the session target." })),
      taskName: Type.Optional(Type.String({ description: "Short task title (<=20 chars) when creating a new task" })),
      title: Type.Optional(Type.String({ description: "Optional custom document title (overrides default '<taskName>-<docType>')" })),
      docType: Type.String({ description: "design|plan|research|verify|report" }),
      content: Type.String({ description: "Markdown body (or section content when section is specified)" }),
      section: Type.Optional(Type.String()),
      sectionMode: Type.Optional(Type.String({ description: "replace|append|prepend" })),
      overwrite: Type.Optional(Type.Boolean({ description: "Overwrite full existing doc when section is omitted (default: false -> appends safely)" })),
      forceNew: Type.Optional(Type.Boolean({ description: "Force creating a new task even if an active task with the same name exists" })),
      domain: Type.Optional(Type.String()),
      repos: Type.Optional(Type.Array(Type.String())),
      modules: Type.Optional(Type.Array(Type.String())),
      entities: Type.Optional(Type.Array(Type.String())),
      tickets: Type.Optional(Type.Array(Type.String())),
      kind: Type.Optional(Type.String({ description: "task|bug|spike" })),
      status: Type.Optional(Type.String({ description: "designing|planned|in_progress|verifying" })),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      return handlers.tools.wiki_task_write(params, ctx);
    },
  });

  pi.registerTool({
    name: "wiki_task_list",
    label: "Wiki Task List",
    description: "List active or archived tasks in pi-wiki/workspace/.",
    promptSnippet: "List active or archived tasks in pi-wiki/workspace/",
    parameters: Type.Object({
      status: Type.Optional(Type.String({ description: "active|archived|all" })),
      repo: Type.Optional(Type.String()),
      domain: Type.Optional(Type.String()),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      return handlers.tools.wiki_task_list(params, ctx);
    },
  });

  pi.registerTool({
    name: "wiki_task_close_preview",
    label: "Wiki Task Close Preview",
    description:
      "Scan an active task, immutable raw/ source, or readonly legacy sourcePath (/wiki ingest) and propose Karpathy-style multi-page cascading convergence (merge/create/supersede/skip + impactMap across repo overviews, domains, shared entities, dependent repos, and backlinks).",
    promptSnippet: "Preview Karpathy-style cascading convergence + multi-page impactMap for active task or /wiki ingest source",
    promptGuidelines: [
      "For standalone completion, call wiki_task_close_preview when a bound task is done/verified/merged. Show targets and actions, then use ask_user_question (kind=permission, allowOther=false, include defer) if available. Only explicit approval of that scope permits wiki_task_close_apply. If a workflow owns acceptance, use only its dedicated approval.",
    ],
    parameters: Type.Object({
      taskId: Type.Optional(Type.String({ description: "Active taskId or path under workspace/active/<taskId> (defaults to bound session task)" })),
      sourcePath: Type.Optional(Type.String({ description: "Readonly path under raw/ or external legacy dir for /wiki ingest; do not use for workspace/active/ tasks" })),
      include: Type.Optional(Type.Array(Type.String({ description: "Optional substring filters to include matching relative paths" }))),
      exclude: Type.Optional(Type.Array(Type.String({ description: "Optional substring filters to exclude matching relative paths" }))),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      return handlers.tools.wiki_task_close_preview(params, ctx);
    },
  });

  pi.registerTool({
    name: "wiki_task_close_apply",
    label: "Wiki Task Close Apply",
    description:
      "Transactionally apply confirmed convergence actions (merge/create/supersede/skip) and seal task to workspace/archive/YYYY-MM/, ingest immutable raw/ source (tracking raw-state SHA-256), or absorb readonly legacy source. Rolls back on failure.",
    promptSnippet: "Apply confirmed convergence actions and archive task (or ingest raw/ / absorb legacy source)",
    parameters: Type.Object({
      taskId: Type.Optional(Type.String({ description: "Active taskId or path under workspace/active/<taskId> (defaults to bound session task)" })),
      sourcePath: Type.Optional(Type.String({ description: "Readonly path under raw/ or external legacy dir for /wiki ingest; not for workspace/active/ tasks" })),
      readonlySource: Type.Optional(Type.Boolean({ description: "Only for external /wiki ingest sources (auto-enforced true for raw/; refused for workspace/active/)" })),
      cancel: Type.Optional(Type.Boolean({ description: "Cancel task and move to archive; optional actions can still record rejected-design ADR/lessons atomically" })),
      cancelReason: Type.Optional(Type.String({ description: "Optional reason recorded on task card & _log.md when cancel=true" })),
      actions: Type.Optional(
        Type.Array(
          Type.Object({
            action: Type.String({ description: "merge|create|supersede|skip" }),
            sourceDoc: Type.Optional(Type.String()),
            sourceDocs: Type.Optional(Type.Array(Type.String(), { minItems: 1, uniqueItems: true, description: "合并来源，首项为 sourceDoc" })),
            targetPath: Type.Optional(Type.String()),
            targetTitle: Type.Optional(Type.String()),
            section: Type.Optional(Type.String()),
            sectionMode: Type.Optional(Type.String()),
            expectedMtimeMs: Type.Optional(Type.Number({ description: "Optional optimistic lock mtimeMs from preview for merge actions" })),
            title: Type.Optional(Type.String()),
            type: Type.Optional(Type.String()),
            scope: ScopeParam,
            repos: Type.Optional(Type.Array(Type.String())),
            modules: Type.Optional(Type.Array(Type.String())),
            summary: Type.Optional(Type.String()),
            tags: Type.Optional(Type.Array(Type.String())),
            paths: Type.Optional(Type.Array(Type.String())),
            entities: Type.Optional(Type.Array(Type.String())),
            tickets: Type.Optional(Type.Array(Type.String())),
            body: Type.Optional(Type.String()),
            supersededBy: Type.Optional(Type.String()),
            force: Type.Optional(Type.Boolean()),
          })
        )
      ),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      return handlers.tools.wiki_task_close_apply(params, ctx);
    },
  });

  pi.registerTool({
    name: "wiki_gc",
    label: "Wiki GC",
    description:
      "Scan pi-wiki for stale/drifted docs, zombie active tasks, trash candidates, duplicate fragments, and Karpathy semantic graph insights (contradiction candidates, missing cross-references, missing cross-repo synthesis pages, knowledge gaps) in mode='scan', or safely move confirmed items to recoverable .wiki/trash/YYYY-MM/ or restore them in mode='apply'. Never hard-deletes files.",
    promptSnippet: "Scan stale/garbage wiki items or safely move confirmed items to recoverable .wiki/trash/",
    promptGuidelines: [
      "Always call wiki_gc with mode='scan' first and get user confirmation before calling mode='apply'. Never hard-delete wiki files.",
    ],
    parameters: Type.Object({
      mode: Type.Optional(Type.String({ description: "scan (default, readonly) | apply (execute confirmed actions)" })),
      lib: Type.Optional(Type.String({ description: "global|local|all" })),
      scope: ScopeParam,
      type: Type.Optional(Type.String()),
      limit: Type.Optional(Type.Number({ description: "Max items per category in scan mode (default: 50)" })),
      actions: Type.Optional(
        Type.Array(
          Type.Object({
            action: Type.String({ description: "trash_entry|trash_task|cancel_task|restore" }),
            path: Type.Optional(Type.String({ description: "Entry relative path for trash_entry" })),
            taskId: Type.Optional(Type.String({ description: "Active taskId for trash_task or cancel_task" })),
            trashPath: Type.Optional(Type.String({ description: "Relative path under .wiki/trash/ for restore" })),
            lib: Type.Optional(Type.String({ description: "global|local" })),
            reason: Type.Optional(Type.String()),
          })
        )
      ),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      return handlers.tools.wiki_gc(params, ctx);
    },
  });

  pi.registerTool({
    name: "wiki_scan",
    label: "Wiki Scan",
    description:
      "Fast, zero-dependency, read-only static repository scanner for /wiki onboard (auto-detects Python/Java-Maven/Node-TS/Go, computes Git incremental delta & clean no-op status, checks grounded hub-file SHA-256 drift, honors .piwikiignore/.openwikiignore, and extracts entrypoints, routes, MQ hubs, schedulers, workflow families, and suggested hub files without executing code or tests).",
    promptSnippet: "Fast read-only static repo reconnaissance + Git incremental/no-op & grounding drift for /wiki onboard",
    promptGuidelines: [
      "Always call wiki_scan first during /wiki onboard instead of manually listing directories or grepping across noisy folders; never run pytest/mvn/builds during onboard.",
    ],
    parameters: Type.Object({
      path: Type.Optional(Type.String({ description: "Local repository or submodule path (defaults to cwd)" })),
      maxFiles: Type.Optional(Type.Number({ description: "Optional file scan cap (default 2000)" })),
      sinceCommit: Type.Optional(Type.String({ description: "Optional Git baseline SHA override (auto-loaded from existing _overview.md when omitted)" })),
      forceFull: Type.Optional(Type.Boolean({ description: "Force full review instead of incremental/no-op short-circuit" })),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      return handlers.tools.wiki_scan(params, ctx);
    },
  });

  pi.registerTool({
    name: "wiki_raw_save",
    label: "Wiki Raw Save",
    description:
      "Append-only capture of online articles, web pages, Yuque/Feishu docs, GitHub RFCs, or pasted snippets into immutable <globalRoot>/raw/ with source_url & SHA-256 deduplication (never overwrites existing raw files).",
    promptSnippet: "Capture online material or pasted text into immutable raw/ with URL/hash deduplication",
    promptGuidelines: [
      "Use wiki_raw_save when collecting online URLs, web articles, Yuque/Feishu/GitHub docs, or user-pasted materials into raw/ before (or instead of) compiling into permanent wiki via /wiki ingest.",
    ],
    parameters: Type.Object({
      title: Type.Optional(Type.String({ description: "Human-readable title of the captured source" })),
      content: Type.String({ description: "Markdown or plain text content captured from the online/pasted source" }),
      sourceUrl: Type.Optional(Type.String({ description: "Canonical source URL (used for deduplication and provenance)" })),
      origin: Type.Optional(Type.String({ description: "web|yuque|feishu|github|paste|file (default: web)" })),
      author: Type.Optional(Type.String()),
      tags: Type.Optional(Type.Array(Type.String())),
      subDir: Type.Optional(Type.String({ description: "Optional subdirectory under raw/ (default: YYYY-MM)" })),
      fileName: Type.Optional(Type.String({ description: "Optional filename override" })),
      updateIfChanged: Type.Optional(
        Type.Boolean({ description: "If sourceUrl already exists with different content, save a new versioned file (-v2.md) instead of skipping" })
      ),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      return handlers.tools.wiki_raw_save(params, ctx);
    },
  });

  pi.registerCommand("wiki", {
    description:
      "Unified pi-wiki command: /wiki <ask|save|finish|ingest|onboard|clean|status|search|show|open|tasks|cancel|raw|guard|trash|check|scan|init|stats|help>",
    getArgumentCompletions: (prefix) => handlers.getCommandCompletions(prefix),
    handler: async (args, ctx) => {
      await handlers.handleCommand(args, ctx);
    },
  });
}
