import fs from "node:fs";
import path from "node:path";
import { parseFrontmatter } from "./frontmatter.mjs";
import { normalizePosix, parseScope } from "./entry.mjs";
import { tokenize } from "./index-store.mjs";
import { RAW_BINARY_EXTS, RAW_HTML_EXTS, stripHtmlForPreview } from "./raw.mjs";

const BUILTIN_SYNONYM_GROUPS = [
  ["delayed queue", "delay queue", "delay_level", "延迟队列", "延时队列", "延迟消息", "延时消息"],
  ["lru", "lrucache", "lru_cache", "最近最少使用"],
  ["idempotent", "idempotency", "幂等", "防重"],
  ["sharding", "shard", "分表", "分库", "分库分表"],
  ["rate limit", "ratelimit", "rate_limit", "throttle", "限流", "熔断", "流控"],
  ["auth", "authn", "authz", "oauth", "jwt", "鉴权", "认证", "授权", "登录态"],
  ["callback", "webhook", "回调", "异步通知"],
  ["timeout", "超时"],
  ["cache", "redis", "缓存"],
  ["retry", "backoff", "重试", "退避"],
  ["distributed lock", "分布式锁", "互斥锁"],
  ["mq", "ons", "rocketmq", "kafka", "消息队列"],
  ["vector", "embedding", "milvus", "向量"],
  ["scheduler", "cron", "xxl-job", "xxljob", "apscheduler", "celery", "定时任务"],
  ["pagination", "cursor", "分页", "游标"],
];

function expandQuerySynonyms(queryLower, primaryTerms, customSynonyms = null) {
  if (!queryLower && (!primaryTerms || primaryTerms.length === 0)) {
    return { synonymTerms: [], synonymPhrases: [], synonymGroups: [] };
  }

  const groups = [...BUILTIN_SYNONYM_GROUPS];
  if (customSynonyms && typeof customSynonyms === "object") {
    for (const [k, vals] of Object.entries(customSynonyms)) {
      const list = Array.isArray(vals) ? vals : typeof vals === "string" ? [vals] : [];
      const merged = [k, ...list].map((s) => String(s || "").trim().toLowerCase()).filter(Boolean);
      if (merged.length >= 2) groups.push(merged);
    }
  }

  const primarySet = new Set(primaryTerms || []);
  const synonymTerms = new Set();
  const synonymPhrases = new Set();
  // Each synonymClause is a required-token conjunction (e.g. "延迟消息" -> ["延迟","迟消","消息"])
  // so multi-char CJK / multi-word English synonyms match accurately inside long sentences without bigram noise.
  const synonymClauses = [];
  const seenClauses = new Set();

  for (const grp of groups) {
    const lowerGrp = grp.map((s) => s.toLowerCase());
    let matched = false;
    for (const item of lowerGrp) {
      if (item.includes(" ")) {
        if (queryLower.includes(item)) {
          matched = true;
          break;
        }
      } else if (primarySet.has(item) || queryLower === item) {
        matched = true;
        break;
      }
    }
    if (!matched) continue;
    for (const item of lowerGrp) {
      if (queryLower.includes(item) || primarySet.has(item)) continue;
      synonymPhrases.add(item);

      // Compute required atomic tokens for exact phrase conjunction against bodyTerms
      let reqTokens;
      if (/^[\u4e00-\u9fff]{3,}$/.test(item)) {
        reqTokens = [];
        for (let i = 0; i < item.length - 1; i++) {
          reqTokens.push(item.slice(i, i + 2));
        }
      } else if (item.includes(" ")) {
        reqTokens = [...new Set(tokenize(item))];
      } else {
        reqTokens = [item];
      }
      reqTokens = [...new Set(reqTokens.filter(Boolean))];
      if (reqTokens.length === 1 && !primarySet.has(reqTokens[0])) {
        synonymTerms.add(reqTokens[0]);
      }
      if (reqTokens.length > 0) {
        const key = reqTokens.join("\u0000");
        if (!seenClauses.has(key)) {
          seenClauses.add(key);
          synonymClauses.push({ phrase: item, reqTokens });
        }
      }
    }
  }

  return {
    synonymTerms: [...synonymTerms],
    synonymPhrases: [...synonymPhrases],
    synonymClauses,
  };
}

