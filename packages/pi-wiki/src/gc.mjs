import fs from "node:fs";
import path from "node:path";
import { normalizePosix, todayDateStr } from "./entry.mjs";
import { loadLibrariesIndexes, loadOrRefreshIndex } from "./index-store.mjs";
import { resolveLibraries, validateLibParam } from "./library.mjs";
import { lintLibraries } from "./lint.mjs";
import { appendLogEntry, refreshGlobalIndexMd, syncAllAffectedMocs } from "./moc.mjs";
import { applyTaskClose } from "./close.mjs";
import { analyzeWikiGraph } from "./insights.mjs";
import { findTaskDir } from "./task.mjs";

export function listTrashItems(cacheDir) {
  const trashRoot = path.join(cacheDir, "trash");
  if (!fs.existsSync(trashRoot)) return [];
  const items = [];
  const walk = (absDir, relPrefix) => {
    let entries;
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const d of entries) {
      const rel = normalizePosix(relPrefix ? `${relPrefix}/${d.name}` : d.name);
      const abs = path.join(absDir, d.name);
      if (d.isDirectory()) {
        // Treat trashed workspace/active/<taskId> dirs as single items
        if (/^\d{4}-\d{2}\/workspace\/active\/[^/]+$/.test(rel)) {
          items.push({ kind: "task", trashPath: rel });
        } else {
          walk(abs, rel);
        }
      } else if (d.isFile() && d.name.endsWith(".md")) {
        items.push({ kind: "entry", trashPath: rel });
      }
    }
  };
  walk(trashRoot, "");
  return items;
}

function uniqueDestPath(baseAbs) {
  if (!fs.existsSync(baseAbs)) return baseAbs;
  const ext = path.extname(baseAbs);
  const stem = ext ? baseAbs.slice(0, -ext.length) : baseAbs;
  for (let i = 2; i < 100; i++) {
    const candidate = `${stem}-${i}${ext}`;
    if (!fs.existsSync(candidate)) return candidate;
  }
  return `${stem}-${Date.now()}${ext}`;
}

/**
 * Scan pi-wiki for stale/drifted docs, trash candidates, zombie tasks, and duplicate fragments.
 * Read-only: never modifies or deletes files.
 */
export function scanWikiGc(envInput = {}, options = {}) {
  const env = resolveLibraries({
    cwd: envInput.cwd,
    config: envInput.config,
    preloaded: envInput.preloaded,
  });

  // Load library indexes once and share across lintLibraries and analyzeWikiGraph
  const loadedLibs = loadLibrariesIndexes(env);
  const lintRes = lintLibraries(envInput, {
    lib: options.lib,
    scope: options.scope,
    type: options.type,
    fix: false,
    nowMs: options.nowMs,
    loadedLibs,
  });

  const staleRefresh = [];
  const trashCandidates = [];
  const zombieTasks = [];
  const duplicateFragments = [];

  for (const issue of lintRes.issues) {
    if (issue.rule === "L011" || issue.rule === "L019" || issue.rule === "L022") {
      staleRefresh.push({
        rule: issue.rule,
        lib: issue.lib,
        path: issue.path,
        driftKind: issue.driftKind || null,
        driftRef: issue.driftRef || null,
        message: issue.message,
        suggestedAction: "refresh",
      });
    } else if (
      issue.rule === "L028" &&
      (issue.code === "TICKET_PREFIX_TITLE" || issue.code === "PROCESS_REPORT_TITLE")
    ) {
      staleRefresh.push({
        rule: issue.rule,
        lib: issue.lib,
        path: issue.path,
        driftKind: issue.code,
        driftRef: null,
        message: issue.message,
        suggestedAction: "distill_and_trash",
      });
    } else if (issue.rule === "L023" || issue.rule === "L024" || issue.rule === "L010") {
      trashCandidates.push({
        rule: issue.rule,
        lib: issue.lib,
        path: issue.path,
        stray: Boolean(issue.stray),
        message: issue.message,
        suggestedAction: "trash_entry",
      });
    } else if (issue.rule === "L021") {
      zombieTasks.push({
        rule: issue.rule,
        lib: issue.lib,
        path: issue.path,
        taskId: issue.taskId || path.posix.basename(issue.path),
        updated: issue.updated || null,
        message: issue.message,
        suggestedActions: ["finish", "cancel_task", "trash_task"],
      });
    } else if (issue.rule === "L025" || issue.rule === "L009") {
      duplicateFragments.push({
        rule: issue.rule,
        lib: issue.lib,
        path: issue.path,
        peerPath: issue.peerPath || null,
        similarity: issue.similarity || null,
        message: issue.message,
        suggestedAction: "merge_and_trash",
      });
    }
  }

  const maxPerCategory =
    typeof options.limit === "number" && options.limit > 0 ? Math.trunc(options.limit) : 50;

  const insights = analyzeWikiGraph(loadedLibs, {
    scope: options.scope || null,
    limit: Math.min(maxPerCategory, 20),
  });

  const trashItems = [
    ...(env.global.exists ? listTrashItems(env.global.cacheDir).map((i) => ({ ...i, lib: "global" })) : []),
    ...(env.local?.exists ? listTrashItems(env.local.cacheDir).map((i) => ({ ...i, lib: "local" })) : []),
  ];

  return {
    ok: true,
    mode: "scan",
    staleRefresh: staleRefresh.slice(0, maxPerCategory),
    trashCandidates: trashCandidates.slice(0, maxPerCategory),
    zombieTasks: zombieTasks.slice(0, maxPerCategory),
    duplicateFragments: duplicateFragments.slice(0, maxPerCategory),
    insights,
    trashCount: trashItems.length,
    trashItems: trashItems.slice(0, 20),
    truncated: {
      staleRefresh: Math.max(0, staleRefresh.length - maxPerCategory),
      trashCandidates: Math.max(0, trashCandidates.length - maxPerCategory),
      zombieTasks: Math.max(0, zombieTasks.length - maxPerCategory),
      duplicateFragments: Math.max(0, duplicateFragments.length - maxPerCategory),
    },
    summary: {
      staleRefresh: staleRefresh.length,
      trashCandidates: trashCandidates.length,
      zombieTasks: zombieTasks.length,
      duplicateFragments: duplicateFragments.length,
      trashCount: trashItems.length,
      ...insights.summary,
    },
  };
}

