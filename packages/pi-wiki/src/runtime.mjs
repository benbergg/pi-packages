import fs from "node:fs";
import path from "node:path";
import { findGitRepoRoot, loadConfig, normalizeRepoName } from "./config.mjs";
import { readRepoGrounding } from "./grounding.mjs";
import { loadLibrariesIndexes, loadOrRefreshIndex } from "./index-store.mjs";
import { initLocalWiki, resolveLibraries, validateLibParam } from "./library.mjs";
import { lintLibraries } from "./lint.mjs";
import { applyWikiGc, listTrashItems, scanWikiGc } from "./gc.mjs";
import { analyzeWikiGraph, formatWikiInsightsText } from "./insights.mjs";
import {
  AI_SUBCOMMANDS,
  buildWorkflowPrompt,
  formatWikiHelp,
  getWikiCommandCompletions,
  parseWikiCommand,
  resolveSmartScope,
} from "./commands.mjs";
import { refreshGlobalIndexMd } from "./moc.mjs";
import { buildSessionContext, computeHealthAlert, getEntry, getStatus, listEntries } from "./query.mjs";
import { initWikiSchema, resolveRawSourcePath, saveRawSource } from "./raw.mjs";
import { saveEntry, updateEntry } from "./save.mjs";
import { globToRegExp, searchEntries } from "./search.mjs";
import { findTaskDir, getTask, listTasks, reopenTask, sanitizeTaskName, writeTaskDoc } from "./task.mjs";
import { applyTaskClose, previewTaskClose } from "./close.mjs";
import { formatScanReport, scanRepository } from "./scan.mjs";
import {
  appendUsageEvent,
  formatUsageStatsText,
  readUsageEvents,
  summarizeUsageStats,
} from "./usage.mjs";

const DEV_TOOLS = new Set(["write", "edit", "bash", "multi_edit", "patch"]);
const RESEARCH_TOOLS = new Set([
  "read",
  "grep",
  "find",
  "glob",
  "wiki_search",
  "wiki_get",
  "wiki_list",
  "codegraph_explore",
]);
const PERMANENT_WIKI_WRITE_TOOLS = new Set(["wiki_save", "wiki_update", "wiki_task_close_apply"]);
const REPO_DOC_PATH_RE = /(?:^|\/)docs\/(?:plans|specs|superpowers)\/[^/]+\.md$/i;
const MARKDOWN_EXT_RE = /\.(?:md|markdown)$/i;
const INTRINSIC_MD_BASENAME_RE =
  /^(?:readme(?:\.[^/]+)?|changelog|changes|history|contributing|code_of_conduct|security|license|agents|claude|skill|pull_request_template|issue_template)\.(?:md|markdown)$/i;
const INTRINSIC_MD_DIR_RE =
  /(?:^|\/)(?:\.github|\.gitlab|\.vscode|prompts|skills|templates|locales|i18n|__fixtures__|fixtures|test|tests)\//i;

export function createSessionState() {
  return {
    activeTaskId: null,
    activeTaskStatus: null,
    inferredTaskId: null,
    inferredTaskStatus: null,
    totalToolCalls: 0,
    devToolCalls: 0,
    researchToolCalls: 0,
    taskDocWritten: false,
    permanentWikiWritten: false,
    remindCount: 0,
    lastRemindAt: 0,
    lastRemindKey: null,
    guardNotified: false,
    guardModeOverride: null,
    lastContextKey: null,
  };
}

function isGuardCandidatePath(cleanPath) {
  if (!cleanPath || cleanPath === "/dev/null") return false;
  if (MARKDOWN_EXT_RE.test(cleanPath)) return true;
  // Also inspect non-markdown writes targeting raw/ so immutable raw sources (.txt/.json/.csv/etc.) are protected
  return /(?:^|[\\/])raw[\\/]/i.test(cleanPath);
}