function computeSynonymPhraseBM25(synonymClauses, bodyTerms, bodyLen, avgBodyLen, dfMap, totalDocs) {
  if (!synonymClauses?.length || !bodyTerms || totalDocs === 0) return 0;
  let best = 0;
  for (const clause of synonymClauses) {
    // Every required token of the synonym phrase must be present in bodyTerms
    if (!clause.reqTokens.every((t) => (bodyTerms[t] || 0) > 0)) continue;
    // Score by average BM25 across the clause's required tokens (so longer phrases don't double-count)
    const raw = computeBM25(clause.reqTokens, bodyTerms, bodyLen, avgBodyLen, dfMap, totalDocs);
    const normalized = raw / clause.reqTokens.length;
    if (normalized > best) best = normalized;
  }
  return best;
}

export function globToRegExp(globPattern) {
  const norm = normalizePosix(globPattern);
  let re = "^";
  let i = 0;
  while (i < norm.length) {
    const ch = norm[i];
    if (ch === "*") {
      if (norm[i + 1] === "*") {
        if (norm[i + 2] === "/") {
          re += "(?:.*/)?";
          i += 3;
        } else {
          re += ".*";
          i += 2;
        }
      } else {
        re += "[^/]*";
        i++;
      }
    } else if (ch === "?") {
      re += "[^/]";
      i++;
    } else if (".+^${}()|[]\\".includes(ch)) {
      re += `\\${ch}`;
      i++;
    } else {
      re += ch;
      i++;
    }
  }
  re += "$";
  return new RegExp(re, "i");
}

function splitRepoPrefixedPath(rawPath) {
  const s = String(rawPath || "").trim().replace(/\\/g, "/");
  const idx = s.indexOf(":");
  if (idx > 0 && !s.startsWith("/") && !/^[A-Za-z]:\//.test(s)) {
    return {
      repo: s.slice(0, idx).trim(),
      filePath: normalizePosix(s.slice(idx + 1)),
    };
  }
  return { repo: null, filePath: normalizePosix(s) };
}

function scoreGlobSpecificity(globPattern) {
  const norm = normalizePosix(globPattern);
  const segments = norm.split("/").filter(Boolean);
  const lastSeg = segments[segments.length - 1] || "";
  const hasDoubleStar = norm.includes("**");
  const literalSegments = segments.filter((s) => !s.includes("*") && !s.includes("?")).length;
  const lastIsLiteralFile = Boolean(
    lastSeg && !lastSeg.includes("*") && !lastSeg.includes("?") && lastSeg.includes(".")
  );

  if (lastIsLiteralFile) {
    return { score: 14, kind: "glob-file" };
  }
  if (norm === "**" || (hasDoubleStar && literalSegments === 0)) {
    return { score: 1.0, kind: "glob-broad" };
  }
  if (hasDoubleStar && literalSegments <= 1 && lastSeg === "**") {
    return { score: 1.5, kind: "glob-broad" };
  }
  const base = hasDoubleStar ? 7.5 : 9;
  const bonus = Math.min(3, literalSegments * 0.8);
  return { score: Math.round((base + bonus) * 100) / 100, kind: "glob" };
}

/**
 * Match query code paths against entry.paths (supporting <repo>:<glob> and plain globs).
 */
export function matchCodePath(entryPaths, queryCodePaths, entryScope, currentRepo = null) {
  const queries = (Array.isArray(queryCodePaths) ? queryCodePaths : [queryCodePaths])
    .filter(Boolean)
    .map(splitRepoPrefixedPath);
  if (queries.length === 0 || !Array.isArray(entryPaths) || entryPaths.length === 0) {
    return { matched: false, kind: null, score: 0, matchedPaths: [] };
  }

  const parsedScope = parseScope(entryScope);
  const scopeRepo = parsedScope?.kind === "repo" ? parsedScope.name : null;

  let bestScore = 0;
  let bestKind = null;
  const matchedPaths = [];

  for (const rawEp of entryPaths) {
    const ep = splitRepoPrefixedPath(rawEp);
    const epRepo = ep.repo || scopeRepo;
    const isGlob = ep.filePath.includes("*") || ep.filePath.includes("?");
    const epDir = path.posix.dirname(ep.filePath);

    for (const q of queries) {
      const qRepo = q.repo || currentRepo;
      // If entry path specifies a repo and query has a different repo, skip
      if (epRepo && qRepo && epRepo !== qRepo) continue;

      let score = 0;
      let kind = null;
      if (!isGlob && ep.filePath.toLowerCase() === q.filePath.toLowerCase()) {
        score = 18;
        kind = "exact";
      } else if (isGlob && globToRegExp(ep.filePath).test(q.filePath)) {
        const spec = scoreGlobSpecificity(ep.filePath);
        score = spec.score;
        kind = spec.kind;
      } else {
        const qDir = path.posix.dirname(q.filePath);
        if (
          !isGlob &&
          epDir !== "." &&
          (q.filePath.toLowerCase().startsWith(`${epDir.toLowerCase()}/`) ||
            epDir.toLowerCase() === qDir.toLowerCase())
        ) {
          score = 4.5;
          kind = "dir";
        }
      }

      if (score > 0) {
        matchedPaths.push(rawEp);
        if (score > bestScore) {
          bestScore = score;
          bestKind = kind;
        }
      }
    }
  }

  return {
    matched: bestScore > 0,
    kind: bestKind,
    score: bestScore,
    matchedPaths: [...new Set(matchedPaths)],
  };
}

