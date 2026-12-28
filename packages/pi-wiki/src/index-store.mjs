import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parseFrontmatter } from "./frontmatter.mjs";
import { scanRawSources } from "./raw.mjs";
import {
  REGULAR_TYPES,
  effectiveRepos,
  extractHeadings,
  extractRawWikilinks,
  extractWikilinks,
  inferScopeAndTypeFromPath,
  isEvergreen,
  normalizePosix,
  normalizeStringArray,
  parseScope,
} from "./entry.mjs";

export const INDEX_VERSION = 6;

const STOPWORDS = new Set([
  "的", "了", "在", "是", "和", "与", "对", "为", "中", "及", "或", "等", "把", "被", "将", "可", "以",
  "the", "and", "for", "with", "this", "that", "from", "are", "not", "can", "will", "into", "has", "have",
]);

/**
 * Tokenize Chinese + English/identifier text for indexing & BM25 retrieval.
 */
export function tokenize(text) {
  if (!text) return [];
  const raw = String(text);
  const tokens = [];

  // 1. ASCII / identifier tokens (preserve snake_case/kebab-case AND split subparts)
  const asciiRe = /[A-Za-z0-9][A-Za-z0-9_./:-]*/g;
  let m;
  while ((m = asciiRe.exec(raw)) !== null) {
    const whole = m[0].replace(/^[._:/-]+|[._:/-]+$/g, "");
    if (!whole) continue;
    const lowerWhole = whole.toLowerCase();
    if (lowerWhole.length >= 2 && !STOPWORDS.has(lowerWhole)) {
      tokens.push(lowerWhole);
    }
    // Split camelCase, snake_case, kebab-case, slashes, dots, colons
    const parts = whole
      .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
      .split(/[_\-./:\s]+/)
      .map((s) => s.toLowerCase())
      .filter((s) => s.length >= 2 && s !== lowerWhole && !STOPWORDS.has(s));
    for (const p of parts) tokens.push(p);
  }

  // 2. CJK runs: bigrams + short phrase preservation (length 2..6)
  const cjkRe = /[\u4e00-\u9fff]+/g;
  while ((m = cjkRe.exec(raw)) !== null) {
    const run = m[0];
    if (run.length === 1) {
      if (!STOPWORDS.has(run)) tokens.push(run);
      continue;
    }
    if (run.length <= 6 && !STOPWORDS.has(run)) {
      tokens.push(run);
    }
    if (run.length > 2) {
      for (let i = 0; i < run.length - 1; i++) {
        const bg = run.slice(i, i + 2);
        if (!STOPWORDS.has(bg)) tokens.push(bg);
      }
    }
  }

  return tokens;
}

export function buildBodyTerms(body, maxTerms = 8000) {
  const cleaned = String(body || "")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/!\[\[[^\]]+\]\]/g, " ");
  const tokens = tokenize(cleaned);
  const freq = new Map();
  for (const t of tokens) {
    // Skip short pure-digit noise tokens (e.g. "01", "10") while keeping identifiers & >=3-digit codes
    if (/^\d{1,2}$/.test(t)) continue;
    freq.set(t, (freq.get(t) || 0) + 1);
  }
  const allEntries = [...freq.entries()];
  let selected;
  if (allEntries.length <= maxTerms) {
    selected = allEntries.sort((a, b) => (b[1] !== a[1] ? b[1] - a[1] : a[0].localeCompare(b[0])));
  } else {
    // Preserve both high-frequency core terms and rarer specific terms on very large docs
    const byFreq = [...allEntries].sort((a, b) => (b[1] !== a[1] ? b[1] - a[1] : a[0].localeCompare(b[0])));
    const topFreqCount = Math.floor(maxTerms * 0.65);
    const head = byFreq.slice(0, topFreqCount);
    const rest = byFreq.slice(topFreqCount).sort((a, b) => {
      const aSpec = (a[0].includes("_") || a[0].includes("-") || a[0].length >= 3 ? 1 : 0);
      const bSpec = (b[0].includes("_") || b[0].includes("-") || b[0].length >= 3 ? 1 : 0);
      if (bSpec !== aSpec) return bSpec - aSpec;
      if (b[0].length !== a[0].length) return b[0].length - a[0].length;
      return b[1] !== a[1] ? b[1] - a[1] : a[0].localeCompare(b[0]);
    });
    selected = [...head, ...rest.slice(0, maxTerms - topFreqCount)];
  }

  const bodyTerms = {};
  for (const [k, v] of selected) bodyTerms[k] = v;
  return { bodyLen: tokens.length, bodyTerms };
}

function listMdFilesInDir(dirPath, relPrefix, out) {
  if (!fs.existsSync(dirPath)) return;
  let dirents;
  try {
    dirents = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return;
  }
  for (const d of dirents) {
    if (!d.isFile() || !d.name.endsWith(".md")) continue;
    out.push({
      relPath: normalizePosix(relPrefix ? `${relPrefix}/${d.name}` : d.name),
      absPath: path.join(dirPath, d.name),
    });
  }
}

