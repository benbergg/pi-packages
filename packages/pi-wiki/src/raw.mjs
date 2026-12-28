import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parseFrontmatter, stringifyFrontmatter } from "./frontmatter.mjs";
import { normalizePosix, normalizeStringArray, normalizeTags, sanitizeFilename, todayDateStr } from "./entry.mjs";
import { entryLockPath, withFileLock } from "./lock.mjs";

export const RAW_DIR_NAME = "raw";
export const SCHEMA_FILENAME = "_schema.md";
const RAW_STATE_FILENAME = "raw-state.json";

const RAW_IGNORED_DIRS = new Set([
  ".git",
  ".obsidian",
  ".wiki",
  ".cache",
  "node_modules",
  "assets",
  "attachments",
  "images",
  "img",
]);

export const RAW_BINARY_EXTS = new Set([".pdf"]);
export const RAW_HTML_EXTS = new Set([".html", ".htm"]);
export const RAW_TEXT_EXTS = new Set([
  ".md",
  ".markdown",
  ".txt",
  ".json",
  ".yaml",
  ".yml",
  ".csv",
  ".tsv",
  ".html",
  ".htm",
  ".xml",
]);
export const RAW_SUPPORTED_EXTS = new Set([...RAW_TEXT_EXTS, ...RAW_BINARY_EXTS]);
export const RAW_ORIGINS = ["web", "yuque", "feishu", "github", "paste", "file"];

function safeRealpath(targetPath) {
  const abs = path.resolve(targetPath);
  try {
    return fs.realpathSync(abs);
  } catch {
    const parent = path.dirname(abs);
    if (parent === abs) return abs;
    return path.join(safeRealpath(parent), path.basename(abs));
  }
}

