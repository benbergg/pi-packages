import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parseFrontmatter, stringifyFrontmatter } from "./frontmatter.mjs";
import {
  extractHeadings,
  normalizeHeadingText,
  normalizePosix,
  normalizeStringArray,
  resolveEntryRelPath,
  resolveScopeBaseDir,
  todayDateStr,
  updateSection,
} from "./entry.mjs";
import { loadLibrariesIndexes, loadOrRefreshIndex, tokenize } from "./index-store.mjs";
import { resolveLibraries } from "./library.mjs";
import { appendLogEntry, syncAllAffectedMocs } from "./moc.mjs";
import { computeBacklinks, locateEntry } from "./query.mjs";
import {
  RAW_BINARY_EXTS,
  RAW_HTML_EXTS,
  RAW_SUPPORTED_EXTS,
  recordRawIngested,
  resolveRawSourcePath,
  stripHtmlForPreview,
} from "./raw.mjs";
import { saveEntry, updateEntry } from "./save.mjs";
import { findSimilarEntries } from "./search.mjs";
import { extractActiveTaskIdFromPath, findTaskDir, getTask } from "./task.mjs";

function sha256Text(text) {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

const ABSORB_IGNORED_DIRS = new Set([
  ".git",
  ".wiki",
  ".cache",
  ".obsidian",
  "node_modules",
  "assets",
  "evidence",
  "attachments",
  "images",
  "img",
  "trash",
]);

const TRANSIENT_DOC_RE =
  /(?:临时|流水账|草稿|会议纪要|纪要|便签|随手记|scratch|minutes|meeting[-_ ]?notes?|wip|raw[-_ ]?log)/i;

function countMarkdownTables(body) {
  const matches = String(body || "").match(/^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$/gm);
  return matches ? matches.length : 0;
}

function extractExcerpt(body, maxLen = 120) {
  for (const rawLine of String(body || "").replace(/\r\n/g, "\n").split("\n")) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith(">") || line.startsWith("```") || line.startsWith("|")) {
      continue;
    }
    return line.length > maxLen ? `${line.slice(0, maxLen - 1).trimEnd()}…` : line;
  }
  return "";
}

function isTransientSourceDoc(doc) {
  if (doc.docType === "plan" || doc.docType === "verify") return true;
  const explicitDurable =
    doc.frontmatter?.doc_type &&
    ["design", "decision", "howto", "reference", "incident", "report"].includes(doc.frontmatter.doc_type);
  if (explicitDurable) return false;
  const nameAndTitle = `${doc.fileName || ""} ${doc.title || ""}`;
  return TRANSIENT_DOC_RE.test(nameAndTitle);
}

function suggestMergeSection(sourceDoc, targetHeadings = []) {
  if (!Array.isArray(targetHeadings) || targetHeadings.length === 0) {
    return { suggestedSection: null, sectionConfidence: 0 };
  }
  const sourceHeadings = (sourceDoc.headings || []).map((h) => ({
    raw: h,
    norm: normalizeHeadingText(h),
    tokens: new Set(tokenize(h)),
  }));
  const titleTokens = new Set(tokenize(sourceDoc.title || ""));

  let bestHeading = null;
  let bestScore = 0;

  for (const th of targetHeadings) {
    const thNorm = normalizeHeadingText(th);
    if (!thNorm || thNorm === "知识索引") continue;
    const thTokens = new Set(tokenize(th));

    let score = 0;
    for (const sh of sourceHeadings) {
      if (sh.norm === thNorm) {
        score = Math.max(score, 1.0);
        break;
      }
      if (sh.norm && (sh.norm.includes(thNorm) || thNorm.includes(sh.norm))) {
        score = Math.max(score, 0.8);
      }
      if (sh.tokens.size > 0 && thTokens.size > 0) {
        let inter = 0;
        for (const t of sh.tokens) if (thTokens.has(t)) inter++;
        const union = sh.tokens.size + thTokens.size - inter;
        if (union > 0) score = Math.max(score, inter / union);
      }
    }

    if (score < 0.5 && titleTokens.size > 0 && thTokens.size > 0) {
      let inter = 0;
      for (const t of thTokens) if (titleTokens.has(t)) inter++;
      if (inter > 0) {
        score = Math.max(score, (inter / thTokens.size) * 0.7);
      }
    }

    if (score > bestScore) {
      bestScore = score;
      bestHeading = th;
    }
  }

  if (bestScore >= 0.35 && bestHeading) {
    return {
      suggestedSection: bestHeading,
      sectionConfidence: Math.round(bestScore * 100) / 100,
    };
  }
  return { suggestedSection: null, sectionConfidence: 0 };
}

function matchesPatternList(relPath, patterns) {
  if (!Array.isArray(patterns) || patterns.length === 0) return false;
  const lower = relPath.toLowerCase();
  return patterns.some((p) => {
    const clean = String(p || "").trim().toLowerCase();
    return clean && lower.includes(clean);
  });
}

function collectSourceDocs(sourcePath, { include = [], exclude = [], isRawDir = false } = {}) {
  const abs = path.resolve(sourcePath);
  if (!fs.existsSync(abs)) {
    throw new Error(`Source path does not exist: '${sourcePath}'`);
  }
  const stat = fs.statSync(abs);
  const docs = [];

  const readOne = (fileAbs, relName) => {
    const normRel = normalizePosix(relName);
    if (include.length > 0 && !matchesPatternList(normRel, include)) return;
    if (exclude.length > 0 && matchesPatternList(normRel, exclude)) return;
    const ext = path.extname(fileAbs).toLowerCase();
    const baseName = path.basename(fileAbs);
    const stem = ext ? baseName.slice(0, -ext.length) : baseName;

    // Binary raw files (e.g. PDF): hash raw bytes without corrupting output with UTF-8 garbage
    if (RAW_BINARY_EXTS.has(ext)) {
      const fstat = fs.statSync(fileAbs);
      const binSha =
        fstat.size <= 5 * 1024 * 1024
          ? crypto.createHash("sha256").update(fs.readFileSync(fileAbs)).digest("hex")
          : crypto.createHash("sha256").update(`${fstat.size}:${Math.trunc(fstat.mtimeMs)}`).digest("hex");
      docs.push({
        fileName: baseName,
        relPath: normRel,
        absPath: fileAbs,
        ext,
        binary: true,
        docType: inferLegacyDocType(baseName),
        title: stem,
        frontmatter: {},
        body: "",
        headings: [],
        charCount: fstat.size,
        tableCount: 0,
        excerpt: `[二进制 ${ext.slice(1).toUpperCase()} 原件 (${fstat.size} bytes)，请使用多模态文件读取工具直接阅读原件后再构造 actions]`,
        sha256: binSha,
      });
      return;
    }

    const raw = fs.readFileSync(fileAbs, "utf8");
    const fileSha = sha256Text(raw);

    if (RAW_HTML_EXTS.has(ext)) {
      const stripped = stripHtmlForPreview(raw);
      const body = stripped.text;
      docs.push({
        fileName: baseName,
        relPath: normRel,
        absPath: fileAbs,
        ext,
        binary: false,
        docType: inferLegacyDocType(baseName),
        title: stripped.title || stem,
        frontmatter: {},
        body,
        headings: extractHeadings(body),
        charCount: body.length,
        tableCount: 0,
        excerpt: extractExcerpt(body),
        sha256: fileSha,
      });
      return;
    }

    const isMd = ext === ".md" || ext === ".markdown";
    const parsed = isMd ? parseFrontmatter(raw) : { data: {}, body: raw };
    const body = parsed.body || "";
    docs.push({
      fileName: baseName,
      relPath: normRel,
      absPath: fileAbs,
      ext,
      binary: false,
      docType: parsed.data?.doc_type || inferLegacyDocType(baseName),
      title: parsed.data?.title || stem,
      frontmatter: parsed.data || {},
      body,
      headings: isMd ? extractHeadings(body) : [],
      charCount: body.length,
      tableCount: isMd ? countMarkdownTables(body) : 0,
      excerpt: extractExcerpt(body),
      sha256: fileSha,
    });
  };

  if (stat.isFile()) {
    readOne(abs, path.basename(abs));
    return { docs, isDirectory: false, absSource: abs };
  }

  const walk = (dirAbs, relPrefix, depth = 0) => {
    if (depth > 8 || docs.length >= 200) return;
    let dirents;
    try {
      dirents = fs.readdirSync(dirAbs, { withFileTypes: true });
    } catch {
      return;
    }
    dirents.sort((a, b) => a.name.localeCompare(b.name));
    for (const d of dirents) {
      if (d.name.startsWith(".")) continue;
      const childAbs = path.join(dirAbs, d.name);
      const childRel = relPrefix ? `${relPrefix}/${d.name}` : d.name;
      if (d.isDirectory()) {
        if (ABSORB_IGNORED_DIRS.has(d.name.toLowerCase())) continue;
        walk(childAbs, childRel, depth + 1);
      } else if (d.isFile()) {
        const ext = path.extname(d.name).toLowerCase();
        const accepted = isRawDir
          ? RAW_SUPPORTED_EXTS.has(ext)
          : ext === ".md" || ext === ".markdown";
        if (!accepted) continue;
        if (d.name === "归档清单.md" || d.name.endsWith("-任务卡.md") || d.name === "_task.md") continue;
        readOne(childAbs, childRel);
      }
    }
  };

  walk(abs, "", 0);
  return { docs, isDirectory: true, absSource: abs };
}

