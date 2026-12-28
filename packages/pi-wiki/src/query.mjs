import fs from "node:fs";
import path from "node:path";
import { parseFrontmatter } from "./frontmatter.mjs";
import {
  extractHeadings,
  extractSectionDetail,
  normalizePosix,
  normalizeWikilinkTarget,
  parseScope,
  sanitizeFilename,
  stripWikilinkAlias,
} from "./entry.mjs";
import { detectOverviewModuleDrifts } from "./library.mjs";
import { checkRepoGroundingDrift, readRepoGrounding } from "./grounding.mjs";
import { RAW_BINARY_EXTS, RAW_HTML_EXTS, readWikiSchema, stripHtmlForPreview } from "./raw.mjs";
import { loadUsageFeedback } from "./usage.mjs";

const lookupGraphCache = new WeakMap();

function pushMapItem(map, key, item) {
  if (!key) return;
  let arr = map.get(key);
  if (!arr) {
    arr = [];
    map.set(key, arr);
  }
  if (!arr.includes(item)) arr.push(item);
}

function getLookupGraph(loadedLibs) {
  if (loadedLibs && typeof loadedLibs === "object") {
    const cached = lookupGraphCache.get(loadedLibs);
    if (cached) return cached;
  }
  const all = [];
  const byLiteral = new Map();
  const byRelPath = new Map();
  const byName = new Map();

  for (const libObj of loadedLibs || []) {
    for (const [relPath, entry] of Object.entries(libObj.index?.entries || {})) {
      const item = { libObj, lib: libObj.libKind, relPath, entry };
      all.push(item);

      const pNorm = normalizePosix(relPath).toLowerCase();
      const pNoExt = pNorm.endsWith(".md") ? pNorm.slice(0, -3) : pNorm;
      pushMapItem(byRelPath, pNorm, item);
      if (pNoExt !== pNorm) pushMapItem(byRelPath, pNoExt, item);

      const titleLower = (entry.title || "").toLowerCase();
      const fileStem = path.posix.basename(relPath, ".md").toLowerCase();
      pushMapItem(byLiteral, titleLower, item);
      pushMapItem(byName, titleLower, item);
      pushMapItem(byName, fileStem, item);

      for (const alias of entry.aliases || []) {
        const aLower = String(alias || "").toLowerCase();
        pushMapItem(byLiteral, aLower, item);
        pushMapItem(byName, aLower, item);
      }
    }
  }

  const graph = { all, byLiteral, byRelPath, byName, backlinksMap: null };
  if (loadedLibs && typeof loadedLibs === "object") {
    lookupGraphCache.set(loadedLibs, graph);
  }
  return graph;
}

function allIndexedEntries(loadedLibs) {
  return getLookupGraph(loadedLibs).all;
}

function disambiguateMatches(matches, ref, fromContext) {
  if (matches.length === 0) return { status: "missing", ref };
  if (matches.length === 1) return { status: "found", ref, target: matches[0] };

  if (fromContext?.scope) {
    const sameScopeSameLib = matches.filter(
      (m) => m.entry.scope === fromContext.scope && (!fromContext.lib || m.lib === fromContext.lib)
    );
    if (sameScopeSameLib.length === 1) return { status: "found", ref, target: sameScopeSameLib[0] };

    const sameScopeAnyLib = matches.filter((m) => m.entry.scope === fromContext.scope);
    if (sameScopeAnyLib.length === 1) return { status: "found", ref, target: sameScopeAnyLib[0] };
  }

  if (fromContext?.repos?.length) {
    const repoSet = new Set(fromContext.repos);
    const sameRepo = matches.filter((m) => (m.entry.repos || []).some((r) => repoSet.has(r)));
    if (sameRepo.length === 1) return { status: "found", ref, target: sameRepo[0] };
  }

  const globalOnly = matches.filter((m) => m.entry.scope === "global");
  if (globalOnly.length === 1) return { status: "found", ref, target: globalOnly[0] };

  return { status: "ambiguous", ref, candidates: matches };
}

function matchByTitleStemAlias(graph, candidateRef) {
  const refLower = candidateRef.toLowerCase();
  const sanitizedRef = sanitizeFilename(candidateRef).toLowerCase();
  const primary = graph.byName.get(refLower) || [];
  if (!sanitizedRef || sanitizedRef === refLower) {
    return primary;
  }
  const bySanitized = graph.byName.get(sanitizedRef) || [];
  if (bySanitized.length === 0) return primary;
  if (primary.length === 0) return bySanitized;
  const merged = [...primary];
  for (const item of bySanitized) {
    if (!merged.includes(item)) merged.push(item);
  }
  return merged;
}

/**
 * Resolve a wikilink target across combined libraries using priority order (§6.2).
 */
export function resolveLinkTarget(rawRef, fromContext, loadedLibs) {
  const refFull = stripWikilinkAlias(rawRef);
  const ref = normalizeWikilinkTarget(rawRef);
  if (!refFull && !ref) return { status: "missing", ref: "" };

  const graph = getLookupGraph(loadedLibs);

  // 0. Literal title/alias match BEFORE stripping `#` or splitting `/` (supports titles with `#`, `/`, `[...]`)
  if (refFull && (refFull.includes("#") || refFull.includes("/"))) {
    const literalExact = graph.byLiteral.get(refFull.toLowerCase()) || [];
    if (literalExact.length > 0) {
      return disambiguateMatches(literalExact, refFull, fromContext);
    }
  }

  if (!ref) return { status: "missing", ref: refFull };

  const refLower = ref.toLowerCase();
  const refNoExt = normalizePosix(refLower);

  // 1. Exact relative path match (with or without .md)
  const pathMatches = graph.byRelPath.get(refNoExt) || [];
  if (pathMatches.length === 1) return { status: "found", ref, target: pathMatches[0] };
  if (pathMatches.length > 1) {
    const sameLib = fromContext?.lib
      ? pathMatches.find((m) => m.lib === fromContext.lib)
      : null;
    if (sameLib) return { status: "found", ref, target: sameLib };
    return { status: "ambiguous", ref, candidates: pathMatches };
  }

  // 2. Scoped shorthand: global/<title>, <domain>/<title>, <repo>/<title>
  if (ref.includes("/")) {
    const parts = refNoExt.split("/");
    const prefix = parts[0];
    const stem = parts[parts.length - 1];
    const nameHits = matchByTitleStemAlias(graph, stem);
    const scopedMatches = nameHits.filter((item) => {
      const parsed = parseScope(item.entry.scope);
      if (prefix === "global") return parsed?.kind === "global";
      return parsed?.name?.toLowerCase() === prefix;
    });
    if (scopedMatches.length === 1) return { status: "found", ref, target: scopedMatches[0] };
    if (scopedMatches.length > 1) return { status: "ambiguous", ref, candidates: scopedMatches };
    // Fall through to bare title/stem matching if not a valid scope prefix
  }

  // 3. Bare title / filename stem / alias / sanitized-stem match
  const bareMatches = matchByTitleStemAlias(graph, ref);
  return disambiguateMatches(bareMatches, ref, fromContext);
}

