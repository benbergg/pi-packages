import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parseFrontmatter } from "./frontmatter.mjs";
import {
  ENTRY_STATUSES,
  ENTRY_TYPES,
  OVERVIEW_ROLES,
  SECTION_MODES,
  detectCaseDumpBodySmell,
  detectPolicyViolationTitle,
  effectiveRepos,
  insertBeforeAutoIndex,
  normalizePosix,
  normalizeStringArray,
  normalizeTags,
  parseScope,
  preserveKeepBlocks,
  renderEntry,
  resolveEntryRelPath,
  serializeEvergreenForType,
  serializeReposForScope,
  todayDateStr,
  updateSection,
  validateOverviewQuality,
} from "./entry.mjs";
import { recordOverviewGrounding } from "./grounding.mjs";
import { loadLibrariesIndexes, loadOrRefreshIndex } from "./index-store.mjs";
import { resolveLibraries, resolveWriteTarget, validateLibParam } from "./library.mjs";
import { ensureMonotonicMtime, entryLockPath, withFileLock } from "./lock.mjs";
import { appendLogEntry, syncAllAffectedMocs } from "./moc.mjs";
import { locateEntry } from "./query.mjs";
import { findSimilarEntries } from "./search.mjs";

function writeFileAtomic(absPath, content) {
  const dir = path.dirname(absPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`);
  fs.writeFileSync(tmp, content, "utf8");
  fs.renameSync(tmp, absPath);
}

function collectAllMarkdownFiles(dir, relPrefix = "", out = []) {
  if (!fs.existsSync(dir)) return out;
  let dirents;
  try {
    dirents = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const d of dirents) {
    if (d.name === ".wiki" || d.name === ".cache" || d.name === ".obsidian" || d.name === ".git" || d.name === "node_modules") {
      continue;
    }
    const abs = path.join(dir, d.name);
    const rel = relPrefix ? `${relPrefix}/${d.name}` : d.name;
    if (d.isDirectory()) {
      collectAllMarkdownFiles(abs, rel, out);
    } else if (
      d.isFile() &&
      d.name.endsWith(".md") &&
      d.name !== "_index.md" &&
      d.name !== "_log.md" &&
      d.name !== "_schema.md"
    ) {
      out.push({ absPath: abs, relPath: normalizePosix(rel) });
    }
  }
  return out;
}

function rewriteBodyWikilinks(body, renameRules) {
  const lines = String(body || "").replace(/\r\n/g, "\n").split("\n");
  let fenceChar = null;
  let fenceLen = 0;
  let changed = false;

  const outLines = lines.map((line) => {
    const trimmed = line.trim();
    const fm = /^(`{3,}|~{3,})/.exec(trimmed);
    if (fm) {
      const ch = fm[1][0];
      const len = fm[1].length;
      if (!fenceChar) {
        fenceChar = ch;
        fenceLen = len;
        return line;
      } else if (ch === fenceChar && len >= fenceLen && trimmed.slice(len).trim() === "") {
        fenceChar = null;
        fenceLen = 0;
        return line;
      }
    }
    if (fenceChar) return line;

    return line.replace(/(!?)\[\[((?:(?!\[\[|\]\])[^\n])+)\]\]/g, (full, bang, inner) => {
      if (bang === "!") return full;
      let target = inner;
      let aliasPart = "";
      let headingPart = "";
      const pipeIdx = target.indexOf("|");
      if (pipeIdx !== -1) {
        aliasPart = target.slice(pipeIdx);
        target = target.slice(0, pipeIdx);
      }
      const hashIdx = target.indexOf("#");
      if (hashIdx !== -1) {
        headingPart = target.slice(hashIdx);
        target = target.slice(0, hashIdx);
      }
      const cleanTarget = target.trim().replace(/\.md$/, "");

      for (const rule of renameRules) {
        if (rule.matchTargets.has(cleanTarget.toLowerCase())) {
          changed = true;
          const replacement =
            cleanTarget.includes("/") || rule.scopeChanged
              ? rule.newNoExt
              : rule.newTitle;
          return `[[${replacement}${headingPart}${aliasPart}]]`;
        }
      }
      return full;
    });
  });

  return { body: outLines.join("\n"), changed };
}