function inferLegacyDocType(fileName) {
  if (fileName.includes("计划") || /plan/i.test(fileName)) return "plan";
  if (fileName.includes("设计") || /design/i.test(fileName)) return "design";
  if (fileName.includes("验证") || /verify/i.test(fileName)) return "verify";
  if (fileName.includes("排查") || fileName.includes("故障") || /incident/i.test(fileName)) return "incident";
  if (fileName.includes("调研") || /research/i.test(fileName)) return "research";
  if (fileName.includes("SOP") || fileName.includes("指南") || /sop|howto/i.test(fileName)) return "howto";
  return "reference";
}

function defaultScopeForSource(meta, env, loadedLibs = []) {
  if (meta.domain && String(meta.domain).trim().toLowerCase() !== "shared") {
    return { scope: `domain:${String(meta.domain).trim()}`, needsDomainChoice: false, inferredDomain: null, availableDomains: [] };
  }
  const repos = normalizeStringArray(meta.repos);
  if (repos.length >= 2) {
    const repoSetLower = new Set(repos.map((r) => r.toLowerCase()));
    const domainOverlap = new Map(); // domainName -> overlapCount
    const allDomains = new Set();

    for (const libObj of loadedLibs || []) {
      for (const entry of Object.values(libObj.index?.entries || {})) {
        if (entry.status === "deprecated") continue;
        if (!entry.scope?.startsWith("domain:")) continue;
        const dom = entry.scope.slice(7).trim();
        if (!dom || dom.toLowerCase() === "shared") continue;
        allDomains.add(dom);
        let overlap = 0;
        for (const r of entry.repos || []) {
          if (repoSetLower.has(r.toLowerCase())) overlap++;
        }
        if (overlap > 0) {
          domainOverlap.set(dom, Math.max(domainOverlap.get(dom) || 0, overlap));
        }
      }
    }

    const knownDomains = env.config?.knownDomains || {};
    for (const dom of Object.keys(knownDomains)) {
      if (dom && dom.toLowerCase() !== "shared") allDomains.add(dom);
    }

    // 1. Prefer existing non-shared domain with highest repo overlap
    if (domainOverlap.size > 0) {
      const best = [...domainOverlap.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0][0];
      return {
        scope: `domain:${best}`,
        needsDomainChoice: false,
        inferredDomain: best,
        availableDomains: [...allDomains].sort(),
      };
    }

    // 2. Try matching against knownDomains by token overlap on title/repos/modules
    const cueTokens = new Set(
      tokenize([meta.title || "", ...repos, ...(meta.modules || [])].join(" "))
    );
    let bestKnown = null;
    let bestKnownScore = 0;
    for (const [dom, desc] of Object.entries(knownDomains)) {
      if (!dom || dom.toLowerCase() === "shared") continue;
      const domTokens = new Set(tokenize(`${dom} ${desc || ""}`));
      let hit = 0;
      for (const t of domTokens) {
        if (cueTokens.has(t)) hit++;
      }
      if (hit > bestKnownScore) {
        bestKnownScore = hit;
        bestKnown = dom;
      }
    }
    if (bestKnown && bestKnownScore > 0) {
      return {
        scope: `domain:${bestKnown}`,
        needsDomainChoice: false,
        inferredDomain: bestKnown,
        availableDomains: [...allDomains].sort(),
      };
    }

    // 3. Never silently dump into `domain:shared` — ask caller to pick/name a concrete business domain
    return {
      scope: "domain:<业务域>",
      needsDomainChoice: true,
      inferredDomain: null,
      availableDomains: [...allDomains].sort(),
    };
  }
  if (repos.length === 1) {
    return { scope: `repo:${repos[0]}`, needsDomainChoice: false, inferredDomain: null, availableDomains: [] };
  }
  if (env.currentRepo) {
    return { scope: `repo:${env.currentRepo}`, needsDomainChoice: false, inferredDomain: null, availableDomains: [] };
  }
  return { scope: "global", needsDomainChoice: false, inferredDomain: null, availableDomains: [] };
}

function suggestedWikiType(docType) {
  if (docType === "design") return "design";
  if (docType === "incident") return "incident";
  if (docType === "howto") return "howto";
  return "reference";
}

/**
 * Preview 4-action convergence plan (merge / create / supersede / skip)
 * for either an active workspace task OR a readonly legacy sourcePath (/wiki-absorb).
 */