function getBacklinksMap(loadedLibs) {
  const graph = getLookupGraph(loadedLibs);
  if (graph.backlinksMap) return graph.backlinksMap;

  const map = new Map();
  for (const item of graph.all) {
    const refs = (item.entry.rawLinks?.length ? item.entry.rawLinks : item.entry.links || []).filter(
      (r) => r && !String(r).startsWith("#")
    );
    const seenTargets = new Set();
    for (const rawLink of refs) {
      const resolved = resolveLinkTarget(
        rawLink,
        { lib: item.lib, scope: item.entry.scope, repos: item.entry.repos },
        loadedLibs
      );
      if (resolved.status !== "found") continue;
      if (resolved.target.lib === item.lib && resolved.target.relPath === item.relPath) continue;
      const targetKey = `${resolved.target.lib}:${resolved.target.relPath}`;
      if (seenTargets.has(targetKey)) continue;
      seenTargets.add(targetKey);
      let list = map.get(targetKey);
      if (!list) {
        list = [];
        map.set(targetKey, list);
      }
      list.push({
        lib: item.lib,
        path: item.relPath,
        title: item.entry.title,
        type: item.entry.type,
        scope: item.entry.scope,
        summary: item.entry.summary,
      });
    }
  }

  graph.backlinksMap = map;
  return map;
}

export function computeBacklinks(targetLib, targetRelPath, loadedLibs) {
  const map = getBacklinksMap(loadedLibs);
  return [...(map.get(`${targetLib}:${targetRelPath}`) || [])];
}

/**
 * Pure in-memory index listing (zero disk reads).
 */
export function listEntries(loadedLibs, filters = {}) {
  const {
    scope,
    repo,
    module: moduleFilter,
    domain,
    role,
    type,
    tag,
    status,
    hasPath,
    since,
    lib,
    limit = 50,
  } = filters;

  const tagLower = tag ? String(tag).trim().toLowerCase() : null;
  const modLower = moduleFilter ? String(moduleFilter).trim().toLowerCase() : null;
  const items = [];

  for (const item of allIndexedEntries(loadedLibs)) {
    if (lib && lib !== "all" && item.lib !== lib) continue;
    const e = item.entry;
    if (scope && e.scope !== scope) continue;
    if (domain && e.scope !== `domain:${domain}`) continue;
    if (repo && !(e.repos || []).includes(repo) && e.scope !== `repo:${repo}`) continue;
    if (modLower) {
      const mods = (e.modules || []).map((m) => m.toLowerCase());
      const names = mods.map((m) => (m.includes("/") ? m.split("/").pop() : m));
      if (!mods.includes(modLower) && !names.includes(modLower)) continue;
    }
    if (role && e.role !== role) continue;
    if (type && e.type !== type) continue;
    if (status && e.status !== status) continue;
    if (hasPath === true && (!e.paths || e.paths.length === 0)) continue;
    if (since && (e.updated || "") < since) continue;
    if (tagLower && !(e.tags || []).some((t) => t.toLowerCase() === tagLower)) continue;

    items.push({
      lib: item.lib,
      path: item.relPath,
      title: e.title,
      type: e.type,
      scope: e.scope,
      repos: e.repos,
      modules: e.modules || [],
      role: e.role,
      stack: e.stack || [],
      summary: e.summary,
      capabilities: e.capabilities,
      localPath: e.localPath,
      paths: e.paths,
      entities: e.entities,
      status: e.status,
      updated: e.updated,
    });
  }

  items.sort((a, b) => (b.updated || "").localeCompare(a.updated || "") || a.title.localeCompare(b.title));
  return items.slice(0, limit);
}

function closestCandidates(queryStr, loadedLibs, limit = 3) {
  const q = String(queryStr || "").toLowerCase();
  if (!q) return [];
  const scored = [];
  for (const item of allIndexedEntries(loadedLibs)) {
    const title = (item.entry.title || "").toLowerCase();
    const aliases = (item.entry.aliases || []).map((a) => a.toLowerCase());
    let score = 0;
    if (title.includes(q) || q.includes(title)) score += 5;
    if (aliases.some((a) => a.includes(q) || q.includes(a))) score += 4;
    // Character overlap
    const qChars = new Set(q.split(""));
    let overlap = 0;
    for (const ch of title) {
      if (qChars.has(ch)) overlap++;
    }
    score += overlap / Math.max(title.length, q.length, 1);
    if (score > 0.3) {
      scored.push({
        lib: item.lib,
        path: item.relPath,
        title: item.entry.title,
        scope: item.entry.scope,
        summary: item.entry.summary,
        score,
      });
    }
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit).map(({ score: _s, ...rest }) => rest);
}

export function locateEntry(loadedLibs, { path: targetPath, title, scope, lib } = {}) {
  const scopedLibs = lib && lib !== "all" ? loadedLibs.filter((l) => l.libKind === lib) : loadedLibs;

  if (targetPath) {
    const norm = normalizePosix(targetPath);
    const hits = [];
    for (const libObj of scopedLibs) {
      if (libObj.index.entries?.[norm]) {
        hits.push({ libObj, lib: libObj.libKind, relPath: norm, entry: libObj.index.entries[norm] });
      }
    }
    if (hits.length === 1) return { found: true, target: hits[0] };
    if (hits.length > 1) return { found: false, ambiguous: true, candidates: hits };
    return {
      found: false,
      error: `Entry not found at path '${targetPath}'`,
      candidates: closestCandidates(path.posix.basename(norm, ".md"), scopedLibs),
    };
  }

  if (title) {
    const resolved = resolveLinkTarget(title, { scope, lib }, scopedLibs);
    if (resolved.status === "found") return { found: true, target: resolved.target };
    if (resolved.status === "ambiguous") {
      return {
        found: false,
        ambiguous: true,
        error: `Ambiguous title '${title}' matched multiple entries. Specify 'scope' or 'path'.`,
        candidates: resolved.candidates.map((c) => ({
          lib: c.lib,
          path: c.relPath,
          title: c.entry.title,
          scope: c.entry.scope,
          summary: c.entry.summary,
        })),
      };
    }
    return {
      found: false,
      error: `Entry not found for title '${title}'`,
      candidates: closestCandidates(title, scopedLibs),
    };
  }

  return { found: false, error: "Either 'path' or 'title' must be provided." };
}