function writeAtomic(absPath, content) {
  const dir = path.dirname(absPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.tmp.raw.${process.pid}.${crypto.randomBytes(4).toString("hex")}`);
  fs.writeFileSync(tmp, content, "utf8");
  fs.renameSync(tmp, absPath);
}

function hashFileFast(absPath, stat) {
  const MAX_HASH_BYTES = 5 * 1024 * 1024;
  if (stat.size <= MAX_HASH_BYTES) {
    return crypto.createHash("sha256").update(fs.readFileSync(absPath)).digest("hex");
  }
  return crypto
    .createHash("sha256")
    .update(`${stat.size}:${Math.trunc(stat.mtimeMs)}`)
    .digest("hex");
}

/**
 * Determine whether a raw path points inside `<globalRoot>/raw/`.
 * Returns { inside, relPath, absPath } where relPath is POSIX relative to globalRoot (e.g. "raw/prd.md").
 */
export function resolveRawSourcePath(globalRoot, rawPath, cwd = null) {
  if (!globalRoot || !rawPath || typeof rawPath !== "string") {
    return { inside: false, relPath: null, absPath: null };
  }
  const trimmed = rawPath.trim();
  if (!trimmed) return { inside: false, relPath: null, absPath: null };

  const rootReal = safeRealpath(globalRoot);
  const rawRootReal = path.join(rootReal, RAW_DIR_NAME);
  const candidateAbs = path.isAbsolute(trimmed)
    ? trimmed
    : trimmed.replace(/\\/g, "/").startsWith(`${RAW_DIR_NAME}/`) || trimmed === RAW_DIR_NAME
      ? path.join(globalRoot, trimmed)
      : path.resolve(cwd || process.cwd(), trimmed);

  const candidateReal = safeRealpath(candidateAbs);
  const relFromRaw = path.relative(rawRootReal, candidateReal);
  if (relFromRaw === "" || (!relFromRaw.startsWith("..") && !path.isAbsolute(relFromRaw))) {
    const relToGlobal = normalizePosix(path.relative(rootReal, candidateReal));
    return { inside: true, relPath: relToGlobal, absPath: candidateReal };
  }
  return { inside: false, relPath: null, absPath: candidateReal };
}

export function isPathInsideRawDir(globalRoot, targetPath, cwd = null) {
  return resolveRawSourcePath(globalRoot, targetPath, cwd).inside;
}

export function readRawState(cacheDir) {
  if (!cacheDir) return {};
  const statePath = path.join(cacheDir, RAW_STATE_FILENAME);
  if (!fs.existsSync(statePath)) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(statePath, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function recordRawIngested(globalRoot, cacheDir, rawRelPaths = [], promotedTo = []) {
  if (!globalRoot || !cacheDir) return {};
  return withFileLock(entryLockPath(cacheDir, RAW_STATE_FILENAME), () => {
    const statePath = path.join(cacheDir, RAW_STATE_FILENAME);
    const state = readRawState(cacheDir);
    const now = new Date().toISOString();
    const promotedNorm = normalizeStringArray(promotedTo);

    for (const rel of rawRelPaths) {
      const normRel = normalizePosix(rel);
      if (!normRel || !normRel.startsWith(`${RAW_DIR_NAME}/`)) continue;
      const abs = path.join(globalRoot, normRel);
      if (!fs.existsSync(abs)) continue;
      let stat;
      try {
        stat = fs.statSync(abs);
      } catch {
        continue;
      }
      if (!stat.isFile()) continue;
      const prev = state[normRel] || {};
      state[normRel] = {
        sha256: hashFileFast(abs, stat),
        size: stat.size,
        mtimeMs: Math.trunc(stat.mtimeMs),
        ingestedAt: now,
        promotedTo: normalizeStringArray([...(prev.promotedTo || []), ...promotedNorm]),
      };
    }

    writeAtomic(statePath, `${JSON.stringify(state, null, 2)}\n`);
    return state;
  });
}

/**
 * Scan `<globalRoot>/raw/` (immutable raw sources layer) and compute ingest status
 * against `.wiki/raw-state.json` and indexed entries' `sources` metadata.
 */
export function scanRawSources(globalRoot, entries = {}, cacheDir = null, prevRawSources = null) {
  const rawRoot = path.join(globalRoot, RAW_DIR_NAME);
  if (!fs.existsSync(rawRoot)) return {};

  const resolvedCache = cacheDir || path.join(globalRoot, ".wiki");
  const rawState = readRawState(resolvedCache);

  // Build reverse map from entry.sources referencing `raw/...`
  const referencedByEntries = new Map();
  for (const [entryPath, entry] of Object.entries(entries || {})) {
    if (entry.status === "deprecated") continue;
    for (const src of entry.sources || []) {
      const norm = normalizePosix(src);
      if (norm.startsWith(`${RAW_DIR_NAME}/`)) {
        if (!referencedByEntries.has(norm)) referencedByEntries.set(norm, []);
        referencedByEntries.get(norm).push(entryPath);
      }
    }
  }

  const sources = {};
  const walk = (absDir, relPrefix, depth = 0) => {
    if (depth > 8) return;
    let dirents;
    try {
      dirents = fs.readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    dirents.sort((a, b) => a.name.localeCompare(b.name));
    for (const d of dirents) {
      if (d.name.startsWith(".")) continue;
      const abs = path.join(absDir, d.name);
      const rel = normalizePosix(relPrefix ? `${relPrefix}/${d.name}` : d.name);
      if (d.isDirectory()) {
        if (RAW_IGNORED_DIRS.has(d.name.toLowerCase())) continue;
        walk(abs, rel, depth + 1);
      } else if (d.isFile()) {
        const ext = path.extname(d.name).toLowerCase();
        if (!RAW_SUPPORTED_EXTS.has(ext)) continue;
        let stat;
        try {
          stat = fs.statSync(abs);
        } catch {
          continue;
        }
        const mtimeMs = Math.trunc(stat.mtimeMs);
        const rec = rawState[rel] || null;
        const prevRec = prevRawSources?.[rel] || null;
        let sha256;
        if (rec?.sha256 && rec.size === stat.size && rec.mtimeMs === mtimeMs) {
          sha256 = rec.sha256;
        } else if (prevRec?.sha256 && prevRec.size === stat.size && prevRec.mtimeMs === mtimeMs) {
          sha256 = prevRec.sha256;
        } else {
          sha256 = hashFileFast(abs, stat);
        }
        const refEntries = referencedByEntries.get(rel) || [];

        // Also check directory-level source references (e.g. `raw/prd-batch`)
        const dirRefs = [];
        for (const [srcKey, list] of referencedByEntries.entries()) {
          if (srcKey !== rel && rel.startsWith(`${srcKey}/`)) {
            dirRefs.push(...list);
          }
        }
        const linkedEntries = normalizeStringArray([
          ...(rec?.promotedTo || []),
          ...refEntries,
          ...dirRefs,
        ]);

        let status = "unprocessed";
        if (rec) {
          status = rec.sha256 === sha256 ? "ingested" : "updated_since_ingest";
        } else if (linkedEntries.length > 0) {
          status = "ingested";
        }

        sources[rel] = {
          path: rel,
          fileName: d.name,
          ext,
          size: stat.size,
          mtimeMs: Math.trunc(stat.mtimeMs),
          updated: new Date(stat.mtimeMs).toISOString().slice(0, 10),
          sha256,
          status,
          ingestedAt: rec?.ingestedAt || null,
          promotedTo: linkedEntries,
        };
      }
    }
  };

  walk(rawRoot, RAW_DIR_NAME, 0);
  return sources;
}

/**
 * Read optional vault-level co-evolving `_schema.md` (Karpathy Layer 3).
 */
export function readWikiSchema(globalRoot) {
  if (!globalRoot) return { exists: false, path: SCHEMA_FILENAME, raw: "", digest: "", headings: [] };
  const absPath = path.join(globalRoot, SCHEMA_FILENAME);
  if (!fs.existsSync(absPath)) {
    return { exists: false, path: SCHEMA_FILENAME, raw: "", digest: "", headings: [] };
  }
  try {
    const raw = fs.readFileSync(absPath, "utf8");
    const stat = fs.statSync(absPath);
    const lines = raw.replace(/\r\n/g, "\n").split("\n");
    const headings = [];
    const bullets = [];
    let inCode = false;
    for (const line of lines) {
      const trimmed = line.trim();
      if (/^(`{3,}|~{3,})/.test(trimmed)) {
        inCode = !inCode;
        continue;
      }
      if (inCode) continue;
      const hm = /^##\s+(.+?)\s*$/.exec(trimmed);
      if (hm) {
        headings.push(hm[1].trim());
        continue;
      }
      if (trimmed.startsWith("- ") && bullets.length < 4) {
        const clean = trimmed.slice(2).replace(/\*\*/g, "").trim();
        if (clean.length > 4) bullets.push(clean);
      }
    }
    const digest = bullets.length > 0 ? bullets.slice(0, 2).join("; ") : headings.slice(0, 4).join(", ");
    return {
      exists: true,
      path: SCHEMA_FILENAME,
      absPath,
      mtimeMs: Math.trunc(stat.mtimeMs),
      raw,
      headings,
      digest,
    };
  } catch {
    return { exists: false, path: SCHEMA_FILENAME, raw: "", digest: "", headings: [] };
  }
}