export function previewTaskClose({ taskId, sourcePath, include = [], exclude = [] } = {}, envInput = {}) {
  const env = resolveLibraries({
    cwd: envInput.cwd,
    config: envInput.config,
    preloaded: envInput.preloaded,
  });
  if (!env.global.exists) {
    return { ok: false, error: `Global wiki root does not exist: '${env.global.rootDir}'` };
  }

  const loadedLibs = loadLibrariesIndexes(env);
  let meta;
  let docs;
  let mode;
  let resolvedTaskId = null;
  let resolvedFromSourcePath = false;

  const activeTaskFromSource =
    !taskId && sourcePath
      ? extractActiveTaskIdFromPath(env.global.rootDir, sourcePath, envInput.cwd)
      : null;

  const rawSourceInfo =
    !taskId && sourcePath && !activeTaskFromSource
      ? resolveRawSourcePath(env.global.rootDir, sourcePath, envInput.cwd)
      : { inside: false, relPath: null, absPath: null };

  let rawRelPaths = [];

  if (sourcePath && !activeTaskFromSource) {
    mode = rawSourceInfo.inside ? "ingest" : "absorb";
    const resolvedInputPath = rawSourceInfo.inside ? rawSourceInfo.absPath : sourcePath;
    let collected;
    try {
      collected = collectSourceDocs(resolvedInputPath, {
        include,
        exclude,
        isRawDir: Boolean(rawSourceInfo.inside),
      });
    } catch (err) {
      return { ok: false, error: err.message };
    }
    if (rawSourceInfo.inside) {
      rawRelPaths = collected.docs.map((d) =>
        collected.isDirectory
          ? normalizePosix(`${rawSourceInfo.relPath}/${d.relPath}`)
          : rawSourceInfo.relPath
      );
    }
    // Merge metadata across all collected docs (not just docs[0])
    const allRepos = [];
    const allModules = [];
    const allEntities = [];
    const allTickets = [];
    let detectedDomain = null;
    for (const d of collected.docs) {
      const fm = d.frontmatter || {};
      if (!detectedDomain && typeof fm.domain === "string" && fm.domain.trim()) {
        detectedDomain = fm.domain.trim();
      }
      allRepos.push(...normalizeStringArray(fm.repos));
      if (typeof fm.repo === "string" && fm.repo.trim()) allRepos.push(fm.repo.trim());
      allModules.push(...normalizeStringArray(fm.modules));
      allEntities.push(...normalizeStringArray(fm.entities));
      allTickets.push(...normalizeStringArray(fm.tickets));
      if (typeof fm.ticket === "string" && fm.ticket.trim()) allTickets.push(fm.ticket.trim());
    }
    const firstFm = collected.docs[0]?.frontmatter || {};
    meta = {
      sourcePath: rawSourceInfo.inside ? rawSourceInfo.relPath : collected.absSource,
      title: firstFm.title || path.basename(collected.absSource, ".md"),
      domain: detectedDomain,
      repos: normalizeStringArray(allRepos),
      modules: normalizeStringArray(allModules),
      entities: normalizeStringArray(allEntities),
      tickets: normalizeStringArray(allTickets),
    };
    docs = collected.docs;
  } else {
    mode = "task";
    const candidateTaskId = activeTaskFromSource || taskId;
    if (!candidateTaskId) {
      return { ok: false, error: "Either 'taskId' or 'sourcePath' is required." };
    }
    if (activeTaskFromSource) resolvedFromSourcePath = true;
    const found = findTaskDir(env.global.rootDir, candidateTaskId);
    if (!found) {
      return { ok: false, error: `Task not found: '${candidateTaskId}'` };
    }
    resolvedTaskId = found.taskId;
    const task = getTask(env.global.rootDir, resolvedTaskId);
    if (!task) {
      return { ok: false, error: `Task not found: '${candidateTaskId}'` };
    }
    if (task.location !== "active") {
      return { ok: false, error: `Task '${resolvedTaskId}' is already archived at '${task.relDir}'.` };
    }
    meta = task;
    docs = task.documents.map((d) => ({
      ...d,
      headings: extractHeadings(d.body),
      charCount: String(d.body || "").length,
      tableCount: countMarkdownTables(d.body),
      excerpt: extractExcerpt(d.body),
      sha256: sha256Text(fs.readFileSync(d.absPath, "utf8")),
    }));
  }

  const scopeResolution = defaultScopeForSource(meta, env, loadedLibs);
  const suggestedScope = scopeResolution.scope;
  const searchScopeForSim = scopeResolution.needsDomainChoice
    ? (meta.repos?.[0] ? `repo:${meta.repos[0]}` : "global")
    : suggestedScope;
  const recommendedActions = docs.map((d) => {
    // Plans, verification checklists, and transient scratch/meeting notes default to skip
    if (d.docType === "plan" || d.docType === "verify") {
      return {
        sourceDoc: d.relPath,
        docType: d.docType,
        action: "skip",
        reason: "一次性实施步骤/验证记录保留在归档快照中，不污染正式知识库",
        headings: d.headings,
        charCount: d.charCount,
        tableCount: d.tableCount,
        excerpt: d.excerpt,
        sha256: d.sha256,
      };
    }

    if (isTransientSourceDoc(d)) {
      return {
        sourceDoc: d.relPath,
        docType: d.docType,
        action: "skip",
        reason: "临时排查流水账/会议纪要/草稿默认跳过入库，保留在归档快照中（如需沉淀请显式改为 create/merge）",
        headings: d.headings,
        charCount: d.charCount,
        tableCount: d.tableCount,
        excerpt: d.excerpt,
        sha256: d.sha256,
      };
    }

    if (d.binary) {
      return {
        sourceDoc: d.relPath,
        docType: d.docType,
        binary: true,
        action: "create",
        suggestedScope,
        suggestedType: suggestedWikiType(d.docType),
        suggestedTitle: d.title,
        repos: meta.repos || [],
        modules: meta.modules || [],
        entities: meta.entities || [],
        tickets: meta.tickets || [],
        reason: `二进制 ${String(d.ext || "").slice(1).toUpperCase() || "FILE"} 原件，请先使用多模态文件读取工具读取原文内容后再确认 merge/create 方案`,
        headings: [],
        charCount: d.charCount,
        tableCount: 0,
        excerpt: d.excerpt,
        sha256: d.sha256,
      };
    }

    const docEntities = normalizeStringArray([...(meta.entities || []), ...normalizeStringArray(d.frontmatter?.entities)]);
    const similar = findSimilarEntries(
      loadedLibs,
      {
        title: d.title,
        scope: searchScopeForSim,
        repos: meta.repos || [],
        tags: normalizeStringArray(d.frontmatter.tags),
        entities: docEntities,
      },
      { threshold: 0.45, limit: 3 }
    );

    if (similar.length > 0) {
      const top = similar[0];
      const secMatch = suggestMergeSection(d, top.headings || []);
      const targetEntry = loadedLibs
        .find((l) => l.libKind === top.lib)
        ?.index?.entries?.[top.path];
      const targetEntitySet = new Set((targetEntry?.entities || []).map((e) => e.toLowerCase()));
      const sharedEntities = docEntities.filter((e) => targetEntitySet.has(e.toLowerCase()));
      return {
        sourceDoc: d.relPath,
        docType: d.docType,
        action: "merge",
        targetPath: top.path,
        targetTitle: top.title,
        targetMtimeMs: targetEntry?.mtimeMs || null,
        targetSummary: top.summary || "",
        targetHeadings: top.headings,
        suggestedSection: secMatch.suggestedSection,
        sectionConfidence: secMatch.sectionConfidence,
        sharedEntities,
        similarCandidates: similar,
        reason: `发现相似既有条目「${top.title}」(相似度 ${top.similarity}${secMatch.suggestedSection ? `，推荐落点章节「${secMatch.suggestedSection}」` : ""})，推荐按章节合并更新（仅提炼最终生效事实、Why 决策与踩坑）`,
        headings: d.headings,
        charCount: d.charCount,
        tableCount: d.tableCount,
        excerpt: d.excerpt,
        sha256: d.sha256,
      };
    }

    return {
      sourceDoc: d.relPath,
      docType: d.docType,
      action: "create",
      suggestedScope,
      suggestedType: suggestedWikiType(d.docType),
      suggestedTitle: d.title.replace(/-(设计|调研|报告)$/, ""),
      repos: meta.repos || [],
      modules: meta.modules || [],
      entities: docEntities,
      tickets: meta.tickets || [],
      ...(scopeResolution.needsDomainChoice ? { needsDomainChoice: true } : {}),
      reason: scopeResolution.needsDomainChoice
        ? "跨多仓条目未命中已有业务域，请指定具体粗粒度业务域 domain:<业务域>（禁止落入 domain:shared），剔除过程草稿与逐行代码复述"
        : "无高相似既有条目，推荐提炼为正式结论态条目（剔除过程草稿与逐行代码复述）",
      headings: d.headings,
      charCount: d.charCount,
      tableCount: d.tableCount,
      excerpt: d.excerpt,
      sha256: d.sha256,
    };
  });

  // Karpathy cascading ingest: build Multi-Page Impact Map across repo overviews, domains, shared entities,
  // dependent upstream/downstream repos, and 1-hop backlink peers.
  const overviewSyncHints = [];
  const targetRepos = normalizeStringArray([
    ...(meta.repos || []),
    ...(env.currentRepo && !(meta.repos || []).length ? [env.currentRepo] : []),
  ]);
  const hasDesignOrReport = docs.some((d) => d.docType === "design" || d.docType === "report" || mode === "ingest");
  const allDocEntities = docs.flatMap((d) => normalizeStringArray(d.frontmatter?.entities));
  const taskEntities = normalizeStringArray([...(meta.entities || []), ...allDocEntities]);
  const taskModules = normalizeStringArray(meta.modules);

  for (const repoName of targetRepos) {
    let overviewItem = null;
    for (const libObj of loadedLibs) {
      for (const [relPath, entry] of Object.entries(libObj.index.entries || {})) {
        if (entry.type === "overview" && entry.scope === `repo:${repoName}` && entry.status === "active") {
          overviewItem = { libObj, lib: libObj.libKind, relPath, entry };
          break;
        }
      }
      if (overviewItem) break;
    }
    if (!overviewItem) continue;

    let overviewBodyLower = "";
    try {
      overviewBodyLower = fs.readFileSync(path.join(overviewItem.libObj.rootDir, overviewItem.relPath), "utf8").toLowerCase();
    } catch {
      overviewBodyLower = "";
    }
    const existingEntitiesLower = new Set((overviewItem.entry.entities || []).map((e) => e.toLowerCase()));
    const existingModulesLower = new Set((overviewItem.entry.modules || []).map((m) => m.toLowerCase()));

    const missingEntities = taskEntities.filter((e) => {
      const low = e.toLowerCase();
      return !existingEntitiesLower.has(low) && !overviewBodyLower.includes(low);
    });
    const missingModules = taskModules.filter((m) => !existingModulesLower.has(m.toLowerCase()));
    const matchedModule = taskModules.find((m) => existingModulesLower.has(m.toLowerCase())) || null;

    if (missingEntities.length > 0 || missingModules.length > 0 || hasDesignOrReport) {
      const hint = {
        sourceDoc: "(cascade:overview)",
        docType: "overview-sync",
        action: "merge",
        targetPath: overviewItem.relPath,
        targetTitle: overviewItem.entry.title,
        targetMtimeMs: overviewItem.entry.mtimeMs || null,
        suggestedSection: matchedModule,
        missingEntities,
        missingModules,
        reason:
          missingEntities.length > 0 || missingModules.length > 0
            ? `Karpathy 级联更新：任务涉及 _overview.md 尚未收录的实体/模块（${[...missingModules, ...missingEntities].slice(0, 5).join(", ")}），建议同步刷新${matchedModule ? ` ${matchedModule} 章节` : ""}`
            : `Karpathy 级联核对：任务含设计/资料变更，请核对是否需同步刷新 ${overviewItem.relPath}${matchedModule ? `（${matchedModule} 章节）` : ""} 的契约、依赖或已知坑`,
      };
      overviewSyncHints.push(hint);
      recommendedActions.push(hint);
    }
  }

  // Multi-page Impact Map:
  // 1) Related domain entries (matching meta.domain or spanning targetRepos)
  const targetRepoSet = new Set(targetRepos.map((r) => r.toLowerCase()));
  const mergeTargetPaths = new Set(
    recommendedActions.filter((a) => a.action === "merge" && a.targetPath).map((a) => a.targetPath)
  );
  const domainEntries = [];
  const dependentRepoOverviews = [];
  const sharedEntityEntries = [];
  const entitySetLower = new Set(taskEntities.map((e) => e.toLowerCase()));

  for (const libObj of loadedLibs) {
    for (const [relPath, entry] of Object.entries(libObj.index.entries || {})) {
      if (entry.status !== "active") continue;

      // Related domain:* entries
      if (entry.scope.startsWith("domain:")) {
        const domainName = entry.scope.slice(7);
        const matchesDomain = meta.domain && domainName.toLowerCase() === meta.domain.toLowerCase();
        const overlapsRepo = (entry.repos || []).some((r) => targetRepoSet.has(r.toLowerCase()));
        if ((matchesDomain || overlapsRepo) && !mergeTargetPaths.has(relPath)) {
          domainEntries.push({
            path: relPath,
            title: entry.title,
            type: entry.type,
            scope: entry.scope,
            reason: matchesDomain ? `归属同一业务域 ${entry.scope}` : `跨仓域条目关联本仓`,
          });
        }
      }

      // Dependent repo overviews (other repos whose depends_on references one of targetRepos)
      if (entry.type === "overview" && entry.scope.startsWith("repo:")) {
        const repoName = entry.scope.slice(5);
        if (!targetRepoSet.has(repoName.toLowerCase())) {
          const depHit = (entry.dependsOn || []).find((d) =>
            targetRepoSet.has(String(d || "").split("/")[0].trim().toLowerCase())
          );
          if (depHit && (hasDesignOrReport || taskEntities.length > 0)) {
            dependentRepoOverviews.push({
              path: relPath,
              title: entry.title,
              repo: repoName,
              via: depHit,
              reason: `依赖本仓 (${depHit})，如契约变化请同步核对`,
            });
          }
        }
      }

      // Active entries across other scopes sharing >= 1 entity
      if (entitySetLower.size > 0 && entry.type !== "overview" && !mergeTargetPaths.has(relPath)) {
        const shared = (entry.entities || []).filter((e) => entitySetLower.has(e.toLowerCase()));
        if (shared.length > 0) {
          sharedEntityEntries.push({
            path: relPath,
            title: entry.title,
            type: entry.type,
            scope: entry.scope,
            sharedEntities: shared,
          });
        }
      }
    }
  }

  // 1-hop backlink peers of planned merge targets
  const backlinkPeers = [];
  const seenPeerPaths = new Set([...mergeTargetPaths]);
  for (const act of recommendedActions) {
    if (act.action !== "merge" || !act.targetPath || act.sourceDoc === "(cascade:overview)") continue;
    const libObj = loadedLibs.find((l) => l.index.entries?.[act.targetPath]);
    if (!libObj) continue;
    for (const bl of computeBacklinks(libObj.libKind, act.targetPath, loadedLibs)) {
      if (seenPeerPaths.has(bl.path)) continue;
      seenPeerPaths.add(bl.path);
      backlinkPeers.push({
        path: bl.path,
        title: bl.title,
        type: bl.type,
        scope: bl.scope,
        linksTo: act.targetPath,
      });
    }
  }

  const impactMap = {
    repoOverviews: overviewSyncHints,
    domainEntries: domainEntries.slice(0, 8),
    sharedEntityEntries: sharedEntityEntries.slice(0, 8),
    dependentRepoOverviews: dependentRepoOverviews.slice(0, 6),
    backlinkPeers: backlinkPeers.slice(0, 8),
  };

  // Detect potential supersede candidates (active non-overview entries sharing >=1 entity with task)
  const potentialSupersedeCandidates = [];
  if (taskEntities.length > 0) {
    for (const libObj of loadedLibs) {
      for (const [relPath, entry] of Object.entries(libObj.index.entries || {})) {
        if (entry.status !== "active" || entry.type === "overview") continue;
        const shared = (entry.entities || []).filter((e) => entitySetLower.has(e.toLowerCase()));
        if (shared.length > 0) {
          potentialSupersedeCandidates.push({
            path: relPath,
            title: entry.title,
            type: entry.type,
            sharedEntities: shared,
          });
        }
      }
    }
  }

  return {
    ok: true,
    mode,
    taskId: mode === "task" ? resolvedTaskId : null,
    sourcePath: mode === "task" ? null : meta.sourcePath,
    ...(rawRelPaths.length > 0 ? { rawRelPaths } : {}),
    ...(resolvedFromSourcePath ? { resolvedFromSourcePath: true } : {}),
    meta: {
      title: meta.title,
      domain: meta.domain,
      repos: meta.repos,
      modules: meta.modules || [],
      entities: meta.entities,
      tickets: meta.tickets,
    },
    docs: docs.map((d) => ({
      fileName: d.fileName,
      relPath: d.relPath,
      ...(d.binary ? { binary: true } : {}),
      docType: d.docType,
      title: d.title,
      headings: d.headings,
      charCount: d.charCount,
      tableCount: d.tableCount,
      excerpt: d.excerpt,
      sha256: d.sha256,
    })),
    overviewSyncHints,
    impactMap,
    domainChoiceHint: scopeResolution.needsDomainChoice
      ? {
          needsDomainChoice: true,
          repos: meta.repos || [],
          availableDomains: scopeResolution.availableDomains,
          message:
            "跨仓内容未指定业务域且未匹配到已有域，请确认或新建具体业务域 domain:<业务域>（避免使用 domain:shared 垃圾桶域）。",
        }
      : {
          needsDomainChoice: false,
          inferredDomain: scopeResolution.inferredDomain,
          availableDomains: scopeResolution.availableDomains,
        },
    potentialSupersedeCandidates: potentialSupersedeCandidates.slice(0, 5),
    ...(mode === "task" ? { conflicts: createConflicts(recommendedActions.filter(a => !a.needsDomainChoice)) } : {}),
    recommendedActions,
  };
}