function resolveDependencyRef(rawDep, all) {
  const clean = String(rawDep || "").trim();
  if (!clean) return null;
  const slashIdx = clean.indexOf("/");
  const depRepo = slashIdx > 0 ? clean.slice(0, slashIdx).trim() : clean;
  const depMod = slashIdx > 0 ? clean.slice(slashIdx + 1).trim() : null;

  let matched = null;
  if (depMod) {
    const depModLower = depMod.toLowerCase();
    matched = all.find(
      (i) =>
        i.entry.scope === `repo:${depRepo}` &&
        i.entry.type !== "overview" &&
        (i.entry.modules || []).some(
          (m) => m.toLowerCase() === depModLower || m.toLowerCase().endsWith(`/${depModLower}`)
        )
    );
  }
  if (!matched) {
    matched = all.find((i) => i.entry.scope === `repo:${depRepo}` && i.entry.type === "overview");
  }
  if (!matched) {
    return { ref: clean, repo: depRepo, module: depMod, status: "missing_card", relation: "depends_on" };
  }
  return {
    ref: clean,
    repo: depRepo,
    module: depMod,
    status: "found",
    relation: "depends_on",
    lib: matched.lib,
    path: matched.relPath,
    title: matched.entry.title,
    type: matched.entry.type,
    scope: matched.entry.scope,
    role: matched.entry.role,
    summary: matched.entry.summary,
    modules: matched.entry.modules || [],
    entities: matched.entry.entities || [],
  };
}

/**
 * Build 1-hop (and optional 2-hop) cross-repo dependency & reverse-reference relations
 * from `depends_on` and `repos` metadata (independent of explicit [[wikilinks]]).
 */
export function computeCrossRepoRelations(targetLib, targetRelPath, entry, loadedLibs) {
  const all = allIndexedEntries(loadedLibs);
  const parsedScope = parseScope(entry.scope);
  const dependencies = [];
  const referencedBy = [];
  const seenDepPaths = new Set();
  const seenRefPaths = new Set();

  // 1. Outgoing depends_on edges
  for (const rawDep of entry.dependsOn || []) {
    const resolved = resolveDependencyRef(rawDep, all);
    if (!resolved) continue;
    if (resolved.status === "found") {
      if (resolved.lib === targetLib && resolved.path === targetRelPath) continue;
      const key = `${resolved.lib}:${resolved.path}:${resolved.ref}`;
      if (!seenDepPaths.has(key)) {
        seenDepPaths.add(key);
        dependencies.push(resolved);
      }
    } else {
      dependencies.push(resolved);
    }
  }

  // 2. For domain:* entries, link participating repo overviews as outgoing relations
  if (parsedScope?.kind === "domain") {
    for (const r of entry.repos || []) {
      const ov = all.find((i) => i.entry.scope === `repo:${r}` && i.entry.type === "overview");
      if (!ov) {
        dependencies.push({ ref: r, repo: r, module: null, status: "missing_card", relation: "domain_repo" });
        continue;
      }
      const key = `${ov.lib}:${ov.relPath}`;
      if (!seenDepPaths.has(key)) {
        seenDepPaths.add(key);
        dependencies.push({
          ref: r,
          repo: r,
          module: null,
          status: "found",
          relation: "domain_repo",
          lib: ov.lib,
          path: ov.relPath,
          title: ov.entry.title,
          type: ov.entry.type,
          scope: ov.entry.scope,
          role: ov.entry.role,
          summary: ov.entry.summary,
          modules: ov.entry.modules || [],
          entities: ov.entry.entities || [],
        });
      }
    }
  }

  // 3. Incoming reverse edges (for repo:* overview or module-bearing entries)
  if (parsedScope?.kind === "repo") {
    const selfRepo = parsedScope.name;
    const selfRepoLower = selfRepo.toLowerCase();
    for (const item of all) {
      if (item.lib === targetLib && item.relPath === targetRelPath) continue;
      if (item.entry.status === "deprecated") continue;
      const itemKey = `${item.lib}:${item.relPath}`;

      // Other repos listing this repo in depends_on
      const depHit = (item.entry.dependsOn || []).some((d) => {
        const repoPart = String(d || "").split("/")[0].trim().toLowerCase();
        return repoPart === selfRepoLower;
      });
      if (depHit && entry.type === "overview") {
        if (!seenRefPaths.has(itemKey)) {
          seenRefPaths.add(itemKey);
          referencedBy.push({
            relation: "depended_by",
            lib: item.lib,
            path: item.relPath,
            title: item.entry.title,
            type: item.entry.type,
            scope: item.entry.scope,
            summary: item.entry.summary,
            modules: item.entry.modules || [],
            entities: item.entry.entities || [],
          });
        }
        continue;
      }

      // Cross-repo entries (domains or other repos) listing this repo in `repos`
      const itemScope = parseScope(item.entry.scope);
      const isCrossRepo =
        itemScope?.kind === "domain" ||
        (itemScope?.kind === "repo" && itemScope.name.toLowerCase() !== selfRepoLower);
      if (
        isCrossRepo &&
        entry.type === "overview" &&
        (item.entry.repos || []).some((r) => r.toLowerCase() === selfRepoLower)
      ) {
        if (!seenRefPaths.has(itemKey)) {
          seenRefPaths.add(itemKey);
          referencedBy.push({
            relation: "cross_repo_ref",
            lib: item.lib,
            path: item.relPath,
            title: item.entry.title,
            type: item.entry.type,
            scope: item.entry.scope,
            summary: item.entry.summary,
            modules: item.entry.modules || [],
            entities: item.entry.entities || [],
          });
        }
      }
    }
  }

  return { dependencies, referencedBy };
}

function buildFollowedGraph(targetLib, targetRelPath, outlinks, backlinks, dependencies, referencedBy, loadedLibs, depth = 1) {
  const followed = [];
  const seen = new Set([`${targetLib}:${targetRelPath}`]);
  const pushNode = (node, relation, hop) => {
    if (!node || !node.path || !node.lib) return;
    const key = `${node.lib}:${node.path}`;
    if (seen.has(key)) return;
    seen.add(key);
    followed.push({
      lib: node.lib,
      path: node.path,
      title: node.title,
      scope: node.scope,
      summary: node.summary || "",
      modules: node.modules || [],
      entities: node.entities || [],
      relation,
      hop,
    });
  };

  for (const o of outlinks) {
    if (o.status === "found") pushNode(o, "outlink", 1);
  }
  for (const b of backlinks) pushNode(b, "backlink", 1);
  for (const d of dependencies) {
    if (d.status === "found") pushNode(d, d.relation || "depends_on", 1);
  }
  for (const r of referencedBy) pushNode(r, r.relation || "referenced_by", 1);

  if (depth >= 2) {
    const hop1 = [...followed];
    for (const node of hop1) {
      if (followed.length >= 25) break;
      const libObj = loadedLibs.find((l) => l.libKind === node.lib);
      const hopEntry = libObj?.index?.entries?.[node.path];
      if (!hopEntry) continue;
      const subRel = computeCrossRepoRelations(node.lib, node.path, hopEntry, loadedLibs);
      for (const d of subRel.dependencies) {
        if (followed.length >= 25) break;
        if (d.status === "found") pushNode(d, d.relation || "depends_on", 2);
      }
      const subLinks = hopEntry.rawLinks?.length ? hopEntry.rawLinks : hopEntry.links || [];
      for (const rawRef of subLinks) {
        if (followed.length >= 25) break;
        const res = resolveLinkTarget(rawRef, { lib: node.lib, scope: hopEntry.scope, repos: hopEntry.repos }, loadedLibs);
        if (res.status === "found") {
          pushNode(
            {
              lib: res.target.lib,
              path: res.target.relPath,
              title: res.target.entry.title,
              scope: res.target.entry.scope,
              summary: res.target.entry.summary,
              modules: res.target.entry.modules || [],
              entities: res.target.entry.entities || [],
            },
            "outlink",
            2
          );
        }
      }
    }
  }

  return followed;
}