export function extractGuardTargetsFromToolCall(toolName, input, cwd) {
  const targets = [];
  const pushTarget = (effectiveTool, rawPath) => {
    const clean = String(rawPath || "").trim().replace(/^["']|["']$/g, "");
    if (!isGuardCandidatePath(clean)) return;
    if (!targets.some((t) => t.path === clean && t.tool === effectiveTool)) {
      targets.push({ tool: effectiveTool, path: clean });
    }
  };

  if (toolName === "write" || toolName === "edit") {
    pushTarget(toolName, input?.path || input?.file_path);
    return targets;
  }

  if (toolName === "multi_edit") {
    const classify = (p) => {
      if (!p) return "edit";
      const abs = path.resolve(cwd || process.cwd(), String(p));
      return fs.existsSync(abs) ? "edit" : "write";
    };
    const topPath = input?.path || input?.file_path;
    if (topPath) pushTarget(classify(topPath), topPath);
    if (Array.isArray(input?.edits)) {
      for (const e of input.edits) {
        const ep = e?.path || e?.file_path;
        if (ep) pushTarget(classify(ep), ep);
      }
    }
    return targets;
  }

  if (toolName === "patch") {
    const classify = (p, isAdd = false) => {
      if (isAdd) return "write";
      const abs = path.resolve(cwd || process.cwd(), String(p));
      return fs.existsSync(abs) ? "edit" : "write";
    };
    const topPath = input?.path || input?.file_path;
    if (topPath) pushTarget(classify(topPath), topPath);
    const patchBody = String(input?.patch || input?.diff || input?.content || "");
    if (patchBody) {
      let m;
      const unifiedRe = /^\+\+\+\s+(?:b\/)?([^\t\r\n]+)/gm;
      while ((m = unifiedRe.exec(patchBody)) !== null) {
        const p = m[1].trim();
        if (p !== "/dev/null") pushTarget(classify(p), p);
      }
      const addFileRe = /^\*\*\*\s+Add File:\s*(.+)$/gm;
      while ((m = addFileRe.exec(patchBody)) !== null) {
        pushTarget("write", m[1].trim());
      }
      const updFileRe = /^\*\*\*\s+Update File:\s*(.+)$/gm;
      while ((m = updFileRe.exec(patchBody)) !== null) {
        pushTarget(classify(m[1].trim()), m[1].trim());
      }
    }
    return targets;
  }

  if (toolName === "bash") {
    const cmd = String(input?.command || input?.cmd || "");
    if (!cmd || (!/\.(?:md|markdown)\b/i.test(cmd) && !/(?:^|[\s"'/])raw\//i.test(cmd))) return targets;
    let m;
    // Shell redirection writes: > foo.md, >> foo.md, > raw/doc.txt
    const redirRe = /(?:^|[\s;|&])(?:1|&)?>>?\s*["']?([^\s"'|;&<>]+)["']?/gi;
    while ((m = redirRe.exec(cmd)) !== null) {
      pushTarget("write", m[1]);
    }
    // tee [-a] foo.md
    const teeRe = /\btee\b(?:\s+-[a-zA-Z]+)*\s+["']?([^\s"'|;&<>]+)["']?/gi;
    while ((m = teeRe.exec(cmd)) !== null) {
      pushTarget("write", m[1]);
    }
    return targets;
  }

  return targets;
}

export function evaluateMarkdownWriteGuard(toolName, targetPath, ctx, env, options = {}) {
  if (!targetPath) return null;
  const cwd = ctx?.cwd || process.cwd();
  const absTarget = path.resolve(cwd, targetPath);
  const globalRoot = path.resolve(env.global.rootDir);

  // Layer 1 (Karpathy immutable raw sources): always block modifying existing files under <globalRoot>/raw/
  const rawInfo = resolveRawSourcePath(globalRoot, absTarget, cwd);
  if (rawInfo.inside && (toolName === "edit" || fs.existsSync(absTarget))) {
    return {
      mode: "block",
      relPath: rawInfo.relPath,
      immutableRaw: true,
      reason:
        `pi-wiki 拦截：raw/ 是不可变原始资料层，禁止修改既有原件（${rawInfo.relPath}）。` +
        `请改用 /wiki ingest（wiki_task_close_preview + wiki_task_close_apply）只读吸收并编译到正式 Wiki；追加新原件请调用 wiki_raw_save。`,
    };
  }

  if (!MARKDOWN_EXT_RE.test(targetPath)) return null;
  const sessionOverride = options?.sessionGuardMode || null;
  const mode =
    sessionOverride || (env.config.guardRepoDocsWrite === false ? "off" : env.config.mdGuardMode || "block");
  if (mode === "off") return null;

  if (absTarget === globalRoot || absTarget.startsWith(globalRoot + path.sep)) return null;
  if (env.local?.wikiDir) {
    const localRoot = path.resolve(env.local.wikiDir);
    if (absTarget === localRoot || absTarget.startsWith(localRoot + path.sep)) return null;
  }
  if (env.currentRepo && (env.config.mdGuardAllowRepos || []).includes(env.currentRepo)) {
    return null;
  }

  const repoRoot = env.repoRoot ? path.resolve(env.repoRoot) : null;
  let relToRepo = targetPath.replace(/\\/g, "/");
  if (repoRoot) {
    const rel = path.relative(repoRoot, absTarget).replace(/\\/g, "/");
    // Outside git repo (e.g. /tmp or another authorized directory) -> do not intercept
    if (rel.startsWith("..") || path.isAbsolute(rel)) return null;
    relToRepo = rel;
  }

  // Allow repo-relative glob patterns configured in mdGuardAllowPaths (e.g. "docs/guide/**")
  const allowPaths = env.config.mdGuardAllowPaths || [];
  if (allowPaths.length > 0 && allowPaths.some((pat) => pat && globToRegExp(pat).test(relToRepo))) {
    return null;
  }

  const isLegacyPlanPath = REPO_DOC_PATH_RE.test(relToRepo);
  if (toolName === "edit") {
    // Allow editing existing repo markdown docs; only soft-warn on docs/plans|specs|superpowers
    if (!isLegacyPlanPath) return null;
    return {
      mode: "warn",
      relPath: relToRepo,
      reason: `提示：任务设计/实施计划建议调用 wiki_task_write 统一沉淀至 pi-wiki/workspace/active/，避免散落进业务仓（${relToRepo}）。`,
    };
  }

  if (toolName !== "write") return null;

  if (!isLegacyPlanPath) {
    const base = path.posix.basename(relToRepo);
    if (INTRINSIC_MD_BASENAME_RE.test(base)) return null;
    if (INTRINSIC_MD_DIR_RE.test(relToRepo)) return null;
    // Allow overwriting an already-existing repo doc (e.g. docs/design.md)
    if (fs.existsSync(absTarget)) return null;
  }

  return {
    mode,
    relPath: relToRepo,
    reason:
      `pi-wiki 拦截：禁止在业务代码仓新建临时/技术 Markdown 文档（${relToRepo}）。` +
      `请改调原生 pi-wiki 工具：` +
      `1) 进行中的任务设计/实施计划/调研/验证 → 调用 wiki_task_write（自动建档并托管到 pi-wiki/workspace/active/）；` +
      `2) 长期有效的架构设计/决策 ADR/契约/指南/复盘 → 调用 wiki_save 或 wiki_update 写入正式 Wiki。`,
  };
}

export function restoreActiveTaskFromSession(sessionManager) {
  if (!sessionManager) return null;
  let entries = [];
  try {
    if (typeof sessionManager.getBranch === "function") {
      entries = sessionManager.getBranch() || [];
    } else if (typeof sessionManager.getEntries === "function") {
      entries = sessionManager.getEntries() || [];
    }
  } catch {
    return null;
  }
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    if (e && e.type === "custom" && e.customType === "pi-wiki-task") {
      return e.data?.taskId || null;
    }
  }
  return null;
}

function loadEnv(cwd, overrides) {
  const preloaded = loadConfig({ cwd, overrides });
  const env = resolveLibraries({ cwd, config: preloaded.config, preloaded });
  const relToRoot =
    cwd && env.repoRoot
      ? path.relative(path.resolve(env.repoRoot), path.resolve(cwd)).replace(/\\/g, "/")
      : "";
  const currentModule =
    relToRoot && !relToRoot.startsWith("..") ? relToRoot.split("/")[0] || null : null;
  return { env, preloaded, currentModule };
}

function okResult(text, details) {
  return {
    content: [{ type: "text", text }],
    details,
  };
}

function errResult(error, details = {}) {
  return {
    content: [{ type: "text", text: `Error: ${error}` }],
    details: { ok: false, error, ...details },
  };
}

function formatSearchText(res) {
  if (!res.results.length) return "未检索到匹配的 pi-wiki 条目。";
  return res.results
    .map((r) => {
      const head = `[${r.score}] (${r.lib}:${r.path}) ${r.title}`;
      const lines = [head];
      if (r.summary) lines.push(`  摘要: ${r.summary}`);
      if (r.localPath) lines.push(`  本地路径: ${r.localPath}`);
      if (r.supersededBy) lines.push(`  替代条目: ${r.supersededBy}`);
      if (r.matchedPaths?.length) lines.push(`  命中代码路径: ${r.matchedPaths.join(", ")}`);
      for (const s of r.snippets || []) {
        lines.push(`  > ${s.heading ? `[${s.heading}] ` : ""}${s.text}`);
      }
      return lines.join("\n");
    })
    .join("\n\n");
}

function formatEntryText(res) {
  if (!res.found) {
    const lines = [res.error || "Entry not found."];
    if (res.candidates?.length) {
      lines.push("候选条目:");
      for (const c of res.candidates) {
        lines.push(`- (${c.lib}:${c.path}) ${c.title}${c.summary ? ` — ${c.summary}` : ""}`);
      }
    }
    return lines.join("\n");
  }
  const lines = [
    `Path: ${res.lib}:${res.path}`,
    `Title: ${res.frontmatter.title || ""}`,
    `Scope: ${res.frontmatter.scope || ""} | Type: ${res.frontmatter.type || ""} | Status: ${res.frontmatter.status || ""} | mtimeMs: ${res.mtimeMs}`,
  ];
  if (res.frontmatter.local_path) {
    lines.push(`LocalPath: ${res.frontmatter.local_path}${res.frontmatter.source_commit ? ` | SourceCommit: ${res.frontmatter.source_commit}` : ""}`);
  } else if (res.frontmatter.source_commit) {
    lines.push(`SourceCommit: ${res.frontmatter.source_commit}`);
  }
  const metaParts = [];
  if (Array.isArray(res.frontmatter.modules) && res.frontmatter.modules.length) {
    metaParts.push(`Modules: ${res.frontmatter.modules.join(", ")}`);
  }
  if (Array.isArray(res.frontmatter.stack) && res.frontmatter.stack.length) {
    metaParts.push(`Stack: ${res.frontmatter.stack.join(", ")}`);
  }
  if (Array.isArray(res.frontmatter.depends_on) && res.frontmatter.depends_on.length) {
    metaParts.push(`DependsOn: ${res.frontmatter.depends_on.join(", ")}`);
  }
  if (metaParts.length) {
    lines.push(metaParts.join(" | "));
  }
  if (res.supersededByTarget) {
    lines.push(`Superseded by: ${res.supersededByTarget.path} (${res.supersededByTarget.title})`);
  }
  if (res.section && res.sectionFound === false) {
    lines.push("", `Warning: Section '${res.section}' not found in '${res.path}'.`);
    const avail = res.availableSections?.length ? res.availableSections : res.headings || [];
    if (avail.length > 0) {
      lines.push(`Available sections (${avail.length}): ${avail.slice(0, 20).join(" | ")}${avail.length > 20 ? ` (+${avail.length - 20} more)` : ""}`);
    }
  } else {
    if (res.section && res.sectionDuplicates?.length > 1) {
      lines.push(
        `Note: Section '${res.section}' matched ${res.sectionDuplicates.length} headings; showing '${res.matchedSectionHeading}'. Use 'H2 > H3' to target another: ${res.sectionDuplicates.join(" | ")}`
      );
    }
    const secLabel = res.matchedSectionHeading || res.section;
    lines.push("", res.section ? `## ${secLabel}\n\n${res.body}` : res.body);
  }
  if (res.taskDocs?.length) {
    lines.push("", "TaskDocs:", ...res.taskDocs.map((d) => `- ${d}`));
  }
  if (res.outlinks?.length) {
    lines.push(
      "",
      "Outlinks:",
      ...res.outlinks.map((o) =>
        o.status === "found"
          ? `- ${o.path} (${o.title})${o.summary ? ` — ${o.summary}` : ""}`
          : `- [broken] ${o.ref}`
      )
    );
  }
  if (res.backlinks?.length) {
    lines.push(
      "",
      "Backlinks:",
      ...res.backlinks.map((b) => `- ${b.path} (${b.title})${b.summary ? ` — ${b.summary}` : ""}`)
    );
  }
  if (res.dependencies?.length) {
    lines.push(
      "",
      "Dependencies:",
      ...res.dependencies.map((d) => {
        if (d.status !== "found") return `- [missing_card] ${d.ref} (${d.relation})`;
        const extra = [];
        if (d.modules?.length) extra.push(`modules: ${d.modules.slice(0, 4).join(", ")}`);
        if (d.entities?.length) extra.push(`entities: ${d.entities.slice(0, 4).join(", ")}`);
        const extraStr = extra.length ? ` [${extra.join("; ")}]` : "";
        return `- ${d.path} (${d.title})${d.summary ? ` — ${d.summary}` : ""}${extraStr}`;
      })
    );
  }
  if (res.referencedBy?.length) {
    lines.push(
      "",
      "ReferencedBy:",
      ...res.referencedBy.map(
        (r) => `- [${r.relation}] ${r.path} (${r.title})${r.summary ? ` — ${r.summary}` : ""}`
      )
    );
  }
  if (res.followed?.some((f) => f.hop === 2)) {
    const hop2 = res.followed.filter((f) => f.hop === 2);
    lines.push(
      "",
      "2-Hop Related:",
      ...hop2.map((h) => `- [${h.relation}] ${h.path} (${h.title})${h.summary ? ` — ${h.summary}` : ""}`)
    );
  }
  return lines.join("\n");
}

function formatGcScanText(res) {
  const s = res.summary;
  const trunc = res.truncated || {};
  const lines = [
    `Wiki 健康巡检（只读预览）: 过时待刷新=${s.staleRefresh} | 垃圾待进回收站=${s.trashCandidates} | 僵尸任务=${s.zombieTasks} | 相似碎片=${s.duplicateFragments} | 回收站现有=${s.trashCount}`,
  ];
  if (res.staleRefresh.length) {
    lines.push("", "## 1. 过时/代码漂移（建议核对源码后刷新，不删除）");
    for (const i of res.staleRefresh) {
      lines.push(`- [${i.rule}] (${i.lib}:${i.path}) ${i.message}`);
    }
    if (trunc.staleRefresh > 0) lines.push(`- ... (+${trunc.staleRefresh} more; filter by scope/type or pass limit)`);
  }
  if (res.trashCandidates.length) {
    lines.push("", "## 2. 废弃/草稿/野文件（建议移入 .wiki/trash/）");
    for (const i of res.trashCandidates) {
      lines.push(`- [${i.rule}] (${i.lib}:${i.path}) ${i.message}`);
    }
    if (trunc.trashCandidates > 0) lines.push(`- ... (+${trunc.trashCandidates} more; filter by scope/type or pass limit)`);
  }
  if (res.zombieTasks.length) {
    lines.push("", "## 3. 僵尸活跃任务（建议 /wiki finish、cancel_task 或 trash_task）");
    for (const i of res.zombieTasks) {
      lines.push(`- [${i.rule}] ${i.taskId} (${i.path}) ${i.message}`);
    }
    if (trunc.zombieTasks > 0) lines.push(`- ... (+${trunc.zombieTasks} more)`);
  }
  if (res.duplicateFragments.length) {
    lines.push("", "## 4. 相似重复碎片（建议合并保留主条目后将冗余条目移入回收站）");
    for (const i of res.duplicateFragments) {
      lines.push(`- [${i.rule}] (${i.lib}:${i.path})${i.peerPath ? ` <-> ${i.peerPath}` : ""} ${i.message}`);
    }
    if (trunc.duplicateFragments > 0) lines.push(`- ... (+${trunc.duplicateFragments} more; filter by scope/type or pass limit)`);
  }
  if (res.insights) {
    const ins = res.insights.summary;
    const hasInsights =
      ins.contradictionCandidates +
        ins.missingCrossReferences +
        ins.missingSynthesisPages +
        ins.unprocessedRaw +
        ins.cardlessDependencies >
      0;
    if (hasInsights) {
      lines.push("", "## 5. Karpathy 语义图谱体检线索（需 LLM 研判）", formatWikiInsightsText(res.insights));
    }
  }
  const hasAnyInsights =
    res.insights &&
    res.insights.summary.contradictionCandidates +
      res.insights.summary.missingCrossReferences +
      res.insights.summary.missingSynthesisPages +
      res.insights.summary.unprocessedRaw +
      res.insights.summary.cardlessDependencies >
      0;
  if (s.staleRefresh + s.trashCandidates + s.zombieTasks + s.duplicateFragments === 0 && !hasAnyInsights) {
    lines.push("知识库当前很干净，未发现过时漂移、僵尸任务或待清理垃圾。");
  }
  return lines.join("\n");
}

export function createWikiRuntime(pi, configOverrides = undefined) {
  const state = createSessionState();

  const syncStatusBar = (ctx) => {
    try {
      if (state.activeTaskId) {
        const badge = state.activeTaskStatus ? ` [${state.activeTaskStatus}]` : "";
        ctx?.ui?.setStatus?.("pi-wiki", `wiki: ${state.activeTaskId}${badge}`);
      } else if (state.inferredTaskId) {
        ctx?.ui?.setStatus?.("pi-wiki", `wiki: ${state.inferredTaskId} [待续接]`);
      } else {
        ctx?.ui?.setStatus?.("pi-wiki", undefined);
      }
    } catch {
      // ignore UI errors in non-interactive mode
    }
  };

  const refreshInferredTask = (env) => {
    if (state.activeTaskId) {
      state.inferredTaskId = null;
      state.inferredTaskStatus = null;
      return;
    }
    if (!env?.global?.exists || !env.currentRepo) {
      state.inferredTaskId = null;
      state.inferredTaskStatus = null;
      return;
    }
    try {
      const repoTasks = listTasks(env.global.rootDir, { status: "active", repo: env.currentRepo });
      if (repoTasks.length === 1) {
        state.inferredTaskId = repoTasks[0].taskId;
        state.inferredTaskStatus = repoTasks[0].status;
      } else {
        state.inferredTaskId = null;
        state.inferredTaskStatus = null;
      }
    } catch {
      state.inferredTaskId = null;
      state.inferredTaskStatus = null;
    }
  };

  const bindTask = (taskId, taskStatus = null, ctx = null) => {
    state.activeTaskId = taskId || null;
    state.activeTaskStatus = taskId ? taskStatus : null;
    if (taskId) {
      state.inferredTaskId = null;
      state.inferredTaskStatus = null;
    }
    if (typeof pi?.appendEntry === "function") {
      try {
        pi.appendEntry("pi-wiki-task", { taskId: state.activeTaskId });
      } catch {
        // ignore if called outside active session
      }
    }
    if (ctx) syncStatusBar(ctx);
  };

  const recordUsage = (env, payload) => {
    if (!env?.global?.exists) return;
    if (env.config?.usageLogEnabled === false) return;
    appendUsageEvent(
      env.global.cacheDir,
      { repo: env.currentRepo || undefined, ...payload },
      {
        enabled: env.config?.usageLogEnabled !== false,
        maxBytes: env.config?.usageLogMaxBytes,
      }
    );
  };

  const extractToolTelemetry = (toolName, params, res) => {
    const d = res?.details || {};
    const ok = d.ok !== false && (toolName !== "wiki_get" || d.found !== false);
    const error = d.ok === false ? d.error : undefined;

    if (toolName === "wiki_search") {
      return {
        ok: d.ok !== false,
        error,
        meta: {
          query: params?.query ? String(params.query).slice(0, 80) : undefined,
          entity: params?.entity ? String(params.entity).slice(0, 60) : undefined,
          codePath:
            typeof params?.codePath === "string"
              ? params.codePath.slice(0, 80)
              : Array.isArray(params?.codePath) && params.codePath[0]
                ? String(params.codePath[0]).slice(0, 80)
                : undefined,
          module: params?.module ? String(params.module).slice(0, 60) : undefined,
          resultCount: Array.isArray(d.results) ? d.results.length : 0,
        },
      };
    }
    if (toolName === "wiki_get") {
      return {
        ok: d.ok !== false,
        error: d.ok === false ? d.error : undefined,
        meta: {
          found: Boolean(d.found),
          lib: d.lib || undefined,
          path: d.path || params?.path || undefined,
          section: params?.section || undefined,
          follow: params?.follow ? true : undefined,
        },
      };
    }
    if (toolName === "wiki_save") {
      return {
        ok: Boolean(d.ok),
        error,
        meta: {
          status: d.status || (d.ok ? "saved" : undefined),
          type: params?.type || undefined,
          path: d.path || undefined,
        },
      };
    }
    if (toolName === "wiki_update") {
      return {
        ok: Boolean(d.ok),
        error,
        meta: {
          path: d.path || params?.path || undefined,
          unchanged: d.unchanged ? true : undefined,
          moved: d.previousPath ? true : undefined,
          section: params?.section || undefined,
        },
      };
    }
    if (toolName === "wiki_scan") {
      return {
        ok: Boolean(d.ok),
        error,
        meta: {
          repoName: d.repoName || undefined,
          updateStatus: d.incremental?.updateStatus || d.updateStatus || undefined,
        },
      };
    }
    if (toolName === "wiki_task_write") {
      return {
        ok: Boolean(d.ok),
        error,
        meta: {
          docType: params?.docType || undefined,
          createdTask: d.createdTask ? true : undefined,
        },
      };
    }
    if (toolName === "wiki_task_close_apply") {
      return {
        ok: Boolean(d.ok),
        error,
        meta: {
          mode: d.mode || undefined,
          promotedCount: Array.isArray(d.promotedTo) ? d.promotedTo.length : 0,
        },
      };
    }
    if (toolName === "wiki_lint") {
      return {
        ok: d.ok !== false,
        error,
        meta: {
          fix: params?.fix ? true : undefined,
          errors: d.summary?.errors ?? undefined,
          warnings: d.summary?.warnings ?? undefined,
          fixedCount: d.summary?.fixedCount ?? undefined,
        },
      };
    }
    if (toolName === "wiki_gc") {
      return {
        ok: d.ok !== false,
        error,
        meta: {
          mode: params?.mode || "scan",
          appliedCount: Array.isArray(d.applied) ? d.applied.length : undefined,
        },
      };
    }
    if (toolName === "wiki_raw_save") {
      return {
        ok: Boolean(d.ok),
        error,
        meta: {
          path: d.path || undefined,
          origin: d.origin || params?.origin || undefined,
          deduplicated: d.deduplicated ? true : undefined,
        },
      };
    }
    return { ok, error, meta: undefined };
  };

  const handlers = {
    onSessionStart(_event, ctx) {
      Object.assign(state, createSessionState());
      state.activeTaskId = restoreActiveTaskFromSession(ctx?.sessionManager);
      try {
        const { env } = loadEnv(ctx?.cwd, configOverrides);
        if (state.activeTaskId) {
          const task = env.global.exists ? getTask(env.global.rootDir, state.activeTaskId) : null;
          state.activeTaskStatus = task?.status || null;
        } else {
          refreshInferredTask(env);
        }
      } catch {
        state.activeTaskStatus = null;
      }
      syncStatusBar(ctx);
    },

    onSessionShutdown(_event, ctx) {
      Object.assign(state, createSessionState());
      syncStatusBar(ctx);
    },

    onBeforeAgentStart(event, ctx) {
      try {
        const { env, currentModule } = loadEnv(ctx?.cwd, configOverrides);
        if (!env.config.autoInjectProjectContext || !env.global.exists) return;
        if (!state.activeTaskId) {
          refreshInferredTask(env);
          syncStatusBar(ctx);
        }
        const loadedLibs = loadLibrariesIndexes(env);
        const effectiveTaskId = state.activeTaskId || state.inferredTaskId;
        const built = buildSessionContext(loadedLibs, {
          currentRepo: env.currentRepo,
          currentModule,
          repoRoot: env.repoRoot,
          config: env.config,
          activeTaskId: effectiveTaskId,
          isInferredTask: !state.activeTaskId && Boolean(state.inferredTaskId),
        });
        if (!built) return;
        if (event?.systemPromptOptions?.sections) {
          event.systemPromptOptions.sections["pi-wiki"] = built.text;
        }
        recordUsage(env, {
          event: "context_inject",
          ok: true,
          meta: {
            charLength: built.stats?.charLength,
            estimatedTokens: built.stats?.estimatedTokens,
            hasOverview: built.stats?.hasOverview,
            hasSchema: built.stats?.hasSchema,
            healthAlerts: built.stats?.health?.total || 0,
          },
        });
      } catch {
        // Never fail agent startup due to wiki context injection
      }
    },

    onToolCall(event, ctx) {
      const toolName = event?.toolName || "";
      state.totalToolCalls++;
      if (DEV_TOOLS.has(toolName)) state.devToolCalls++;
      if (RESEARCH_TOOLS.has(toolName)) state.researchToolCalls++;
      if (toolName === "wiki_task_write") state.taskDocWritten = true;
      if (PERMANENT_WIKI_WRITE_TOOLS.has(toolName)) state.permanentWikiWritten = true;

      if (toolName === "write" || toolName === "edit" || toolName === "multi_edit" || toolName === "patch" || toolName === "bash") {
        const guardTargets = extractGuardTargetsFromToolCall(toolName, event?.input, ctx?.cwd);
        if (guardTargets.length > 0) {
          try {
            const { env } = loadEnv(ctx?.cwd, configOverrides);
            for (const target of guardTargets) {
              const verdict = evaluateMarkdownWriteGuard(target.tool, target.path, ctx, env, {
                sessionGuardMode: state.guardModeOverride,
              });
              if (!verdict) continue;
              if (verdict.mode === "block") {
                recordUsage(env, {
                  event: "guard_block",
                  kind: verdict.immutableRaw ? "immutable_raw" : "repo_md",
                  ok: true,
                  meta: { relPath: verdict.relPath },
                });
                const notifyMsg = verdict.immutableRaw
                  ? `pi-wiki 已拦截修改不可变原始资料（${verdict.relPath}），请改用 /wiki ingest 只读吸收。`
                  : `pi-wiki 已拦截业务仓新建 Markdown（${verdict.relPath}），已引导改走 wiki_task_write / wiki_save。`;
                ctx?.ui?.notify?.(notifyMsg, "info");
                return { block: true, reason: verdict.reason };
              }
              if (!state.guardNotified) {
                state.guardNotified = true;
                ctx?.ui?.notify?.(verdict.reason, "info");
              }
            }
          } catch {
            // ignore guard errors so we never break unrelated tool calls
          }
        }
      }
      return undefined;
    },

    onAgentSettled(event, ctx) {
      if (event?.aborted || state.permanentWikiWritten) return;
      try {
        const { env } = loadEnv(ctx?.cwd, configOverrides);
        const cfg = env.config;
        if (!cfg.remindEnabled) return;
        if (state.totalToolCalls < cfg.remindMinTotalToolCalls) return;
        const meetsDev = state.devToolCalls >= cfg.remindMinDevToolCalls;
        const meetsResearch =
          !state.taskDocWritten && state.researchToolCalls >= (cfg.remindMinResearchToolCalls ?? 10);
        if (!meetsDev && !meetsResearch) return;
        if (state.remindCount >= cfg.remindMaxPerSession) return;
        if (state.remindCount > 0 && state.totalToolCalls - state.lastRemindAt < cfg.remindMinGap) return;

        const curTask = state.activeTaskId || state.inferredTaskId;
        const remindKey = curTask ? `task:${curTask}` : meetsDev ? "generic:dev" : "generic:research";
        // Suppress duplicate identical reminders within the same session/task context
        if (state.lastRemindKey === remindKey) return;

        state.remindCount++;
        state.lastRemindAt = state.totalToolCalls;
        state.lastRemindKey = remindKey;
        const msg = curTask
          ? `pi-wiki 提醒：当前仓库有活跃任务 ${curTask}，完成后可执行 /wiki finish（或直接说“收尾沉淀”）进行 Karpathy 式级联入库，或用 /wiki save 复盘。`
          : meetsDev
            ? "pi-wiki 提醒：本次开发已修改较多代码，如需将设计决策、接口口径或踩坑沉淀到知识库，可执行 /wiki save。"
            : "pi-wiki 提醒：本次已进行多轮代码/知识调研，如有可复利的跨仓链路、对比结论或踩坑根因，可执行 /wiki save（Query File-Back）沉淀进知识库。";
        recordUsage(env, {
          event: "remind",
          kind: curTask ? "task" : meetsDev ? "dev" : "research",
          ok: true,
        });
        ctx?.ui?.notify?.(msg, "info");
      } catch {
        // ignore
      }
    },

    tools: {
      wiki_search(params, ctx) {
        try {
          const libErr = validateLibParam(params?.lib, { allowAll: true });
          if (libErr) return errResult(libErr);
          const { env, currentModule } = loadEnv(ctx?.cwd, configOverrides);
          if (!env.global.exists && !env.local?.exists) {
            return errResult(`Global wiki root does not exist: ${env.global.rootDir}`);
          }
          if (
            !params.query &&
            !params.codePath &&
            !params.entity &&
            !params.module &&
            !params.repo &&
            !params.domain &&
            !params.type &&
            !params.tags &&
            !params.includeActiveTasks &&
            !params.includeRaw
          ) {
            return errResult("Provide at least one of query, codePath, entity, module, or filter parameters.");
          }
          const loadedLibs = loadLibrariesIndexes(env);
          const res = searchEntries(loadedLibs, {
            ...params,
            currentRepo: env.currentRepo,
            currentModule,
            synonyms: env.config.synonyms,
            limit: params.limit || env.config.maxResults,
          });
          return okResult(formatSearchText(res), res);
        } catch (err) {
          return errResult(err.message);
        }
      },

      wiki_get(params, ctx) {
        try {
          const libErr = validateLibParam(params?.lib, { allowAll: true });
          if (libErr) return errResult(libErr);
          const { env } = loadEnv(ctx?.cwd, configOverrides);
          const loadedLibs = loadLibrariesIndexes(env);
          const res = getEntry(loadedLibs, params);
          return okResult(formatEntryText(res), res);
        } catch (err) {
          return errResult(err.message);
        }
      },

      wiki_list(params, ctx) {
        try {
          const libErr = validateLibParam(params?.lib, { allowAll: true });
          if (libErr) return errResult(libErr);
          const { env } = loadEnv(ctx?.cwd, configOverrides);
          const loadedLibs = loadLibrariesIndexes(env);
          const items = listEntries(loadedLibs, params);
          const text =
            items.length === 0
              ? "无符合条件的条目。"
              : items
                  .map((i) => {
                    const statusBadge = i.status && i.status !== "active" ? ` [${i.status}]` : "";
                    return `- (${i.lib}:${i.path}) [${i.scope}/${i.type}${i.role ? `:${i.role}` : ""}]${statusBadge} ${i.title}${i.summary ? ` — ${i.summary}` : ""} (${i.updated})`;
                  })
                  .join("\n");
          return okResult(text, { count: items.length, items });
        } catch (err) {
          return errResult(err.message);
        }
      },

      wiki_save(params, ctx) {
        try {
          const { env, preloaded } = loadEnv(ctx?.cwd, configOverrides);
          const res = saveEntry(params, { cwd: ctx?.cwd, config: env.config, preloaded });
          if (!res.ok) {
            if (res.status === "similar_found") {
              const simText = res.similarEntries
                .map((s) => `- (${s.similarity}) ${s.path} [${s.title}]${s.summary ? ` — ${s.summary}` : ""}`)
                .join("\n");
              return errResult(`similar_found — ${res.message}\n${simText}`, res);
            }
            if (res.status === "policy_rejected") {
              return errResult(`policy_rejected (${res.policyCode}) — ${res.error}\nGuidance: ${res.guidance}`, res);
            }
            return errResult(res.error || "Failed to save entry", res);
          }
          state.permanentWikiWritten = true;
          const warnLines = (res.qualityWarnings || []).map((w) => `- [${w.code}] ${w.message}`);
          const warnText = warnLines.length
            ? `\nOverview quality warnings (fix before finishing onboard):\n${warnLines.join("\n")}`
            : "";
          const saveWarnLines = (res.warnings || []).map((w) => `- ${w}`);
          const saveWarnText = saveWarnLines.length ? `\nWarnings:\n${saveWarnLines.join("\n")}` : "";
          return okResult(`Saved ${res.lib}:${res.path} (mtimeMs=${res.mtimeMs})${warnText}${saveWarnText}`, res);
        } catch (err) {
          return errResult(err.message);
        }
      },

      wiki_update(params, ctx) {
        try {
          const { env, preloaded } = loadEnv(ctx?.cwd, configOverrides);
          const res = updateEntry(params, { cwd: ctx?.cwd, config: env.config, preloaded });
          if (!res.ok) return errResult(res.error || "Failed to update entry", res);
          state.permanentWikiWritten = true;
          const movedMsg = res.previousPath ? ` (moved from ${res.previousPath}, rewrote ${res.rewrittenLinks.length} linked files)` : "";
          const unchangedMsg = res.unchanged ? " (unchanged — skipped write)" : "";
          const keepMsg = res.keepBlocksPreserved ? " (preserved <!-- pi-wiki:keep --> block)" : "";
          const warnLines = (res.qualityWarnings || []).map((w) => `- [${w.code}] ${w.message}`);
          const warnText = warnLines.length
            ? `\nOverview quality warnings (fix before finishing onboard):\n${warnLines.join("\n")}`
            : "";
          const rwWarnLines = (res.warnings || []).map((w) => `- ${w}`);
          const rwWarnText = rwWarnLines.length ? `\nWarnings:\n${rwWarnLines.join("\n")}` : "";
          return okResult(
            `Updated ${res.lib}:${res.path}${movedMsg}${unchangedMsg}${keepMsg} (mtimeMs=${res.mtimeMs})${warnText}${rwWarnText}`,
            res
          );
        } catch (err) {
          return errResult(err.message);
        }
      },

      wiki_lint(params, ctx) {
        try {
          const libErr = validateLibParam(params?.lib, { allowAll: true });
          if (libErr) return errResult(libErr);
          const { env, preloaded } = loadEnv(ctx?.cwd, configOverrides);
          const effectiveLimit =
            typeof params?.limit === "number" && params.limit > 0 ? Math.trunc(params.limit) : 100;
          const res = lintLibraries(
            { cwd: ctx?.cwd, config: env.config, preloaded },
            { ...params, limit: effectiveLimit }
          );
          const header = `Lint: ${res.summary.errors} errors, ${res.summary.warnings} warnings, ${res.summary.infos} info (fixed=${res.summary.fixedCount})`;
          const lines = [header];
          if (res.backupDir) lines.push(`Backup: ${res.backupDir}`);
          for (const i of res.issues) {
            lines.push(`- [${i.severity}] ${i.rule} (${i.lib}:${i.path}) ${i.message}`);
          }
          if (res.summary.truncatedCount > 0) {
            lines.push(
              `- ... (+${res.summary.truncatedCount} more issue(s) omitted; filter by scope/type or pass a higher limit)`
            );
          }
          return okResult(lines.join("\n"), res);
        } catch (err) {
          return errResult(err.message);
        }
      },

      wiki_status(params, ctx) {
        try {
          const { env } = loadEnv(ctx?.cwd, configOverrides);
          if (!state.activeTaskId) refreshInferredTask(env);
          const loadedLibs = loadLibrariesIndexes(env);
          const st = getStatus(loadedLibs, env, params);
          const health = computeHealthAlert(loadedLibs, {
            currentRepo: env.currentRepo,
            repoRoot: env.repoRoot,
            config: env.config,
          });
          const text = [
            `Current repo: ${st.currentRepo} (write route: ${st.writeRoute})`,
            `Global root: ${st.globalRoot} (exists=${st.globalExists}, schema=${st.schemaExists ? "_schema.md" : "none"})`,
            ...(st.localRoot ? [`Local root: ${st.localRoot}`] : []),
            `Total entries: ${st.totalEntries} | Dependency repo cards: ${st.dependencyRepoCount} | Active tasks: ${st.activeTasksCount} | Raw sources: ${st.rawSourcesCount} (pending=${st.rawPendingCount})`,
            `Bound session task: ${state.activeTaskId || (state.inferredTaskId ? `${state.inferredTaskId} [待续接]` : "(none)")}`,
            `Health: ${health.total > 0 ? health.summaryText : "clean"}`,
          ].join("\n");
          return okResult(text, {
            ...st,
            boundTaskId: state.activeTaskId,
            inferredTaskId: state.inferredTaskId,
            health,
          });
        } catch (err) {
          return errResult(err.message);
        }
      },

      wiki_task_write(params, ctx) {
        try {
          const bindSession = params.bindSession !== false;
          if (!bindSession && !params.taskId?.trim() && !(params.forceNew === true && params.taskName?.trim())) {
            return errResult("bindSession:false requires taskId or taskName + forceNew:true");
          }
          const { env, preloaded } = loadEnv(ctx?.cwd, configOverrides);
          if (bindSession && !state.activeTaskId) refreshInferredTask(env);
          let effectiveTaskId = params.taskId;
          const boundOrInferred = state.activeTaskId || state.inferredTaskId;
          const prevActiveTaskId = boundOrInferred || null;
          if (bindSession && !effectiveTaskId && boundOrInferred && !params.forceNew) {
            if (!params.taskName) {
              effectiveTaskId = boundOrInferred;
            } else {
              const boundTask = env.global.exists ? getTask(env.global.rootDir, boundOrInferred) : null;
              if (
                boundTask &&
                boundTask.location === "active" &&
                sanitizeTaskName(params.taskName) === sanitizeTaskName(boundTask.title)
              ) {
                effectiveTaskId = boundOrInferred;
              }
            }
          }
          const res = writeTaskDoc(
            { ...params, taskId: effectiveTaskId },
            { cwd: ctx?.cwd, config: env.config, preloaded }
          );
          if (!res.ok) return errResult(res.error, res);
          state.taskDocWritten = true;
          if (bindSession) bindTask(res.taskId, res.status, ctx);
          const switchedFrom =
            bindSession && prevActiveTaskId && prevActiveTaskId !== res.taskId ? prevActiveTaskId : null;
          const switchNote = switchedFrom
            ? `\nNote: Previous active task '${switchedFrom}' remains active (close or cancel it when finished).`
            : "";
          const modeHint = res.writeMode ? ` (${res.writeMode})` : "";
          return okResult(
            `${res.createdTask ? "Created task" : "Updated task"} ${res.taskId} [${res.status}]${modeHint}\nDoc: ${res.docPath}\nCard: ${res.cardPath}${switchNote}`,
            { ...res, previousActiveTaskId: switchedFrom }
          );
        } catch (err) {
          return errResult(err.message);
        }
      },

      wiki_task_list(params, ctx) {
        try {
          const { env } = loadEnv(ctx?.cwd, configOverrides);
          const tasks = listTasks(env.global.rootDir, params);
          const text =
            tasks.length === 0
              ? "暂无匹配任务。"
              : tasks
                  .map(
                    (t) =>
                      `- [${t.status}] ${t.taskId}${t.taskId === state.activeTaskId ? " [bound]" : ""} | repos: ${t.repos.join(",") || "-"} | docs: ${Object.values(t.docs).join(", ") || "-"}`
                  )
                  .join("\n");
          return okResult(text, { count: tasks.length, boundTaskId: state.activeTaskId, tasks });
        } catch (err) {
          return errResult(err.message);
        }
      },

      wiki_task_close_preview(params, ctx) {
        try {
          const { env, preloaded } = loadEnv(ctx?.cwd, configOverrides);
          if (!state.activeTaskId) refreshInferredTask(env);
          const effectiveTaskId = params.sourcePath
            ? undefined
            : params.taskId || state.activeTaskId || state.inferredTaskId;
          const res = previewTaskClose(
            {
              taskId: effectiveTaskId,
              sourcePath: params.sourcePath,
              include: params.include,
              exclude: params.exclude,
            },
            { cwd: ctx?.cwd, config: env.config, preloaded }
          );
          if (!res.ok) return errResult(res.error, res);
          const lines = [
            `Mode: ${res.mode} | Source: ${res.taskId || res.sourcePath} | Docs: ${res.docs.length}`,
            ...(res.resolvedFromSourcePath
              ? [
                  `Note: Resolved active task '${res.taskId}' from path. Pass taskId: '${res.taskId}' (not sourcePath / readonlySource) to wiki_task_close_apply to archive it.`,
                ]
              : []),
            ...(res.domainChoiceHint?.needsDomainChoice
              ? [
                  `Domain required: ${res.domainChoiceHint.message}${res.domainChoiceHint.availableDomains?.length ? ` (existing domains: ${res.domainChoiceHint.availableDomains.join(", ")})` : ""}`,
                ]
              : []),
            ...(res.conflicts ?? []).map(c => `目标冲突：${c.target} ← ${c.docs.join("、")}，请选择合并或分别命名`),
            "Recommended actions:",
            ...res.recommendedActions.map((a) => {
              if (a.action === "skip") return `- [skip] ${a.sourceDoc} -> 仅归档 (${a.reason})`;
              const binPart = a.binary ? " [binary — read with native file reader]" : "";
              const statsPart =
                a.charCount !== undefined
                  ? ` [${a.charCount} ${a.binary ? "bytes" : "chars"}${a.tableCount ? `, ${a.tableCount} tables` : ""}]`
                  : "";
              const mtimePart = a.targetMtimeMs ? ` [mtimeMs=${a.targetMtimeMs}]` : "";
              const secPart = a.suggestedSection
                ? ` #${a.suggestedSection}${a.sectionConfidence ? ` (conf=${a.sectionConfidence})` : ""}`
                : "";
              return `- [${a.action}] ${a.sourceDoc}${binPart}${statsPart} -> ${a.targetPath || `${a.suggestedScope}/${a.suggestedType}/${a.suggestedTitle}` || "(archive only)"}${secPart}${mtimePart} (${a.reason})`;
            }),
          ];
          if (res.impactMap) {
            const im = res.impactMap;
            const imLines = [];
            for (const d of im.domainEntries || []) {
              imLines.push(`- [domain] ${d.path} (${d.title}) — ${d.reason}`);
            }
            for (const dep of im.dependentRepoOverviews || []) {
              imLines.push(`- [dependent_repo] ${dep.path} (${dep.title}) — ${dep.reason}`);
            }
            for (const se of im.sharedEntityEntries || []) {
              imLines.push(`- [shared_entity] ${se.path} (${se.title}) | entities: ${se.sharedEntities.join(", ")}`);
            }
            for (const bp of im.backlinkPeers || []) {
              imLines.push(`- [backlink_peer] ${bp.path} (${bp.title}) -> links to ${bp.linksTo}`);
            }
            if (imLines.length > 0) {
              lines.push("Cascading impact map (Karpathy multi-page check):", ...imLines);
            }
          }
          if (res.potentialSupersedeCandidates?.length) {
            lines.push(
              "Potential supersede candidates (check for contradictions/obsolete designs):",
              ...res.potentialSupersedeCandidates.map(
                (c) => `- ${c.path} (${c.title}) | shared entities: ${c.sharedEntities.join(", ")}`
              )
            );
          }
          return okResult(lines.join("\n"), res);
        } catch (err) {
          return errResult(err.message);
        }
      },

      wiki_task_close_apply(params, ctx) {
        try {
          const { env, preloaded } = loadEnv(ctx?.cwd, configOverrides);
          if (!state.activeTaskId) refreshInferredTask(env);
          const effectiveTaskId = params.sourcePath
            ? params.taskId
            : params.taskId || state.activeTaskId || state.inferredTaskId;
          const res = applyTaskClose(
            { ...params, taskId: effectiveTaskId, readonlySource: params.readonlySource },
            { cwd: ctx?.cwd, config: env.config, preloaded }
          );
          if (!res.ok) return errResult(res.error, res);
          state.permanentWikiWritten = true;
          const closedTaskId = res.mode !== "absorb" ? res.taskId : null;
          if (closedTaskId) {
            if (state.activeTaskId === closedTaskId) {
              bindTask(null, null, ctx);
            } else if (state.inferredTaskId === closedTaskId) {
              state.inferredTaskId = null;
              state.inferredTaskStatus = null;
              syncStatusBar(ctx);
            }
          }
          return okResult(
            `Done (${res.mode})${res.archivedTo ? ` | Archived to: ${res.archivedTo}` : ""} | Promoted: ${res.promotedTo.join(", ") || "none"}`,
            res
          );
        } catch (err) {
          return errResult(err.message);
        }
      },

      wiki_gc(params, ctx) {
        try {
          const libErr = validateLibParam(params?.lib, { allowAll: true });
          if (libErr) return errResult(libErr);
          const { env, preloaded } = loadEnv(ctx?.cwd, configOverrides);
          const mode = params?.mode === "apply" ? "apply" : "scan";
          if (mode === "scan") {
            const res = scanWikiGc({ cwd: ctx?.cwd, config: env.config, preloaded }, params || {});
            return okResult(formatGcScanText(res), res);
          }
          const res = applyWikiGc(
            { actions: params?.actions || [], dateStr: params?.dateStr },
            { cwd: ctx?.cwd, config: env.config, preloaded }
          );
          const applied = res.applied || [];
          const errors = res.errors || [];
          if (!res.ok && applied.length === 0) {
            return errResult(res.error || errors.join("; ") || "GC apply failed", res);
          }
          if (
            applied.some(
              (a) =>
                (a.action === "trash_task" || a.action === "cancel_task") &&
                (a.taskId === state.activeTaskId || a.taskId === state.inferredTaskId)
            )
          ) {
            if (state.activeTaskId) bindTask(null, null, ctx);
            else {
              state.inferredTaskId = null;
              state.inferredTaskStatus = null;
              syncStatusBar(ctx);
            }
          }
          const lines = [
            `GC apply finished: applied=${applied.length}, errors=${errors.length}`,
            ...applied.map((a) => {
              if (a.action === "trash_entry") return `- [trash] ${a.from} -> .wiki/trash/${a.trashPath}`;
              if (a.action === "trash_task") return `- [trash_task] ${a.taskId} -> .wiki/trash/${a.trashPath}`;
              if (a.action === "cancel_task") return `- [cancel_task] ${a.taskId} -> ${a.archivedTo}`;
              if (a.action === "restore") return `- [restore] .wiki/trash/${a.trashPath} -> ${a.restoredTo}`;
              return `- [${a.action}] ${a.from || a.taskId || ""}`;
            }),
            ...errors.map((e) => `- [error] ${e}`),
          ];
          return okResult(lines.join("\n"), res);
        } catch (err) {
          return errResult(err.message);
        }
      },

      wiki_scan(params, ctx) {
        try {
          const targetPath = params?.path
            ? path.resolve(ctx?.cwd || process.cwd(), params.path)
            : ctx?.cwd || process.cwd();

          // Auto-hydrate incremental baseline from existing _overview.md & grounding sidecar
          let sinceCommit = params?.sinceCommit || null;
          let existingModules = [];
          let existingPaths = [];
          let grounding = null;
          let scanProfile = null;

          try {
            const { env } = loadEnv(ctx?.cwd, configOverrides);
            scanProfile = env.config?.scanProfile || null;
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
                if (!sinceCommit && !params?.forceFull && existingOv.sourceCommit) {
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
            // Baseline lookup is best-effort; never fail static scan
          }

          const res = scanRepository(targetPath, {
            ...(params?.maxFiles ? { maxFiles: params.maxFiles } : {}),
            ...(sinceCommit ? { sinceCommit } : {}),
            ...(params?.forceFull ? { forceFull: true } : {}),
            ...(scanProfile ? { scanProfile } : {}),
            existingModules,
            existingPaths,
            grounding,
          });
          if (!res.ok) return errResult(res.error, res);
          return okResult(formatScanReport(res), res);
        } catch (err) {
          return errResult(err.message);
        }
      },

      wiki_raw_save(params, ctx) {
        try {
          const { env } = loadEnv(ctx?.cwd, configOverrides);
          if (!env.global.exists) {
            return errResult(`Global wiki root does not exist: ${env.global.rootDir}`);
          }
          const res = saveRawSource(env.global.rootDir, params);
          if (!res.ok) return errResult(res.error || "Failed to save raw source", res);
          if (!res.deduplicated) {
            const refreshed = loadOrRefreshIndex(env.global.rootDir, {
              libKind: "global",
              exclude: env.config.exclude,
              cacheDir: env.global.cacheDir,
            });
            if (env.config.autoUpdateMoc !== false) {
              refreshGlobalIndexMd(env.global.rootDir, refreshed.index);
            }
          }
          const msg = res.deduplicated
            ? `Raw source deduplicated: ${res.path} (${res.message})`
            : `Captured raw source: ${res.path}${res.sourceUrl ? ` (${res.sourceUrl})` : ""} [status=unprocessed]`;
          return okResult(msg, res);
        } catch (err) {
          return errResult(err.message);
        }
      },
    },

    getCommandCompletions(prefix) {
      return getWikiCommandCompletions(prefix);
    },

    async handleCommand(rawArgs, ctx) {
      const parsed = parseWikiCommand(rawArgs);
      const { sub, positionals, flags, rest } = parsed;
      const notify = (msg) => {
        ctx?.ui?.notify?.(msg, "info");
        return msg;
      };

      if (sub === "help" || flags.has("--help") || flags.has("-h")) {
        return notify(formatWikiHelp());
      }

      // 1. Unified AI workflow subcommands -> expand workflow template & dispatch via pi.sendUserMessage
      if (AI_SUBCOMMANDS.has(sub)) {
        const { env } = loadEnv(ctx?.cwd, configOverrides);
        const loadedLibs = env.global.exists || env.local?.exists ? loadLibrariesIndexes(env) : [];
        const built = buildWorkflowPrompt(parsed, { env, loadedLibs });
        if (!built.ok) return notify(built.error);

        recordUsage(env, { event: "command", sub, group: "ai", ok: true });
        if (typeof pi?.sendUserMessage === "function") {
          const isIdle = typeof ctx?.isIdle === "function" ? ctx.isIdle() : true;
          if (isIdle === false) {
            pi.sendUserMessage(built.prompt, { deliverAs: "followUp" });
          } else {
            pi.sendUserMessage(built.prompt);
          }
          return built.prompt;
        }
        return notify(built.prompt);
      }

      // Record local command usage (best-effort)
      try {
        const { env: cmdEnv } = loadEnv(ctx?.cwd, configOverrides);
        if (
          [
            "status",
            "search",
            "tasks",
            "cancel",
            "guard",
            "trash",
            "check",
            "lint",
            "insights",
            "show",
            "open",
            "scan",
            "init",
            "raw",
            "stats",
          ].includes(sub)
        ) {
          recordUsage(cmdEnv, { event: "command", sub, group: "local", ok: true });
        }
      } catch {
        // ignore telemetry errors
      }

      // 2. Local zero-token subcommands
      if (sub === "stats") {
        const { env } = loadEnv(ctx?.cwd, configOverrides);
        if (!env.global.exists) return notify(`Error: Global wiki root does not exist: ${env.global.rootDir}`);
        const winArg = flags.has("--all") ? "all" : positionals[0] || "30d";
        const loadedLibs = loadLibrariesIndexes(env);
        const { window, events } = readUsageEvents(env.global.cacheDir, { window: winArg });
        const stats = summarizeUsageStats(events, { loadedLibs, window });
        return notify(formatUsageStatsText(stats));
      }
      if (sub === "status") {
        const res = handlers.tools.wiki_status({}, ctx);
        return notify(res.content[0].text);
      }
      if (sub === "search") {
        if (!rest) return notify("Usage: /wiki search <关键词>");
        const res = handlers.tools.wiki_search({ query: rest }, ctx);
        return notify(res.content[0].text);
      }
      if (sub === "tasks") {
        const subAction = (positionals[0] || "").toLowerCase();
        if (subAction === "use") {
          const targetId = positionals[1];
          if (!targetId) return notify("Usage: /wiki tasks use <taskId>");
          const { env } = loadEnv(ctx?.cwd, configOverrides);
          if (!env.global.exists) return notify(`Error: Global wiki root does not exist: ${env.global.rootDir}`);
          const found = findTaskDir(env.global.rootDir, targetId);
          if (!found || found.location !== "active") {
            return notify(`Error: Active task not found: '${targetId}'`);
          }
          const task = getTask(env.global.rootDir, found.taskId);
          bindTask(found.taskId, task?.status || "in_progress", ctx);
          return notify(`Bound current session to active task: ${found.taskId} [${task?.status || "in_progress"}]`);
        }
        if (subAction === "unbind") {
          const prev = state.activeTaskId;
          bindTask(null, null, ctx);
          return notify(prev ? `Unbound session task '${prev}'.` : "No task is currently bound to this session.");
        }
        if (subAction === "reopen") {
          const targetId = positionals[1];
          if (!targetId) return notify("Usage: /wiki tasks reopen <taskId>");
          const { env, preloaded } = loadEnv(ctx?.cwd, configOverrides);
          const reopened = reopenTask(targetId, {}, { cwd: ctx?.cwd, config: env.config, preloaded });
          if (!reopened.ok) return notify(`Error: ${reopened.error}`);
          bindTask(reopened.taskId, reopened.status, ctx);
          return notify(
            reopened.alreadyActive
              ? `Task '${reopened.taskId}' is already active (bound to current session).`
              : `Reopened task '${reopened.taskId}' from ${reopened.from} -> ${reopened.to} [${reopened.status}] (bound to current session).`
          );
        }
        const st = flags.has("--all")
          ? "all"
          : flags.has("--archived")
            ? "archived"
            : rest === "archived" || rest === "all"
              ? rest
              : "active";
        const res = handlers.tools.wiki_task_list({ status: st }, ctx);
        return notify(res.content[0].text);
      }
      if (sub === "cancel") {
        const { env } = loadEnv(ctx?.cwd, configOverrides);
        if (!env.global.exists) return notify(`Error: Global wiki root does not exist: ${env.global.rootDir}`);
        if (!state.activeTaskId) refreshInferredTask(env);

        let targetTaskId = null;
        let cancelReason = "";
        if (positionals.length > 0) {
          const firstFound = findTaskDir(env.global.rootDir, positionals[0]);
          if (firstFound && firstFound.location === "active") {
            targetTaskId = firstFound.taskId;
            cancelReason = positionals.slice(1).join(" ").trim();
          } else {
            targetTaskId = state.activeTaskId || state.inferredTaskId;
            cancelReason = positionals.join(" ").trim();
          }
        } else {
          targetTaskId = state.activeTaskId || state.inferredTaskId;
        }

        if (!targetTaskId) {
          const active = listTasks(env.global.rootDir, { status: "active" });
          const hint =
            active.length > 0
              ? `\n当前活跃任务：\n${active.map((t) => `- ${t.taskId}`).join("\n")}`
              : "\n当前没有进行中的活跃任务。";
          return notify(`请指定要取消的任务 ID：/wiki cancel <taskId> [取消原因]${hint}`);
        }

        const res = handlers.tools.wiki_task_close_apply(
          { taskId: targetTaskId, cancel: true, ...(cancelReason ? { cancelReason } : {}) },
          ctx
        );
        if (!res.details?.ok) return notify(res.content[0].text);
        return notify(
          `已取消任务 ${targetTaskId} 并封存至 ${res.details.archivedTo}${cancelReason ? `（原因：${cancelReason}）` : ""}。如需恢复可执行 /wiki tasks reopen ${targetTaskId}`
        );
      }
      if (sub === "guard") {
        const { env } = loadEnv(ctx?.cwd, configOverrides);
        const modeArg = (positionals[0] || "status").toLowerCase();
        const cfgMode = env.config.guardRepoDocsWrite === false ? "off" : env.config.mdGuardMode || "block";
        if (modeArg === "status") {
          const eff = state.guardModeOverride || cfgMode;
          const allowRepos = (env.config.mdGuardAllowRepos || []).join(", ") || "(none)";
          const allowPaths = (env.config.mdGuardAllowPaths || []).join(", ") || "(none)";
          return notify(
            `Markdown 写护栏：当前生效=${eff}${state.guardModeOverride ? `（本会话临时覆盖，配置默认=${cfgMode}）` : "（配置默认）"}\n豁免仓: ${allowRepos} | 豁免路径: ${allowPaths}\n提示：immutable raw/ 不可变保护始终启用。`
          );
        }
        if (["off", "warn", "block"].includes(modeArg)) {
          state.guardModeOverride = modeArg;
          return notify(
            `已将当前会话业务仓 Markdown 写护栏临时设为 '${modeArg}'（仅本会话生效；raw/ 不可变保护不受影响）。`
          );
        }
        return notify("Usage: /wiki guard [status|off|warn|block]");
      }
      if (sub === "trash") {
        const { env, preloaded } = loadEnv(ctx?.cwd, configOverrides);
        if (!env.global.exists && !env.local?.exists) {
          return notify(`Error: Global wiki root does not exist: ${env.global.rootDir}`);
        }
        const action = (positionals[0] || "list").toLowerCase();
        if (action === "restore") {
          const trashPath = positionals.slice(1).join(" ").trim();
          if (!trashPath) return notify("Usage: /wiki trash restore <trashPath>");
          const res = applyWikiGc(
            { actions: [{ action: "restore", trashPath }] },
            { cwd: ctx?.cwd, config: env.config, preloaded }
          );
          if (!res.ok) return notify(`Error: ${res.error || (res.errors || []).join("; ")}`);
          const restored = res.applied[0];
          return notify(`Restored .wiki/trash/${restored.trashPath} -> ${restored.restoredTo}`);
        }
        const items = [
          ...(env.global.exists ? listTrashItems(env.global.cacheDir).map((i) => ({ ...i, lib: "global" })) : []),
          ...(env.local?.exists ? listTrashItems(env.local.cacheDir).map((i) => ({ ...i, lib: "local" })) : []),
        ];
        if (items.length === 0) return notify("回收站 .wiki/trash/ 当前为空。");
        const lines = [
          `回收站条目 (${items.length})：`,
          ...items.map((i) => `- [${i.lib}:${i.kind}] ${i.trashPath}`),
          "",
          "恢复命令：/wiki trash restore <trashPath>",
        ];
        return notify(lines.join("\n"));
      }
      if (sub === "check") {
        const fix = flags.has("--fix");
        const { env } = loadEnv(ctx?.cwd, configOverrides);
        const loadedLibs = env.global.exists || env.local?.exists ? loadLibrariesIndexes(env) : [];
        const smartScope = rest ? resolveSmartScope(rest, loadedLibs, env) : undefined;
        const lintRes = handlers.tools.wiki_lint({ fix, ...(smartScope ? { scope: smartScope } : {}) }, ctx);
        if (fix) {
          return notify(lintRes.content[0].text);
        }
        const refreshedLibs = env.global.exists || env.local?.exists ? loadLibrariesIndexes(env) : [];
        const insights = analyzeWikiGraph(refreshedLibs, { scope: smartScope || null });
        const combined = `${lintRes.content[0].text}\n\n${formatWikiInsightsText(insights)}`;
        return notify(combined);
      }
      // Silent backward-compatible aliases: lint & insights
      if (sub === "lint") {
        const fix = flags.has("--fix");
        const { env } = loadEnv(ctx?.cwd, configOverrides);
        const loadedLibs = env.global.exists || env.local?.exists ? loadLibrariesIndexes(env) : [];
        const smartScope = rest ? resolveSmartScope(rest, loadedLibs, env) : undefined;
        const res = handlers.tools.wiki_lint({ fix, ...(smartScope ? { scope: smartScope } : {}) }, ctx);
        return notify(res.content[0].text);
      }
      if (sub === "insights") {
        const { env } = loadEnv(ctx?.cwd, configOverrides);
        if (!env.global.exists && !env.local?.exists) {
          return notify(`Error: Global wiki root does not exist: ${env.global.rootDir}`);
        }
        const loadedLibs = loadLibrariesIndexes(env);
        const smartScope = rest ? resolveSmartScope(rest, loadedLibs, env) : null;
        const insights = analyzeWikiGraph(loadedLibs, { scope: smartScope });
        return notify(formatWikiInsightsText(insights));
      }
      if (sub === "show") {
        const { env } = loadEnv(ctx?.cwd, configOverrides);
        const target = rest && rest !== "." ? rest : env.currentRepo;
        const loadedLibs = loadLibrariesIndexes(env);
        const isDirectPath =
          target.endsWith(".md") ||
          target.startsWith("workspace/") ||
          target.startsWith("raw/");
        let res = isDirectPath
          ? getEntry(loadedLibs, { path: target })
          : getEntry(loadedLibs, { path: `repos/${target}/_overview.md` });
        if (!res.found && !isDirectPath) {
          res = getEntry(loadedLibs, { path: `domains/${target}/_overview.md` });
        }
        if (!res.found && !isDirectPath) {
          res = getEntry(loadedLibs, { title: target });
        }
        if (!res.found) {
          return notify(`未找到 '${target}' 对应的文档、任务或 _overview.md，可运行 /wiki onboard ${target} 快速创建。`);
        }
        return notify(formatEntryText(res));
      }
      if (sub === "open") {
        const { env } = loadEnv(ctx?.cwd, configOverrides);
        const target = rest && rest !== "." ? rest : env.currentRepo;
        const loadedLibs = loadLibrariesIndexes(env);
        const isDirectPath =
          target.endsWith(".md") ||
          target.startsWith("workspace/") ||
          target.startsWith("raw/");
        let res = isDirectPath
          ? getEntry(loadedLibs, { path: target })
          : getEntry(loadedLibs, { path: `repos/${target}/_overview.md` });
        if (!res.found && !isDirectPath) {
          res = getEntry(loadedLibs, { path: `domains/${target}/_overview.md` });
        }
        if (!res.found && !isDirectPath) {
          res = getEntry(loadedLibs, { title: target });
        }
        if (!res.found) return notify(formatEntryText(res));
        const uri = `obsidian://open?path=${encodeURIComponent(res.absPath)}`;
        return notify(`Path: ${res.absPath}\nObsidian: ${uri}`);
      }
      if (sub === "scan") {
        const res = handlers.tools.wiki_scan(
          { path: rest || undefined, ...(flags.has("--force") ? { forceFull: true } : {}) },
          ctx
        );
        return notify(res.content[0].text);
      }
      if (sub === "init") {
        const { env } = loadEnv(ctx?.cwd, configOverrides);
        const mode = (positionals[0] || "schema").toLowerCase();
        if (mode === "local") {
          const repoName = positionals[1] || env.currentRepo;
          const info = initLocalWiki(env.repoRoot, { repo: repoName });
          return notify(`Initialized local project wiki at ${info.wikiDir} (repo=${info.repo}).`);
        }
        if (mode === "schema") {
          const force = flags.has("--force");
          const res = initWikiSchema(env.global.rootDir, {
            knownDomains: env.config.knownDomains,
            force,
          });
          if (!res.ok) return notify(`Error: ${res.error}`);
          return notify(
            res.created
              ? `Initialized vault schema at ${res.absPath} and raw/ directory.`
              : `Vault schema already exists at ${res.absPath} (pass --force to overwrite).`
          );
        }
        return notify("Usage: /wiki init [schema|local] [--force]");
      }
      if (sub === "raw") {
        const { env } = loadEnv(ctx?.cwd, configOverrides);
        if (!env.global.exists) return notify(`Error: Global wiki root does not exist: ${env.global.rootDir}`);
        const loadedLibs = loadLibrariesIndexes(env);
        const globalLib = loadedLibs.find((l) => l.libKind === "global");
        const rawList = Object.values(globalLib?.index?.rawSources || {}).sort((a, b) =>
          (b.updated || "").localeCompare(a.updated || "") || a.path.localeCompare(b.path)
        );
        if (rawList.length === 0) {
          return notify(`raw/ 下暂无原始资料。可将文章/PRD/RFC/评测原件放入 ${path.join(env.global.rootDir, "raw")} 后运行 /wiki ingest。`);
        }
        const lines = [
          `Raw sources (${rawList.length}):`,
          ...rawList.map(
            (r) =>
              `- [${r.status}] ${r.path} (${r.updated})${r.promotedTo?.length ? ` -> ${r.promotedTo.join(", ")}` : ""}`
          ),
        ];
        return notify(lines.join("\n"));
      }
      return notify(`未知子命令 '${sub}'。\n\n${formatWikiHelp()}`);
    },
  };

  // Wrap all 13 tool handlers with lightweight local usage telemetry (zero-overhead best-effort)
  for (const toolName of Object.keys(handlers.tools)) {
    const origFn = handlers.tools[toolName];
    handlers.tools[toolName] = (params, ctx) => {
      const t0 = Date.now();
      const res = origFn(params, ctx);
      const ms = Date.now() - t0;
      try {
        const { env } = loadEnv(ctx?.cwd, configOverrides);
        const tel = extractToolTelemetry(toolName, params, res);
        recordUsage(env, {
          event: "tool",
          tool: toolName,
          ok: tel.ok,
          ms,
          meta: tel.meta,
          error: tel.error,
        });
      } catch {
        // telemetry must never break tool execution
      }
      return res;
    };
  }

  return { state, bindTask, handlers };
}