/**
 * Initialize a vault-level co-evolving `_schema.md` (never overwrites existing unless force=true).
 */
export function initWikiSchema(globalRoot, { knownDomains = {}, force = false } = {}) {
  if (!globalRoot || !fs.existsSync(globalRoot)) {
    return { ok: false, error: `Global wiki root does not exist: '${globalRoot}'` };
  }
  const absPath = path.join(globalRoot, SCHEMA_FILENAME);
  if (fs.existsSync(absPath) && !force) {
    return { ok: true, created: false, path: SCHEMA_FILENAME, absPath, message: "_schema.md already exists." };
  }

  const today = todayDateStr();
  const domainEntries = Object.entries(knownDomains || {});
  const domainLines =
    domainEntries.length > 0
      ? domainEntries.map(([k, v]) => `- \`domain:${k}\`：${v}`)
      : [
          "- `domain:<业务域>`：跨 ≥2 个仓库的端到端业务设计、契约、ADR 与复盘（在此随演进补充团队域清单）",
        ];

  const content = [
    "# pi-wiki 知识库规约（Schema）",
    "",
    `> 创建日期：${today} ｜ 本文件随人与 Agent 协作持续共演化，脱离插件时也可作为任意 LLM Agent 的操作指南。`,
    "",
    "## 分层与边界",
    "",
    "- **Layer 1 · `raw/`（不可变原始资料）**：外部文章、PRD、RFC、会议纪要、评测原件、附件（`raw/assets/`）；Agent **只读不改**，通过 `/wiki ingest` 吸收编译进正式 Wiki。",
    "- **Layer 2 · `workspace/`（过程态研发任务）**：进行中的设计稿、实施计划、调研与验证落 `workspace/active/`；结项走 `/wiki finish` 级联收敛后封存至 `workspace/archive/YYYY-MM/`。",
    "- **Layer 3 · `domains/` + `repos/` + `global/`（结论态活 Wiki）**：只沉淀通过「3 个月复利尺 + 非代码一眼可见」的当前生效真相；单仓写 `repos/<repo>/`，跨 ≥2 仓写 `domains/<domain>/`，通用规范写 `global/`。",
    "",
    "## 业务域词典（domains）",
    "",
    ...domainLines,
    "",
    "## 术语与别名映射",
    "",
    "- 在此记录团队内部高频缩写、产品名与代码仓名的对应关系（如 `BizTable` → `bytenew-biztable`），便于检索与自动补链。",
    "",
    "## 协作与编译习惯",
    "",
    "- **级联优先**：新增或变更核心契约（表/MQ/RPC）时，一并刷新受影响的 `_overview.md`、关联 `domains/` 页面及上下游仓引用。",
    "- **问答反哺**：通过 `/wiki ask` 或深度代码调研得出的跨仓对比、链路分析与踩坑根因，优先回写（File-Back）为常青页面，不留在对话历史里。",
    "- **定期体检**：定期执行 `/wiki clean` 检查代码漂移、跨页矛盾、缺失双链、待合成跨仓域页与僵尸任务。",
    "",
  ].join("\n");

  writeAtomic(absPath, content);
  fs.mkdirSync(path.join(globalRoot, RAW_DIR_NAME), { recursive: true });
  return {
    ok: true,
    created: true,
    path: SCHEMA_FILENAME,
    absPath,
    rawDirCreated: true,
  };
}