function readWorkspaceOrRawTarget(loadedLibs, params = {}) {
  const globalLib = loadedLibs.find((l) => l.libKind === "global");
  if (!globalLib?.rootDir) return null;
  const globalRoot = path.resolve(globalLib.rootDir);

  const rawInput = String(params.path || params.title || "").trim();
  if (!rawInput) return null;
  const norm = normalizePosix(rawInput);

  // Reject path traversal
  if (norm.split("/").includes("..")) return null;

  let targetRel = null;
  let kind = null; // "workspace" | "raw"
  let taskDirRel = null;

  if (norm.startsWith("workspace/active/") || norm.startsWith("workspace/archive/")) {
    targetRel = norm;
    kind = "workspace";
  } else if (norm.startsWith("raw/")) {
    targetRel = norm;
    kind = "raw";
  } else if (!norm.includes("/")) {
    // Allow reading an active or archived task directly by taskId via wiki_get({ path|title: taskId })
    const activeCand = path.join(globalRoot, "workspace", "active", norm);
    if (fs.existsSync(activeCand) && fs.statSync(activeCand).isDirectory()) {
      targetRel = `workspace/active/${norm}`;
      kind = "workspace";
    } else {
      const archiveRoot = path.join(globalRoot, "workspace", "archive");
      if (fs.existsSync(archiveRoot)) {
        for (const ym of fs.readdirSync(archiveRoot, { withFileTypes: true })) {
          if (!ym.isDirectory()) continue;
          const cand = path.join(archiveRoot, ym.name, norm);
          if (fs.existsSync(cand) && fs.statSync(cand).isDirectory()) {
            targetRel = `workspace/archive/${ym.name}/${norm}`;
            kind = "workspace";
            break;
          }
        }
      }
    }
  }

  if (!targetRel || !kind) return null;
  let absPath = path.resolve(globalRoot, targetRel);
  const relCheck = path.relative(globalRoot, absPath).replace(/\\/g, "/");
  if (relCheck.startsWith("..") || path.isAbsolute(relCheck) || !fs.existsSync(absPath)) {
    return null;
  }

  let stat = fs.statSync(absPath);
  let taskDocs = undefined;

  if (stat.isDirectory()) {
    if (kind !== "workspace") return null;
    taskDirRel = normalizePosix(relCheck);
    const entries = fs.readdirSync(absPath, { withFileTypes: true });
    const card =
      entries.find((e) => e.isFile() && e.name.endsWith("-任务卡.md")) ||
      entries.find((e) => e.isFile() && e.name === "_task.md");
    if (!card) return null;
    taskDocs = entries
      .filter((e) => e.isFile() && e.name.endsWith(".md"))
      .map((e) => `${taskDirRel}/${e.name}`)
      .sort();
    targetRel = `${taskDirRel}/${card.name}`;
    absPath = path.join(absPath, card.name);
    stat = fs.statSync(absPath);
  } else if (kind === "workspace") {
    const parentAbs = path.dirname(absPath);
    const parentRel = normalizePosix(path.relative(globalRoot, parentAbs));
    if (/^workspace\/(?:active\/[^/]+|archive\/\d{4}-\d{2}\/[^/]+)$/.test(parentRel)) {
      taskDirRel = parentRel;
      taskDocs = fs
        .readdirSync(parentAbs, { withFileTypes: true })
        .filter((e) => e.isFile() && e.name.endsWith(".md"))
        .map((e) => `${parentRel}/${e.name}`)
        .sort();
    }
  }

  const ext = path.extname(absPath).toLowerCase();
  if (kind === "raw" && RAW_BINARY_EXTS.has(ext)) {
    return {
      found: true,
      lib: "global",
      path: normalizePosix(targetRel),
      absPath,
      mtimeMs: Math.trunc(stat.mtimeMs),
      binary: true,
      frontmatter: {
        title: path.basename(absPath, ext),
        type: "raw",
        scope: "raw",
        status: globalLib.index?.rawSources?.[normalizePosix(targetRel)]?.status || "unprocessed",
      },
      body: `[二进制 ${ext.slice(1).toUpperCase()} 原件 (${stat.size} bytes)，请使用多模态文件读取工具直接读取路径：${absPath}]`,
      section: params.section || null,
      sectionFound: true,
      headings: [],
      outlinks: [],
      backlinks: [],
      dependencies: [],
      referencedBy: [],
    };
  }

  const rawText = fs.readFileSync(absPath, "utf8");
  let frontmatter = {};
  let fullBody = rawText;
  let rawBlocks = {};
  let keyOrder = [];
  if (ext === ".md" || ext === ".markdown") {
    const parsed = parseFrontmatter(rawText);
    frontmatter = parsed.data || {};
    fullBody = parsed.body || "";
    rawBlocks = parsed.rawBlocks || {};
    keyOrder = parsed.keyOrder || [];
  } else if (kind === "raw" && RAW_HTML_EXTS.has(ext)) {
    const stripped = stripHtmlForPreview(rawText);
    frontmatter = { title: stripped.title || path.basename(absPath, ext), type: "raw", scope: "raw" };
    fullBody = stripped.text;
  } else if (kind === "raw") {
    frontmatter = { title: path.basename(absPath, ext), type: "raw", scope: "raw" };
  }

  if (kind === "workspace") {
    frontmatter = {
      title: frontmatter.title || path.basename(absPath, ".md"),
      type: frontmatter.doc_type || (absPath.endsWith("-任务卡.md") ? "task-card" : "task-doc"),
      scope: taskDirRel || "workspace",
      status: frontmatter.status || "active",
      ...frontmatter,
    };
  } else if (kind === "raw") {
    const rawMeta = globalLib.index?.rawSources?.[normalizePosix(targetRel)];
    frontmatter = {
      title: frontmatter.title || path.basename(absPath, ext),
      type: "raw",
      scope: "raw",
      status: rawMeta?.status || "unprocessed",
      ...frontmatter,
    };
  }

  const headings = extractHeadings(fullBody);
  let body = fullBody;
  let sectionFound = true;
  let matchedSectionHeading = null;
  let sectionDuplicates = [];
  let availableSections = headings;
  if (params.section) {
    const detail = extractSectionDetail(fullBody, params.section);
    availableSections = detail.availableSections;
    if (!detail.found) {
      sectionFound = false;
      body = "";
    } else {
      body = detail.body;
      matchedSectionHeading = detail.matchedHeading;
      sectionDuplicates = detail.duplicates;
    }
  }

  return {
    found: true,
    lib: "global",
    path: normalizePosix(targetRel),
    absPath,
    mtimeMs: Math.trunc(stat.mtimeMs),
    frontmatter,
    rawBlocks,
    keyOrder,
    body,
    section: params.section || null,
    sectionFound,
    matchedSectionHeading,
    sectionDuplicates,
    availableSections,
    headings,
    ...(taskDocs ? { taskDocs } : {}),
    outlinks: [],
    backlinks: [],
    dependencies: [],
    referencedBy: [],
  };
}