function rewriteRefString(rawRef, renameRules) {
  if (typeof rawRef !== "string" || !rawRef.trim()) return { value: rawRef, changed: false };
  const clean = rawRef.trim().replace(/\.md$/, "");
  for (const rule of renameRules) {
    if (rule.matchTargets.has(clean.toLowerCase())) {
      const next = clean.includes("/") || rule.scopeChanged ? rule.newNoExt : rule.newTitle;
      return { value: next, changed: next !== rawRef };
    }
  }
  return { value: rawRef, changed: false };
}

/**
 * Rewrite [[wikilinks]] and frontmatter links/supersedes/superseded_by/promoted_to across a library.
 */
export function rewriteWikilinksAcrossLibrary(libRoot, renames = []) {
  if (!renames.length || !fs.existsSync(libRoot)) return { modifiedFiles: [] };

  const rules = renames.map((r) => {
    const oldNoExt = normalizePosix(r.oldRelPath).replace(/\.md$/, "");
    const newNoExt = normalizePosix(r.newRelPath).replace(/\.md$/, "");
    const oldStem = path.posix.basename(oldNoExt);
    const oldParsed = parseScope(r.oldScope);
    const matchTargets = new Set([oldNoExt.toLowerCase(), oldStem.toLowerCase()]);
    if (r.oldTitle) matchTargets.add(r.oldTitle.toLowerCase());
    if (oldParsed) {
      const prefix = oldParsed.kind === "global" ? "global" : oldParsed.name;
      matchTargets.add(`${prefix}/${oldStem}`.toLowerCase());
      if (r.oldTitle) matchTargets.add(`${prefix}/${r.oldTitle}`.toLowerCase());
    }
    return {
      ...r,
      oldNoExt,
      newNoExt,
      newTitle: r.newTitle || path.posix.basename(newNoExt),
      scopeChanged: r.oldScope !== r.newScope,
      matchTargets,
    };
  });

  const files = collectAllMarkdownFiles(libRoot);
  const modifiedFiles = [];

  for (const { absPath, relPath } of files) {
    const raw = fs.readFileSync(absPath, "utf8");
    const parsed = parseFrontmatter(raw);
    if (parsed.parseError) continue;
    let fileChanged = false;

    const bodyRes = rewriteBodyWikilinks(parsed.body, rules);
    if (bodyRes.changed) fileChanged = true;

    const fm = { ...parsed.data };
    for (const arrField of ["links", "promoted_to"]) {
      if (Array.isArray(fm[arrField])) {
        const nextArr = fm[arrField].map((item) => {
          const res = rewriteRefString(item, rules);
          if (res.changed) fileChanged = true;
          return res.value;
        });
        fm[arrField] = nextArr;
      }
    }
    for (const scalarField of ["supersedes", "superseded_by"]) {
      if (typeof fm[scalarField] === "string") {
        const res = rewriteRefString(fm[scalarField], rules);
        if (res.changed) {
          fileChanged = true;
          fm[scalarField] = res.value;
        }
      }
    }

    if (fileChanged) {
      const nextRaw = parsed.hasFrontmatter
        ? renderEntry(fm, bodyRes.body, {
            keyOrder: parsed.keyOrder,
            rawBlocks: parsed.rawBlocks,
            rawFieldBlocks: parsed.rawFieldBlocks,
            originalData: parsed.originalData,
            trailingComments: parsed.trailingComments,
          })
        : bodyRes.body;
      writeFileAtomic(absPath, nextRaw);
      modifiedFiles.push(relPath);
    }
  }

  return { modifiedFiles };
}

function collectAffectedScopes(scope, repos = []) {
  const scopes = [];
  if (scope && scope !== "global") scopes.push(scope);
  for (const r of repos) {
    scopes.push(`repo:${r}`);
  }
  return [...new Set(scopes)];
}

const ALLOWED_LOG_ACTIONS = new Set(["create", "update", "onboard", "query-fileback", "ingest"]);

function resolveCustomLogAction(logAction, fallback) {
  if (typeof logAction === "string" && ALLOWED_LOG_ACTIONS.has(logAction.trim())) {
    return logAction.trim();
  }
  return fallback;
}