function computeBM25(queryTerms, bodyTerms, bodyLen, avgBodyLen, dfMap, totalDocs) {
  if (!queryTerms.length || !bodyTerms || totalDocs === 0) return 0;
  const k1 = 1.2;
  const b = 0.75;
  const avgLen = avgBodyLen > 0 ? avgBodyLen : 1;
  let score = 0;

  for (const term of queryTerms) {
    const tf = bodyTerms[term] || 0;
    if (tf === 0) continue;
    const df = dfMap.get(term) || 1;
    const idf = Math.log(1 + (totalDocs - df + 0.5) / (df + 0.5));
    const denom = tf + k1 * (1 - b + b * ((bodyLen || 1) / avgLen));
    score += idf * ((tf * (k1 + 1)) / denom);
  }
  return score;
}

function ageInDays(dateStr, nowMs) {
  if (!dateStr) return 0;
  const parsed = Date.parse(`${dateStr}T00:00:00Z`);
  if (Number.isNaN(parsed)) return 0;
  return Math.max(0, (nowMs - parsed) / (1000 * 60 * 60 * 24));
}

function extractSnippetsFromBody(body, queryRaw, queryTerms, maxSnippets = 3, radius = 80, fallbackNeedles = []) {
  const cleanBody = String(body || "").replace(/\r\n/g, "\n");
  if (!cleanBody.trim()) return [];
  const lines = cleanBody.split("\n");

  const searchNeedles = [];
  if (queryRaw && queryRaw.trim().length >= 2) searchNeedles.push(queryRaw.trim().toLowerCase());
  for (const t of queryTerms) {
    if (t.length >= 2 && !searchNeedles.includes(t)) searchNeedles.push(t);
  }
  for (const t of fallbackNeedles || []) {
    if (t && t.length >= 2 && !searchNeedles.includes(t)) searchNeedles.push(t);
  }
  if (searchNeedles.length === 0) {
    return [{ heading: null, text: cleanBody.slice(0, 160).trim() + (cleanBody.length > 160 ? "…" : "") }];
  }

  const snippets = [];
  let currentHeading = null;
  let lastLineHit = -10;

  for (let i = 0; i < lines.length && snippets.length < maxSnippets; i++) {
    const line = lines[i];
    const hMatch = /^#{2,3}\s+(.+?)\s*#*\s*$/.exec(line);
    if (hMatch) {
      currentHeading = hMatch[1].trim();
      continue;
    }
    const lower = line.toLowerCase();
    let hitIdx = -1;
    for (const needle of searchNeedles) {
      const pos = lower.indexOf(needle);
      if (pos !== -1) {
        hitIdx = pos;
        break;
      }
    }
    if (hitIdx !== -1 && i - lastLineHit >= 2) {
      lastLineHit = i;
      const start = Math.max(0, hitIdx - radius);
      const end = Math.min(line.length, hitIdx + radius);
      const prefix = start > 0 ? "…" : "";
      const suffix = end < line.length ? "…" : "";
      snippets.push({
        heading: currentHeading,
        text: `${prefix}${line.slice(start, end).trim()}${suffix}`,
      });
    }
  }
  return snippets;
}