/**
 * Safely execute confirmed GC actions (soft-trash to .wiki/trash/YYYY-MM/, cancel zombie task, or restore).
 * Never hard-deletes files.
 */
export function applyWikiGc({ actions = [], dateStr = todayDateStr() } = {}, envInput = {}) {
  const env = resolveLibraries({
    cwd: envInput.cwd,
    config: envInput.config,
    preloaded: envInput.preloaded,
  });

  if (!Array.isArray(actions) || actions.length === 0) {
    return {
      ok: false,
      error: "Provide at least one confirmed GC action.",
      applied: [],
      errors: ["Provide at least one confirmed GC action."],
    };
  }

  const ym = String(dateStr || todayDateStr()).slice(0, 7);
  const loadedLibs = loadLibrariesIndexes(env);
  const libByKind = new Map(loadedLibs.map((l) => [l.libKind, l]));

  const applied = [];
  const errors = [];
  const touchedLibs = new Set();
  const affectedScopesByLib = new Map();

  const recordScope = (libKind, scope) => {
    if (!scope) return;
    if (!affectedScopesByLib.has(libKind)) affectedScopesByLib.set(libKind, new Set());
    affectedScopesByLib.get(libKind).add(scope);
  };

  for (const act of actions) {
    if (!act || !act.action) continue;

    if (act.action === "cancel_task") {
      if (!act.taskId) {
        errors.push("cancel_task requires taskId");
        continue;
      }
      const res = applyTaskClose({ taskId: act.taskId, cancel: true, dateStr }, envInput);
      if (!res.ok) {
        errors.push(`cancel_task(${act.taskId}): ${res.error}`);
      } else {
        applied.push({ action: "cancel_task", taskId: res.taskId || act.taskId, archivedTo: res.archivedTo });
      }
      continue;
    }

    if (act.action === "trash_task") {
      const globalLib = libByKind.get("global");
      if (!globalLib) {
        errors.push("Global wiki library not found.");
        continue;
      }
      if (!act.taskId) {
        errors.push("trash_task requires taskId");
        continue;
      }
      const found = findTaskDir(globalLib.rootDir, act.taskId);
      if (!found || found.location !== "active") {
        errors.push(`trash_task(${act.taskId}): active task not found`);
        continue;
      }
      const canonicalTaskId = found.taskId;
      const destAbs = uniqueDestPath(path.join(globalLib.cacheDir, "trash", ym, "workspace", "active", canonicalTaskId));
      fs.mkdirSync(path.dirname(destAbs), { recursive: true });
      fs.renameSync(found.dirPath, destAbs);
      const trashRel = normalizePosix(path.relative(path.join(globalLib.cacheDir, "trash"), destAbs));
      touchedLibs.add("global");
      applied.push({
        action: "trash_task",
        taskId: canonicalTaskId,
        from: found.relDir,
        trashPath: trashRel,
        reason: act.reason || "",
      });
      continue;
    }

    if (act.action === "trash_entry") {
      const libErr = validateLibParam(act.lib, { allowAll: false });
      if (libErr) {
        errors.push(`trash_entry: ${libErr}`);
        continue;
      }
      const libKind = act.lib === "local" ? "local" : "global";
      const libObj = libByKind.get(libKind);
      if (!libObj) {
        errors.push(`Library '${libKind}' not found.`);
        continue;
      }
      const relPath = normalizePosix(act.path || "");
      if (!relPath || relPath.startsWith("..") || path.isAbsolute(relPath)) {
        errors.push(`Invalid entry path: '${act.path}'`);
        continue;
      }
      const srcAbs = path.resolve(libObj.rootDir, relPath);
      if (!srcAbs.startsWith(path.resolve(libObj.rootDir) + path.sep) || !fs.existsSync(srcAbs)) {
        errors.push(`trash_entry(${relPath}): file not found in ${libKind} wiki`);
        continue;
      }
      const indexedEntry = libObj.index.entries?.[relPath];
      if (indexedEntry) {
        recordScope(libKind, indexedEntry.scope);
        for (const r of indexedEntry.repos || []) recordScope(libKind, `repo:${r}`);
      }

      const destAbs = uniqueDestPath(path.join(libObj.cacheDir, "trash", ym, relPath));
      fs.mkdirSync(path.dirname(destAbs), { recursive: true });
      fs.renameSync(srcAbs, destAbs);
      const trashRel = normalizePosix(path.relative(path.join(libObj.cacheDir, "trash"), destAbs));
      touchedLibs.add(libKind);
      applied.push({
        action: "trash_entry",
        lib: libKind,
        from: relPath,
        trashPath: trashRel,
        reason: act.reason || "",
      });
      continue;
    }

    if (act.action === "restore") {
      const libErr = validateLibParam(act.lib, { allowAll: false });
      if (libErr) {
        errors.push(`restore: ${libErr}`);
        continue;
      }
      const libKind = act.lib === "local" ? "local" : "global";
      const libObj = libByKind.get(libKind);
      if (!libObj) {
        errors.push(`Library '${libKind}' not found.`);
        continue;
      }
      const trashRel = normalizePosix(act.trashPath || "");
      if (!trashRel || trashRel.startsWith("..") || path.isAbsolute(trashRel)) {
        errors.push(`Invalid trashPath: '${act.trashPath}'`);
        continue;
      }
      const trashRoot = path.resolve(libObj.cacheDir, "trash");
      const srcAbs = path.resolve(trashRoot, trashRel);
      if (!srcAbs.startsWith(trashRoot + path.sep) || !fs.existsSync(srcAbs)) {
        errors.push(`restore(${trashRel}): item not found in trash`);
        continue;
      }
      // Strip leading YYYY-MM/ prefix to compute original target path
      const origRel = trashRel.replace(/^\d{4}-\d{2}\//, "");
      const dstAbs = path.resolve(libObj.rootDir, origRel);
      if (!dstAbs.startsWith(path.resolve(libObj.rootDir) + path.sep)) {
        errors.push(`restore(${trashRel}): resolved target escapes library root`);
        continue;
      }
      if (fs.existsSync(dstAbs)) {
        errors.push(`restore(${trashRel}): destination '${origRel}' already exists`);
        continue;
      }
      fs.mkdirSync(path.dirname(dstAbs), { recursive: true });
      fs.renameSync(srcAbs, dstAbs);
      touchedLibs.add(libKind);
      applied.push({
        action: "restore",
        lib: libKind,
        trashPath: trashRel,
        restoredTo: origRel,
      });
      continue;
    }

    errors.push(`Unknown GC action: '${act.action}'`);
  }

  // Refresh indexes, affected MOCs, _index.md, and append _log.md
  for (const libKind of touchedLibs) {
    const libObj = libByKind.get(libKind);
    if (!libObj) continue;
    const refreshed = loadOrRefreshIndex(libObj.rootDir, {
      libKind,
      localRepoName: libObj.repo || null,
      exclude: env.config.exclude,
      cacheDir: libObj.cacheDir,
    });

    if (env.config.autoUpdateMoc !== false) {
      const scopes = [...(affectedScopesByLib.get(libKind) || [])];
      if (scopes.length > 0) {
        syncAllAffectedMocs(libObj.rootDir, scopes, refreshed.index, env.config, { libKind });
      } else if (libKind === "global") {
        refreshGlobalIndexMd(libObj.rootDir, refreshed.index);
      }
    }

    if (env.config.autoAppendLog !== false) {
      const libApplied = applied.filter((a) => (a.lib || "global") === libKind);
      for (const a of libApplied) {
        const target = a.from || a.restoredTo || a.taskId || "";
        const reason =
          a.action === "trash_entry"
            ? `移入回收站 .wiki/trash/${a.trashPath}${a.reason ? `（${a.reason}）` : ""}`
            : a.action === "trash_task"
              ? `僵尸任务移入回收站 .wiki/trash/${a.trashPath}${a.reason ? `（${a.reason}）` : ""}`
              : a.action === "restore"
                ? `从回收站 .wiki/trash/${a.trashPath} 恢复`
                : a.reason || "";
        appendLogEntry(libObj.rootDir, {
          action: `gc:${a.action}`,
          scope: libKind === "global" ? "global" : `repo:${libObj.repo || "local"}`,
          targetPath: target,
          title: target,
          reason,
        });
      }
    }
  }

  return {
    ok: errors.length === 0,
    mode: "apply",
    applied,
    errors,
  };
}