/**
 * Save a new conclusion entry with exact collision + anti-fragmentation similarity check.
 */
export function saveEntry(params, envInput = {}) {
  const {
    title,
    type,
    scope: scopeInput,
    repos: reposInput,
    modules: modulesInput,
    role,
    summary = "",
    tags,
    body = "",
    aliases,
    capabilities,
    stack,
    paths,
    entities,
    tickets,
    localPath,
    sourceCommit,
    groundedFiles,
    dependsOn,
    evergreen,
    status = "active",
    supersedes,
    sources,
    links,
    lib,
    force = false,
    ignoreSimilar = false,
    reason = "",
    logAction,
    extraFrontmatter = {},
  } = params || {};

  if (!title || typeof title !== "string" || !title.trim()) {
    return { ok: false, error: "Required parameter 'title' must be a non-empty string." };
  }
  if (!ENTRY_TYPES.includes(type)) {
    return { ok: false, error: `Invalid 'type': '${type}'. Allowed: ${ENTRY_TYPES.join(", ")}` };
  }
  if (!ENTRY_STATUSES.includes(status)) {
    return { ok: false, error: `Invalid 'status': '${status}'. Allowed: ${ENTRY_STATUSES.join(", ")}` };
  }
  if (role !== undefined && role !== null && !OVERVIEW_ROLES.includes(role)) {
    return { ok: false, error: `Invalid 'role': '${role}'. Allowed: ${OVERVIEW_ROLES.join(", ")}` };
  }

  const normalizedTags = normalizeTags(tags);
  if (type !== "overview" && normalizedTags.length === 0) {
    return { ok: false, error: "Required parameter 'tags' must have at least 1 tag for non-overview entries." };
  }

  // 0. Pre-write content policy guard (blocks per-ticket dumps & dated point-in-time reports unless force=true)
  const policyViolation = !force ? detectPolicyViolationTitle(title.trim(), type) : null;
  if (policyViolation) {
    return {
      ok: false,
      status: "policy_rejected",
      policyCode: policyViolation.code,
      error: policyViolation.message,
      guidance: policyViolation.guidance,
    };
  }

  let route;
  try {
    route = resolveWriteTarget({
      scope: scopeInput,
      lib,
      cwd: envInput.cwd,
      config: envInput.config,
      preloaded: envInput.preloaded,
    });
  } catch (err) {
    return { ok: false, error: err.message };
  }

  const { env, scope, libKind, lib: targetLib } = route;
  const today = todayDateStr();
  let relPath;
  try {
    relPath = resolveEntryRelPath({ scope, type, title: title.trim(), created: today, libKind });
  } catch (err) {
    return { ok: false, error: err.message };
  }
  const absPath = path.join(targetLib.rootDir, relPath);

  const loadedLibs = loadLibrariesIndexes(env);

  // 1. Exact collision check
  if (fs.existsSync(absPath) && !force) {
    const existingEntry = loadedLibs
      .find((l) => l.libKind === libKind)
      ?.index?.entries?.[relPath];
    return {
      ok: false,
      status: "conflict",
      error: `Entry already exists at '${relPath}'. Use wiki_update to edit it, or pass force: true to overwrite.`,
      conflict: {
        lib: libKind,
        path: relPath,
        title: existingEntry?.title || title,
        summary: existingEntry?.summary || "",
      },
    };
  }

  const mergedRepos = effectiveRepos({ scope, repos: reposInput });
  const persistedRepos = serializeReposForScope(scope, reposInput);
  const normalizedModules = normalizeStringArray(modulesInput);
  const normalizedStack = normalizeStringArray(stack);
  const persistedEvergreen = serializeEvergreenForType(type, evergreen);

  // 2. Anti-fragmentation similarity check
  if (!force && !ignoreSimilar && type !== "overview") {
    const similar = findSimilarEntries(
      loadedLibs,
      {
        title: title.trim(),
        scope,
        repos: mergedRepos,
        modules: normalizedModules,
        aliases: normalizeStringArray(aliases),
        tags: normalizedTags,
        entities: normalizeStringArray(entities),
      },
      { threshold: env.config.similarityThreshold ?? 0.65, limit: 3 }
    );
    if (similar.length > 0) {
      return {
        ok: false,
        status: "similar_found",
        message:
          "Found similar existing entries. Prefer updating an existing entry with wiki_update (e.g. by section), or retry wiki_save with ignoreSimilar: true.",
        similarEntries: similar,
      };
    }
  }

  const frontmatter = {
    ...extraFrontmatter,
    title: title.trim(),
    type,
    scope,
    ...(persistedRepos ? { repos: persistedRepos } : {}),
    ...(normalizedModules.length > 0 ? { modules: normalizedModules } : {}),
    ...(type === "overview" && role ? { role } : {}),
    ...(summary ? { summary: String(summary).trim() } : {}),
    tags: normalizedTags,
    ...(normalizeStringArray(aliases).length > 0 ? { aliases: normalizeStringArray(aliases) } : {}),
    ...(type === "overview" && normalizeStringArray(capabilities).length > 0
      ? { capabilities: normalizeStringArray(capabilities) }
      : {}),
    ...(type === "overview" && normalizedStack.length > 0 ? { stack: normalizedStack } : {}),
    ...(normalizeStringArray(paths).length > 0 ? { paths: normalizeStringArray(paths) } : {}),
    ...(normalizeStringArray(entities).length > 0 ? { entities: normalizeStringArray(entities) } : {}),
    ...(normalizeStringArray(tickets).length > 0 ? { tickets: normalizeStringArray(tickets) } : {}),
    ...(type === "overview" && localPath ? { local_path: String(localPath).trim() } : {}),
    ...(type === "overview" && sourceCommit ? { source_commit: String(sourceCommit).trim() } : {}),
    ...(type === "overview" && normalizeStringArray(dependsOn).length > 0
      ? { depends_on: normalizeStringArray(dependsOn) }
      : {}),
    ...(persistedEvergreen !== undefined ? { evergreen: persistedEvergreen } : {}),
    status,
    ...(supersedes ? { supersedes: String(supersedes).trim() } : {}),
    created: today,
    updated: today,
    ...(normalizeStringArray(sources).length > 0 ? { sources: normalizeStringArray(sources) } : {}),
    ...(normalizeStringArray(links).length > 0 ? { links: normalizeStringArray(links) } : {}),
  };

  const rendered = renderEntry(frontmatter, body);
  writeFileAtomic(absPath, rendered);
  const stat = fs.statSync(absPath);

  // Refresh index, MOCs, log
  const refreshed = loadOrRefreshIndex(targetLib.rootDir, {
    libKind,
    localRepoName: targetLib.repo || null,
    exclude: env.config.exclude,
    cacheDir: targetLib.cacheDir,
  });

  const affectedScopes = collectAffectedScopes(scope, mergedRepos);
  const updatedMocs = syncAllAffectedMocs(
    targetLib.rootDir,
    affectedScopes,
    refreshed.index,
    env.config,
    { libKind, cacheDir: targetLib.cacheDir }
  );

  // Re-refresh index if MOCs changed _overview.md
  if (updatedMocs.some((p) => p.endsWith("_overview.md"))) {
    loadOrRefreshIndex(targetLib.rootDir, {
      libKind,
      localRepoName: targetLib.repo || null,
      exclude: env.config.exclude,
      cacheDir: targetLib.cacheDir,
    });
  }

  if (libKind === "global" && env.config.autoAppendLog !== false) {
    appendLogEntry(targetLib.rootDir, {
      action: resolveCustomLogAction(logAction, "create"),
      scope,
      targetPath: relPath,
      title: frontmatter.title,
      reason: reason || summary || "新增条目",
    });
  }

  const qualityWarnings = type === "overview" ? validateOverviewQuality(frontmatter, body) : [];
  let groundingUpdated = false;
  if (type === "overview" && frontmatter.local_path) {
    const parsedScope = parseScope(scope);
    const repoName = parsedScope?.kind === "repo" ? parsedScope.name : null;
    if (repoName && (groundedFiles || sourceCommit || (frontmatter.paths && frontmatter.paths.length > 0))) {
      const gRes = recordOverviewGrounding({
        cacheDir: targetLib.cacheDir,
        repoName,
        localPath: frontmatter.local_path,
        sourceCommit: frontmatter.source_commit || null,
        groundedFiles,
        existingPaths: frontmatter.paths || [],
        merge: false,
      });
      groundingUpdated = Boolean(gRes);
    }
  }

  const saveWarnings = [];
  if (!summary) {
    saveWarnings.push("Missing recommended 'summary' field; consider adding a 1-2 sentence summary.");
  }
  const forcedPolicy = force ? detectPolicyViolationTitle(frontmatter.title, type) : null;
  if (forcedPolicy) {
    saveWarnings.push(`Policy override (${forcedPolicy.code}): ${forcedPolicy.message}`);
  }
  const caseDumpHint = detectCaseDumpBodySmell(body, type);
  if (caseDumpHint) {
    saveWarnings.push(caseDumpHint);
  }

  return {
    ok: true,
    lib: libKind,
    path: relPath,
    absPath,
    mtimeMs: Math.trunc(stat.mtimeMs),
    frontmatter,
    updatedMocs,
    groundingUpdated,
    qualityWarnings,
    warnings: saveWarnings,
  };
}