/**
 * Read a full entry (or specific ## section) with outlinks, backlinks, cross-repo relations, and mtimeMs.
 */
export function getEntry(loadedLibs, params = {}) {
  const loc = locateEntry(loadedLibs, params);
  if (!loc.found) {
    const special = readWorkspaceOrRawTarget(loadedLibs, params);
    if (special) return special;
    return loc;
  }

  const { libObj, lib, relPath, entry } = loc.target;
  const absPath = path.join(libObj.rootDir, relPath);
  if (!fs.existsSync(absPath)) {
    return { found: false, error: `Indexed file missing on disk: ${relPath}` };
  }

  const stat = fs.statSync(absPath);
  const raw = fs.readFileSync(absPath, "utf8");
  const parsed = parseFrontmatter(raw);

  let body = parsed.body;
  let sectionFound = true;
  let matchedSectionHeading = null;
  let sectionDuplicates = [];
  let availableSections = entry.headings || [];
  if (params.section) {
    const detail = extractSectionDetail(parsed.body, params.section);
    availableSections = detail.availableSections;
    if (!detail.found) {
      sectionFound = false;
      body = "";
    } else {
      body = detail.body;
      matchedSectionHeading = detail.matchedHeading;
      sectionDuplicates = detail.duplicates;
    }
  }

  const linkRefs = (entry.rawLinks?.length ? entry.rawLinks : entry.links || []).filter(
    (r) => r && !String(r).startsWith("#")
  );
  const outlinks = linkRefs.map((ref) => {
    const resolved = resolveLinkTarget(ref, { lib, scope: entry.scope, repos: entry.repos }, loadedLibs);
    if (resolved.status === "found") {
      return {
        ref,
        status: "found",
        lib: resolved.target.lib,
        path: resolved.target.relPath,
        title: resolved.target.entry.title,
        scope: resolved.target.entry.scope,
        summary: resolved.target.entry.summary,
        modules: resolved.target.entry.modules || [],
        entities: resolved.target.entry.entities || [],
      };
    }
    return { ref, status: resolved.status };
  });

  const backlinks = computeBacklinks(lib, relPath, loadedLibs);
  const { dependencies, referencedBy } = computeCrossRepoRelations(lib, relPath, entry, loadedLibs);
  const followDepth = Math.min(2, Math.max(1, Number(params.followDepth) || 1));

  let supersededByTarget = null;
  if (entry.supersededBy) {
    const r = resolveLinkTarget(entry.supersededBy, { lib, scope: entry.scope, repos: entry.repos }, loadedLibs);
    if (r.status === "found") {
      supersededByTarget = {
        lib: r.target.lib,
        path: r.target.relPath,
        title: r.target.entry.title,
        summary: r.target.entry.summary,
      };
    }
  }

  return {
    found: true,
    lib,
    path: relPath,
    absPath,
    mtimeMs: Math.trunc(stat.mtimeMs),
    frontmatter: parsed.data,
    rawBlocks: parsed.rawBlocks,
    keyOrder: parsed.keyOrder,
    body,
    section: params.section || null,
    sectionFound,
    matchedSectionHeading,
    sectionDuplicates,
    availableSections,
    headings: entry.headings,
    outlinks,
    backlinks,
    dependencies,
    referencedBy,
    supersededByTarget,
    followed: params.follow
      ? buildFollowedGraph(lib, relPath, outlinks, backlinks, dependencies, referencedBy, loadedLibs, followDepth)
      : undefined,
  };
}

export function getStatus(loadedLibs, env, { repo, domain } = {}) {
  const byType = {};
  const byDomain = {};
  const byRepo = {};
  let globalCount = 0;
  let dependencyRepoCount = 0;
  let totalEntries = 0;

  for (const item of allIndexedEntries(loadedLibs)) {
    const e = item.entry;
    if (repo && !(e.repos || []).includes(repo) && e.scope !== `repo:${repo}`) continue;
    if (domain && e.scope !== `domain:${domain}`) continue;

    totalEntries++;
    byType[e.type] = (byType[e.type] || 0) + 1;
    const parsed = parseScope(e.scope);
    if (parsed?.kind === "domain") {
      byDomain[parsed.name] = (byDomain[parsed.name] || 0) + 1;
    } else if (parsed?.kind === "repo") {
      byRepo[parsed.name] = (byRepo[parsed.name] || 0) + 1;
      if (e.type === "overview" && (e.role === "dependency" || e.role === "reference")) {
        dependencyRepoCount++;
      }
    } else {
      globalCount++;
    }
  }

  const globalLib = loadedLibs.find((l) => l.libKind === "global");
  const activeTasks = globalLib ? Object.values(globalLib.index.activeTasks || {}) : [];
  const rawSources = globalLib ? Object.values(globalLib.index.rawSources || {}) : [];
  const rawPendingCount = rawSources.filter(
    (r) => r.status === "unprocessed" || r.status === "updated_since_ingest"
  ).length;
  const schema = env.global.exists ? readWikiSchema(env.global.rootDir) : { exists: false };

  return {
    currentRepo: env.currentRepo,
    repoRoot: env.repoRoot,
    writeRoute: env.local ? "local (.wiki/)" : `global (repos/${env.currentRepo}/)`,
    globalRoot: env.global.rootDir,
    globalExists: env.global.exists,
    localRoot: env.local?.rootDir || null,
    schemaExists: Boolean(schema.exists),
    totalEntries,
    byType,
    byDomain,
    byRepo,
    globalCount,
    dependencyRepoCount,
    rawSourcesCount: rawSources.length,
    rawPendingCount,
    activeTasksCount: activeTasks.length,
    activeTasks: activeTasks.map((t) => ({
      taskId: t.taskId,
      title: t.title,
      status: t.status,
      domain: t.domain,
      repos: t.repos,
    })),
    indexes: loadedLibs.map((l) => ({
      lib: l.libKind,
      docCount: l.index.docCount,
      generatedAt: l.index.generatedAt,
    })),
    warnings: env.warnings || [],
  };
}

function ageDays(dateStr, nowMs) {
  if (!dateStr) return 0;
  const parsed = Date.parse(`${dateStr}T00:00:00Z`);
  if (Number.isNaN(parsed)) return 0;
  return (nowMs - parsed) / (1000 * 60 * 60 * 24);
}

/**
 * Lightweight, fast passive health check for current repo & active tasks.
 * Returns zero-noise summaryText ("") when clean.
 */