/**
 * Lightweight zero-dependency HTML tag stripper for readable preview/search without altering original HTML files.
 */
export function stripHtmlForPreview(html) {
  const raw = String(html || "");
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(raw);
  const title = titleMatch ? titleMatch[1].replace(/\s+/g, " ").trim() : null;
  const text = raw
    .replace(/<head[\s\S]*?<\/head>/gi, " ")
    .replace(/<title[\s\S]*?<\/title>/gi, " ")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi, (_m, lvl, inner) => {
      const clean = inner.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
      return clean ? `\n${"#".repeat(Math.min(6, Number(lvl) || 2))} ${clean}\n` : "\n";
    })
    .replace(/<\/?(?:p|div|br|li|tr|section|article|header|footer|blockquote|pre)[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return { title, text };
}

function normalizeUrlForDedup(rawUrl) {
  const s = String(rawUrl || "").trim();
  if (!s) return "";
  try {
    const u = new URL(s);
    u.hash = "";
    const pathname = u.pathname.replace(/\/+$/, "") || "/";
    return `${u.protocol}//${u.host.toLowerCase()}${pathname}${u.search}`;
  } catch {
    return s.replace(/#.*$/, "").replace(/\/+$/, "").toLowerCase();
  }
}

function findExistingRawDuplicate(globalRoot, { normUrl, contentSha256 }) {
  const rawRoot = path.join(globalRoot, RAW_DIR_NAME);
  if (!fs.existsSync(rawRoot)) return null;

  let urlMatch = null;
  let hashMatch = null;

  const walk = (absDir, relPrefix, depth = 0) => {
    if (depth > 8 || hashMatch) return;
    let dirents;
    try {
      dirents = fs.readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const d of dirents) {
      if (d.name.startsWith(".")) continue;
      const abs = path.join(absDir, d.name);
      const rel = normalizePosix(relPrefix ? `${relPrefix}/${d.name}` : d.name);
      if (d.isDirectory()) {
        if (RAW_IGNORED_DIRS.has(d.name.toLowerCase())) continue;
        walk(abs, rel, depth + 1);
      } else if (d.isFile() && /\.(?:md|markdown)$/i.test(d.name)) {
        try {
          const stat = fs.statSync(abs);
          if (stat.size > 2 * 1024 * 1024) continue;
          const rawText = fs.readFileSync(abs, "utf8");
          const parsed = parseFrontmatter(rawText);
          const fm = parsed.data || {};
          const bodySha =
            typeof fm.content_sha256 === "string" && fm.content_sha256
              ? fm.content_sha256
              : crypto.createHash("sha256").update(String(parsed.body || "").trim(), "utf8").digest("hex");
          if (contentSha256 && bodySha === contentSha256) {
            hashMatch = { relPath: rel, absPath: abs, frontmatter: fm, contentSha256: bodySha };
            return;
          }
          if (normUrl && typeof fm.source_url === "string" && normalizeUrlForDedup(fm.source_url) === normUrl) {
            if (!urlMatch) {
              urlMatch = { relPath: rel, absPath: abs, frontmatter: fm, contentSha256: bodySha };
            }
          }
        } catch {
          // ignore unreadable files
        }
      }
    }
  };

  walk(rawRoot, RAW_DIR_NAME, 0);
  return hashMatch || urlMatch;
}

function allocateUniqueRawFilePath(dirAbs, stem) {
  const first = path.join(dirAbs, `${stem}.md`);
  if (!fs.existsSync(first)) return first;
  for (let i = 2; i < 200; i++) {
    const cand = path.join(dirAbs, `${stem}-v${i}.md`);
    if (!fs.existsSync(cand)) return cand;
  }
  return path.join(dirAbs, `${stem}-${Date.now()}.md`);
}

/**
 * Append-only capture of online articles, Yuque/Feishu docs, RFCs, or pasted text into immutable `<globalRoot>/raw/`.
 * Never overwrites existing raw files; deduplicates by normalized source_url or content SHA-256.
 */
export function saveRawSource(globalRoot, params = {}) {
  if (!globalRoot || !fs.existsSync(globalRoot)) {
    return { ok: false, error: `Global wiki root does not exist: '${globalRoot}'` };
  }
  const {
    title: titleInput,
    content,
    sourceUrl = "",
    origin = "web",
    author = "",
    tags,
    subDir,
    fileName,
    updateIfChanged = false,
    dateStr = todayDateStr(),
  } = params || {};

  const bodyText = String(content || "").replace(/\r\n/g, "\n").trim();
  if (!bodyText) {
    return { ok: false, error: "Required parameter 'content' must be non-empty." };
  }

  const cleanUrl = String(sourceUrl || "").trim();
  const cleanOrigin = RAW_ORIGINS.includes(origin) ? origin : "web";
  let derivedTitle = String(titleInput || "").trim();
  if (!derivedTitle && fileName) {
    derivedTitle = path.basename(String(fileName).trim(), path.extname(String(fileName).trim()));
  }
  if (!derivedTitle && cleanUrl) {
    try {
      const u = new URL(cleanUrl);
      const seg = u.pathname.split("/").filter(Boolean).pop() || u.hostname;
      derivedTitle = decodeURIComponent(seg).replace(/\.[^.]+$/, "");
    } catch {
      derivedTitle = "online-clip";
    }
  }
  if (!derivedTitle) {
    return { ok: false, error: "Provide at least 'title', 'fileName', or 'sourceUrl'." };
  }

  const contentSha256 = crypto.createHash("sha256").update(bodyText, "utf8").digest("hex");
  const normUrl = normalizeUrlForDedup(cleanUrl);

  // Deduplicate against existing immutable raw/ sources
  const dup = findExistingRawDuplicate(globalRoot, { normUrl, contentSha256 });
  let supersedesRaw = null;
  if (dup) {
    const sameContent = dup.contentSha256 === contentSha256;
    if (sameContent || !updateIfChanged) {
      return {
        ok: true,
        deduplicated: true,
        sameContent,
        path: dup.relPath,
        absPath: dup.absPath,
        sha256: dup.contentSha256,
        sourceUrl: cleanUrl || dup.frontmatter?.source_url || null,
        message: sameContent
          ? `Identical raw source already captured at '${dup.relPath}' (deduplicated; raw/ is immutable).`
          : `URL already captured at '${dup.relPath}'. Pass updateIfChanged: true to save a new versioned snapshot without overwriting the original.`,
      };
    }
    supersedesRaw = dup.relPath;
  }

  // Validate optional subDir stays strictly inside raw/
  const ym = String(dateStr || todayDateStr()).slice(0, 7);
  const rawSub = subDir ? normalizePosix(String(subDir).replace(/^raw\/?/i, "")) : ym;
  if (rawSub.includes("..") || path.isAbsolute(rawSub)) {
    return { ok: false, error: `Invalid subDir '${subDir}': must stay inside raw/.` };
  }

  const rawStem = sanitizeFilename(
    fileName ? path.basename(String(fileName).trim(), ".md") : derivedTitle,
    dateStr
  );
  if (!rawStem) {
    return { ok: false, error: `Cannot derive valid filename from title '${derivedTitle}'.` };
  }

  const targetDirAbs = path.join(globalRoot, RAW_DIR_NAME, rawSub);
  fs.mkdirSync(targetDirAbs, { recursive: true });
  const targetAbs = allocateUniqueRawFilePath(targetDirAbs, rawStem);
  const relPath = normalizePosix(path.relative(globalRoot, targetAbs));

  const normalizedTags = normalizeTags(tags);
  const fm = {
    title: derivedTitle,
    ...(cleanUrl ? { source_url: cleanUrl } : {}),
    origin: cleanOrigin,
    captured_at: dateStr,
    ...(author && String(author).trim() ? { author: String(author).trim() } : {}),
    ...(normalizedTags.length > 0 ? { tags: normalizedTags } : {}),
    ...(supersedesRaw ? { supersedes_raw: supersedesRaw } : {}),
    content_sha256: contentSha256,
  };

  const rendered = stringifyFrontmatter(fm, `${bodyText}\n`, {
    keyOrder: ["title", "source_url", "origin", "captured_at", "author", "tags", "supersedes_raw", "content_sha256"],
  });
  writeAtomic(targetAbs, rendered);

  return {
    ok: true,
    deduplicated: false,
    path: relPath,
    absPath: targetAbs,
    title: derivedTitle,
    origin: cleanOrigin,
    sourceUrl: cleanUrl || null,
    supersedesRaw,
    sha256: contentSha256,
    status: "unprocessed",
  };
}
