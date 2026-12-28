import fs from "node:fs";
import path from "node:path";
import { parseFrontmatter, stringifyFrontmatter } from "./frontmatter.mjs";
import {
  normalizeHeadingText,
  normalizeStringArray,
  sanitizeFilename,
  todayDateStr,
  updateSection,
} from "./entry.mjs";
import { loadOrRefreshIndex } from "./index-store.mjs";
import { resolveLibraries } from "./library.mjs";
import { appendLogEntry, refreshGlobalIndexMd } from "./moc.mjs";

export const TASK_DOC_LABELS = Object.freeze({
  design: "设计",
  plan: "计划",
  research: "调研",
  verify: "验证",
  report: "报告",
});

export const TASK_KINDS = ["task", "bug", "spike"];
export const TASK_STATUSES = ["designing", "planned", "in_progress", "verifying", "archived", "cancelled"];

const TASK_CARD_KEY_ORDER = [
  "task_id",
  "title",
  "kind",
  "status",
  "domain",
  "repos",
  "modules",
  "entities",
  "tickets",
  "created",
  "updated",
  "docs",
  "promoted_to",
];

const TASK_NAME_ILLEGAL_RE = /[\s/\\:*?"<>|,.，。！？!?;；()（）\[\]【】\x00-\x1f\x7f]/g;

export function sanitizeTaskName(rawName) {
  let s = String(rawName || "")
    .trim()
    .replace(/^\d{8}-\d{2}-/, "")
    .replace(TASK_NAME_ILLEGAL_RE, "");
  if (s.length > 20) s = s.slice(0, 20);
  return s;
}

function formatDateCompact(dateStr) {
  return String(dateStr || todayDateStr()).replace(/-/g, "");
}

function collectDayMaxSeq(globalRoot, yyyymmdd) {
  let maxSeq = 0;
  const re = new RegExp(`^${yyyymmdd}-(\\d{2})-`);
  const scanDir = (dirPath) => {
    if (!fs.existsSync(dirPath)) return;
    for (const d of fs.readdirSync(dirPath, { withFileTypes: true })) {
      if (!d.isDirectory()) continue;
      const m = re.exec(d.name);
      if (m) {
        const n = Number(m[1]);
        if (n > maxSeq) maxSeq = n;
      }
    }
  };

  scanDir(path.join(globalRoot, "workspace", "active"));
  const ym = `${yyyymmdd.slice(0, 4)}-${yyyymmdd.slice(4, 6)}`;
  scanDir(path.join(globalRoot, "workspace", "archive", ym));
  return maxSeq;
}

/**
 * Allocate next sequential task dir `workspace/active/yyyyMMdd-NN-<taskName>` using non-recursive mkdir.
 */
export function allocateTaskId(globalRoot, rawTaskName, dateStr = todayDateStr()) {
  const cleanName = sanitizeTaskName(rawTaskName);
  if (!cleanName) {
    throw new Error(`Invalid taskName '${rawTaskName}': must contain valid characters (<=20 chars).`);
  }
  const yyyymmdd = formatDateCompact(dateStr);
  const activeRoot = path.join(globalRoot, "workspace", "active");
  fs.mkdirSync(activeRoot, { recursive: true });

  for (let attempt = 0; attempt < 99; attempt++) {
    const nextSeq = collectDayMaxSeq(globalRoot, yyyymmdd) + 1;
    if (nextSeq > 99) {
      throw new Error(`Daily task sequence exhausted (99/99) for ${yyyymmdd}. Cannot allocate new task.`);
    }
    const seqStr = String(nextSeq).padStart(2, "0");
    const taskId = `${yyyymmdd}-${seqStr}-${cleanName}`;
    const dirPath = path.join(activeRoot, taskId);
    try {
      // Non-recursive mkdir prevents silent collision
      fs.mkdirSync(dirPath);
      return { taskId, taskName: cleanName, dirPath };
    } catch (err) {
      if (err && err.code === "EEXIST") continue;
      throw err;
    }
  }
  throw new Error(`Failed to allocate task directory for '${cleanName}' after retries.`);
}

function safeRealpath(targetPath) {
  try {
    return fs.realpathSync(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

function relativeToGlobalRoot(globalRoot, absPath) {
  const normAbs = path.resolve(absPath);
  const roots = [path.resolve(globalRoot)];
  const realRoot = safeRealpath(globalRoot);
  if (!roots.includes(realRoot)) roots.push(realRoot);

  const candidates = [normAbs];
  const realAbs = safeRealpath(normAbs);
  if (!candidates.includes(realAbs)) candidates.push(realAbs);

  for (const root of roots) {
    for (const cand of candidates) {
      const rel = path.relative(root, cand).replace(/\\/g, "/");
      if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
        return rel;
      }
    }
  }
  return null;
}

function extractTaskIdFromWorkspaceRel(relPosix, { activeOnly = false } = {}) {
  const cleaned = String(relPosix || "").replace(/^(?:\.\/)+/, "").replace(/\/+$/, "");
  const activeMatch = /^workspace\/active\/([^/]+)(?:\/.*)?$/.exec(cleaned);
  if (activeMatch && activeMatch[1] !== "." && activeMatch[1] !== "..") {
    return activeMatch[1];
  }
  if (!activeOnly) {
    const archiveMatch = /^workspace\/archive\/\d{4}-\d{2}\/([^/]+)(?:\/.*)?$/.exec(cleaned);
    if (archiveMatch && archiveMatch[1] !== "." && archiveMatch[1] !== "..") {
      return archiveMatch[1];
    }
  }
  return null;
}

/**
 * Normalize a taskId input: accepts a plain taskId, a wiki-relative path
 * (e.g. `workspace/active/<taskId>`), or an absolute path under `<globalRoot>/workspace/{active,archive}/<taskId>`.
 * Rejects path traversal or paths outside the wiki workspace.
 */
export function normalizeTaskId(globalRoot, rawTaskId) {
  if (rawTaskId === null || rawTaskId === undefined) return null;
  let cleaned = String(rawTaskId).trim().replace(/^["']|["']$/g, "").trim();
  if (!cleaned) return null;
  const normalizedSlashes = cleaned.replace(/\\/g, "/").replace(/\/+$/, "");
  if (!normalizedSlashes || normalizedSlashes === "." || normalizedSlashes === "..") return null;

  if (path.isAbsolute(cleaned) || normalizedSlashes.startsWith("/")) {
    const rel = relativeToGlobalRoot(globalRoot, cleaned);
    if (!rel) return null;
    return extractTaskIdFromWorkspaceRel(rel, { activeOnly: false });
  }

  if (normalizedSlashes.includes("/")) {
    return extractTaskIdFromWorkspaceRel(normalizedSlashes, { activeOnly: false });
  }

  return normalizedSlashes;
}

/**
 * If `rawPath` points to an existing active task dir (or a file inside it) under `<globalRoot>/workspace/active/`,
 * return its canonical taskId; otherwise return null.
 */
export function extractActiveTaskIdFromPath(globalRoot, rawPath, cwd = process.cwd()) {
  if (!rawPath) return null;
  const cleaned = String(rawPath).trim().replace(/^["']|["']$/g, "").trim();
  if (!cleaned) return null;

  let candidate = null;
  if (path.isAbsolute(cleaned)) {
    const rel = relativeToGlobalRoot(globalRoot, cleaned);
    if (rel) candidate = extractTaskIdFromWorkspaceRel(rel, { activeOnly: true });
  } else {
    const absFromCwd = path.resolve(cwd || process.cwd(), cleaned);
    const relFromCwd = relativeToGlobalRoot(globalRoot, absFromCwd);
    if (relFromCwd) {
      candidate = extractTaskIdFromWorkspaceRel(relFromCwd, { activeOnly: true });
    }
    if (!candidate) {
      const normRel = cleaned.replace(/\\/g, "/");
      candidate = extractTaskIdFromWorkspaceRel(normRel, { activeOnly: true });
    }
  }

  if (!candidate) return null;
  const activeDir = path.join(globalRoot, "workspace", "active", candidate);
  return fs.existsSync(activeDir) ? candidate : null;
}

export function findTaskDir(globalRoot, taskId) {
  const normalizedId = normalizeTaskId(globalRoot, taskId);
  if (!normalizedId) return null;
  const activeDir = path.join(globalRoot, "workspace", "active", normalizedId);
  if (fs.existsSync(activeDir)) {
    return {
      taskId: normalizedId,
      location: "active",
      dirPath: activeDir,
      relDir: `workspace/active/${normalizedId}`,
    };
  }
  const archiveRoot = path.join(globalRoot, "workspace", "archive");
  if (fs.existsSync(archiveRoot)) {
    for (const ym of fs.readdirSync(archiveRoot, { withFileTypes: true })) {
      if (!ym.isDirectory()) continue;
      const candidate = path.join(archiveRoot, ym.name, normalizedId);
      if (fs.existsSync(candidate)) {
        return {
          taskId: normalizedId,
          location: "archive",
          ym: ym.name,
          dirPath: candidate,
          relDir: `workspace/archive/${ym.name}/${normalizedId}`,
        };
      }
    }
  }
  return null;
}

function findCardFile(taskDir) {
  const entries = fs.readdirSync(taskDir, { withFileTypes: true });
  const found =
    entries.find((e) => e.isFile() && e.name.endsWith("-任务卡.md")) ||
    entries.find((e) => e.isFile() && e.name === "_task.md");
  return found ? found.name : null;
}

function docTypeLabelForKey(docKey) {
  const base = String(docKey || "").replace(/_\d+$/, "");
  return TASK_DOC_LABELS[base] || TASK_DOC_LABELS[docKey] || docKey;
}

function extractH2HeadingsNormalized(body) {
  const lines = String(body || "").replace(/\r\n/g, "\n").split("\n");
  const out = [];
  const seen = new Set();
  let fenceChar = null;
  let fenceLen = 0;
  for (const line of lines) {
    const trimmed = line.trim();
    const fm = /^(`{3,}|~{3,})/.exec(trimmed);
    if (fm) {
      const ch = fm[1][0];
      const len = fm[1].length;
      if (!fenceChar) {
        fenceChar = ch;
        fenceLen = len;
        continue;
      } else if (ch === fenceChar && len >= fenceLen && trimmed.slice(len).trim() === "") {
        fenceChar = null;
        fenceLen = 0;
        continue;
      }
    }
    if (fenceChar) continue;
    const m = /^##\s+(.+?)\s*#*\s*$/.exec(line);
    if (m) {
      const raw = m[1].trim();
      const norm = normalizeHeadingText(raw);
      if (norm && !seen.has(norm)) {
        seen.add(norm);
        out.push({ raw, norm });
      }
    }
  }
  return out;
}

function buildNavBlock(taskId, cardData) {
  const relBase = `workspace/active/${taskId}`;
  const lines = [];
  for (const [k, filename] of Object.entries(cardData.docs || {})) {
    const stem = filename.replace(/\.md$/, "");
    lines.push(`- **${docTypeLabelForKey(k)}**：[[${relBase}/${stem}|${stem}]]`);
  }
  return lines.length > 0 ? lines.join("\n") : "_暂无文档_";
}

function ensureCrossLinkBanner(docBody, taskId, cardData, currentDocKey) {
  const relBase = `workspace/active/${taskId}`;
  const links = [];
  const cardName = `${cardData.title}-任务卡`;
  links.push(`任务卡：[[${relBase}/${cardName}|${cardName}]]`);
  for (const [k, filename] of Object.entries(cardData.docs || {})) {
    if (k === currentDocKey) continue;
    const stem = filename.replace(/\.md$/, "");
    links.push(`${docTypeLabelForKey(k)}：[[${relBase}/${stem}|${stem}]]`);
  }
  const banner = `> 关联：${links.join(" ｜ ")}`;
  const normalized = String(docBody || "").replace(/\r\n/g, "\n");
  if (normalized.startsWith("> 关联：")) {
    const idx = normalized.indexOf("\n");
    return idx === -1 ? `${banner}\n` : `${banner}${normalized.slice(idx)}`;
  }
  return `${banner}\n\n${normalized.replace(/^\n+/, "")}`;
}

function nextStatusForDocType(currentStatus, docType) {
  if (currentStatus === "in_progress" || currentStatus === "verifying") return currentStatus;
  if (docType === "plan") return "planned";
  if (docType === "verify" || docType === "report") return "verifying";
  return currentStatus || "designing";
}

/**
 * Idempotently create a task workspace (if needed) and write/update a task document.
 */
export function writeTaskDoc(params, envInput = {}) {
  const {
    taskId: inputTaskId,
    taskName,
    title: docTitleInput,
    docType = "design",
    content = "",
    section,
    sectionMode = "replace",
    overwrite = false,
    domain,
    repos: reposInput,
    modules: modulesInput,
    entities: entitiesInput,
    tickets: ticketsInput,
    kind = "task",
    status: statusOverride,
    forceNew = false,
    dateStr = todayDateStr(),
  } = params || {};

  if (!TASK_DOC_LABELS[docType]) {
    return {
      ok: false,
      error: `Invalid docType '${docType}'. Allowed: ${Object.keys(TASK_DOC_LABELS).join(", ")}`,
    };
  }
  if (!["replace", "append", "prepend"].includes(sectionMode)) {
    return {
      ok: false,
      error: `Invalid sectionMode '${sectionMode}'. Allowed: replace, append, prepend`,
    };
  }
  if (statusOverride && !TASK_STATUSES.includes(statusOverride)) {
    return { ok: false, error: `Invalid task status '${statusOverride}'` };
  }

  const env = resolveLibraries({
    cwd: envInput.cwd,
    config: envInput.config,
    preloaded: envInput.preloaded,
  });
  if (!env.global.exists) {
    return {
      ok: false,
      error: `Global wiki root does not exist: '${env.global.rootDir}'. Please create it first.`,
    };
  }

  const globalRoot = env.global.rootDir;
  let taskId = inputTaskId ? String(inputTaskId).trim() : null;
  let taskDir;
  let createdTask = false;
  let reusedExistingTask = false;
  let cardFileName;
  let cardData;
  let cardBody;
  let cardRawBlocks = {};
  let cardKeyOrder = TASK_CARD_KEY_ORDER;

  const autoRepos = normalizeStringArray([
    ...(reposInput || []),
    ...(env.currentRepo ? [env.currentRepo] : []),
  ]);

  // If no taskId given but taskName matches an existing active task, reuse it instead of splitting 01/02
  if (!taskId && taskName && !forceNew) {
    const cleanInputName = sanitizeTaskName(taskName);
    if (cleanInputName) {
      const existingActive = listTasks(globalRoot, { status: "active" }).find(
        (t) => sanitizeTaskName(t.title) === cleanInputName
      );
      if (existingActive) {
        taskId = existingActive.taskId;
        reusedExistingTask = true;
      }
    }
  }

  if (taskId) {
    const found = findTaskDir(globalRoot, taskId);
    if (!found) {
      return { ok: false, error: `Active task not found: '${taskId}'` };
    }
    if (found.location !== "active") {
      return { ok: false, error: `Task '${found.taskId}' is already archived at '${found.relDir}' and cannot be edited.` };
    }
    taskId = found.taskId;
    taskDir = found.dirPath;
    cardFileName = findCardFile(taskDir);
    if (!cardFileName) {
      return { ok: false, error: `Task card missing inside '${found.relDir}'` };
    }
    const parsedCard = parseFrontmatter(fs.readFileSync(path.join(taskDir, cardFileName), "utf8"));
    if (parsedCard.parseError) {
      return {
        ok: false,
        status: "frontmatter_parse_error",
        error: `Task card '${found.relDir}/${cardFileName}' has corrupted frontmatter (${parsedCard.parseError}).`,
      };
    }
    cardData = { ...parsedCard.data };
    cardBody = parsedCard.body;
    cardRawBlocks = parsedCard.rawBlocks || {};
    cardKeyOrder = parsedCard.keyOrder?.length ? parsedCard.keyOrder : TASK_CARD_KEY_ORDER;
  } else {
    if (!taskName || !String(taskName).trim()) {
      return {
        ok: false,
        error: "Either 'taskId' (existing active task) or 'taskName' (to create a new task) is required.",
      };
    }
    let allocated;
    try {
      allocated = allocateTaskId(globalRoot, taskName, dateStr);
    } catch (err) {
      return { ok: false, error: err.message };
    }
    taskId = allocated.taskId;
    taskDir = allocated.dirPath;
    createdTask = true;
    cardFileName = `${allocated.taskName}-任务卡.md`;
    cardData = {
      task_id: taskId,
      title: allocated.taskName,
      kind: TASK_KINDS.includes(kind) ? kind : "task",
      status: statusOverride || nextStatusForDocType("designing", docType),
      ...(domain ? { domain: String(domain).trim() } : {}),
      repos: autoRepos,
      ...(normalizeStringArray(modulesInput).length > 0 ? { modules: normalizeStringArray(modulesInput) } : {}),
      entities: normalizeStringArray(entitiesInput),
      tickets: normalizeStringArray(ticketsInput),
      created: dateStr,
      updated: dateStr,
      docs: {},
      promoted_to: [],
    };
    cardBody = `## 任务目标\n\n${allocated.taskName}\n\n## 文档导航\n\n_暂无文档_\n\n## 结项沉淀\n\n_待结项收敛_\n`;
  }

  // Merge task card metadata
  const cleanTitle = cardData.title || sanitizeTaskName(taskId);
  if (domain) cardData.domain = String(domain).trim();
  cardData.repos = normalizeStringArray([...(cardData.repos || []), ...autoRepos]);
  const mergedModules = normalizeStringArray([...(cardData.modules || []), ...(modulesInput || [])]);
  if (mergedModules.length > 0) cardData.modules = mergedModules;
  cardData.entities = normalizeStringArray([...(cardData.entities || []), ...(entitiesInput || [])]);
  cardData.tickets = normalizeStringArray([...(cardData.tickets || []), ...(ticketsInput || [])]);
  cardData.status = statusOverride || nextStatusForDocType(cardData.status, docType);
  cardData.updated = dateStr;
  if (!cardData.docs || typeof cardData.docs !== "object" || Array.isArray(cardData.docs)) {
    cardData.docs = {};
  }

  const defaultDocTitle = `${cleanTitle}-${TASK_DOC_LABELS[docType]}`;
  const resolvedDocTitle =
    typeof docTitleInput === "string" && docTitleInput.trim() ? docTitleInput.trim() : defaultDocTitle;
  const customFileStem =
    typeof docTitleInput === "string" && docTitleInput.trim() ? sanitizeFilename(docTitleInput.trim(), dateStr) : "";

  // Support multiple docs of the same docType when an explicit distinct title is supplied (e.g. two reports or two research docs)
  let docKey = docType;
  let docFileName;
  if (customFileStem) {
    const customFileName = `${customFileStem}.md`;
    const matchedEntry = Object.entries(cardData.docs).find(([, fname]) => fname === customFileName);
    if (matchedEntry) {
      docKey = matchedEntry[0];
      docFileName = matchedEntry[1];
    } else if (!cardData.docs[docType]) {
      docKey = docType;
      docFileName = customFileName;
    } else {
      let idx = 2;
      while (cardData.docs[`${docType}_${idx}`]) idx++;
      docKey = `${docType}_${idx}`;
      docFileName = customFileName;
    }
  } else {
    docFileName = cardData.docs[docType] || `${defaultDocTitle}.md`;
  }

  const docAbsPath = path.join(taskDir, docFileName);
  const docRelPath = `workspace/active/${taskId}/${docFileName}`;

  // Prepare doc frontmatter + body
  let docFm;
  let docBody;
  let docKeyOrder;
  let docRawBlocks = {};
  let writeMode = "create";

  if (fs.existsSync(docAbsPath)) {
    const parsedDoc = parseFrontmatter(fs.readFileSync(docAbsPath, "utf8"));
    if (parsedDoc.parseError) {
      return {
        ok: false,
        status: "frontmatter_parse_error",
        error: `Task document '${docRelPath}' has corrupted frontmatter (${parsedDoc.parseError}).`,
      };
    }
    docFm = {
      ...parsedDoc.data,
      task_id: taskId,
      doc_type: docType,
      title: typeof docTitleInput === "string" && docTitleInput.trim()
        ? docTitleInput.trim()
        : parsedDoc.data?.title || defaultDocTitle,
      updated: dateStr,
    };
    docKeyOrder = parsedDoc.keyOrder;
    docRawBlocks = parsedDoc.rawBlocks || {};
    if (section) {
      writeMode = "section";
      docBody = updateSection(parsedDoc.body, section, content, sectionMode, true).body;
    } else if (overwrite) {
      writeMode = "overwrite";
      docBody = String(content);
    } else {
      // Smart duplicate-rewrite guard: if >=2 top-level ## headings overlap with existing draft, block silent append
      const existingH2 = extractH2HeadingsNormalized(parsedDoc.body);
      const existingSet = new Set(existingH2.map((h) => h.norm));
      const incomingH2 = extractH2HeadingsNormalized(content);
      const overlapping = incomingH2.filter((h) => existingSet.has(h.norm)).map((h) => h.raw);
      if (overlapping.length >= 2) {
        return {
          ok: false,
          status: "duplicate_rewrite_blocked",
          docPath: docRelPath,
          overlappingSections: overlapping,
          error:
            `Refused silent append to '${docRelPath}': incoming content duplicates ${overlapping.length} existing ## sections (${overlapping.slice(0, 5).join(", ")}). ` +
            `Pass overwrite: true to replace the full draft, or pass section: "<heading>" to update a single section.`,
        };
      }
      // Default safe append on repeat write to same docType without section (prevents silent overwrite of earlier draft)
      writeMode = "append";
      const existingClean = String(parsedDoc.body || "")
        .replace(/\r\n/g, "\n")
        .replace(/^> 关联：[^\n]*\n+/, "")
        .trimEnd();
      const addition = String(content || "").trim();
      docBody = existingClean && addition ? `${existingClean}\n\n${addition}\n` : addition || existingClean;
    }
  } else {
    docFm = {
      task_id: taskId,
      doc_type: docType,
      title: resolvedDocTitle,
      created: dateStr,
      updated: dateStr,
    };
    docBody = section ? `## ${section}\n\n${content}\n` : String(content);
  }

  cardData.docs[docKey] = docFileName;
  docBody = ensureCrossLinkBanner(docBody, taskId, cardData, docKey);
  fs.writeFileSync(
    docAbsPath,
    stringifyFrontmatter(docFm, docBody, { keyOrder: docKeyOrder, rawBlocks: docRawBlocks }),
    "utf8"
  );

  // Also refresh cross-link banner in sibling task docs (e.g. design <-> plan)
  for (const [otherKey, otherFile] of Object.entries(cardData.docs)) {
    if (otherKey === docKey) continue;
    const otherAbs = path.join(taskDir, otherFile);
    if (!fs.existsSync(otherAbs)) continue;
    const parsedOther = parseFrontmatter(fs.readFileSync(otherAbs, "utf8"));
    const updatedOtherBody = ensureCrossLinkBanner(parsedOther.body, taskId, cardData, otherKey);
    if (updatedOtherBody !== parsedOther.body) {
      fs.writeFileSync(
        otherAbs,
        stringifyFrontmatter(parsedOther.data, updatedOtherBody, {
          keyOrder: parsedOther.keyOrder,
          rawBlocks: parsedOther.rawBlocks,
        }),
        "utf8"
      );
    }
  }

  // Update task card navigation section & write card
  const navBlock = buildNavBlock(taskId, cardData);
  const nextCardBody = updateSection(cardBody, "文档导航", navBlock, "replace", true).body;
  const cardAbsPath = path.join(taskDir, cardFileName);
  fs.writeFileSync(
    cardAbsPath,
    stringifyFrontmatter(cardData, nextCardBody, { keyOrder: cardKeyOrder, rawBlocks: cardRawBlocks }),
    "utf8"
  );

  // Refresh index (activeTasks) & _index.md
  const refreshed = loadOrRefreshIndex(globalRoot, {
    libKind: "global",
    exclude: env.config.exclude,
    cacheDir: env.global.cacheDir,
  });
  if (env.config.autoUpdateMoc !== false) {
    refreshGlobalIndexMd(globalRoot, refreshed.index);
  }

  return {
    ok: true,
    createdTask,
    reusedExistingTask: reusedExistingTask || !createdTask,
    taskId,
    status: cardData.status,
    taskDir: `workspace/active/${taskId}`,
    cardPath: `workspace/active/${taskId}/${cardFileName}`,
    docPath: docRelPath,
    docType,
    docTitle: docFm.title,
    writeMode,
    docs: cardData.docs,
    repos: cardData.repos,
    domain: cardData.domain || null,
  };
}

function readTaskSummary(taskDir, relDir, location) {
  const cardFile = findCardFile(taskDir);
  if (!cardFile) return null;
  const parsed = parseFrontmatter(fs.readFileSync(path.join(taskDir, cardFile), "utf8"));
  const fm = parsed.data || {};
  return {
    taskId: fm.task_id || path.basename(taskDir),
    title: fm.title || path.basename(taskDir),
    kind: fm.kind || "task",
    status: fm.status || "designing",
    location,
    relDir,
    cardPath: `${relDir}/${cardFile}`,
    domain: fm.domain || null,
    repos: normalizeStringArray(fm.repos),
    modules: normalizeStringArray(fm.modules),
    entities: normalizeStringArray(fm.entities),
    tickets: normalizeStringArray(fm.tickets),
    docs: fm.docs && typeof fm.docs === "object" ? fm.docs : {},
    promotedTo: normalizeStringArray(fm.promoted_to),
    created: fm.created || "",
    updated: fm.updated || "",
  };
}

export function listTasks(globalRoot, { status = "active", repo, domain } = {}) {
  const results = [];

  if (status === "active" || status === "all") {
    const activeRoot = path.join(globalRoot, "workspace", "active");
    if (fs.existsSync(activeRoot)) {
      for (const d of fs.readdirSync(activeRoot, { withFileTypes: true })) {
        if (!d.isDirectory() || d.name.startsWith(".")) continue;
        const item = readTaskSummary(
          path.join(activeRoot, d.name),
          `workspace/active/${d.name}`,
          "active"
        );
        if (item) results.push(item);
      }
    }
  }

  if (status === "archived" || status === "all") {
    const archiveRoot = path.join(globalRoot, "workspace", "archive");
    if (fs.existsSync(archiveRoot)) {
      for (const ym of fs.readdirSync(archiveRoot, { withFileTypes: true })) {
        if (!ym.isDirectory() || ym.name.startsWith(".")) continue;
        const ymPath = path.join(archiveRoot, ym.name);
        for (const d of fs.readdirSync(ymPath, { withFileTypes: true })) {
          if (!d.isDirectory() || d.name.startsWith(".")) continue;
          const item = readTaskSummary(
            path.join(ymPath, d.name),
            `workspace/archive/${ym.name}/${d.name}`,
            "archive"
          );
          if (item) results.push(item);
        }
      }
    }
  }

  return results
    .filter((t) => (!repo || t.repos.includes(repo)) && (!domain || t.domain === domain))
    .sort((a, b) => (b.updated || "").localeCompare(a.updated || "") || b.taskId.localeCompare(a.taskId));
}

export function getTask(globalRoot, taskId) {
  const found = findTaskDir(globalRoot, taskId);
  if (!found) return null;
  const summary = readTaskSummary(found.dirPath, found.relDir, found.location);
  if (!summary) return null;

  const documents = [];
  for (const entry of fs.readdirSync(found.dirPath, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
    if (entry.name.endsWith("-任务卡.md") || entry.name === "_task.md") continue;
    const abs = path.join(found.dirPath, entry.name);
    const raw = fs.readFileSync(abs, "utf8");
    const parsed = parseFrontmatter(raw);
    documents.push({
      fileName: entry.name,
      relPath: `${found.relDir}/${entry.name}`,
      absPath: abs,
      docType: parsed.data?.doc_type || null,
      title: parsed.data?.title || entry.name.replace(/\.md$/, ""),
      frontmatter: parsed.data || {},
      body: parsed.body,
    });
  }

  return { ...summary, absDir: found.dirPath, documents };
}

/**
 * Reopen a previously archived or cancelled task from workspace/archive/YYYY-MM/ back into workspace/active/.
 */
export function reopenTask(taskId, { status = "in_progress", dateStr = todayDateStr() } = {}, envInput = {}) {
  if (!taskId || !String(taskId).trim()) {
    return { ok: false, error: "taskId is required to reopen a task." };
  }
  const allowedActiveStatuses = ["designing", "planned", "in_progress", "verifying"];
  if (!allowedActiveStatuses.includes(status)) {
    return {
      ok: false,
      error: `Invalid reopen status '${status}'. Allowed: ${allowedActiveStatuses.join(", ")}`,
    };
  }

  const env = resolveLibraries({
    cwd: envInput.cwd,
    config: envInput.config,
    preloaded: envInput.preloaded,
  });
  if (!env.global.exists) {
    return { ok: false, error: `Global wiki root does not exist: '${env.global.rootDir}'` };
  }

  const globalRoot = env.global.rootDir;
  const found = findTaskDir(globalRoot, taskId);
  if (!found) {
    return { ok: false, error: `Task not found: '${taskId}'` };
  }
  if (found.location === "active") {
    const existing = getTask(globalRoot, found.taskId);
    return {
      ok: true,
      alreadyActive: true,
      taskId: found.taskId,
      status: existing?.status || "in_progress",
      taskDir: found.relDir,
      cardPath: existing?.cardPath || null,
    };
  }

  const activeDir = path.join(globalRoot, "workspace", "active", found.taskId);
  if (fs.existsSync(activeDir)) {
    return { ok: false, error: `Active task destination already exists: 'workspace/active/${found.taskId}'` };
  }

  // Validate task card BEFORE moving directory so corrupted cards never leave partial state in workspace/active/
  const cardFile = findCardFile(found.dirPath);
  if (!cardFile) {
    return { ok: false, error: `Task card missing inside reopened task '${found.taskId}'` };
  }
  const sourceCardAbs = path.join(found.dirPath, cardFile);
  const parsedCard = parseFrontmatter(fs.readFileSync(sourceCardAbs, "utf8"));
  if (parsedCard.parseError) {
    return {
      ok: false,
      status: "frontmatter_parse_error",
      error: `Task card '${found.taskId}/${cardFile}' has corrupted frontmatter (${parsedCard.parseError}).`,
    };
  }

  fs.mkdirSync(path.dirname(activeDir), { recursive: true });
  fs.renameSync(found.dirPath, activeDir);
  const cardAbs = path.join(activeDir, cardFile);

  const nextFm = { ...parsedCard.data, status, updated: dateStr };
  delete nextFm.cancel_reason;

  const navBlock = buildNavBlock(found.taskId, nextFm);
  let nextCardBody = updateSection(parsedCard.body, "文档导航", navBlock, "replace", true).body;
  nextCardBody = updateSection(
    nextCardBody,
    "结项沉淀",
    `_任务已于 ${dateStr} 从 \`${found.relDir}\` 重新激活_`,
    "append",
    true
  ).body;

  fs.writeFileSync(
    cardAbs,
    stringifyFrontmatter(nextFm, nextCardBody, {
      keyOrder: parsedCard.keyOrder?.length ? parsedCard.keyOrder : TASK_CARD_KEY_ORDER,
      rawBlocks: parsedCard.rawBlocks || {},
    }),
    "utf8"
  );

  // Refresh cross-link banners inside task docs to point to workspace/active/<taskId>
  for (const [docKey, docFile] of Object.entries(nextFm.docs || {})) {
    const docAbs = path.join(activeDir, docFile);
    if (!fs.existsSync(docAbs)) continue;
    const parsedDoc = parseFrontmatter(fs.readFileSync(docAbs, "utf8"));
    if (parsedDoc.parseError) continue;
    const refreshedBody = ensureCrossLinkBanner(parsedDoc.body, found.taskId, nextFm, docKey);
    if (refreshedBody !== parsedDoc.body) {
      fs.writeFileSync(
        docAbs,
        stringifyFrontmatter(parsedDoc.data, refreshedBody, {
          keyOrder: parsedDoc.keyOrder,
          rawBlocks: parsedDoc.rawBlocks,
        }),
        "utf8"
      );
    }
  }

  const refreshed = loadOrRefreshIndex(globalRoot, {
    libKind: "global",
    exclude: env.config.exclude,
    cacheDir: env.global.cacheDir,
  });
  if (env.config.autoUpdateMoc !== false) {
    refreshGlobalIndexMd(globalRoot, refreshed.index);
  }
  if (env.config.autoAppendLog !== false) {
    appendLogEntry(globalRoot, {
      action: "reopen-task",
      scope: nextFm.domain ? `domain:${nextFm.domain}` : "workspace",
      targetPath: `workspace/active/${found.taskId}/${cardFile}`,
      title: nextFm.title || found.taskId,
      reason: `从 ${found.relDir} 重新激活任务`,
    });
  }

  return {
    ok: true,
    alreadyActive: false,
    taskId: found.taskId,
    from: found.relDir,
    to: `workspace/active/${found.taskId}`,
    status,
    cardPath: `workspace/active/${found.taskId}/${cardFile}`,
    repos: normalizeStringArray(nextFm.repos),
    domain: nextFm.domain || null,
  };
}