export function computeHealthAlert(
  loadedLibs,
  { currentRepo = null, repoRoot = null, config = {}, nowMs = Date.now() } = {}
) {
  const staleTaskDays = config?.staleTaskDays ?? 14;
  const codeDriftDays = config?.codeDriftDays ?? 7;

  // 1. Zombie active tasks (in-memory index lookup only)
  const globalLib = loadedLibs.find((l) => l.libKind === "global");
  let zombieTasks = 0;
  for (const t of Object.values(globalLib?.index?.activeTasks || {})) {
    if (ageDays(t.updated || t.created, nowMs) > staleTaskDays) {
      zombieTasks++;
    }
  }

  // 2. Drifted docs for currentRepo (minimal stat calls)
  const driftedPaths = new Set();
  if (currentRepo) {
    const all = allIndexedEntries(loadedLibs);
    const overviewItem =
      all.find((i) => i.lib === "local" && i.entry.type === "overview") ||
      all.find((i) => i.entry.scope === `repo:${currentRepo}` && i.entry.type === "overview");
    const effectiveRoot = overviewItem?.entry?.localPath && fs.existsSync(overviewItem.entry.localPath)
      ? overviewItem.entry.localPath
      : repoRoot;

    if (effectiveRoot && fs.existsSync(effectiveRoot)) {
      // Check overview grounding content-hash drift & logical module dirs
      const groundedCleanPaths = new Set();
      if (overviewItem?.entry?.status === "active") {
        const grounding = readRepoGrounding(overviewItem.libObj?.cacheDir, currentRepo);
        if (grounding) {
          const gDrift = checkRepoGroundingDrift(effectiveRoot, grounding);
          const driftedSet = new Set(gDrift.drifted.map((d) => d.file));
          for (const f of Object.keys(grounding.files || {})) {
            if (!driftedSet.has(f)) groundedCleanPaths.add(f);
          }
          if (gDrift.drifted.length > 0) {
            driftedPaths.add(overviewItem.relPath);
          }
        }
        if (overviewItem.entry.modules?.length) {
          if (detectOverviewModuleDrifts(effectiveRoot, overviewItem.entry).length > 0) {
            driftedPaths.add(overviewItem.relPath);
          }
        }
      }

      // Check literal code paths on active entries for currentRepo
      const thresholdMs = Math.max(0, codeDriftDays) * 24 * 60 * 60 * 1000;
      for (const item of all) {
        const e = item.entry;
        if (e.status !== "active" || !e.paths?.length || !e.updated) continue;
        if (e.scope !== `repo:${currentRepo}` && !(e.repos || []).includes(currentRepo)) continue;
        const updatedEndMs = Date.parse(`${e.updated}T23:59:59Z`);
        if (Number.isNaN(updatedEndMs)) continue;

        for (const rawPath of e.paths) {
          if (!rawPath || rawPath.includes("*") || rawPath.includes("?")) continue;
          let targetRepo = null;
          let relFile = rawPath;
          const colonIdx = rawPath.indexOf(":");
          if (colonIdx > 0 && !rawPath.startsWith("/") && !/^[A-Za-z]:\//.test(rawPath)) {
            targetRepo = rawPath.slice(0, colonIdx);
            relFile = rawPath.slice(colonIdx + 1);
          } else {
            const ps = parseScope(e.scope);
            if (ps?.kind === "repo") targetRepo = ps.name;
          }
          if (targetRepo !== currentRepo) continue;
          if (e.type === "overview" && groundedCleanPaths.has(normalizePosix(relFile))) continue;
          const abs = path.join(effectiveRoot, relFile);
          if (!fs.existsSync(abs)) {
            driftedPaths.add(item.relPath);
            break;
          }
          try {
            if (fs.statSync(abs).mtimeMs > updatedEndMs + thresholdMs) {
              driftedPaths.add(item.relPath);
              break;
            }
          } catch {
            // ignore
          }
        }
      }
    }
  }

  const driftedDocs = driftedPaths.size;
  const total = zombieTasks + driftedDocs;
  const parts = [];
  if (zombieTasks > 0) parts.push(`${zombieTasks} zombie task${zombieTasks > 1 ? "s" : ""}`);
  if (driftedDocs > 0) parts.push(`${driftedDocs} drifted doc${driftedDocs > 1 ? "s" : ""}`);
  const summaryText = total > 0 ? `${parts.join(", ")} -> run /wiki clean` : "";

  return { zombieTasks, driftedDocs, total, summaryText };
}