function searchActiveTasksDocs(globalLib, queryRaw, queryTerms, filters) {
  const results = [];
  if (!globalLib?.index?.activeTasks) return results;
  const queryLower = String(queryRaw || "").toLowerCase();

  for (const task of Object.values(globalLib.index.activeTasks)) {
    if (filters.repo && !(task.repos || []).includes(filters.repo)) continue;
    if (filters.domain && task.domain !== filters.domain) continue;

    const hay = [
      task.taskId,
      task.title,
      task.domain || "",
      ...(task.repos || []),
      ...(task.entities || []),
      ...(task.tickets || []),
    ]
      .join(" ")
      .toLowerCase();

    let cardScore = 0;
    if (queryLower && hay.includes(queryLower)) cardScore += 8;
    for (const t of queryTerms) {
      if (hay.includes(t)) cardScore += 2.5;
    }

    // Also scan active task markdown doc bodies (design/plan/research/report/verify) so body content is recallable
    let bestDocPath = task.cardRelPath;
    let bestDocScore = 0;
    let bestSnippets = [];
    const taskDirAbs = path.join(globalLib.rootDir, "workspace", "active", task.dirName || task.taskId);
    if (queryLower && fs.existsSync(taskDirAbs)) {
      let dirents = [];
      try {
        dirents = fs.readdirSync(taskDirAbs, { withFileTypes: true });
      } catch {
        dirents = [];
      }
      for (const d of dirents) {
        if (!d.isFile() || !d.name.endsWith(".md") || d.name.endsWith("-任务卡.md") || d.name === "_task.md") {
          continue;
        }
        const docAbs = path.join(taskDirAbs, d.name);
        try {
          const stat = fs.statSync(docAbs);
          if (stat.size > 256 * 1024) continue;
          const parsed = parseFrontmatter(fs.readFileSync(docAbs, "utf8"));
          const bodyLower = String(parsed.body || "").toLowerCase();
          let ds = 0;
          if (d.name.toLowerCase().includes(queryLower)) ds += 5;
          if (bodyLower.includes(queryLower)) ds += 6;
          for (const t of queryTerms) {
            if (bodyLower.includes(t)) ds += 1.5;
          }
          if (ds > bestDocScore) {
            bestDocScore = ds;
            bestDocPath = `workspace/active/${task.dirName || task.taskId}/${d.name}`;
            bestSnippets = extractSnippetsFromBody(parsed.body, queryRaw, queryTerms, 2, 80);
          }
        } catch {
          // ignore unreadable task doc
        }
      }
    }

    const totalScore = cardScore + bestDocScore;
    if (totalScore > 0 || (!queryLower && filters.includeActiveTasks)) {
      results.push({
        lib: "global",
        path: bestDocScore > 0 ? bestDocPath : task.cardRelPath,
        title: `[活跃任务] ${task.title}`,
        type: "task",
        scope: task.domain ? `domain:${task.domain}` : task.repos?.[0] ? `repo:${task.repos[0]}` : "global",
        repos: task.repos || [],
        summary: `状态: ${task.status} | 文档: ${Object.values(task.docs || {}).join(", ") || "无"}`,
        status: task.status,
        updated: task.updated,
        score: Math.round((totalScore || 1) * 100) / 100,
        isActiveTask: true,
        taskId: task.taskId,
        snippets: bestSnippets,
      });
    }
  }
  return results;
}

function searchRawSourcesDocs(globalLib, queryRaw, queryTerms) {
  const results = [];
  if (!globalLib?.index?.rawSources) return results;
  const queryLower = String(queryRaw || "").toLowerCase();

  for (const rawSrc of Object.values(globalLib.index.rawSources)) {
    const absPath = path.join(globalLib.rootDir, rawSrc.path);
    const ext = (rawSrc.ext || path.extname(rawSrc.path)).toLowerCase();
    let title = rawSrc.fileName.replace(/\.[^.]+$/, "");
    let sourceUrl = null;
    let bodyText = "";
    let tagsText = "";

    if (!RAW_BINARY_EXTS.has(ext) && rawSrc.size <= 256 * 1024 && fs.existsSync(absPath)) {
      try {
        const rawContent = fs.readFileSync(absPath, "utf8");
        if (RAW_HTML_EXTS.has(ext)) {
          const stripped = stripHtmlForPreview(rawContent);
          if (stripped.title) title = stripped.title;
          bodyText = stripped.text;
        } else if (ext === ".md" || ext === ".markdown") {
          const parsed = parseFrontmatter(rawContent);
          if (parsed.data?.title) title = String(parsed.data.title);
          if (parsed.data?.source_url) sourceUrl = String(parsed.data.source_url);
          if (Array.isArray(parsed.data?.tags)) tagsText = parsed.data.tags.join(" ");
          bodyText = parsed.body || "";
        } else {
          bodyText = rawContent;
        }
      } catch {
        // ignore unreadable raw file
      }
    }

    const metaHay = [rawSrc.path, rawSrc.fileName, title, sourceUrl || "", tagsText].join(" ").toLowerCase();
    const bodyLower = bodyText.toLowerCase();

    let score = 0;
    if (queryLower) {
      if (metaHay.includes(queryLower)) score += 9;
      if (bodyLower.includes(queryLower)) score += 5;
    }
    for (const t of queryTerms) {
      if (metaHay.includes(t)) score += 2.5;
      else if (bodyLower.includes(t)) score += 1.5;
    }

    if (score > 0 || !queryLower) {
      const snippets = bodyText ? extractSnippetsFromBody(bodyText, queryRaw, queryTerms, 2, 80) : [];
      results.push({
        lib: "global",
        path: rawSrc.path,
        title: `[raw:${rawSrc.status}] ${title}`,
        rawTitle: title,
        type: "raw",
        scope: "raw",
        repos: [],
        summary: `${sourceUrl ? `来源: ${sourceUrl} | ` : ""}状态: ${rawSrc.status}${rawSrc.promotedTo?.length ? ` -> ${rawSrc.promotedTo.join(", ")}` : ""}`,
        status: rawSrc.status,
        updated: rawSrc.updated,
        score: Math.round((score || 1) * 100) / 100,
        isRawSource: true,
        sourceUrl,
        snippets,
      });
    }
  }
  return results;
}