/**
 * Update an existing entry (supports section edit, optimistic lock, and scope/title rename with wikilink rewrite).
 */
export function updateEntry(params, envInput = {}) {
  const {
    path: targetPath,
    title: targetTitle,
    scope: lookupScope,
    lib: lookupLib,
    frontmatter: fmPatch = {},
    body,
    section,
    sectionMode = "replace",
    createSectionIfMissing = false,
    append = false,
    expectedMtimeMs,
    groundedFiles,
    reason = "",
    logAction,
  } = params || {};

  if (!SECTION_MODES.includes(sectionMode)) {
    return {
      ok: false,
      error: `Invalid 'sectionMode': '${sectionMode}'. Allowed: ${SECTION_MODES.join(", ")}`,
    };
  }
  const libErr = validateLibParam(lookupLib, { allowAll: true });
  if (libErr) {
    return { ok: false, error: libErr };
  }

  const env = resolveLibraries({
    cwd: envInput.cwd,
    config: envInput.config,
    preloaded: envInput.preloaded,
  });
  const loadedLibs = loadLibrariesIndexes(env);
  const loc = locateEntry(loadedLibs, {
    path: targetPath,
    title: targetTitle,
    scope: lookupScope,
    lib: lookupLib,
  });

  if (!loc.found) {
    return { ok: false, ...loc };
  }

  const { libObj, lib: libKind, relPath: oldRelPath, entry: oldIndexEntry } = loc.target;
  const oldAbsPath = path.join(libObj.rootDir, oldRelPath);
  if (!fs.existsSync(oldAbsPath)) {
    return { ok: false, error: `Entry file missing on disk: ${oldRelPath}` };
  }

  const lockFile = entryLockPath(libObj.cacheDir, oldRelPath);
  const lockedOutcome = withFileLock(lockFile, () => {
    if (!fs.existsSync(oldAbsPath)) {
      return { done: true, response: { ok: false, error: `Entry file missing on disk: ${oldRelPath}` } };
    }

    const diskStat = fs.statSync(oldAbsPath);
    const currentMtimeMs = Math.trunc(diskStat.mtimeMs);
    if (expectedMtimeMs !== undefined && expectedMtimeMs !== null && currentMtimeMs !== Math.trunc(expectedMtimeMs)) {
      return {
        done: true,
        response: {
          ok: false,
          status: "mtime_conflict",
          error: `File '${oldRelPath}' was modified externally (expected mtimeMs=${expectedMtimeMs}, actual=${currentMtimeMs}). Re-read with wiki_get before updating.`,
          currentMtimeMs,
        },
      };
    }

    const raw = fs.readFileSync(oldAbsPath, "utf8");
    const parsed = parseFrontmatter(raw);
    if (parsed.parseError) {
      return {
        done: true,
        response: {
          ok: false,
          status: "frontmatter_parse_error",
          error: `Cannot update '${oldRelPath}': existing frontmatter has a YAML parse error (${parsed.parseError}). Fix the frontmatter syntax before updating to avoid losing metadata.`,
          parseError: parsed.parseError,
        },
      };
    }

    const oldFm = { ...parsed.data };
    const nextFm = { ...oldFm };

    // Merge patch preserving unknown fields
    for (const [k, v] of Object.entries(fmPatch || {})) {
      if (v === undefined) continue;
      // Map camelCase convenience keys to canonical snake_case
      const canonicalKey =
        k === "supersededBy"
          ? "superseded_by"
          : k === "localPath"
            ? "local_path"
            : k === "sourceCommit"
              ? "source_commit"
              : k === "dependsOn"
                ? "depends_on"
                : k;
      nextFm[canonicalKey] = v;
    }

    if (nextFm.type && !ENTRY_TYPES.includes(nextFm.type)) {
      return { done: true, response: { ok: false, error: `Invalid type '${nextFm.type}'` } };
    }
    if (nextFm.status && !ENTRY_STATUSES.includes(nextFm.status)) {
      return { done: true, response: { ok: false, error: `Invalid status '${nextFm.status}'` } };
    }
    if (nextFm.scope && !parseScope(nextFm.scope)) {
      return { done: true, response: { ok: false, error: `Invalid scope '${nextFm.scope}'` } };
    }

    // Keep repos coherent with scope (omit redundant repos: [self] on single-repo entries)
    const mergedRepos = effectiveRepos(nextFm);
    const persistedRepos = serializeReposForScope(nextFm.scope || oldIndexEntry.scope, nextFm.repos);
    if (persistedRepos) nextFm.repos = persistedRepos;
    else delete nextFm.repos;

    if (typeof nextFm.evergreen === "boolean") {
      const persistedEg = serializeEvergreenForType(nextFm.type || oldIndexEntry.type, nextFm.evergreen);
      if (persistedEg === undefined) delete nextFm.evergreen;
    }

    // Normalize tags (defensively unwrapping { item: ... } or single string, lowercase deduplicated)
    if (nextFm.tags !== undefined) {
      nextFm.tags = normalizeTags(nextFm.tags);
    }

    // Normalize & denoise optional array fields (defensively unwrapping { item: ... } & omitting [])
    for (const key of [
      "modules",
      "aliases",
      "capabilities",
      "stack",
      "paths",
      "entities",
      "tickets",
      "depends_on",
      "sources",
      "links",
    ]) {
      if (nextFm[key] !== undefined) {
        const norm = normalizeStringArray(nextFm[key]);
        if (norm.length > 0) nextFm[key] = norm;
        else delete nextFm[key];
      }
    }

    // Compute updated body
    let nextBody = parsed.body;
    let sectionResult = null;
    let keepBlocksPreserved = false;
    const rewriteWarnings = [];
    if (section) {
      sectionResult = updateSection(parsed.body, section, body ?? "", sectionMode, createSectionIfMissing);
      if (sectionResult.ambiguous) {
        return {
          done: true,
          response: {
            ok: false,
            status: "ambiguous_section",
            error: `Section '${section}' matched multiple headings in '${oldRelPath}'. Specify a parent-qualified path 'H2 > H3': ${sectionResult.duplicates.join(", ")}`,
            candidates: sectionResult.duplicates,
          },
        };
      }
      if (!sectionResult.matched && !sectionResult.created) {
        const candHint = sectionResult.availableSections?.length
          ? ` Available sections: ${sectionResult.availableSections.slice(0, 15).join(", ")}`
          : "";
        return {
          done: true,
          response: {
            ok: false,
            status: "section_not_found",
            error: `Section '${section}' not found in '${oldRelPath}'. Pass createSectionIfMissing: true to create it.${candHint}`,
            candidates: sectionResult.availableSections || [],
          },
        };
      }
      nextBody = sectionResult.body;
    } else if (append && body !== undefined) {
      nextBody = insertBeforeAutoIndex(parsed.body, String(body));
    } else if (body !== undefined) {
      const kept = preserveKeepBlocks(parsed.body, String(body));
      nextBody = kept.body;
      keepBlocksPreserved = kept.preserved;

      // Warn if a full-body rewrite dropped hand-authored Obsidian elements outside keep blocks
      const oldBodyStr = String(parsed.body || "");
      const droppedFeatures = [];
      if (/^>\s*\[![A-Za-z0-9_-]+\]/m.test(oldBodyStr) && !/^>\s*\[![A-Za-z0-9_-]+\]/m.test(nextBody)) {
        droppedFeatures.push("Obsidian Callout (> [!type])");
      }
      if (/%%[\s\S]*?%%/.test(oldBodyStr) && !/%%[\s\S]*?%%/.test(nextBody)) {
        droppedFeatures.push("Obsidian comment (%%...%%)");
      }
      if (/!\[\[[^\]]+\]\]/.test(oldBodyStr) && !/!\[\[[^\]]+\]\]/.test(nextBody)) {
        droppedFeatures.push("asset embed (![[...]])");
      }
      if (droppedFeatures.length > 0) {
        rewriteWarnings.push(
          `Full-body rewrite dropped hand-authored elements: ${droppedFeatures.join(", ")}. Prefer section-based wiki_update or wrap personal notes in <!-- pi-wiki:keep:start/end -->.`
        );
      }
    }

    // Check whether relocation/rename is needed
    const nextScope = nextFm.scope || oldIndexEntry.scope;
    const nextType = nextFm.type || oldIndexEntry.type;
    const nextTitle = nextFm.title || oldIndexEntry.title;
    const nextRelPath = resolveEntryRelPath({
      scope: nextScope,
      type: nextType,
      title: nextTitle,
      created: nextFm.created || todayDateStr(),
      libKind,
    });

    const moved = nextRelPath !== oldRelPath;
    const nextAbsPath = path.join(libObj.rootDir, nextRelPath);

    if (moved && fs.existsSync(nextAbsPath)) {
      return {
        done: true,
        response: {
          ok: false,
          status: "conflict",
          error: `Cannot move/rename '${oldRelPath}' to '${nextRelPath}': target already exists.`,
        },
      };
    }

    const qualityWarnings = nextType === "overview" ? validateOverviewQuality(nextFm, nextBody) : [];

    // No-op debounce: if neither frontmatter (excluding updated) nor body nor path changed, skip write & log churn
    const renderOpts = {
      keyOrder: parsed.keyOrder,
      rawBlocks: parsed.rawBlocks,
      rawFieldBlocks: parsed.rawFieldBlocks,
      originalData: parsed.originalData,
      trailingComments: parsed.trailingComments,
    };
    const candidateFmNoBump = { ...nextFm, updated: oldFm.updated };
    const candidateRendered = renderEntry(candidateFmNoBump, nextBody, renderOpts);
    if (!moved && candidateRendered === raw) {
      return {
        done: true,
        unchanged: true,
        currentMtimeMs,
        oldFm,
        nextFm,
        nextScope,
        nextType,
        sectionResult,
        keepBlocksPreserved,
        qualityWarnings,
        rewriteWarnings,
      };
    }

    nextFm.updated = todayDateStr();

    const rendered = renderEntry(nextFm, nextBody, renderOpts);
    writeFileAtomic(nextAbsPath, rendered);
    const newMtimeMs = ensureMonotonicMtime(nextAbsPath, currentMtimeMs);

    let rewrittenLinks = [];
    if (moved) {
      fs.unlinkSync(oldAbsPath);
      const rw = rewriteWikilinksAcrossLibrary(libObj.rootDir, [
        {
          oldRelPath,
          newRelPath: nextRelPath,
          oldTitle: oldIndexEntry.title,
          newTitle: nextTitle,
          oldScope: oldIndexEntry.scope,
          newScope: nextScope,
        },
      ]);
      rewrittenLinks = rw.modifiedFiles;
    }

    return {
      done: false,
      moved,
      nextScope,
      nextType,
      nextTitle,
      nextRelPath,
      nextAbsPath,
      nextFm,
      mergedRepos,
      newMtimeMs,
      sectionResult,
      rewrittenLinks,
      keepBlocksPreserved,
      qualityWarnings,
      rewriteWarnings,
    };
  });

  if (lockedOutcome.done) {
    if (lockedOutcome.response) return lockedOutcome.response;
    let groundingUpdated = false;
    if (lockedOutcome.nextType === "overview" && lockedOutcome.nextFm.local_path && groundedFiles) {
      const parsedScope = parseScope(lockedOutcome.nextScope);
      const repoName = parsedScope?.kind === "repo" ? parsedScope.name : null;
      if (repoName) {
        const gRes = recordOverviewGrounding({
          cacheDir: libObj.cacheDir,
          repoName,
          localPath: lockedOutcome.nextFm.local_path,
          sourceCommit: lockedOutcome.nextFm.source_commit || null,
          groundedFiles,
          existingPaths: lockedOutcome.nextFm.paths || [],
          section: section || null,
          merge: true,
        });
        groundingUpdated = Boolean(gRes);
      }
    }
    return {
      ok: true,
      unchanged: true,
      lib: libKind,
      path: oldRelPath,
      absPath: oldAbsPath,
      mtimeMs: lockedOutcome.currentMtimeMs,
      frontmatter: lockedOutcome.oldFm,
      sectionResult: lockedOutcome.sectionResult,
      rewrittenLinks: [],
      updatedMocs: [],
      keepBlocksPreserved: lockedOutcome.keepBlocksPreserved,
      groundingUpdated,
      qualityWarnings: lockedOutcome.qualityWarnings,
    };
  }

  const {
    moved,
    nextScope,
    nextType,
    nextTitle,
    nextRelPath,
    nextAbsPath,
    nextFm,
    mergedRepos,
    newMtimeMs,
    sectionResult,
    rewrittenLinks,
    keepBlocksPreserved,
    qualityWarnings,
    rewriteWarnings,
  } = lockedOutcome;

  const refreshed = loadOrRefreshIndex(libObj.rootDir, {
    libKind,
    localRepoName: libObj.repo || null,
    exclude: env.config.exclude,
    cacheDir: libObj.cacheDir,
  });

  const affectedScopes = [
    ...collectAffectedScopes(oldIndexEntry.scope, oldIndexEntry.repos || []),
    ...collectAffectedScopes(nextScope, mergedRepos),
  ];
  const updatedMocs = syncAllAffectedMocs(
    libObj.rootDir,
    affectedScopes,
    refreshed.index,
    env.config,
    { libKind, cacheDir: libObj.cacheDir }
  );

  if (updatedMocs.some((p) => p.endsWith("_overview.md"))) {
    loadOrRefreshIndex(libObj.rootDir, {
      libKind,
      localRepoName: libObj.repo || null,
      exclude: env.config.exclude,
      cacheDir: libObj.cacheDir,
    });
  }

  if (libKind === "global" && env.config.autoAppendLog !== false) {
    appendLogEntry(libObj.rootDir, {
      action: resolveCustomLogAction(logAction, moved ? "move" : "update"),
      scope: nextScope,
      targetPath: nextRelPath,
      title: nextTitle,
      reason: reason || (section ? `更新章节「${section}」` : moved ? `由 ${oldRelPath} 迁移` : "更新内容"),
    });
  }

  let groundingUpdated = false;
  if (nextType === "overview" && nextFm.local_path) {
    const parsedScope = parseScope(nextScope);
    const repoName = parsedScope?.kind === "repo" ? parsedScope.name : null;
    if (repoName && (groundedFiles || nextFm.source_commit)) {
      const gRes = recordOverviewGrounding({
        cacheDir: libObj.cacheDir,
        repoName,
        localPath: nextFm.local_path,
        sourceCommit: nextFm.source_commit || null,
        groundedFiles,
        existingPaths: nextFm.paths || [],
        section: section || null,
        merge: Boolean(section || !groundedFiles),
      });
      groundingUpdated = Boolean(gRes);
    }
  }

  return {
    ok: true,
    unchanged: false,
    lib: libKind,
    path: nextRelPath,
    previousPath: moved ? oldRelPath : undefined,
    absPath: nextAbsPath,
    mtimeMs: newMtimeMs,
    frontmatter: nextFm,
    sectionResult,
    rewrittenLinks,
    updatedMocs,
    keepBlocksPreserved,
    groundingUpdated,
    qualityWarnings,
    warnings: rewriteWarnings || [],
  };
}