function copyDirBackup(srcDir, dstDir) {
  if (!fs.existsSync(srcDir)) return;
  fs.mkdirSync(dstDir, { recursive: true });
  for (const d of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const s = path.join(srcDir, d.name);
    const t = path.join(dstDir, d.name);
    if (d.isDirectory()) copyDirBackup(s, t);
    else if (d.isFile()) fs.copyFileSync(s, t);
  }
}

function filesEqualBytes(a, b) {
  try {
    const sa = fs.statSync(a);
    const sb = fs.statSync(b);
    if (sa.size !== sb.size) return false;
    return fs.readFileSync(a).equals(fs.readFileSync(b));
  } catch {
    return false;
  }
}

function allocateAssetDest(assetsAbsDir, originalName, srcAbs) {
  const ext = path.extname(originalName);
  const stem = ext ? originalName.slice(0, -ext.length) : originalName;
  const first = path.join(assetsAbsDir, originalName);
  if (!fs.existsSync(first)) return { destAbs: first, reused: false };
  if (filesEqualBytes(first, srcAbs)) return { destAbs: first, reused: true };
  for (let i = 2; i < 100; i++) {
    const cand = path.join(assetsAbsDir, `${stem}-${i}${ext}`);
    if (!fs.existsSync(cand)) return { destAbs: cand, reused: false };
    if (filesEqualBytes(cand, srcAbs)) return { destAbs: cand, reused: true };
  }
  return { destAbs: path.join(assetsAbsDir, `${stem}-${Date.now()}${ext}`), reused: false };
}