/**
 * Multi-signal in-memory BM25 + codePath + entity + capability search.
 */
export function searchEntries(loadedLibs, params = {}) {
  const {
    query = "",
    codePath,
    entity,
    repo,
    module: moduleFilter,
    domain,
    scope,
    type,
    tags,
    role,
    lib,
    includeDeprecated = true,
    includeActiveTasks = false,
    includeRaw = false,
    currentRepo = null,
    currentModule = null,
    synonyms = null,
    limit = 10,
    nowMs = Date.now(),
  } = params;

  const queryRaw = String(query || "").trim();
  const queryLower = queryRaw.toLowerCase();
  const queryTerms = [...new Set(tokenize(queryRaw))];
  const { synonymTerms, synonymPhrases, synonymClauses } = expandQuerySynonyms(queryLower, queryTerms, synonyms);
  const synonymMetaCandidates = [...new Set([...synonymTerms, ...synonymPhrases])];
  const allMatchTerms = [...queryTerms, ...synonymTerms];
  const entityQuery = entity ? String(entity).trim().toLowerCase() : null;
  const moduleQuery = moduleFilter ? String(moduleFilter).trim().toLowerCase() : null;
  const tagFilters = Array.isArray(tags)
    ? tags.map((t) => String(t).trim().toLowerCase()).filter(Boolean)
    : typeof tags === "string" && tags.trim()
      ? [tags.trim().toLowerCase()]
      : [];

  const targetLibs = loadedLibs.filter((l) => !lib || lib === "all" || l.libKind === lib);

  // Collect direct upstream/dependency repos declared on the active repo's overview for 2nd-order affinity boost
  const activeRepo = currentRepo || repo;
  const depRepoSet = new Set();
  if (activeRepo) {
    for (const libObj of loadedLibs) {
      for (const entry of Object.values(libObj.index?.entries || {})) {
        if (entry.type === "overview" && entry.scope === `repo:${activeRepo}` && entry.status !== "deprecated") {
          for (const rawDep of entry.dependsOn || []) {
            const depName = String(rawDep || "").split("/")[0].trim();
            if (depName && depName !== activeRepo) depRepoSet.add(depName);
          }
        }
      }
    }
  }

  // Build corpus-level DF & avgBodyLen for BM25
  const allDocs = [];
  const dfMap = new Map();
  let totalBodyLen = 0;

  for (const libObj of targetLibs) {
    for (const [relPath, entry] of Object.entries(libObj.index.entries || {})) {
      allDocs.push({ libObj, relPath, entry });
      totalBodyLen += entry.bodyLen || 0;
      for (const term of Object.keys(entry.bodyTerms || {})) {
        dfMap.set(term, (dfMap.get(term) || 0) + 1);
      }
    }
  }

  const totalDocs = allDocs.length;
  const avgBodyLen = totalDocs > 0 ? totalBodyLen / totalDocs : 1;
  const scored = [];

  for (const { libObj, relPath, entry } of allDocs) {
    // Hard filters
    if (!includeDeprecated && entry.status === "deprecated") continue;
    if (type && entry.type !== type) continue;
    if (role && entry.role !== role) continue;
    if (scope && entry.scope !== scope) continue;
    if (domain && entry.scope !== `domain:${domain}`) continue;
    if (repo && !(entry.repos || []).includes(repo) && entry.scope !== `repo:${repo}`) continue;
    const modulesLower = (entry.modules || []).map((m) => m.toLowerCase());
    const moduleNamesOnly = modulesLower.map((m) => (m.includes("/") ? m.split("/").pop() : m));
    if (moduleQuery) {
      const modHit =
        modulesLower.includes(moduleQuery) ||
        moduleNamesOnly.includes(moduleQuery) ||
        modulesLower.some((m) => m.includes(moduleQuery));
      if (!modHit) continue;
    }
    if (tagFilters.length > 0) {
      const entryTagsLower = new Set((entry.tags || []).map((t) => t.toLowerCase()));
      if (!tagFilters.every((tf) => entryTagsLower.has(tf))) continue;
    }

    let rawScore = 0;
    const signals = [];

    // 1. Entity / ticket exact match
    const entitiesLower = (entry.entities || []).map((e) => e.toLowerCase());
    const ticketsLower = (entry.tickets || []).map((t) => t.toLowerCase());
    if (entityQuery) {
      if (entitiesLower.includes(entityQuery) || ticketsLower.includes(entityQuery)) {
        rawScore += 12;
        signals.push("entity:exact");
      } else if (entitiesLower.some((e) => e.includes(entityQuery))) {
        rawScore += 7;
        signals.push("entity:partial");
      }
    }
    if (queryLower) {
      if (entitiesLower.includes(queryLower) || ticketsLower.includes(queryLower)) {
        rawScore += 12;
        signals.push("entity:query");
      } else if (queryTerms.some((t) => entitiesLower.includes(t) || ticketsLower.includes(t))) {
        rawScore += 12;
        signals.push("entity:term");
      }
    }

    // 1.5 Module first-class match (+10 exact, +6 partial)
    if (moduleQuery) {
      if (modulesLower.includes(moduleQuery) || moduleNamesOnly.includes(moduleQuery)) {
        rawScore += 10;
        signals.push("module:exact");
      } else {
        rawScore += 6;
        signals.push("module:partial");
      }
    }
    if (queryLower && modulesLower.length > 0) {
      if (
        modulesLower.includes(queryLower) ||
        moduleNamesOnly.includes(queryLower) ||
        queryTerms.some((t) => modulesLower.includes(t) || moduleNamesOnly.includes(t))
      ) {
        rawScore += 10;
        signals.push("module:query");
      } else if (modulesLower.some((m) => m.includes(queryLower))) {
        rawScore += 6;
        signals.push("module:contains");
      }
    }

    // 2. CodePath match
    let matchedPaths = [];
    let matchedPathKind = null;
    if (codePath) {
      const cp = matchCodePath(entry.paths, codePath, entry.scope, currentRepo || repo);
      if (cp.matched) {
        rawScore += cp.score;
        matchedPaths = cp.matchedPaths;
        matchedPathKind = cp.kind;
        signals.push(`path:${cp.kind}`);
      }
    }

    // 3. Keyword signals (title, aliases, capabilities, tags, scope/repos, headings, summary, BM25 body)
    if (queryLower) {
      const titleLower = (entry.title || "").toLowerCase();
      const aliasesLower = (entry.aliases || []).map((a) => a.toLowerCase());

      if (titleLower === queryLower || aliasesLower.includes(queryLower)) {
        rawScore += 12;
        signals.push("title:exact");
      } else if (
        titleLower.includes(queryLower) ||
        aliasesLower.some((a) => a.includes(queryLower))
      ) {
        rawScore += 8;
        signals.push("title:phrase");
      } else if (queryTerms.length > 0) {
        const hitCount = queryTerms.filter(
          (t) => titleLower.includes(t) || aliasesLower.some((a) => a.includes(t))
        ).length;
        if (hitCount > 0) {
          const coverage = hitCount / queryTerms.length;
          rawScore += Math.round(6 * coverage * 100) / 100;
          signals.push("title:partial");
        } else if (
          synonymPhrases.some((p) => titleLower.includes(p) || aliasesLower.some((a) => a.includes(p)))
        ) {
          rawScore += 4;
          signals.push("title:synonym");
        }
      }

      // Capabilities (high weight for dependency repo lookup)
      const capText = (entry.capabilities || []).join(" ").toLowerCase();
      if (capText) {
        let capScore = 0;
        for (const t of queryTerms) {
          if (capText.includes(t)) capScore += 5;
        }
        if (capScore === 0) {
          for (const t of synonymMetaCandidates) {
            if (capText.includes(t)) capScore += 3;
          }
        }
        if (capScore > 0) {
          rawScore += Math.min(10, capScore);
          signals.push("capabilities");
        }
      }

      // Tags
      const tagsLower = (entry.tags || []).map((t) => t.toLowerCase());
      let tagScore = 0;
      for (const t of queryTerms) {
        if (tagsLower.some((et) => et === t || et.includes(t))) tagScore += 3.5;
      }
      if (tagScore === 0) {
        for (const t of synonymMetaCandidates) {
          if (tagsLower.some((et) => et === t || et.includes(t))) tagScore += 2.2;
        }
      }
      if (tagScore > 0) {
        rawScore += Math.min(10, tagScore);
        signals.push("tags");
      }

      // Scope / repos
      const scopeRepoText = `${entry.scope} ${(entry.repos || []).join(" ")}`.toLowerCase();
      if (scopeRepoText.includes(queryLower) || queryTerms.some((t) => scopeRepoText.includes(t))) {
        rawScore += 2.5;
        signals.push("scope/repo");
      }

      // Headings (weighted by coverage)
      const headingsText = (entry.headings || []).join(" ").toLowerCase();
      if (headingsText) {
        let hScore = 0;
        for (const t of queryTerms) {
          if (headingsText.includes(t)) hScore += 2.5;
        }
        if (hScore === 0) {
          for (const t of synonymMetaCandidates) {
            if (headingsText.includes(t)) hScore += 1.6;
          }
        }
        if (hScore > 0) {
          rawScore += Math.min(6, hScore);
          signals.push("headings");
        }
      }

      // Summary
      const summaryLower = (entry.summary || "").toLowerCase();
      if (summaryLower) {
        let sScore = 0;
        for (const t of queryTerms) {
          if (summaryLower.includes(t)) sScore += 2;
        }
        if (sScore === 0) {
          for (const t of synonymMetaCandidates) {
            if (summaryLower.includes(t)) sScore += 1.3;
          }
        }
        if (sScore > 0) {
          rawScore += Math.min(5, sScore);
          signals.push("summary");
        }
      }

      // Body BM25 (primary terms full weight + phrase-conjunction synonym expansion discounted)
      const primaryBm25 = computeBM25(queryTerms, entry.bodyTerms, entry.bodyLen, avgBodyLen, dfMap, totalDocs);
      const synBm25 =
        synonymClauses.length > 0
          ? computeSynonymPhraseBM25(synonymClauses, entry.bodyTerms, entry.bodyLen, avgBodyLen, dfMap, totalDocs)
          : 0;
      const combinedBm25 = primaryBm25 + synBm25 * 0.7;
      if (combinedBm25 > 0) {
        rawScore += Math.min(18, combinedBm25 * 2.5);
        signals.push(primaryBm25 > 0 ? "body:bm25" : "body:synonym");
      }
    }

    // Require at least one signal hit when query/codePath/entity/module was provided
    const hasSearchSignal = Boolean(queryLower || codePath || entityQuery || moduleQuery);
    if (hasSearchSignal && rawScore === 0) continue;
    if (!hasSearchSignal) rawScore = 1;

    // CodePath specificity tier multiplier prevents broad `**` overviews from outranking exact path docs
    if (codePath) {
      if (matchedPathKind === "exact") rawScore *= 1.85;
      else if (matchedPathKind === "glob-file") rawScore *= 1.5;
      else if (matchedPathKind === "glob") rawScore *= 1.2;
      else if (matchedPathKind === "dir") rawScore *= 1.05;
      else if (matchedPathKind === "glob-broad") rawScore *= 0.8;
      else rawScore *= 0.7;
    }

    // Current repo, direct dependency repo (2nd-order), & submodule affinity boost
    if (activeRepo && (entry.repos || []).includes(activeRepo)) {
      rawScore *= 1.25;
    } else if (depRepoSet.size > 0 && (entry.repos || []).some((r) => depRepoSet.has(r))) {
      rawScore *= 1.12;
      signals.push("dep_repo_affinity");
    }
    if (currentModule) {
      const curModLower = currentModule.toLowerCase();
      if (modulesLower.includes(curModLower) || moduleNamesOnly.includes(curModLower)) {
        rawScore *= 1.2;
      }
    }

    // Time decay (evergreen entries do not decay)
    const timeFactor = entry.evergreen ? 1.0 : 0.7 + 0.3 * Math.exp(-ageInDays(entry.updated, nowMs) / 365);

    // Status factor
    const statusFactor = entry.status === "deprecated" ? 0.25 : entry.status === "draft" ? 0.8 : 1.0;

    const finalScore = Math.round(rawScore * timeFactor * statusFactor * 100) / 100;

    scored.push({
      libObj,
      relPath,
      entry,
      score: finalScore,
      signals,
      matchedPaths,
    });
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return (b.entry.updated || "").localeCompare(a.entry.updated || "");
  });

  const topItems = scored.slice(0, limit);

  // Only read Top-K files from disk to extract contextual snippets
  const results = topItems.map(({ libObj, relPath, entry, score, signals, matchedPaths }) => {
    let snippets = [];
    if (queryRaw) {
      try {
        const absPath = path.join(libObj.rootDir, relPath);
        const rawText = fs.readFileSync(absPath, "utf8");
        const { body } = parseFrontmatter(rawText);
        snippets = extractSnippetsFromBody(body, queryRaw, queryTerms, 3, 80, [
          ...synonymPhrases,
          ...synonymTerms,
        ]);
      } catch {
        snippets = [];
      }
    }
    return {
      lib: libObj.libKind,
      path: relPath,
      title: entry.status === "deprecated" ? `[已废弃] ${entry.title}` : entry.title,
      rawTitle: entry.title,
      type: entry.type,
      scope: entry.scope,
      repos: entry.repos,
      modules: entry.modules || [],
      role: entry.role,
      stack: entry.stack || [],
      summary: entry.summary,
      localPath: entry.localPath,
      status: entry.status,
      supersededBy: entry.supersededBy,
      updated: entry.updated,
      score,
      signals,
      matchedPaths,
      snippets,
    };
  });

  if (includeActiveTasks) {
    const globalLib = targetLibs.find((l) => l.libKind === "global");
    const taskHits = searchActiveTasksDocs(globalLib, queryRaw, allMatchTerms, {
      repo,
      domain,
      includeActiveTasks,
    });
    results.push(...taskHits);
  }

  if (includeRaw) {
    const globalLib = targetLibs.find((l) => l.libKind === "global");
    const rawHits = searchRawSourcesDocs(globalLib, queryRaw, allMatchTerms);
    results.push(...rawHits);
  }

  if (includeActiveTasks || includeRaw) {
    results.sort((a, b) => b.score - a.score);
  }

  return {
    total: scored.length,
    results: results.slice(0, limit),
  };
}