function truncateText(text, maxLen) {
  const s = String(text || "").trim();
  if (s.length <= maxLen) return s;
  return `${s.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

/**
 * Build compact (<= ~300 tokens / ~900 chars by default) project context for pi before_agent_start section injection.
 */
export function buildSessionContext(
  loadedLibs,
  {
    currentRepo,
    currentModule = null,
    repoRoot = null,
    config,
    activeTaskId = null,
    isInferredTask = false,
    nowMs = Date.now(),
  } = {}
) {
  const maxEntries = config?.contextMaxEntries ?? 8;
  const maxChars = Math.max(300, config?.contextMaxChars ?? 900);
  const all = allIndexedEntries(loadedLibs);
  const globalLib = loadedLibs.find((l) => l.libKind === "global");
  const schemaInfo = globalLib?.rootDir ? readWikiSchema(globalLib.rootDir) : { exists: false };

  // Collect known + existing active domain names (excluding 'shared')
  const domainSet = new Set();
  for (const dom of Object.keys(config?.knownDomains || {})) {
    if (dom && dom.toLowerCase() !== "shared") domainSet.add(dom);
  }
  for (const item of all) {
    if (item.entry.status === "deprecated") continue;
    if (item.entry.scope?.startsWith("domain:")) {
      const dom = item.entry.scope.slice(7).trim();
      if (dom && dom.toLowerCase() !== "shared") domainSet.add(dom);
    }
  }
  const availableDomains = [...domainSet].sort();

  // Fallback global context when started outside a git repository (e.g. workspace parent or vault root)
  if (!currentRepo) {
    const activeEntriesCount = all.filter((i) => i.entry.status === "active").length;
    const allTasks = Object.values(globalLib?.index?.activeTasks || {});
    const health = computeHealthAlert(loadedLibs, { currentRepo: null, repoRoot: null, config, nowMs });
    const footerLines = [];
    if (health.total > 0) footerLines.push(`Health alert: ${health.summaryText}`);
    footerLines.push(
      "Docs routing: Use wiki_task_write (task) / wiki_raw_save (raw) / wiki_save|update (wiki); run wiki_task_close_preview on finish."
    );
    const bodyBudget = Math.max(200, maxChars - footerLines.join("\n").length - 1);
    const lines = [];
    let usedChars = 0;
    const tryPush = (line, force = false) => {
      const addLen = lines.length > 0 ? line.length + 1 : line.length;
      if (!force && usedChars + addLen > bodyBudget) return false;
      lines.push(line);
      usedChars += addLen;
      return true;
    };
    tryPush(`Global wiki vault (${activeEntriesCount} active entries, ${allTasks.length} active tasks)`, true);
    if (schemaInfo.exists) {
      const schemaLine = schemaInfo.digest
        ? `Schema: _schema.md — ${truncateText(schemaInfo.digest, 56)}`
        : "Schema: _schema.md";
      if (!tryPush(schemaLine)) tryPush("Schema: _schema.md");
    }
    if (availableDomains.length > 0) {
      const shown = availableDomains.slice(0, 8);
      const extra = availableDomains.length > 8 ? ` (+${availableDomains.length - 8})` : "";
      tryPush(`Domains: ${shown.join(", ")}${extra}`);
    }
    if (allTasks.length > 0) {
      if (tryPush("Active tasks:")) {
        for (const t of allTasks.slice(0, 3)) {
          const boundMark = t.taskId === activeTaskId ? " [bound]" : "";
          if (!tryPush(`- ${t.taskId} [${t.status}]${boundMark}`)) break;
        }
      }
    }
    const text = [...lines, ...footerLines].join("\n");
    return {
      text,
      stats: {
        hasOverview: false,
        hasSchema: Boolean(schemaInfo.exists),
        entryCount: activeEntriesCount,
        activeTaskCount: allTasks.length,
        dependencyCount: 0,
        currentModule: null,
        health,
        charLength: text.length,
        estimatedTokens: Math.ceil(text.length / 3),
      },
    };
  }

  // Find current repo's _overview.md (prefer local lib if exists, else global)
  const overviewItem =
    all.find((i) => i.lib === "local" && i.entry.type === "overview") ||
    all.find((i) => i.entry.scope === `repo:${currentRepo}` && i.entry.type === "overview");

  // Relevant active entries for this repo (own repo + cross-repo domains)
  const relevantEntries = all.filter((i) => {
    if (i.entry.status !== "active") return false;
    if (i.entry.type === "overview" && i.entry.scope === `repo:${currentRepo}`) return false;
    return i.entry.scope === `repo:${currentRepo}` || (i.entry.repos || []).includes(currentRepo);
  });

  // Active tasks for this repo or bound taskId
  const activeTasks = Object.values(globalLib?.index?.activeTasks || {}).filter(
    (t) => t.taskId === activeTaskId || (t.repos || []).includes(currentRepo)
  );

  // Dependency radar from overview's dependsOn (supports both `repo` and `repo/module`)
  // Prioritize dependencies that have wiki cards so documented repos are never truncated out.
  const depItems = [];
  if (overviewItem?.entry?.dependsOn?.length) {
    for (const rawDep of overviewItem.entry.dependsOn) {
      const resolved = resolveDependencyRef(rawDep, all);
      const hasCard = resolved?.status === "found";
      const desc = hasCard && resolved.summary ? truncateText(resolved.summary, 28) : "dependency";
      const entityHint = hasCard && resolved.entities?.length ? resolved.entities[0] : null;
      depItems.push({
        rawDep,
        hasCard,
        richText: `${rawDep} (${desc})`,
        compactText: entityHint ? `${rawDep}[${truncateText(entityHint, 18)}]` : rawDep,
      });
    }
    depItems.sort((a, b) => Number(b.hasCard) - Number(a.hasCard));
  }

  // Reserve budget for mandatory footer lines (health alert + concise routing guidance)
  const footerLines = [];
  const health = computeHealthAlert(loadedLibs, { currentRepo, repoRoot, config, nowMs });
  if (health.total > 0) {
    footerLines.push(`Health alert: ${health.summaryText}`);
  }
  footerLines.push(
    "Docs routing: Use wiki_task_write (task) / wiki_save|update (wiki), not repo .md; run wiki_task_close_preview on finish."
  );

  const footerLen = footerLines.join("\n").length;
  const bodyBudget = Math.max(200, maxChars - footerLen - 1);
  // Guarantee budget for Key entries (at least 300 chars when entries exist) so dense deps/tasks never starve incidents/decisions
  const reservedEntriesBudget =
    relevantEntries.length > 0 ? Math.min(320, Math.max(240, Math.floor(bodyBudget * 0.45))) : 0;
  const headerBudget = Math.max(180, bodyBudget - reservedEntriesBudget);

  const lines = [];
  let usedChars = 0;
  const tryPush = (line, { force = false, budget = bodyBudget } = {}) => {
    const addLen = lines.length > 0 ? line.length + 1 : line.length;
    if (!force && usedChars + addLen > budget) return false;
    lines.push(line);
    usedChars += addLen;
    return true;
  };

  const hasLocal = loadedLibs.some((l) => l.libKind === "local");
  const routeDesc = hasLocal ? "local (.wiki/)" : `global -> repos/${currentRepo}/`;
  const modLabel = currentModule ? ` | module: ${currentModule}` : "";
  tryPush(
    `Current repo: ${currentRepo}${modLabel} (route: ${routeDesc}, ${relevantEntries.length + (overviewItem ? 1 : 0)} active)`,
    { force: true }
  );

  if (schemaInfo.exists) {
    const schemaLine = schemaInfo.digest
      ? `Schema: _schema.md — ${truncateText(schemaInfo.digest, 56)}`
      : "Schema: _schema.md";
    if (!tryPush(schemaLine, { budget: headerBudget })) {
      tryPush("Schema: _schema.md", { budget: headerBudget });
    }
  }

  if (overviewItem) {
    const ovPrefix = `Overview: ${overviewItem.relPath}`;
    const ovSummary = overviewItem.entry.summary
      ? ` — ${truncateText(overviewItem.entry.summary, 60)}`
      : "";
    if (!tryPush(`${ovPrefix}${ovSummary}`, { budget: headerBudget })) {
      tryPush(ovPrefix, { budget: headerBudget });
    }
    if (overviewItem.entry.modules?.length) {
      const shownMods = overviewItem.entry.modules.slice(0, 6);
      const extraMods = overviewItem.entry.modules.length > 6 ? ` (+${overviewItem.entry.modules.length - 6})` : "";
      const modLine = `Modules: ${shownMods.join(", ")}${extraMods} (wiki_get section="<module>")`;
      if (!tryPush(modLine, { budget: headerBudget })) {
        const shortMods = overviewItem.entry.modules.slice(0, 4);
        const shortExtra = overviewItem.entry.modules.length > 4 ? ` (+${overviewItem.entry.modules.length - 4})` : "";
        tryPush(`Modules: ${shortMods.join(", ")}${shortExtra}`, { budget: headerBudget });
      }
    }
  }

  if (depItems.length > 0) {
    // Show rich summaries for up to 2 documented cards when they fit inside headerBudget;
    // keep remaining deps compact so high-density repos never starve Key entries.
    const documented = depItems.filter((d) => d.hasCard);
    let depAdded = false;
    if (documented.length > 0 && documented.length <= 2) {
      const richParts = documented.map((d) => d.richText);
      const undocCount = depItems.length - documented.length;
      const suffix = undocCount > 0 ? ` (+${undocCount} more)` : "";
      const richLine = `Upstream/Dependency repos: ${richParts.join(" | ")}${suffix}`;
      depAdded = tryPush(richLine, { budget: headerBudget });
    }
    if (!depAdded) {
      const shown = [];
      for (const d of depItems.slice(0, 4)) {
        const rest = depItems.length - (shown.length + 1);
        const suffix = rest > 0 ? ` (+${rest})` : "";
        const candidate = `Upstream/Dependency repos: ${[...shown, d.rawDep].join(", ")}${suffix}`;
        const addLen = lines.length > 0 ? candidate.length + 1 : candidate.length;
        if (shown.length > 0 && usedChars + addLen > headerBudget) break;
        shown.push(d.rawDep);
      }
      if (shown.length > 0) {
        const rest = depItems.length - shown.length;
        const suffix = rest > 0 ? ` (+${rest})` : "";
        tryPush(`Upstream/Dependency repos: ${shown.join(", ")}${suffix}`, { budget: headerBudget });
      }
    }
  }

  if (activeTasks.length > 0) {
    const taskCandidates = activeTasks.slice(0, 3).map((t) => {
      const boundMark =
        t.taskId === activeTaskId ? (isInferredTask ? " [auto-resume]" : " [bound]") : "";
      const docs = Object.values(t.docs || {});
      const docHint = docs.length ? ` (${truncateText(docs.join(", "), 28)})` : "";
      return {
        full: `- ${t.taskId} [${t.status}]${boundMark}${docHint}`,
        compact: `- ${t.taskId} [${t.status}]${boundMark}`,
      };
    });
    const firstCompactCost = "Active tasks:".length + 1 + taskCandidates[0].compact.length + 1;
    if (usedChars + firstCompactCost <= headerBudget) {
      tryPush("Active tasks:", { budget: headerBudget });
      for (const tc of taskCandidates) {
        if (!tryPush(tc.full, { budget: headerBudget })) {
          if (!tryPush(tc.compact, { budget: headerBudget })) break;
        }
      }
    }
  }

  if (availableDomains.length > 0) {
    const shownDom = availableDomains.slice(0, 6);
    const extraDom = availableDomains.length > 6 ? ` (+${availableDomains.length - 6})` : "";
    const domLine = `Domains: ${shownDom.join(", ")}${extraDom}`;
    if (!tryPush(domLine, { budget: headerBudget })) {
      const shortDom = availableDomains.slice(0, 3);
      const shortExtra = availableDomains.length > 3 ? ` (+${availableDomains.length - 3})` : "";
      tryPush(`Domains: ${shortDom.join(", ")}${shortExtra}`, { budget: headerBudget });
    }
  }

  if (relevantEntries.length > 0) {
    const usageFeedback = loadUsageFeedback(globalLib?.cacheDir, { window: "30d" });
    const getReadCount = (item) =>
      (usageFeedback.readCounts.get(`${item.lib}:${item.relPath}`) || 0) +
      (usageFeedback.readCounts.get(item.relPath) || 0);
    const curModLower = currentModule ? currentModule.toLowerCase() : null;
    const matchesCurrentMod = (entry) =>
      Boolean(
        curModLower &&
          (entry.modules || []).some(
            (m) => m.toLowerCase() === curModLower || m.toLowerCase().endsWith(`/${curModLower}`)
          )
      );
    const typePriority = (t) => {
      if (t === "incident" || t === "decision") return 3;
      if (t === "design") return 2;
      return 1;
    };

    relevantEntries.sort((a, b) => {
      const aMod = matchesCurrentMod(a.entry) ? 1 : 0;
      const bMod = matchesCurrentMod(b.entry) ? 1 : 0;
      if (bMod !== aMod) return bMod - aMod;
      const aPri = typePriority(a.entry.type);
      const bPri = typePriority(b.entry.type);
      if (bPri !== aPri) return bPri - aPri;
      const aReads = getReadCount(a);
      const bReads = getReadCount(b);
      if (bReads !== aReads) return bReads - aReads;
      return (b.entry.updated || "").localeCompare(a.entry.updated || "");
    });

    const header = "Key entries (wiki_search / wiki_get):";
    const limitedEntries = relevantEntries.slice(0, maxEntries);
    const formatEntryLine = (item, includeHints = true) => {
      const e = item.entry;
      const scopeTag = e.scope.startsWith("domain:") ? `${e.scope}/` : "";
      const base = `- [${scopeTag}${e.type}] ${truncateText(e.title, 40)}`;
      if (!includeHints) return base;
      const hints = [];
      if (e.entities?.length) hints.push(`entities: ${e.entities.slice(0, 2).join(", ")}`);
      else if (e.paths?.length) hints.push(`paths: ${truncateText(e.paths[0], 30)}`);
      else if (e.modules?.length) hints.push(`mod: ${e.modules.slice(0, 2).join(", ")}`);
      return hints.length ? `${base} (${truncateText(hints.join("; "), 42)})` : base;
    };

    const moreReserve = (remaining) => (remaining > 0 ? `- ... (+${remaining} more; use wiki_search)`.length + 1 : 0);
    const firstMinimal = formatEntryLine(limitedEntries[0], false);
    const firstMinCost = header.length + 1 + firstMinimal.length + 1 + moreReserve(relevantEntries.length - 1);
    if (usedChars + firstMinCost <= bodyBudget) {
      tryPush(header);
      let shownCount = 0;
      for (const item of limitedEntries) {
        const lineWithHint = formatEntryLine(item, true);
        const lineMinimal = formatEntryLine(item, false);
        const reserveForMore = moreReserve(relevantEntries.length - (shownCount + 1));
        if (usedChars + lineWithHint.length + 1 + reserveForMore <= bodyBudget) {
          tryPush(lineWithHint);
          shownCount++;
        } else if (usedChars + lineMinimal.length + 1 + reserveForMore <= bodyBudget) {
          tryPush(lineMinimal);
          shownCount++;
        } else {
          break;
        }
      }
      const omitted = relevantEntries.length - shownCount;
      if (omitted > 0) {
        tryPush(`- ... (+${omitted} more; use wiki_search)`, { force: true });
      }
    } else {
      // Even under extreme budget pressure, always report omitted entry count
      tryPush(`Key entries: ${relevantEntries.length} active (+${relevantEntries.length} more; use wiki_search)`, {
        force: true,
      });
    }
  }

  const text = [...lines, ...footerLines].join("\n");

  return {
    text,
    stats: {
      hasOverview: Boolean(overviewItem),
      hasSchema: Boolean(schemaInfo.exists),
      entryCount: relevantEntries.length,
      activeTaskCount: activeTasks.length,
      dependencyCount: depItems.length,
      currentModule,
      health,
      charLength: text.length,
      estimatedTokens: Math.ceil(text.length / 3),
    },
  };
}