/**
 * Migrate referenced ![[evidence/...]] assets during task close into <targetScope>/assets/,
 * or normalize ![[assets/...]] embeds during raw ingest to stable ![[raw/...]] vault paths.
 */
function migrateReferencedAssets(
  body,
  {
    taskInfo,
    isRawIngest,
    rawAbsSource,
    globalRoot,
    targetLibRoot,
    targetLibKind = "global",
    targetScope,
    createdFiles,
    migratedAssets,
  }
) {
  if (!body || !String(body).includes("![[")) return body;
  const lines = String(body).replace(/\r\n/g, "\n").split("\n");
  let fenceChar = null;
  let fenceLen = 0;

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

    return line.replace(/!\[\[((?:(?!\[\[|\]\])[^\n])+)\]\]/g, (full, inner) => {
      let target = inner;
      let pipePart = "";
      const pipeIdx = target.indexOf("|");
      if (pipeIdx !== -1) {
        pipePart = target.slice(pipeIdx);
        target = target.slice(0, pipeIdx);
      }
      const clean = normalizePosix(target.trim());
      if (!clean || clean.endsWith(".md")) return full;

      // 1. Active task close: copy referenced evidence/ asset into <scopeDir>/assets/
      if (taskInfo?.absDir && targetScope) {
        const taskRoot = path.resolve(taskInfo.absDir);
        const strippedPrefix = clean.replace(new RegExp(`^workspace/active/${taskInfo.taskId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/`), "");
        const candidates = [
          path.resolve(taskRoot, strippedPrefix),
          path.resolve(taskRoot, "evidence", path.basename(strippedPrefix)),
        ];
        let srcAbs = null;
        for (const cand of candidates) {
          const relCheck = path.relative(taskRoot, cand);
          if (!relCheck.startsWith("..") && !path.isAbsolute(relCheck) && fs.existsSync(cand) && fs.statSync(cand).isFile()) {
            srcAbs = cand;
            break;
          }
        }
        if (srcAbs) {
          try {
            const scopeBase = resolveScopeBaseDir(targetScope, targetLibKind);
            const assetsRelDir = scopeBase ? `${scopeBase}/assets` : "assets";
            const assetsAbsDir = path.join(targetLibRoot, assetsRelDir);
            fs.mkdirSync(assetsAbsDir, { recursive: true });
            const { destAbs, reused } = allocateAssetDest(assetsAbsDir, path.basename(srcAbs), srcAbs);
            if (!reused) {
              fs.copyFileSync(srcAbs, destAbs);
              createdFiles.push(destAbs);
            }
            const destRel = normalizePosix(path.relative(targetLibRoot, destAbs));
            migratedAssets.push({ from: clean, to: destRel, reused });
            return `![[${destRel}${pipePart}]]`;
          } catch {
            return full;
          }
        }
      }

      // 2. Raw ingest: keep raw/ immutable and rewrite relative asset embeds to vault-root raw/...
      if (isRawIngest && rawAbsSource && globalRoot) {
        const rawRoot = path.resolve(globalRoot, "raw");
        const rawParent = fs.existsSync(rawAbsSource) && fs.statSync(rawAbsSource).isDirectory()
          ? rawAbsSource
          : path.dirname(rawAbsSource);
        const candidates = [
          path.resolve(rawParent, clean),
          path.resolve(rawRoot, clean.replace(/^raw\//, "")),
          path.resolve(globalRoot, clean),
        ];
        for (const cand of candidates) {
          const relCheck = path.relative(rawRoot, cand);
          if (!relCheck.startsWith("..") && !path.isAbsolute(relCheck) && fs.existsSync(cand) && fs.statSync(cand).isFile()) {
            const relToGlobal = normalizePosix(path.relative(path.resolve(globalRoot), cand));
            migratedAssets.push({ from: clean, to: relToGlobal, reused: true });
            return `![[${relToGlobal}${pipePart}]]`;
          }
        }
      }

      return full;
    });
  });

  return outLines.join("\n");
}

/**
 * Transactionally apply confirmed close actions (merge / create / supersede / skip),
 * seal active task into workspace/archive/YYYY-MM/, or absorb readonly legacy source.
 * Rolls back completely on any failure.
 */