const GENERIC_TITLE_SUFFIX_RE =
  /(?:方案|机制|设计|策略|指南|规范|文档|说明|总结|分析|记录|架构|流程|链路|手册|复盘|design|spec|guide|plan|doc|strategy|mechanism)$/i;

function normalizeTitleForSimilarity(title) {
  let s = String(title || "").trim();
  // Strip up to 2 trailing generic doc-type suffix nouns (e.g. "支付回调幂等方案" -> "支付回调幂等")
  for (let i = 0; i < 2; i++) {
    const next = s.replace(GENERIC_TITLE_SUFFIX_RE, "").trim();
    if (!next || next === s || next.length < 2) break;
    s = next;
  }
  return s;
}

/**
 * Lightweight anti-fragmentation similarity check before wiki_save.
 */
export function findSimilarEntries(loadedLibs, candidate, { threshold = 0.65, limit = 3 } = {}) {
  if (threshold >= 1) return [];
  const candTokens = new Set(
    tokenize(
      [
        normalizeTitleForSimilarity(candidate.title || ""),
        ...(candidate.aliases || []),
        ...(candidate.tags || []),
        ...(candidate.modules || []),
        ...(candidate.entities || []),
      ].join(" ")
    )
  );
  if (candTokens.size === 0) return [];

  const candRepos = new Set(candidate.repos || []);
  const hits = [];

  for (const libObj of loadedLibs) {
    for (const [relPath, entry] of Object.entries(libObj.index.entries || {})) {
      if (entry.status === "deprecated") continue;
      // Scope proximity filter: same scope, overlapping repo, or global
      const sameScope = entry.scope === candidate.scope;
      const overlapRepo = (entry.repos || []).some((r) => candRepos.has(r));
      const isGlobal = entry.scope === "global" || candidate.scope === "global";
      if (!sameScope && !overlapRepo && !isGlobal) continue;

      const entryTokens = new Set(
        tokenize(
          [
            normalizeTitleForSimilarity(entry.title || ""),
            ...(entry.aliases || []),
            ...(entry.tags || []),
            ...(entry.modules || []),
            ...(entry.entities || []),
          ].join(" ")
        )
      );
      if (entryTokens.size === 0) continue;

      let inter = 0;
      for (const t of candTokens) {
        if (entryTokens.has(t)) inter++;
      }
      const union = candTokens.size + entryTokens.size - inter;
      const jaccard = union > 0 ? inter / union : 0;
      const containment = inter / Math.min(candTokens.size, entryTokens.size);
      const similarity = Math.round(Math.max(jaccard, containment * 0.85) * 100) / 100;

      if (similarity >= threshold) {
        hits.push({
          lib: libObj.libKind,
          path: relPath,
          title: entry.title,
          type: entry.type,
          scope: entry.scope,
          summary: entry.summary,
          headings: entry.headings,
          similarity,
        });
      }
    }
  }

  hits.sort((a, b) => b.similarity - a.similarity);
  return hits.slice(0, limit);
}