export function collectEntryFiles(libRoot, { libKind = "global", exclude = [] } = {}) {
  const excludeSet = new Set(exclude);
  const files = [];
  if (!fs.existsSync(libRoot)) return files;

  if (libKind === "local") {
    const ov = path.join(libRoot, "_overview.md");
    if (fs.existsSync(ov)) {
      files.push({ relPath: "_overview.md", absPath: ov });
    }
    for (const type of REGULAR_TYPES) {
      if (excludeSet.has(type)) continue;
      listMdFilesInDir(path.join(libRoot, type), type, files);
    }
    return files;
  }

  // Global library: global/, repos/<r>/, domains/<d>/
  if (!excludeSet.has("global")) {
    for (const type of REGULAR_TYPES) {
      listMdFilesInDir(path.join(libRoot, "global", type), `global/${type}`, files);
    }
  }

  for (const group of ["repos", "domains"]) {
    if (excludeSet.has(group)) continue;
    const groupDir = path.join(libRoot, group);
    if (!fs.existsSync(groupDir)) continue;
    let subdirs;
    try {
      subdirs = fs.readdirSync(groupDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const sub of subdirs) {
      if (!sub.isDirectory() || excludeSet.has(sub.name) || sub.name.startsWith(".")) continue;
      const scopeDir = path.join(groupDir, sub.name);
      const ov = path.join(scopeDir, "_overview.md");
      if (fs.existsSync(ov)) {
        files.push({ relPath: `${group}/${sub.name}/_overview.md`, absPath: ov });
      }
      for (const type of REGULAR_TYPES) {
        listMdFilesInDir(path.join(scopeDir, type), `${group}/${sub.name}/${type}`, files);
      }
    }
  }

  return files;
}

export function scanActiveTasks(globalRoot) {
  const activeDir = path.join(globalRoot, "workspace", "active");
  const tasks = {};
  if (!fs.existsSync(activeDir)) return tasks;

  let dirs;
  try {
    dirs = fs.readdirSync(activeDir, { withFileTypes: true });
  } catch {
    return tasks;
  }

  for (const d of dirs) {
    if (!d.isDirectory() || d.name.startsWith(".")) continue;
    const taskDir = path.join(activeDir, d.name);
    let entries;
    try {
      entries = fs.readdirSync(taskDir, { withFileTypes: true });
    } catch {
      continue;
    }
    const cardFile =
      entries.find((e) => e.isFile() && e.name.endsWith("-任务卡.md")) ||
      entries.find((e) => e.isFile() && e.name === "_task.md");
    if (!cardFile) continue;

    const cardAbs = path.join(taskDir, cardFile.name);
    const cardRel = `workspace/active/${d.name}/${cardFile.name}`;
    try {
      const raw = fs.readFileSync(cardAbs, "utf8");
      const parsed = parseFrontmatter(raw);
      const fm = parsed.data || {};
      const taskId = typeof fm.task_id === "string" && fm.task_id ? fm.task_id : d.name;
      tasks[taskId] = {
        taskId,
        dirName: d.name,
        title: typeof fm.title === "string" && fm.title ? fm.title : d.name,
        kind: typeof fm.kind === "string" ? fm.kind : "task",
        status: typeof fm.status === "string" ? fm.status : "designing",
        domain: typeof fm.domain === "string" && fm.domain ? fm.domain : null,
        repos: normalizeStringArray(fm.repos),
        modules: normalizeStringArray(fm.modules),
        entities: normalizeStringArray(fm.entities),
        tickets: normalizeStringArray(fm.tickets),
        docs: fm.docs && typeof fm.docs === "object" && !Array.isArray(fm.docs) ? fm.docs : {},
        cardRelPath: cardRel,
        created: typeof fm.created === "string" ? fm.created : "",
        updated: typeof fm.updated === "string" ? fm.updated : "",
      };
    } catch {
      // skip unreadable card
    }
  }
  return tasks;
}

const parsedIndexCache = new Map();
const MAX_PARSED_INDEX_CACHE = 16;

function setParsedIndexCache(indexPath, index) {
  try {
    const st = fs.statSync(indexPath);
    if (parsedIndexCache.size >= MAX_PARSED_INDEX_CACHE && !parsedIndexCache.has(indexPath)) {
      const oldestKey = parsedIndexCache.keys().next().value;
      parsedIndexCache.delete(oldestKey);
    }
    parsedIndexCache.set(indexPath, {
      mtimeMs: Math.trunc(st.mtimeMs),
      size: st.size,
      index,
    });
  } catch {
    parsedIndexCache.delete(indexPath);
  }
}

function readCachedIndexJson(indexPath) {
  let st;
  try {
    st = fs.statSync(indexPath);
  } catch {
    parsedIndexCache.delete(indexPath);
    return { exists: false, parsed: null };
  }
  const mtimeMs = Math.trunc(st.mtimeMs);
  const cached = parsedIndexCache.get(indexPath);
  if (cached && cached.mtimeMs === mtimeMs && cached.size === st.size) {
    return { exists: true, parsed: cached.index };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(indexPath, "utf8"));
    if (parsed && parsed.version === INDEX_VERSION && parsed.entries && typeof parsed.entries === "object") {
      if (parsedIndexCache.size >= MAX_PARSED_INDEX_CACHE && !parsedIndexCache.has(indexPath)) {
        const oldestKey = parsedIndexCache.keys().next().value;
        parsedIndexCache.delete(oldestKey);
      }
      parsedIndexCache.set(indexPath, { mtimeMs, size: st.size, index: parsed });
    }
    return { exists: true, parsed };
  } catch {
    parsedIndexCache.delete(indexPath);
    return { exists: true, parsed: null };
  }
}