function createConflicts(actions) {
  const groups = new Map();
  for (const a of actions) {
    if (a.action !== "create") continue;
    const libKind = a.lib ?? "global";
    const target = resolveEntryRelPath({ scope: a.scope ?? a.suggestedScope, type: a.type ?? a.suggestedType,
      title: (a.title ?? a.suggestedTitle).trim(), libKind });
    const key = `${libKind}:${target}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(a.sourceDoc);
  }
  return [...groups].filter(([, docs]) => docs.length > 1).map(([target, docs]) => ({target, docs}));
}

export function applyTaskClose(params, envInput = {}) {
  const {
    taskId,
    sourcePath,
    actions = [],
    cancel = false,
    cancelReason: cancelReasonInput,
    reason: reasonAlias,
    readonlySource: readonlySourceInput,
    dateStr = todayDateStr(),
    _testHookBeforeArchive,
  } = params || {};
  const cancelReason =
    typeof (cancelReasonInput ?? reasonAlias) === "string"
      ? String(cancelReasonInput ?? reasonAlias).trim()
      : "";

  const env = resolveLibraries({
    cwd: envInput.cwd,
    config: envInput.config,
    preloaded: envInput.preloaded,
  });
  if (!env.global.exists) {
    return { ok: false, error: `Global wiki root does not exist: '${env.global.rootDir}'` };
  }

  const globalRoot = env.global.rootDir;
  const activeTaskFromSource = sourcePath
    ? extractActiveTaskIdFromPath(globalRoot, sourcePath, envInput.cwd)
    : null;

  if (activeTaskFromSource && readonlySourceInput === true) {
    return {
      ok: false,
      error: `sourcePath '${sourcePath}' points to active task '${activeTaskFromSource}' under workspace/active/. Refusing readonly absorb so the active task is not left stranded; pass taskId: '${activeTaskFromSource}' (without readonlySource: true) to archive it properly.`,
    };
  }

  const rawSourceInfo =
    sourcePath && !activeTaskFromSource
      ? resolveRawSourcePath(globalRoot, sourcePath, envInput.cwd)
      : { inside: false, relPath: null, absPath: null };

  const isRawIngest = Boolean(rawSourceInfo.inside);
  const readonlySource = activeTaskFromSource
    ? false
    : isRawIngest
      ? true
      : readonlySourceInput ?? Boolean(sourcePath);
  const candidateTaskId = activeTaskFromSource ? taskId || activeTaskFromSource : taskId;

  let resolvedTaskId = null;
  let taskInfo = null;
  let archiveRelDir = null;
  let archiveAbsDir = null;
  const archiveSources = new Map();
  const mergedVersions = new Map();
  let sourceRef = null;
  let ingestedRawRelPaths = [];

  if (readonlySource) {
    if (!sourcePath) {
      return { ok: false, error: "sourcePath is required when readonlySource is true." };
    }
    const targetAbs = isRawIngest ? rawSourceInfo.absPath : path.resolve(sourcePath);
    if (!fs.existsSync(targetAbs)) {
      return { ok: false, error: `Source path does not exist: '${sourcePath}'` };
    }
    if (isRawIngest) {
      sourceRef = rawSourceInfo.relPath;
      try {
        const collected = collectSourceDocs(targetAbs, { isRawDir: true });
        ingestedRawRelPaths = collected.docs.map((d) =>
          collected.isDirectory
            ? normalizePosix(`${rawSourceInfo.relPath}/${d.relPath}`)
            : rawSourceInfo.relPath
        );
      } catch {
        ingestedRawRelPaths = [rawSourceInfo.relPath];
      }
    } else {
      sourceRef = String(sourcePath);
    }
  } else {
    if (!candidateTaskId) {
      return { ok: false, error: "taskId is required to close an active task." };
    }
    const found = findTaskDir(globalRoot, candidateTaskId);
    if (!found || found.location !== "active") {
      return { ok: false, error: `Active task not found: '${candidateTaskId}'` };
    }
    resolvedTaskId = found.taskId;
    taskInfo = getTask(globalRoot, resolvedTaskId);
    if (!taskInfo) {
      return { ok: false, error: `Active task card missing or unreadable: '${resolvedTaskId}'` };
    }
    const ym = /^\d{8}-/.test(resolvedTaskId)
      ? `${resolvedTaskId.slice(0, 4)}-${resolvedTaskId.slice(4, 6)}`
      : dateStr.slice(0, 7);
    archiveRelDir = `workspace/archive/${ym}/${resolvedTaskId}`;
    archiveAbsDir = path.join(globalRoot, archiveRelDir);
    if (fs.existsSync(archiveAbsDir)) {
      return { ok: false, error: `Archive destination already exists: '${archiveRelDir}'` };
    }
    sourceRef = archiveRelDir;
    const creates = [];
    const defaultScope = taskInfo.domain
      ? `domain:${taskInfo.domain}`
      : taskInfo.repos?.[0]
        ? `repo:${taskInfo.repos[0]}`
        : env.currentRepo
          ? `repo:${env.currentRepo}`
          : "global";
    for (const a of actions) {
      if (!a || !["skip", "merge", "create", "supersede"].includes(a.action)) return { ok: false, error: "Invalid task action" };
      if (a.action === "create") {
        if (!a.title?.trim()) return { ok: false, error: "Missing create title" };
        const type = a.type || "design";
        const lib = a.lib === "local" && env.local?.exists ? "local" : "global";
        creates.push({ ...a, type, scope: a.scope || defaultScope, lib });
        const candidates = taskInfo.documents.filter(d =>
          d.title.replace(/-(设计|调研|报告)$/, "") === a.title && suggestedWikiType(d.docType) === type);
        if (candidates.length > 1 && !a.sourceDoc) return { ok: false, error: "同名目标需要明确来源" };
      }
      if ((a.action === "merge" || a.action === "supersede") && !a.targetPath && !a.targetTitle) return { ok: false, error: "Missing target" };
      const sources = a.sourceDocs ?? (a.sourceDoc ? [a.sourceDoc] : []);
      if (a.sourceDocs && (!sources.length || sources[0] !== a.sourceDoc)) return {ok:false, error:"来源列表与首份文档不一致"};
      const paths = [];
      for (const source of sources) {
        if (source === "(cascade:overview)" && a.action === "merge") continue;
        const docs = taskInfo.documents.filter(d => d.relPath === source || d.docType === source);
        if (docs.length !== 1) return { ok: false, error: `无效或不明确的来源：${source}` };
        paths.push(`${archiveRelDir}/${path.basename(docs[0].relPath)}`);
      }
      archiveSources.set(a, paths);
    }
    try {
      const conflicts = createConflicts(creates);
      if (conflicts.length) return {ok:false, error:`创建目标冲突，请合并来源或分别命名：${conflicts.map(c => c.target).join(", ")}`};
    } catch (err) { return {ok:false, error:err.message}; }
  }

  // Unified pre-flight validation for readonlySource (ingest/absorb) mode as well
  if (readonlySource) {
    const creates = [];
    const defaultScope = env.currentRepo ? `repo:${env.currentRepo}` : "global";
    for (const a of actions) {
      if (!a || !["skip", "merge", "create", "supersede"].includes(a.action)) {
        return { ok: false, error: "Invalid action" };
      }
      if (a.action === "create") {
        if (!a.title?.trim()) return { ok: false, error: "Missing create title" };
        const type = a.type || "design";
        const lib = a.lib === "local" && env.local?.exists ? "local" : "global";
        creates.push({ ...a, type, scope: a.scope || defaultScope, lib });
      }
      if ((a.action === "merge" || a.action === "supersede") && !a.targetPath && !a.targetTitle) {
        return { ok: false, error: "Missing target" };
      }
    }
    try {
      const conflicts = createConflicts(creates);
      if (conflicts.length) {
        return { ok: false, error: `创建目标冲突，请合并来源或分别命名：${conflicts.map((c) => c.target).join(", ")}` };
      }
    } catch (err) {
      return { ok: false, error: err.message };
    }
  }

  // Snapshot state for full transaction rollback
  const modifiedSnapshots = new Map(); // absPath -> original string content | null (did not exist)
  const createdFiles = []; // absPath[]
  let movedTaskToArchive = false;
  let originalCardPath = null;
  let originalCardContent = null;
  let touchedLocalLib = false;

  const snapshotFile = (absPath) => {
    if (!modifiedSnapshots.has(absPath)) {
      modifiedSnapshots.set(absPath, fs.existsSync(absPath) ? fs.readFileSync(absPath, "utf8") : null);
    }
  };

  const snapshotScopeOverview = (scopeStr) => {
    if (!scopeStr || scopeStr === "global") return;
    if (scopeStr.startsWith("repo:")) {
      snapshotFile(path.join(globalRoot, "repos", scopeStr.slice(5), "_overview.md"));
    } else if (scopeStr.startsWith("domain:")) {
      snapshotFile(path.join(globalRoot, "domains", scopeStr.slice(7), "_overview.md"));
    }
  };

  // Pre-snapshot global MOC/log/raw-state files so rollback leaves zero residue even on late failure
  snapshotFile(path.join(globalRoot, "_index.md"));
  snapshotFile(path.join(globalRoot, "_log.md"));
  if (isRawIngest) {
    snapshotFile(path.join(env.global.cacheDir, "raw-state.json"));
  }
  if (env.local?.exists) {
    snapshotFile(path.join(env.local.rootDir, "_overview.md"));
  }
  if (taskInfo?.domain) snapshotScopeOverview(`domain:${taskInfo.domain}`);
  for (const r of taskInfo?.repos || []) snapshotScopeOverview(`repo:${r}`);

  // Backup directory on disk for safety
  const ts = new Date().toISOString().replace(/[:.]/g, "-");
  const backupRoot = path.join(env.global.cacheDir, "backup", `close-${ts}`);
  fs.mkdirSync(backupRoot, { recursive: true });
  if (taskInfo) {
    copyDirBackup(taskInfo.absDir, path.join(backupRoot, "task"));
    originalCardPath = path.join(globalRoot, taskInfo.cardPath);
    originalCardContent = fs.readFileSync(originalCardPath, "utf8");
  }

  const promotedPaths = [];
  const applied = [];
  const affectedScopes = new Set();
  const migratedAssets = [];

  const rollback = () => {
    if (movedTaskToArchive && archiveAbsDir && taskInfo) {
      try {
        fs.mkdirSync(path.dirname(taskInfo.absDir), { recursive: true });
        fs.renameSync(archiveAbsDir, taskInfo.absDir);
      } catch {
        // best-effort
      }
    }
    if (originalCardPath && originalCardContent !== null && fs.existsSync(path.dirname(originalCardPath))) {
      try {
        fs.writeFileSync(originalCardPath, originalCardContent, "utf8");
      } catch {
        // best-effort
      }
    }
    for (const created of createdFiles.reverse()) {
      try {
        if (fs.existsSync(created)) fs.unlinkSync(created);
      } catch {
        // best-effort
      }
    }
    for (const [abs, orig] of modifiedSnapshots.entries()) {
      try {
        if (orig === null) {
          if (fs.existsSync(abs)) fs.unlinkSync(abs);
        } else {
          if (fs.existsSync(abs) && fs.readFileSync(abs, "utf8") === orig) continue;
          fs.mkdirSync(path.dirname(abs), { recursive: true });
          fs.writeFileSync(abs, orig, "utf8");
        }
      } catch {
        // best-effort
      }
    }
    try {
      loadOrRefreshIndex(globalRoot, {
        libKind: "global",
        exclude: env.config.exclude,
        cacheDir: env.global.cacheDir,
      });
    } catch {
      // ignore
    }
    if (touchedLocalLib && env.local?.exists) {
      try {
        loadOrRefreshIndex(env.local.rootDir, {
          libKind: "local",
          localRepoName: env.local.repo || null,
          exclude: env.config.exclude,
          cacheDir: env.local.cacheDir,
        });
      } catch {
        // ignore
      }
    }
  };

  // Suppress intermediate MOC/log noise inside saveEntry/updateEntry; we sync cleanly at commit
  const quietEnv = {
    ...envInput,
    config: { ...env.config, autoUpdateMoc: false, autoAppendLog: false },
  };

  try {
    // Allow executing confirmed actions even when cancel=true (e.g. recording a rejected ADR / lesson learned while cancelling the task)
    if (Array.isArray(actions) && actions.length > 0) {
      for (const act of actions) {
        if (!act || act.action === "skip") {
          applied.push({ action: "skip", sourceDoc: act?.sourceDoc || null });
          continue;
        }

        if (act.action === "create") {
          const sources = normalizeStringArray([...(act.sources || []), sourceRef, ...(archiveSources.get(act) ?? [])]);
          const tickets = normalizeStringArray([...(act.tickets || []), ...(taskInfo?.tickets || [])]);
          const targetScope =
            act.scope ||
            (taskInfo?.domain
              ? `domain:${taskInfo.domain}`
              : taskInfo?.repos?.[0]
                ? `repo:${taskInfo.repos[0]}`
                : env.currentRepo
                  ? `repo:${env.currentRepo}`
                  : "global");
          const targetLibKind = act.lib === "local" && env.local?.exists ? "local" : "global";
          const targetLibRoot = targetLibKind === "local" ? env.local.rootDir : globalRoot;
          const processedBody = migrateReferencedAssets(act.body || "", {
            taskInfo,
            isRawIngest,
            rawAbsSource: isRawIngest ? rawSourceInfo.absPath : null,
            globalRoot,
            targetLibRoot,
            targetLibKind,
            targetScope,
            createdFiles,
            migratedAssets,
          });
          const res = saveEntry(
            {
              title: act.title,
              type: act.type || "design",
              scope: targetScope,
              repos: act.repos || taskInfo?.repos || [],
              modules: act.modules || taskInfo?.modules || [],
              role: act.role,
              summary: act.summary || "",
              tags: act.tags?.length ? act.tags : ["wiki"],
              aliases: act.aliases,
              capabilities: act.capabilities,
              stack: act.stack,
              paths: act.paths,
              entities: act.entities || taskInfo?.entities || [],
              tickets,
              localPath: act.localPath,
              dependsOn: act.dependsOn,
              evergreen: act.evergreen,
              status: act.status || "active",
              supersedes: act.supersedes,
              sources,
              links: act.links,
              body: processedBody,
              lib: act.lib,
              ignoreSimilar: true,
              force: Boolean(act.force),
            },
            quietEnv
          );
          if (!res.ok) throw new Error(`Create action failed for '${act.title}': ${res.error}`);
          if (res.lib === "local") touchedLocalLib = true;
          createdFiles.push(res.absPath);
          promotedPaths.push(res.path);
          affectedScopes.add(res.frontmatter.scope);
          snapshotScopeOverview(res.frontmatter.scope);
          for (const r of res.frontmatter.repos || []) {
            affectedScopes.add(`repo:${r}`);
            snapshotScopeOverview(`repo:${r}`);
          }
          applied.push({ action: "create", path: res.path, title: res.frontmatter.title });
          continue;
        }

        if (act.action === "merge") {
          const loaded = loadLibrariesIndexes(env);
          const loc = locateEntry(loaded, { path: act.targetPath, title: act.targetTitle, scope: act.scope });
          if (!loc.found) {
            throw new Error(`Merge target not found: '${act.targetPath || act.targetTitle}'`);
          }
          const targetAbs = path.join(loc.target.libObj.rootDir, loc.target.relPath);
          snapshotFile(targetAbs);

          const existingRaw = fs.readFileSync(targetAbs, "utf8");
          const existingParsed = parseFrontmatter(existingRaw);
          if (existingParsed.parseError) {
            throw new Error(
              `Merge target '${loc.target.relPath}' has corrupted frontmatter (${existingParsed.parseError}). Fix it first.`
            );
          }
          const isOverviewTarget = existingParsed.data.type === "overview";
          const mergedSources = normalizeStringArray([...(existingParsed.data.sources || []), sourceRef, ...(archiveSources.get(act) ?? [])]);
          const mergedTickets = isOverviewTarget
            ? normalizeStringArray(existingParsed.data.tickets || [])
            : normalizeStringArray([
                ...(existingParsed.data.tickets || []),
                ...(act.tickets || []),
                ...(taskInfo?.tickets || []),
              ]);
          const mergedEntities = normalizeStringArray([
            ...(existingParsed.data.entities || []),
            ...(act.entities || []),
          ]);
          const mergedPaths = normalizeStringArray([
            ...(existingParsed.data.paths || []),
            ...(act.paths || []),
          ]);
          const mergedRepos = normalizeStringArray([
            ...(existingParsed.data.repos || []),
            ...(act.repos || []),
          ]);
          const mergedModules = normalizeStringArray([
            ...(existingParsed.data.modules || []),
            ...(act.modules || []),
            ...(taskInfo?.modules || []),
          ]);

          const fmPatch = {
            ...(act.frontmatter || {}),
            sources: mergedSources,
            ...(mergedTickets.length ? { tickets: mergedTickets } : {}),
            ...(mergedEntities.length ? { entities: mergedEntities } : {}),
            ...(mergedPaths.length ? { paths: mergedPaths } : {}),
            ...(mergedRepos.length ? { repos: mergedRepos } : {}),
            ...(mergedModules.length ? { modules: mergedModules } : {}),
          };

          const processedBody = migrateReferencedAssets(act.body || "", {
            taskInfo,
            isRawIngest,
            rawAbsSource: isRawIngest ? rawSourceInfo.absPath : null,
            globalRoot,
            targetLibRoot: loc.target.libObj.rootDir,
            targetLibKind: loc.target.lib,
            targetScope: existingParsed.data.scope || loc.target.entry.scope,
            createdFiles,
            migratedAssets,
          });

          // 同一预览内多个章节使用相同的初始版本，后续写仍须核对上次写入后的版本。
          const previous = mergedVersions.get(targetAbs);
          const expected = previous && previous.initial === act.expectedMtimeMs ? previous.latest : act.expectedMtimeMs;
          const res = updateEntry(
            {
              path: loc.target.relPath,
              lib: loc.target.lib,
              frontmatter: fmPatch,
              section: act.section,
              sectionMode: act.sectionMode || "append",
              createSectionIfMissing: act.createSectionIfMissing ?? true,
              append: !act.section,
              expectedMtimeMs: expected,
              body: processedBody,
            },
            quietEnv
          );
          if (!res.ok) throw new Error(`Merge action failed for '${loc.target.relPath}': ${res.error}`);
          if (act.expectedMtimeMs != null) mergedVersions.set(targetAbs, { initial: act.expectedMtimeMs, latest: res.mtimeMs });
          if (res.lib === "local") touchedLocalLib = true;
          promotedPaths.push(res.path);
          affectedScopes.add(res.frontmatter.scope);
          snapshotScopeOverview(res.frontmatter.scope);
          for (const r of res.frontmatter.repos || []) {
            affectedScopes.add(`repo:${r}`);
            snapshotScopeOverview(`repo:${r}`);
          }
          applied.push({ action: "merge", path: res.path, section: act.section || null });
          continue;
        }

        if (act.action === "supersede") {
          const loaded = loadLibrariesIndexes(env);
          const loc = locateEntry(loaded, { path: act.targetPath, title: act.targetTitle });
          if (!loc.found) {
            throw new Error(`Supersede target not found: '${act.targetPath || act.targetTitle}'`);
          }
          const replacement = String(act.supersededBy || promotedPaths[0] || "").trim();
          if (!replacement) {
            throw new Error(
              `Supersede action for '${loc.target.relPath}' requires 'supersededBy' or a preceding create/merge target (refusing empty superseded_by).`
            );
          }
          const targetAbs = path.join(loc.target.libObj.rootDir, loc.target.relPath);
          snapshotFile(targetAbs);

          const res = updateEntry(
            {
              path: loc.target.relPath,
              lib: loc.target.lib,
              frontmatter: {
                status: "deprecated",
                superseded_by: replacement,
              },
            },
            quietEnv
          );
          if (!res.ok) throw new Error(`Supersede action failed for '${loc.target.relPath}': ${res.error}`);
          if (res.lib === "local") touchedLocalLib = true;
          affectedScopes.add(res.frontmatter.scope);
          snapshotScopeOverview(res.frontmatter.scope);
          applied.push({
            action: "supersede",
            path: res.path,
            supersededBy: replacement,
          });
          continue;
        }

        throw new Error(`Unknown close action: '${act.action}'`);
      }
    }

    if (typeof _testHookBeforeArchive === "function") {
      _testHookBeforeArchive();
    }

    // Seal active task -> workspace/archive/YYYY-MM/<taskId>
    if (!readonlySource && taskInfo) {
      const parsedCard = parseFrontmatter(fs.readFileSync(originalCardPath, "utf8"));
      if (parsedCard.parseError) {
        throw new Error(`Task card '${taskInfo.cardPath}' has corrupted frontmatter (${parsedCard.parseError}).`);
      }
      const uniquePromoted = [...new Set(promotedPaths)];
      const nextCardFm = {
        ...parsedCard.data,
        status: cancel ? "cancelled" : "archived",
        ...(cancel && cancelReason ? { cancel_reason: cancelReason } : {}),
        updated: dateStr,
        promoted_to: uniquePromoted,
      };
      let summaryLines;
      if (cancel) {
        const parts = [];
        parts.push(cancelReason ? `取消原因：${cancelReason}` : "_任务已取消_");
        if (uniquePromoted.length > 0) {
          parts.push("", "否决教训 / 关联沉淀：", ...uniquePromoted.map((p) => `- [[${p.replace(/\.md$/, "")}]]`));
        } else {
          parts.push("", "_未收敛至正式知识库_");
        }
        summaryLines = parts.join("\n");
      } else {
        summaryLines =
          uniquePromoted.length > 0
            ? uniquePromoted.map((p) => `- [[${p.replace(/\.md$/, "")}]]`).join("\n")
            : "_无新增或更新的正式条目_";
      }
      const nextCardBody = updateSection(parsedCard.body, "结项沉淀", summaryLines, "replace", true).body;
      fs.writeFileSync(
        originalCardPath,
        stringifyFrontmatter(nextCardFm, nextCardBody, {
          keyOrder: parsedCard.keyOrder,
          rawBlocks: parsedCard.rawBlocks,
        }),
        "utf8"
      );

      fs.mkdirSync(path.dirname(archiveAbsDir), { recursive: true });
      fs.renameSync(taskInfo.absDir, archiveAbsDir);
      movedTaskToArchive = true;
    }

    // Record raw ingest state before final index & MOC refresh so _index.md reflects ingested status
    if (isRawIngest && ingestedRawRelPaths.length > 0) {
      recordRawIngested(globalRoot, env.global.cacheDir, ingestedRawRelPaths, [...new Set(promotedPaths)]);
    }

    // Commit index, MOCs, and log
    const refreshed = loadOrRefreshIndex(globalRoot, {
      libKind: "global",
      exclude: env.config.exclude,
      cacheDir: env.global.cacheDir,
    });
    const updatedMocs = syncAllAffectedMocs(
      globalRoot,
      [...affectedScopes],
      refreshed.index,
      env.config,
      { libKind: "global" }
    );
    if (updatedMocs.some((p) => p.endsWith("_overview.md"))) {
      loadOrRefreshIndex(globalRoot, {
        libKind: "global",
        exclude: env.config.exclude,
        cacheDir: env.global.cacheDir,
      });
    }

    if (env.config.autoAppendLog !== false) {
      const logAction = isRawIngest ? "ingest" : readonlySource ? "absorb" : cancel ? "cancel-task" : "close-task";
      const promotedCount = applied.filter((a) => a.action !== "skip").length;
      const cancelLogReason = cancelReason
        ? promotedCount > 0
          ? `取消原因：${cancelReason}（同时沉淀 ${promotedCount} 项教训/结论）`
          : `取消原因：${cancelReason}`
        : promotedCount > 0
          ? `任务取消并归档（同时沉淀 ${promotedCount} 项教训/结论）`
          : "任务取消并归档";
      appendLogEntry(globalRoot, {
        action: logAction,
        scope: isRawIngest ? "raw" : taskInfo?.domain ? `domain:${taskInfo.domain}` : "workspace",
        targetPath: readonlySource ? promotedPaths[0] || "" : archiveRelDir,
        title: isRawIngest
          ? rawSourceInfo.relPath
          : readonlySource
            ? path.basename(sourcePath)
            : taskInfo.title,
        reason: cancel
          ? cancelLogReason
          : `${isRawIngest ? "吸收原料" : "收敛"} ${promotedCount} 项到正式 Wiki`,
      });
    }

    // Prune older close-* backups (keep latest 10) so .wiki/backup/ never grows unbounded
    try {
      const backupBase = path.join(env.global.cacheDir, "backup");
      if (fs.existsSync(backupBase)) {
        const closeBackups = fs
          .readdirSync(backupBase, { withFileTypes: true })
          .filter((d) => d.isDirectory() && d.name.startsWith("close-"))
          .map((d) => d.name)
          .sort()
          .reverse();
        for (const stale of closeBackups.slice(10)) {
          fs.rmSync(path.join(backupBase, stale), { recursive: true, force: true });
        }
      }
    } catch {
      // backup pruning is best-effort
    }

    return {
      ok: true,
      mode: isRawIngest ? "ingest" : readonlySource ? "absorb" : cancel ? "cancel" : "close",
      taskId: resolvedTaskId || null,
      ...(cancel && cancelReason ? { cancelReason } : {}),
      ...(isRawIngest ? { sourcePath: rawSourceInfo.relPath, ingestedRawRelPaths } : {}),
      archivedTo: archiveRelDir,
      promotedTo: [...new Set(promotedPaths)],
      ...(migratedAssets.length > 0 ? { migratedAssets } : {}),
      applied,
      updatedMocs,
      backupDir: backupRoot,
    };
  } catch (err) {
    rollback();
    return {
      ok: false,
      rolledBack: true,
      error: err instanceof Error ? err.message : String(err),
      backupDir: backupRoot,
    };
  }
}
