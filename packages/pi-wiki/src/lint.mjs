import fs from "node:fs";
import path from "node:path";
import { parseFrontmatter } from "./frontmatter.mjs";
import {
  detectCaseDumpBodySmell,
  detectPolicyViolationTitle,
  entryFileStem,
  hasIllegalFilenameChars,
  normalizeHeadingText,
  normalizePosix,
  normalizeStringArray,
  parseScope,
  renderEntry,
  resolveEntryRelPath,
  sanitizeFilename,
  validateFrontmatter,
  validateOverviewQuality,
} from "./entry.mjs";
import { checkRepoGroundingDrift, readRepoGrounding } from "./grounding.mjs";
import { loadLibrariesIndexes, loadOrRefreshIndex, tokenize } from "./index-store.mjs";
import { detectOverviewModuleDrifts, resolveLibraries } from "./library.mjs";
import { AUTO_INDEX_END, AUTO_INDEX_START, appendLogEntry, refreshGlobalIndexMd, refreshOverviewAutoIndex } from "./moc.mjs";
import { computeBacklinks, resolveLinkTarget } from "./query.mjs";
import { rewriteWikilinksAcrossLibrary } from "./save.mjs";

const TASK_DIR_RE = /^(\d{8})-(\d{2})-([^\s/\\:*?"<>|]{1,20})$/;
const TASK_STATUSES = new Set(["designing", "planned", "in_progress", "verifying", "archived", "cancelled"]);

function ageDays(dateStr, nowMs) {
  if (!dateStr) return 0;
  const parsed = Date.parse(`${dateStr}T00:00:00Z`);
  if (Number.isNaN(parsed)) return 0;
  return (nowMs - parsed) / (1000 * 60 * 60 * 24);
}

function stripAutoIndex(body) {
  const s = String(body || "");
  const start = s.indexOf(AUTO_INDEX_START);
  const end = s.indexOf(AUTO_INDEX_END);
  if (start !== -1 && end !== -1 && end > start) {
    return (s.slice(0, start) + s.slice(end + AUTO_INDEX_END.length)).trim();
  }
  return s.trim();
}

function copyBackupFile(rootDir, relPath, backupRoot) {
  const src = path.join(rootDir, relPath);
  if (!fs.existsSync(src)) return;
  const dst = path.join(backupRoot, relPath);
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
}

function resolveLiteralPathTarget(rawPath, entry, repoRootMap) {
  if (!rawPath || rawPath.includes("*") || rawPath.includes("?")) return null;
  let targetRepo = null;
  let relFile = rawPath;
  const colonIdx = rawPath.indexOf(":");
  if (colonIdx > 0 && !rawPath.startsWith("/") && !/^[A-Za-z]:\//.test(rawPath)) {
    targetRepo = rawPath.slice(0, colonIdx);
    relFile = rawPath.slice(colonIdx + 1);
  } else {
    const parsed = parseScope(entry.scope);
    if (parsed?.kind === "repo") targetRepo = parsed.name;
  }
  const root = targetRepo ? repoRootMap.get(targetRepo) : null;
  if (!root) return null;
  return { targetRepo, relFile, absPath: path.join(root, relFile) };
}

function checkLiteralPaths(entry, repoRootMap) {
  const missing = [];
  for (const rawPath of entry.paths || []) {
    const target = resolveLiteralPathTarget(rawPath, entry, repoRootMap);
    if (target && !fs.existsSync(target.absPath)) {
      missing.push(rawPath);
    }
  }
  return missing;
}

function checkCodeDrift(entry, repoRootMap, codeDriftDays, cacheDir = null) {
  const drifted = [];
  if (entry.status !== "active") return drifted;

  // 0. Content-hash grounding drift (exact, immune to git checkout mtime jitter)
  const groundedCleanPaths = new Set();
  if (entry.type === "overview" && cacheDir) {
    const parsed = parseScope(entry.scope);
    const localRoot = entry.localPath || (parsed?.kind === "repo" ? repoRootMap.get(parsed.name) : null);
    if (parsed?.kind === "repo" && localRoot) {
      const grounding = readRepoGrounding(cacheDir, parsed.name);
      if (grounding) {
        const gDrift = checkRepoGroundingDrift(localRoot, grounding);
        const driftedSet = new Set(gDrift.drifted.map((d) => d.file));
        for (const f of Object.keys(grounding.files || {})) {
          if (!driftedSet.has(f)) groundedCleanPaths.add(f);
        }
        for (const d of gDrift.drifted) {
          const secHint = d.sections?.length ? ` (sections: ${d.sections.join(", ")})` : "";
          const msg =
            d.status === "added_architecture"
              ? `New architecture file added outside grounding baseline: '${d.file}'; run /wiki onboard to recheck and refresh`
              : `Grounded hub file ${d.status}: '${d.file}'${secHint}; run /wiki onboard to recheck and refresh`;
          drifted.push({
            kind: "grounding",
            ref: d.file,
            message: msg,
          });
        }
      }
    }
  }

  // 1. Literal code path mtime drift against entry.updated (skip files already proved clean by SHA-256 grounding)
  const updatedEndMs = entry.updated ? Date.parse(`${entry.updated}T23:59:59Z`) : Number.NaN;
  const thresholdMs = Math.max(0, codeDriftDays) * 24 * 60 * 60 * 1000;
  if (!Number.isNaN(updatedEndMs)) {
    for (const rawPath of entry.paths || []) {
      const target = resolveLiteralPathTarget(rawPath, entry, repoRootMap);
      if (!target || !fs.existsSync(target.absPath)) continue;
      if (groundedCleanPaths.has(normalizePosix(target.relFile))) continue;
      try {
        const st = fs.statSync(target.absPath);
        if (st.mtimeMs > updatedEndMs + thresholdMs) {
          const codeDate = new Date(st.mtimeMs).toISOString().slice(0, 10);
          drifted.push({
            kind: "path",
            ref: rawPath,
            message: `Code drift: '${rawPath}' modified on ${codeDate}, newer than entry updated (${entry.updated})`,
          });
        }
      } catch {
        // ignore stat errors
      }
    }
  }

  // 2. Overview logical module directory drift
  if (entry.type === "overview" && Array.isArray(entry.modules) && entry.modules.length > 0) {
    const parsed = parseScope(entry.scope);
    const localRoot = entry.localPath || (parsed?.kind === "repo" ? repoRootMap.get(parsed.name) : null);
    if (localRoot) {
      drifted.push(...detectOverviewModuleDrifts(localRoot, entry));
    }
  }

  return drifted;
}

function findStrayMarkdownFiles(libObj, excludeList) {
  const stray = [];
  const indexed = new Set(Object.keys(libObj.index.entries || {}).map((p) => normalizePosix(p)));
  const excludeSet = new Set([...(excludeList || []), "assets", "trash", "workspace", "raw"]);
  const skipRootFiles = new Set(["_index.md", "_log.md", "_schema.md"]);

  const walk = (absDir, relPrefix) => {
    let entries;
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const d of entries) {
      if (d.name.startsWith(".")) continue;
      if (!relPrefix && excludeSet.has(d.name)) continue;
      if (d.isDirectory() && excludeSet.has(d.name)) continue;
      const rel = normalizePosix(relPrefix ? `${relPrefix}/${d.name}` : d.name);
      const abs = path.join(absDir, d.name);
      if (d.isDirectory()) {
        walk(abs, rel);
      } else if (d.isFile() && d.name.endsWith(".md")) {
        if (!relPrefix && skipRootFiles.has(d.name)) continue;
        if (!indexed.has(rel)) {
          stray.push(rel);
        }
      }
    }
  };

  walk(libObj.rootDir, "");
  return stray;
}

const FNV_OFFSET_64 = 0xcbf29ce484222325n;
const FNV_PRIME_64 = 0x100000001b3n;
const MASK_64 = 0xffffffffffffffffn;

function fnv1a64(str) {
  let h = FNV_OFFSET_64;
  for (let i = 0; i < str.length; i++) {
    h ^= BigInt(str.charCodeAt(i));
    h = (h * FNV_PRIME_64) & MASK_64;
  }
  return h;
}

function computeBodySimHash(body) {
  const clean = stripAutoIndex(body);
  if (clean.length < 120) return null;
  const tokens = tokenize(clean);
  if (tokens.length < 20) return null;
  const weights = new Int32Array(64);
  const tf = new Map();
  for (const t of tokens) tf.set(t, (tf.get(t) || 0) + 1);
  for (const [tok, count] of tf.entries()) {
    const h = fnv1a64(tok);
    const w = Math.min(5, count);
    for (let bit = 0; bit < 64; bit++) {
      if ((h >> BigInt(bit)) & 1n) weights[bit] += w;
      else weights[bit] -= w;
    }
  }
  let fp = 0n;
  for (let bit = 0; bit < 64; bit++) {
    if (weights[bit] > 0) fp |= 1n << BigInt(bit);
  }
  return fp;
}

function hammingDistance64(a, b) {
  let x = a ^ b;
  let dist = 0;
  while (x > 0n) {
    x &= x - 1n;
    dist++;
  }
  return dist;
}

const RATIONALE_CUE_RE =
  /(?:因为|原因|决策|方案|约束|限制|注意|风险|踩坑|坑|回滚|幂等|超时|重试|架构|链路|触发|依赖|对比|选择|为什么|结论|建议|背景|原理|设计|because|decision|rationale|constraint|trade-?off|pitfall|fallback|why|must|should|avoid)/i;

function isLikelyCodeRecap(entry, body) {
  if (!["design", "decision", "note"].includes(entry.type)) return false;
  const clean = stripAutoIndex(body).replace(/```[\s\S]*?```/g, " ");
  if (clean.length < 180) return false;
  if (RATIONALE_CUE_RE.test(clean)) return false;
  const words = clean.split(/[\s,;:()\[\]{}|`"'，。、：；（）]+/).filter(Boolean);
  if (words.length < 12) return false;
  let codeLike = 0;
  for (const w of words) {
    if (
      /^[a-z]+[A-Z][A-Za-z0-9]*$/.test(w) || // camelCase
      /^[A-Z][a-z0-9]+[A-Z][A-Za-z0-9]*$/.test(w) || // PascalCase
      /^[A-Za-z_][A-Za-z0-9_]*\.[A-Za-z_][A-Za-z0-9_]*$/.test(w) || // foo.bar
      /[a-zA-Z0-9]+\/[a-zA-Z0-9_.-]+/.test(w) || // file/path
      /^[a-z]+_[a-z0-9_]+$/.test(w) // snake_case
    ) {
      codeLike++;
    }
  }
  return codeLike / words.length >= 0.45;
}

function targetHeadingExists(targetEntry, anchorText) {
  const targetNorm = normalizeHeadingText(anchorText);
  if (!targetNorm) return true;
  const headings = targetEntry.headings || [];
  for (const h of headings) {
    const hNorm = normalizeHeadingText(h);
    if (hNorm === targetNorm) return true;
    const withoutParen = hNorm.replace(/\s*\([^()]*\)\s*$/, "").trim();
    if (withoutParen === targetNorm) return true;
    const parenInner = /\(([^()]*)\)\s*$/.exec(hNorm)?.[1]?.trim();
    if (parenInner && parenInner === targetNorm) return true;
  }
  return false;
}

function entryMetadataTokens(entry) {
  return new Set(
    tokenize(
      [
        entry.title || "",
        ...(entry.aliases || []),
        ...(entry.tags || []),
        ...(entry.modules || []),
        ...(entry.entities || []),
      ].join(" ")
    )
  );
}

function computeTokenSetSimilarity(tokA, tokB) {
  if (tokA.size === 0 || tokB.size === 0) return 0;
  const [small, large] = tokA.size <= tokB.size ? [tokA, tokB] : [tokB, tokA];
  let inter = 0;
  for (const t of small) {
    if (large.has(t)) inter++;
  }
  if (inter === 0) return 0;
  const union = tokA.size + tokB.size - inter;
  const jaccard = union > 0 ? inter / union : 0;
  const containment = inter / small.size;
  return Math.round(Math.max(jaccard, containment * 0.85) * 100) / 100;
}

/**
 * Scalable L025 duplicate-fragment detector:
 * - Precomputes token sets once per entry.
 * - Uses an inverted token index ordered by ascending DF to gather bounded candidates per entry (O(N * K)).
 * - Keeps at most top-1 best peer per entry (deduplicated) and caps pairs emitted per scope.
 */
function findScopeDuplicatePairs(list, simThreshold, { maxCandidatesPerEntry = 48, maxPairsPerScope = 20 } = {}) {
  const n = list.length;
  if (n < 2) return { pairs: [], truncated: 0 };

  const tokenSets = list.map((item) => entryMetadataTokens(item.entry));
  const postings = new Map(); // token -> number[]
  for (let i = 0; i < n; i++) {
    for (const tok of tokenSets[i]) {
      let arr = postings.get(tok);
      if (!arr) {
        arr = [];
        postings.set(tok, arr);
      }
      arr.push(i);
    }
  }

  const pairMap = new Map(); // "i:j" -> { i, j, sim }
  for (let i = 0; i < n; i++) {
    const tokI = tokenSets[i];
    if (tokI.size === 0) continue;

    // Sort this entry's tokens from rarest to most frequent for high-precision candidate recall
    const sortedTokens = [...tokI].sort(
      (a, b) => (postings.get(a)?.length || 0) - (postings.get(b)?.length || 0)
    );

    const candidates = new Set();
    for (const tok of sortedTokens) {
      const listForTok = postings.get(tok);
      if (!listForTok || listForTok.length <= 1) continue;
      // Walk a bounded window around index i for dense posting lists so every entry still gets nearby peers
      if (listForTok.length <= maxCandidatesPerEntry) {
        for (const j of listForTok) {
          if (j !== i) candidates.add(j);
          if (candidates.size >= maxCandidatesPerEntry) break;
        }
      } else {
        const step = Math.max(1, Math.floor(listForTok.length / maxCandidatesPerEntry));
        for (let idx = 0; idx < listForTok.length && candidates.size < maxCandidatesPerEntry; idx += step) {
          const j = listForTok[idx];
          if (j !== i) candidates.add(j);
        }
      }
      if (candidates.size >= maxCandidatesPerEntry) break;
    }

    let bestJ = -1;
    let bestSim = 0;
    const a = list[i];
    for (const j of candidates) {
      const b = list[j];
      // Same exact title already reported by L009
      if (a.entry.type === b.entry.type && a.entry.title.toLowerCase() === b.entry.title.toLowerCase()) continue;
      const sim = computeTokenSetSimilarity(tokI, tokenSets[j]);
      if (sim >= simThreshold && sim > bestSim) {
        bestSim = sim;
        bestJ = j;
      }
    }

    if (bestJ !== -1) {
      const lo = Math.min(i, bestJ);
      const hi = Math.max(i, bestJ);
      const key = `${lo}:${hi}`;
      const existing = pairMap.get(key);
      if (!existing || bestSim > existing.sim) {
        pairMap.set(key, { i: lo, j: hi, sim: bestSim });
      }
    }
  }

  const allPairs = [...pairMap.values()].sort((a, b) => b.sim - a.sim || a.i - b.i || a.j - b.j);
  if (allPairs.length <= maxPairsPerScope) {
    return { pairs: allPairs, truncated: 0 };
  }
  return {
    pairs: allPairs.slice(0, maxPairsPerScope),
    truncated: allPairs.length - maxPairsPerScope,
  };
}

function lintWorkspaceTasks(globalRoot, loadedLibs, { staleTaskDays = 14, nowMs = Date.now() } = {}) {
  const issues = [];
  const fixableMoves = [];
  const daySeqMap = new Map(); // yyyyMMdd-NN -> [relDir...]

  const inspectDir = (parentRel, isArchive) => {
    const parentAbs = path.join(globalRoot, parentRel);
    if (!fs.existsSync(parentAbs)) return;
    let dirs;
    try {
      dirs = fs.readdirSync(parentAbs, { withFileTypes: true });
    } catch {
      return;
    }

    for (const d of dirs) {
      if (!d.isDirectory() || d.name.startsWith(".")) continue;
      const relDir = `${parentRel}/${d.name}`;
      const absDir = path.join(parentAbs, d.name);

      const m = TASK_DIR_RE.exec(d.name);
      if (!m) {
        issues.push({
          rule: "L013",
          severity: "error",
          lib: "global",
          path: relDir,
          message: `Task directory '${d.name}' does not match yyyyMMdd-NN-任务名 (<=20 chars, no spaces/punctuation)`,
        });
      } else {
        const key = `${m[1]}-${m[2]}`;
        if (!daySeqMap.has(key)) daySeqMap.set(key, []);
        daySeqMap.get(key).push(relDir);
      }

      // Check task card
      let children;
      try {
        children = fs.readdirSync(absDir, { withFileTypes: true });
      } catch {
        continue;
      }
      const card =
        children.find((e) => e.isFile() && e.name.endsWith("-任务卡.md")) ||
        children.find((e) => e.isFile() && e.name === "_task.md");
      if (!card) {
        issues.push({
          rule: "L014",
          severity: "error",
          lib: "global",
          path: relDir,
          message: "Task directory missing task card (*-任务卡.md)",
        });
        continue;
      }

      const cardRel = `${relDir}/${card.name}`;
      const parsed = parseFrontmatter(fs.readFileSync(path.join(absDir, card.name), "utf8"));
      if (parsed.parseError) {
        issues.push({
          rule: "L014",
          severity: "error",
          lib: "global",
          path: cardRel,
          message: `Task card frontmatter parse error: ${parsed.parseError}`,
        });
        continue;
      }
      const fm = parsed.data || {};
      const missingFields = ["task_id", "title", "status", "created", "updated"].filter(
        (k) => typeof fm[k] !== "string" || !fm[k].trim()
      );
      if (missingFields.length > 0) {
        issues.push({
          rule: "L014",
          severity: "error",
          lib: "global",
          path: cardRel,
          message: `Task card missing required fields: ${missingFields.join(", ")}`,
        });
      }
      if (fm.status && !TASK_STATUSES.has(fm.status)) {
        issues.push({
          rule: "L014",
          severity: "error",
          lib: "global",
          path: cardRel,
          message: `Task card has invalid status '${fm.status}'`,
        });
      }

      // L015: archived task promoted_to points to missing entry
      if (isArchive && fm.status === "archived" && Array.isArray(fm.promoted_to)) {
        for (const target of fm.promoted_to) {
          const resolved = resolveLinkTarget(target, { lib: "global" }, loadedLibs);
          if (resolved.status !== "found") {
            issues.push({
              rule: "L015",
              severity: "warning",
              lib: "global",
              path: cardRel,
              message: `Archived task promoted_to target does not exist: '${target}'`,
            });
          }
        }
      }

      // L016: active task has status archived/cancelled
      if (!isArchive && (fm.status === "archived" || fm.status === "cancelled")) {
        const ym = typeof fm.created === "string" && /^\d{4}-\d{2}/.test(fm.created)
          ? fm.created.slice(0, 7)
          : m
            ? `${m[1].slice(0, 4)}-${m[1].slice(4, 6)}`
            : "unknown";
        issues.push({
          rule: "L016",
          severity: "warning",
          fixable: true,
          lib: "global",
          path: relDir,
          message: `Task in workspace/active has terminal status '${fm.status}'; should be moved to workspace/archive/${ym}/${d.name}`,
        });
        fixableMoves.push({ fromRel: relDir, toRel: `workspace/archive/${ym}/${d.name}` });
      }

      // L021: zombie active task untouched for > staleTaskDays
      if (
        !isArchive &&
        fm.status !== "archived" &&
        fm.status !== "cancelled" &&
        ageDays(fm.updated || fm.created, nowMs) > staleTaskDays
      ) {
        issues.push({
          rule: "L021",
          severity: "warning",
          lib: "global",
          path: relDir,
          taskId: fm.task_id || d.name,
          updated: fm.updated || fm.created,
          message: `Zombie active task '${fm.task_id || d.name}' untouched for > ${staleTaskDays} days (updated: ${fm.updated || fm.created}); run /wiki finish, cancel, or /wiki clean`,
        });
      }
    }
  };

  inspectDir("workspace/active", false);

  const archiveRoot = path.join(globalRoot, "workspace", "archive");
  if (fs.existsSync(archiveRoot)) {
    for (const ymDir of fs.readdirSync(archiveRoot, { withFileTypes: true })) {
      if (ymDir.isDirectory() && !ymDir.name.startsWith(".")) {
        inspectDir(`workspace/archive/${ymDir.name}`, true);
      }
    }
  }

  for (const [key, dirs] of daySeqMap.entries()) {
    if (dirs.length > 1) {
      for (const dir of dirs) {
        issues.push({
          rule: "L013",
          severity: "error",
          lib: "global",
          path: dir,
          message: `Duplicate task sequence number '${key}' across: ${dirs.join(", ")}`,
        });
      }
    }
  }

  return { issues, fixableMoves };
}

/**
 * Run governance rules L001-L025 across libraries with optional safe auto-fix + wikilink rewrite.
 */
export function lintLibraries(envInput = {}, options = {}) {
  const {
    lib,
    scope: scopeFilter,
    type: typeFilter,
    fix = false,
    fixFilenames = "none",
    limit = null,
    maxDuplicatePairsPerScope = 20,
    nowMs = Date.now(),
    loadedLibs: preloadedLibs = null,
  } = options;
  const env = resolveLibraries({
    cwd: envInput.cwd,
    config: envInput.config,
    preloaded: envInput.preloaded,
  });

  const loadedLibs = preloadedLibs || loadLibrariesIndexes(env);
  const targetLibs = loadedLibs.filter((l) => !lib || lib === "all" || l.libKind === lib);

  const issues = [];
  const plannedFixes = []; // { libObj, kind, ... }
  const staleDays = env.config.staleDays ?? 90;
  const staleTaskDays = env.config.staleTaskDays ?? 14;
  const staleDraftDays = env.config.staleDraftDays ?? 14;
  const trashDeprecatedDays = env.config.trashDeprecatedDays ?? 90;
  const codeDriftDays = env.config.codeDriftDays ?? 7;
  const simThreshold = env.config.similarityThreshold ?? 0.65;

  // Build repoName -> local root path map & overview repo set for cross-repo checks
  const repoRootMap = new Map();
  const documentedOverviewRepos = new Set();
  if (env.currentRepo && env.repoRoot) {
    repoRootMap.set(env.currentRepo, env.repoRoot);
  }
  for (const libObj of loadedLibs) {
    for (const entry of Object.values(libObj.index.entries || {})) {
      if (entry.type === "overview") {
        const ps = parseScope(entry.scope);
        if (ps?.kind === "repo") {
          documentedOverviewRepos.add(ps.name.toLowerCase());
          if (entry.localPath && fs.existsSync(entry.localPath) && !repoRootMap.has(ps.name)) {
            repoRootMap.set(ps.name, entry.localPath);
          }
        }
      }
    }
  }

  for (const libObj of targetLibs) {
    const titleBuckets = new Map(); // `${scope}|${type}|${titleLower}` -> relPath[]
    const scopeActiveCounts = new Map(); // scope -> { count, hasOverview }
    const activeEntriesByScope = new Map(); // scope -> [{ relPath, entry }]

    for (const [relPath, entry] of Object.entries(libObj.index.entries || {})) {
      if (scopeFilter && entry.scope !== scopeFilter) continue;
      if (typeFilter && entry.type !== typeFilter) continue;

      const absPath = path.join(libObj.rootDir, relPath);
      const raw = fs.readFileSync(absPath, "utf8");
      const parsed = parseFrontmatter(raw);

      // Track scope counts for L020
      const ps = parseScope(entry.scope);
      if (ps && ps.kind !== "global") {
        if (!scopeActiveCounts.has(entry.scope)) {
          scopeActiveCounts.set(entry.scope, { count: 0, hasOverview: false });
        }
        const st = scopeActiveCounts.get(entry.scope);
        if (entry.type === "overview") st.hasOverview = true;
        else if (entry.status === "active") st.count++;
      }

      // L005: frontmatter parse error
      if (parsed.parseError) {
        issues.push({
          rule: "L005",
          severity: "error",
          lib: libObj.libKind,
          path: relPath,
          message: `Frontmatter parse error: ${parsed.parseError}`,
        });
        continue;
      }

      // L001, L002, L003, L004, L017, L018
      const fmIssues = validateFrontmatter(parsed.data, {
        relPath,
        libKind: libObj.libKind,
        localRepoName: libObj.repo || null,
      });
      let hasL002 = false;
      for (const fi of fmIssues) {
        if (fi.rule === "L002") hasL002 = true;
        issues.push({ ...fi, lib: libObj.libKind, path: relPath });
      }

      // L006 & L007: filename checks on non-overview entries
      let hasL006 = false;
      let hasL007 = false;
      let currentStem = "";
      if (entry.type !== "overview") {
        currentStem = entryFileStem(relPath);
        const expectedStem = sanitizeFilename(entry.title, entry.created);
        if (hasIllegalFilenameChars(currentStem)) {
          hasL006 = true;
          issues.push({
            rule: "L006",
            severity: "warning",
            fixable: true,
            lib: libObj.libKind,
            path: relPath,
            message: `Filename '${currentStem}.md' contains illegal characters or whitespace`,
          });
        } else if (expectedStem && currentStem !== expectedStem) {
          hasL007 = true;
          issues.push({
            rule: "L007",
            severity: "warning",
            fixable: fixFilenames === "rename-file" || fixFilenames === "sync-title",
            lib: libObj.libKind,
            path: relPath,
            message: `Filename '${currentStem}.md' does not match frontmatter title '${entry.title}' (expected '${expectedStem}.md'; external rename preserved unless fixFilenames='rename-file'|'sync-title')`,
          });
        }
      }

      if ((hasL002 || hasL006 || (hasL007 && fixFilenames === "rename-file")) && parseScope(parsed.data.scope)) {
        try {
          const targetRel = resolveEntryRelPath({
            scope: parsed.data.scope,
            type: parsed.data.type,
            title: parsed.data.title,
            created: parsed.data.created,
            libKind: libObj.libKind,
          });
          if (targetRel !== relPath) {
            plannedFixes.push({
              kind: "relocate",
              libObj,
              oldRelPath: relPath,
              newRelPath: targetRel,
              oldTitle: entry.title,
              newTitle: parsed.data.title,
              oldScope: entry.scope,
              newScope: parsed.data.scope,
              rule: hasL002 ? "L002" : hasL006 ? "L006" : "L007",
            });
          }
        } catch {
          // cannot auto-fix invalid scope/type
        }
      } else if (hasL007 && fixFilenames === "sync-title" && currentStem) {
        plannedFixes.push({
          kind: "sync_title",
          libObj,
          relPath,
          oldTitle: entry.title,
          newTitle: currentStem,
          rule: "L007",
        });
      }

      // L008: broken or ambiguous wikilinks + cross-page broken heading anchors
      const linkRefs = (entry.rawLinks?.length ? entry.rawLinks : entry.links || []).filter(
        (r) => r && !String(r).startsWith("#")
      );
      for (const rawLink of linkRefs) {
        const res = resolveLinkTarget(
          rawLink,
          { lib: libObj.libKind, scope: entry.scope, repos: entry.repos },
          loadedLibs
        );
        if (res.status === "missing") {
          const cleanRef = normalizePosix(rawLink.split("#")[0]);
          const isNonIndexedProvenance =
            (cleanRef.startsWith("workspace/") || cleanRef.startsWith("raw/")) &&
            (fs.existsSync(path.join(libObj.rootDir, cleanRef)) ||
              fs.existsSync(path.join(libObj.rootDir, `${cleanRef}.md`)));
          if (isNonIndexedProvenance) {
            issues.push({
              rule: "L008",
              severity: "info",
              lib: libObj.libKind,
              path: relPath,
              message: `Link [[${rawLink}]] points to non-indexed workspace/raw provenance; prefer placing it in frontmatter 'sources' instead of 'links'.`,
            });
          } else {
            issues.push({
              rule: "L008",
              severity: "warning",
              lib: libObj.libKind,
              path: relPath,
              message: `Broken wikilink: [[${rawLink}]]`,
            });
          }
        } else if (res.status === "ambiguous") {
          issues.push({
            rule: "L008",
            severity: "warning",
            lib: libObj.libKind,
            path: relPath,
            message: `Ambiguous wikilink [[${rawLink}]] matches: ${res.candidates.map((c) => c.relPath).join(", ")}`,
          });
        } else if (res.status === "found") {
          // L027: active entry references a deprecated entry
          if (entry.status === "active" && res.target.entry.status === "deprecated") {
            const supHint = res.target.entry.supersededBy
              ? `; superseded by '${res.target.entry.supersededBy}'`
              : "";
            issues.push({
              rule: "L027",
              severity: "warning",
              lib: libObj.libKind,
              path: relPath,
              targetPath: res.target.relPath,
              supersededBy: res.target.entry.supersededBy || null,
              message: `Active entry references deprecated entry [[${rawLink}]] ('${res.target.entry.title}')${supHint}`,
            });
          }
          if (rawLink.includes("#")) {
            // Check cross-page heading anchor unless the full rawLink matched a literal title containing '#'
            const matchedLiteralTitle =
              (res.target.entry.title || "").toLowerCase() === rawLink.toLowerCase() ||
              (res.target.entry.aliases || []).some((a) => a.toLowerCase() === rawLink.toLowerCase());
            if (!matchedLiteralTitle) {
              const hashIdx = rawLink.indexOf("#");
              const anchorPart = rawLink.slice(hashIdx + 1).trim();
              if (anchorPart && !anchorPart.startsWith("^") && !targetHeadingExists(res.target.entry, anchorPart)) {
                issues.push({
                  rule: "L008",
                  severity: "warning",
                  lib: libObj.libKind,
                  path: relPath,
                  message: `Broken wikilink anchor: [[${rawLink}]] (heading '${anchorPart}' not found in '${res.target.relPath}')`,
                });
              }
            }
          }
        }
      }

      // L009: duplicate title within same (lib, scope, type)
      if (entry.type !== "overview") {
        const bucketKey = `${entry.scope}|${entry.type}|${entry.title.toLowerCase()}`;
        if (!titleBuckets.has(bucketKey)) titleBuckets.set(bucketKey, []);
        titleBuckets.get(bucketKey).push(relPath);
      }

      // L010: empty body (outside overview auto-index skeleton)
      if (entry.type !== "overview" && stripAutoIndex(parsed.body) === "") {
        issues.push({
          rule: "L010",
          severity: "warning",
          lib: libObj.libKind,
          path: relPath,
          message: "Entry body is empty",
        });
      }

      // L011: stale non-evergreen active entry
      if (!entry.evergreen && entry.status === "active" && ageDays(entry.updated, nowMs) > staleDays) {
        issues.push({
          rule: "L011",
          severity: "info",
          lib: libObj.libKind,
          path: relPath,
          message: `Entry has not been updated for more than ${staleDays} days (updated: ${entry.updated})`,
        });
      }

      // L012: orphan entry (no backlinks and <= 1 tag, excluding overview)
      if (entry.type !== "overview" && (entry.tags || []).length <= 1) {
        const backlinks = computeBacklinks(libObj.libKind, relPath, loadedLibs);
        if (backlinks.length === 0) {
          issues.push({
            rule: "L012",
            severity: "info",
            lib: libObj.libKind,
            path: relPath,
            message: "Orphan entry: no incoming links and <= 1 tag",
          });
        }
      }

      // L019: literal paths or overview local_path missing
      const missingPaths = checkLiteralPaths(entry, repoRootMap);
      for (const mp of missingPaths) {
        issues.push({
          rule: "L019",
          severity: "warning",
          lib: libObj.libKind,
          path: relPath,
          message: `Referenced literal code path does not exist in repo: '${mp}'`,
        });
      }
      if (entry.type === "overview" && entry.localPath && !fs.existsSync(entry.localPath)) {
        issues.push({
          rule: "L019",
          severity: "warning",
          lib: libObj.libKind,
          path: relPath,
          message: `Overview local_path does not exist: '${entry.localPath}'`,
        });
      }

      // L022: code drift (grounding hash drift, modified code paths newer than doc updated, or missing overview modules)
      const drifts = checkCodeDrift(entry, repoRootMap, codeDriftDays, libObj.cacheDir);
      for (const dr of drifts) {
        issues.push({
          rule: "L022",
          severity: "warning",
          lib: libObj.libKind,
          path: relPath,
          driftKind: dr.kind,
          driftRef: dr.ref,
          message: dr.message,
        });
      }

      // L026: overview deterministic quality checks + cardless depends_on hint
      if (entry.type === "overview" && entry.status === "active") {
        const ovWarnings = validateOverviewQuality(parsed.data, parsed.body);
        for (const qw of ovWarnings) {
          issues.push({
            rule: "L026",
            severity: qw.severity,
            code: qw.code,
            lib: libObj.libKind,
            path: relPath,
            message: qw.message,
          });
        }
        for (const rawDep of entry.dependsOn || []) {
          const depRepo = String(rawDep || "").split("/")[0].trim().toLowerCase();
          if (depRepo && !documentedOverviewRepos.has(depRepo)) {
            issues.push({
              rule: "L026",
              severity: "info",
              code: "OV_CARDLESS_DEPENDENCY",
              lib: libObj.libKind,
              path: relPath,
              message: `depends_on '${rawDep}' has no overview card in wiki; consider creating a lightweight role: dependency card.`,
            });
          }
        }
      }

      // L028: low-noise heuristic for pure code-recap entries AND non-evergreen ticket/report/case-dump entries
      if (entry.status === "active") {
        const titlePolicy = detectPolicyViolationTitle(entry.title, entry.type);
        if (titlePolicy) {
          issues.push({
            rule: "L028",
            severity: "warning",
            code: titlePolicy.code,
            lib: libObj.libKind,
            path: relPath,
            message: `${titlePolicy.message} Distill durable conclusions into topic/_overview and trash via /wiki clean.`,
          });
        } else {
          const caseSmell = detectCaseDumpBodySmell(parsed.body, entry.type);
          if (caseSmell) {
            issues.push({
              rule: "L028",
              severity: "info",
              code: "CASE_DUMP_BODY",
              lib: libObj.libKind,
              path: relPath,
              message: caseSmell,
            });
          } else if (isLikelyCodeRecap(entry, parsed.body)) {
            issues.push({
              rule: "L028",
              severity: "info",
              lib: libObj.libKind,
              path: relPath,
              message:
                "Possible code-recap entry: high code-identifier density without rationale/decision/constraint cues; verify durable value.",
            });
          }
        }
      }

      // L023: deprecated entry older than trashDeprecatedDays
      if (entry.status === "deprecated" && ageDays(entry.updated || entry.created, nowMs) > trashDeprecatedDays) {
        issues.push({
          rule: "L023",
          severity: "info",
          lib: libObj.libKind,
          path: relPath,
          updated: entry.updated || entry.created,
          message: `Deprecated entry older than ${trashDeprecatedDays} days (updated: ${entry.updated || entry.created}); eligible to move to .wiki/trash via /wiki clean`,
        });
      }

      // L024 (part A): stale draft untouched for > staleDraftDays
      if (entry.status === "draft" && ageDays(entry.updated || entry.created, nowMs) > staleDraftDays) {
        issues.push({
          rule: "L024",
          severity: "warning",
          lib: libObj.libKind,
          path: relPath,
          updated: entry.updated || entry.created,
          message: `Stale draft untouched for > ${staleDraftDays} days (updated: ${entry.updated || entry.created}); promote to active or trash via /wiki clean`,
        });
      }

      // Track active regular entries per scope for L025 duplicate fragment & body SimHash detection
      if (entry.status === "active" && entry.type !== "overview") {
        if (!activeEntriesByScope.has(entry.scope)) activeEntriesByScope.set(entry.scope, []);
        activeEntriesByScope.get(entry.scope).push({
          relPath,
          entry,
          bodySimHash: computeBodySimHash(parsed.body),
        });
      }
    }

    // L024 (part B): stray unindexed markdown files outside structured wiki folders
    if (!scopeFilter && !typeFilter) {
      const strayFiles = findStrayMarkdownFiles(libObj, env.config.exclude);
      for (const strayRel of strayFiles) {
        issues.push({
          rule: "L024",
          severity: "warning",
          lib: libObj.libKind,
          path: strayRel,
          stray: true,
          message: `Stray markdown file outside indexed wiki structure: '${strayRel}'; file properly via wiki_save or move to .wiki/trash via /wiki clean`,
        });
      }
    }

    // L025: similar/redundant active entries within same scope (scalable inverted-index Top-N + body SimHash)
    for (const [sc, list] of activeEntriesByScope.entries()) {
      const { pairs, truncated } = findScopeDuplicatePairs(list, simThreshold, {
        maxPairsPerScope: maxDuplicatePairsPerScope,
      });
      const flaggedPairKeys = new Set();
      for (const { i, j, sim } of pairs) {
        const a = list[i];
        const b = list[j];
        flaggedPairKeys.add(`${i}:${j}`);
        issues.push({
          rule: "L025",
          severity: "info",
          lib: libObj.libKind,
          path: a.relPath,
          peerPath: b.relPath,
          similarity: sim,
          message: `Similar active entries in '${sc}' (similarity=${sim}): '${a.entry.title}' (${a.relPath}) <-> '${b.entry.title}' (${b.relPath}); consider merging`,
        });
      }
      if (truncated > 0) {
        issues.push({
          rule: "L025",
          severity: "info",
          lib: libObj.libKind,
          path: sc,
          truncatedCount: truncated,
          message: `Scope '${sc}' has ${truncated} additional similar-entry pair(s) omitted (showing top ${pairs.length}); filter by scope/type to inspect further`,
        });
      }

      // Body SimHash near-duplicate check (catches copy-pasted bodies with completely different titles/tags)
      const withHash = list
        .map((item, idx) => ({ idx, item }))
        .filter((x) => x.item.bodySimHash !== null);
      if (withHash.length >= 2 && withHash.length <= 200) {
        let bodyDupCount = 0;
        for (let aIdx = 0; aIdx < withHash.length && bodyDupCount < maxDuplicatePairsPerScope; aIdx++) {
          for (let bIdx = aIdx + 1; bIdx < withHash.length && bodyDupCount < maxDuplicatePairsPerScope; bIdx++) {
            const lo = withHash[aIdx].idx;
            const hi = withHash[bIdx].idx;
            if (flaggedPairKeys.has(`${lo}:${hi}`)) continue;
            const dist = hammingDistance64(withHash[aIdx].item.bodySimHash, withHash[bIdx].item.bodySimHash);
            if (dist <= 6) {
              bodyDupCount++;
              const a = withHash[aIdx].item;
              const b = withHash[bIdx].item;
              issues.push({
                rule: "L025",
                severity: "info",
                lib: libObj.libKind,
                path: a.relPath,
                peerPath: b.relPath,
                bodySimHashDistance: dist,
                message: `Near-duplicate body content in '${sc}' (simhash_dist=${dist}): '${a.entry.title}' (${a.relPath}) <-> '${b.entry.title}' (${b.relPath}); consider merging`,
              });
            }
          }
        }
      }
    }

    // Emit L009 duplicates
    for (const [, paths] of titleBuckets.entries()) {
      if (paths.length > 1) {
        for (const p of paths) {
          issues.push({
            rule: "L009",
            severity: "warning",
            lib: libObj.libKind,
            path: p,
            message: `Duplicate title in same scope/type: ${paths.join(", ")}`,
          });
        }
      }
    }

    // Emit L020 missing _overview.md when >= 3 active regular entries
    for (const [sc, info] of scopeActiveCounts.entries()) {
      if (info.count >= 3 && !info.hasOverview) {
        issues.push({
          rule: "L020",
          severity: "info",
          fixable: true,
          lib: libObj.libKind,
          path: sc,
          message: `Scope '${sc}' has ${info.count} active entries but no _overview.md`,
        });
        plannedFixes.push({ kind: "create_overview", libObj, scope: sc, rule: "L020" });
      }
    }

    // Workspace task checks L013-L016, L021 on global lib
    if (libObj.libKind === "global") {
      const ws = lintWorkspaceTasks(libObj.rootDir, loadedLibs, { staleTaskDays, nowMs });
      issues.push(...ws.issues);
      for (const mv of ws.fixableMoves) {
        plannedFixes.push({ kind: "archive_task", libObj, ...mv, rule: "L016" });
      }
    }
  }

  // Apply safe auto-fixes if requested
  const fixed = [];
  let backupDir = null;

  if (fix && plannedFixes.length > 0) {
    const ts = new Date().toISOString().replace(/[:.]/g, "-");
    const byLib = new Map();
    for (const f of plannedFixes) {
      if (!byLib.has(f.libObj)) byLib.set(f.libObj, []);
      byLib.get(f.libObj).push(f);
    }

    for (const [libObj, libFixes] of byLib.entries()) {
      const libBackup = path.join(libObj.cacheDir, "backup", ts);
      fs.mkdirSync(libBackup, { recursive: true });
      if (!backupDir) backupDir = libBackup;

      // Backup all conclusion markdown files before relocating & rewriting links
      for (const relPath of Object.keys(libObj.index.entries || {})) {
        copyBackupFile(libObj.rootDir, relPath, libBackup);
      }

      const renames = [];
      for (const f of libFixes) {
        if (f.kind === "relocate") {
          const srcAbs = path.join(libObj.rootDir, f.oldRelPath);
          const dstAbs = path.join(libObj.rootDir, f.newRelPath);
          if (!fs.existsSync(srcAbs) || fs.existsSync(dstAbs)) continue;
          fs.mkdirSync(path.dirname(dstAbs), { recursive: true });
          fs.renameSync(srcAbs, dstAbs);
          renames.push(f);
          fixed.push({ rule: f.rule, lib: libObj.libKind, from: f.oldRelPath, to: f.newRelPath });
        } else if (f.kind === "sync_title") {
          const absPath = path.join(libObj.rootDir, f.relPath);
          if (!fs.existsSync(absPath)) continue;
          const rawFile = fs.readFileSync(absPath, "utf8");
          const parsedFile = parseFrontmatter(rawFile);
          if (parsedFile.parseError) continue;
          const nextData = { ...parsedFile.data, title: f.newTitle };
          const prevAliases = normalizeStringArray(parsedFile.data.aliases);
          if (f.oldTitle && f.oldTitle !== f.newTitle && !prevAliases.includes(f.oldTitle)) {
            nextData.aliases = [...prevAliases, f.oldTitle];
          }
          const rendered = renderEntry(nextData, parsedFile.body, {
            keyOrder: parsedFile.keyOrder,
            rawBlocks: parsedFile.rawBlocks,
            rawFieldBlocks: parsedFile.rawFieldBlocks,
            originalData: parsedFile.originalData,
            trailingComments: parsedFile.trailingComments,
          });
          fs.writeFileSync(absPath, rendered, "utf8");
          fixed.push({ rule: f.rule, lib: libObj.libKind, path: f.relPath, syncedTitle: f.newTitle, addedAlias: f.oldTitle });
        } else if (f.kind === "archive_task") {
          const srcAbs = path.join(libObj.rootDir, f.fromRel);
          const dstAbs = path.join(libObj.rootDir, f.toRel);
          if (!fs.existsSync(srcAbs) || fs.existsSync(dstAbs)) continue;
          fs.mkdirSync(path.dirname(dstAbs), { recursive: true });
          fs.renameSync(srcAbs, dstAbs);
          fixed.push({ rule: f.rule, lib: libObj.libKind, from: f.fromRel, to: f.toRel });
        }
      }

      if (renames.length > 0) {
        const rw = rewriteWikilinksAcrossLibrary(libObj.rootDir, renames);
        if (rw.modifiedFiles.length > 0) {
          fixed.push({ rule: "wikilink-sync", lib: libObj.libKind, updatedFiles: rw.modifiedFiles });
        }
      }

      // Refresh index before creating missing _overview.md & regenerating _index.md
      let refreshed = loadOrRefreshIndex(libObj.rootDir, {
        libKind: libObj.libKind,
        localRepoName: libObj.repo || null,
        exclude: env.config.exclude,
        cacheDir: libObj.cacheDir,
      });

      for (const f of libFixes) {
        if (f.kind === "create_overview") {
          const res = refreshOverviewAutoIndex(libObj.rootDir, f.scope, refreshed.index, {
            libKind: libObj.libKind,
            createIfMissing: true,
          });
          if (res.updated) {
            fixed.push({ rule: f.rule, lib: libObj.libKind, created: res.path });
          }
        }
      }

      refreshed = loadOrRefreshIndex(libObj.rootDir, {
        libKind: libObj.libKind,
        localRepoName: libObj.repo || null,
        exclude: env.config.exclude,
        cacheDir: libObj.cacheDir,
      });

      if (libObj.libKind === "global") {
        refreshGlobalIndexMd(libObj.rootDir, refreshed.index);
        if (fixed.length > 0 && env.config.autoAppendLog !== false) {
          appendLogEntry(libObj.rootDir, {
            action: "lint",
            scope: "global",
            targetPath: "",
            title: "wiki_lint --fix",
            reason: `自动修复 ${fixed.length} 项（${[...new Set(fixed.map((f) => f.rule))].join(", ")}）`,
          });
        }
      }
    }
  }

  const summary = {
    total: issues.length,
    errors: issues.filter((i) => i.severity === "error").length,
    warnings: issues.filter((i) => i.severity === "warning").length,
    infos: issues.filter((i) => i.severity === "info").length,
    fixedCount: fixed.length,
    truncatedCount: 0,
  };

  let returnedIssues = issues;
  if (typeof limit === "number" && limit > 0 && issues.length > limit) {
    const sevRank = { error: 0, warning: 1, info: 2 };
    returnedIssues = [...issues]
      .sort((a, b) => (sevRank[a.severity] ?? 3) - (sevRank[b.severity] ?? 3))
      .slice(0, limit);
    summary.truncatedCount = issues.length - returnedIssues.length;
  }

  return { issues: returnedIssues, fixed, backupDir, summary };
}