export function saveIndexAtomic(indexPath, index) {
  const dir = path.dirname(indexPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(dir, `index.json.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`);
  fs.writeFileSync(tmpPath, `${JSON.stringify(index)}\n`, "utf8");
  fs.renameSync(tmpPath, indexPath);
  setParsedIndexCache(indexPath, index);
}

function buildEntryRecord(relPath, absPath, stat, { libKind, localRepoName }) {
  const raw = fs.readFileSync(absPath, "utf8");
  const parsed = parseFrontmatter(raw);
  const fm = parsed.data || {};
  const inferred = inferScopeAndTypeFromPath(relPath, { libKind, localRepoName });

  const scope = typeof fm.scope === "string" && parseScope(fm.scope)
    ? fm.scope.trim()
    : inferred?.scope || "global";
  const type = typeof fm.type === "string" ? fm.type.trim() : inferred?.type || "note";
  const repos = effectiveRepos({ ...fm, scope });
  const { bodyLen, bodyTerms } = buildBodyTerms(parsed.body);

  return {
    title: typeof fm.title === "string" && fm.title.trim() ? fm.title.trim() : path.posix.basename(relPath, ".md"),
    type,
    scope,
    repos,
    modules: normalizeStringArray(fm.modules),
    role: typeof fm.role === "string" ? fm.role.trim() : null,
    summary: typeof fm.summary === "string" ? fm.summary.trim() : "",
    tags: normalizeStringArray(fm.tags),
    aliases: normalizeStringArray(fm.aliases),
    capabilities: normalizeStringArray(fm.capabilities),
    stack: normalizeStringArray(fm.stack),
    paths: normalizeStringArray(fm.paths),
    entities: normalizeStringArray(fm.entities),
    tickets: normalizeStringArray(fm.tickets),
    localPath: typeof fm.local_path === "string" && fm.local_path.trim() ? fm.local_path.trim() : null,
    sourceCommit: typeof fm.source_commit === "string" && fm.source_commit.trim() ? fm.source_commit.trim() : null,
    dependsOn: normalizeStringArray(fm.depends_on),
    evergreen: isEvergreen({ ...fm, type }),
    status: typeof fm.status === "string" ? fm.status.trim() : "active",
    supersedes: typeof fm.supersedes === "string" && fm.supersedes.trim() ? fm.supersedes.trim() : null,
    supersededBy: typeof fm.superseded_by === "string" && fm.superseded_by.trim() ? fm.superseded_by.trim() : null,
    created: typeof fm.created === "string" ? fm.created : "",
    updated: typeof fm.updated === "string" ? fm.updated : "",
    sources: normalizeStringArray(fm.sources),
    mtimeMs: Math.trunc(stat.mtimeMs),
    size: stat.size,
    headings: extractHeadings(parsed.body),
    links: extractWikilinks(parsed.body, fm),
    rawLinks: extractRawWikilinks(parsed.body, fm),
    bodyLen,
    bodyTerms,
    parseError: parsed.parseError || null,
  };
}

function buildRepoBackrefs(entries) {
  const backrefs = {};
  for (const [relPath, entry] of Object.entries(entries)) {
    if (entry.status === "deprecated") continue;
    const parsed = parseScope(entry.scope);
    for (const r of entry.repos || []) {
      // Cross-repo association: domain:* entries, or repo:A entries that also list repo B
      if (parsed?.kind === "domain" || (parsed?.kind === "repo" && parsed.name !== r)) {
        if (!backrefs[r]) backrefs[r] = [];
        backrefs[r].push(relPath);
      }
    }
  }
  for (const r of Object.keys(backrefs)) {
    backrefs[r].sort();
  }
  return backrefs;
}

/**
 * Load existing index.json or incrementally refresh changed/added/deleted entries.
 */
export function loadOrRefreshIndex(
  libRoot,
  { libKind = "global", localRepoName = null, exclude = [], cacheDir } = {}
) {
  const resolvedCacheDir = cacheDir || path.join(libRoot, libKind === "local" ? ".cache" : ".wiki");
  const indexPath = path.join(resolvedCacheDir, "index.json");

  let oldEntries = {};
  let oldActiveTasks = {};
  let oldRawSources = {};
  let oldGeneratedAt = null;
  let fullRebuild = false;
  let hadFile = false;

  const { exists: indexExists, parsed } = readCachedIndexJson(indexPath);
  if (indexExists) {
    hadFile = true;
    if (parsed && parsed.version === INDEX_VERSION && parsed.entries && typeof parsed.entries === "object") {
      oldEntries = parsed.entries;
      oldActiveTasks = parsed.activeTasks && typeof parsed.activeTasks === "object" ? parsed.activeTasks : {};
      oldRawSources = parsed.rawSources && typeof parsed.rawSources === "object" ? parsed.rawSources : {};
      oldGeneratedAt = typeof parsed.generatedAt === "string" ? parsed.generatedAt : null;
    } else {
      fullRebuild = true;
    }
  } else {
    fullRebuild = true;
  }

  const diskFiles = collectEntryFiles(libRoot, { libKind, exclude });
  const nextEntries = {};
  const stats = { reused: 0, updated: 0, added: 0, removed: 0, fullRebuild };

  for (const { relPath, absPath } of diskFiles) {
    let stat;
    try {
      stat = fs.statSync(absPath);
    } catch {
      continue;
    }
    const mtimeMs = Math.trunc(stat.mtimeMs);
    const prev = !fullRebuild ? oldEntries[relPath] : null;
    if (prev && prev.mtimeMs === mtimeMs && prev.size === stat.size) {
      nextEntries[relPath] = prev;
      stats.reused++;
    } else {
      nextEntries[relPath] = buildEntryRecord(relPath, absPath, stat, { libKind, localRepoName });
      if (prev) stats.updated++;
      else stats.added++;
    }
  }

  for (const oldKey of Object.keys(oldEntries)) {
    if (!(oldKey in nextEntries)) stats.removed++;
  }

  const docList = Object.values(nextEntries);
  const docCount = docList.length;
  const totalBodyLen = docList.reduce((sum, e) => sum + (e.bodyLen || 0), 0);
  const avgBodyLen = docCount > 0 ? Math.round((totalBodyLen / docCount) * 100) / 100 : 0;

  const repoBackrefs = buildRepoBackrefs(nextEntries);
  const activeTasks = libKind === "global" ? scanActiveTasks(libRoot) : {};
  const rawSources = libKind === "global" ? scanRawSources(libRoot, nextEntries, resolvedCacheDir, oldRawSources) : {};
  const activeTasksChanged =
    libKind === "global" && JSON.stringify(oldActiveTasks) !== JSON.stringify(activeTasks);
  const rawSourcesChanged =
    libKind === "global" && JSON.stringify(oldRawSources) !== JSON.stringify(rawSources);

  const dirty =
    !hadFile ||
    fullRebuild ||
    stats.added > 0 ||
    stats.updated > 0 ||
    stats.removed > 0 ||
    activeTasksChanged ||
    rawSourcesChanged;

  const index = {
    version: INDEX_VERSION,
    generatedAt: dirty || !oldGeneratedAt ? new Date().toISOString() : oldGeneratedAt,
    docCount,
    avgBodyLen,
    entries: nextEntries,
    repoBackrefs,
    activeTasks,
    rawSources,
  };

  if (dirty && fs.existsSync(libRoot)) {
    saveIndexAtomic(indexPath, index);
  }

  return { index, indexPath, stats: { ...stats, wroteIndex: dirty } };
}

export function loadLibrariesIndexes(env) {
  const loaded = [];
  if (env.local?.exists) {
    const res = loadOrRefreshIndex(env.local.rootDir, {
      libKind: "local",
      localRepoName: env.local.repo,
      exclude: env.config.exclude,
      cacheDir: env.local.cacheDir,
    });
    loaded.push({
      libKind: "local",
      rootDir: env.local.rootDir,
      cacheDir: env.local.cacheDir,
      repo: env.local.repo,
      index: res.index,
      stats: res.stats,
    });
  }
  if (env.global?.exists) {
    const res = loadOrRefreshIndex(env.global.rootDir, {
      libKind: "global",
      exclude: env.config.exclude,
      cacheDir: env.global.cacheDir,
    });
    loaded.push({
      libKind: "global",
      rootDir: env.global.rootDir,
      cacheDir: env.global.cacheDir,
      index: res.index,
      stats: res.stats,
    });
  }
  return loaded;
}
