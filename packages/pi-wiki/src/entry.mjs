import path from "node:path";
import { stringifyFrontmatter } from "./frontmatter.mjs";

export const REGULAR_TYPES = ["design", "decision", "howto", "reference", "incident", "note"];
export const ENTRY_TYPES = ["overview", ...REGULAR_TYPES];
export const ENTRY_STATUSES = ["draft", "active", "deprecated"];
export const OVERVIEW_ROLES = ["primary", "dependency", "reference"];
export const SECTION_MODES = ["replace", "append", "prepend"];
export const DEFAULT_EVERGREEN_TYPES = new Set(["overview", "decision"]);

export const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const SCOPE_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._\u4e00-\u9fff-]*$/;
const ILLEGAL_FILENAME_RE = /[\/\\:*?"<>|#\[\]^\x00-\x1f\x7f]/g;

export const CANONICAL_KEY_ORDER = [
  "title",
  "type",
  "scope",
  "repos",
  "modules",
  "role",
  "summary",
  "tags",
  "aliases",
  "capabilities",
  "stack",
  "paths",
  "entities",
  "tickets",
  "local_path",
  "source_commit",
  "depends_on",
  "evergreen",
  "status",
  "supersedes",
  "superseded_by",
  "created",
  "updated",
  "sources",
  "links",
];

export const KEEP_START = "<!-- pi-wiki:keep:start -->";
export const KEEP_END = "<!-- pi-wiki:keep:end -->";

const TICKET_PREFIX_TITLE_RE =
  /^(?:(?:禅道|工单|缺陷|需求|任务|bug|issue|jira|ticket|pr|mr)[#\s._:-]*\d+|#\d{3,}(?:[\s._:-]|$))/i;

const PROCESS_REPORT_TITLE_RE =
  /(?:(?:评测|测试|压测|审计|缺陷|巡检|验收).*(?:报告|清单|记录)|(?:[-_]\d{4}-\d{2}-\d{2}|[-_]\d{8})$)/i;

/**
 * Detect non-evergreen title patterns that should not be saved directly as formal wiki entries:
 * 1) TICKET_PREFIX_TITLE: titles named after a ticket/bug ID (e.g. "禅道85041-...", "bug85034-...", "JIRA-123 ...")
 * 2) PROCESS_REPORT_TITLE: point-in-time evaluation/test/audit reports or dated snapshots
 */
export function detectPolicyViolationTitle(title, type = "reference") {
  if (!title || type === "overview") return null;
  const clean = String(title).trim();
  if (!clean) return null;

  if (TICKET_PREFIX_TITLE_RE.test(clean)) {
    return {
      code: "TICKET_PREFIX_TITLE",
      message:
        `Formal wiki entry title '${clean}' starts with a ticket/bug ID. ` +
        "Permanent wiki pages must be organized by durable system topic/mechanism, not per-ticket logs.",
      guidance:
        "1) If conclusion is 'not a bug / working as designed' -> merge the mechanism/caveat into repos/<repo>/_overview.md or an existing topic reference/design page via wiki_update; " +
        "2) If conclusion is a reusable system root cause -> strip the ticket prefix and concrete customer/tenant/order/person/same-day timeline, rename by symptom/mechanism, save as type='incident', and put the ticket ID in frontmatter 'tickets'; " +
        "3) If preserving the full ticket case (tenant, order ID, timeline, CS script) -> write via wiki_task_write(docType='report') under workspace/active/ (or keep in ZenTao/Jira); " +
        "4) Only pass force: true if the user explicitly insists on saving with this title.",
    };
  }

  if (PROCESS_REPORT_TITLE_RE.test(clean)) {
    return {
      code: "PROCESS_REPORT_TITLE",
      message:
        `Formal wiki entry title '${clean}' looks like a point-in-time evaluation/test/audit report or dated snapshot.`,
      guidance:
        "1) Write process reports via wiki_task_write(docType='report') under workspace/active/ and distill evergreen conclusions during /wiki finish; " +
        "2) Or store immutable originals in raw/ and compile via /wiki ingest; " +
        "3) Only pass force: true if the user explicitly asks to save directly into permanent wiki.",
    };
  }

  return null;
}

/**
 * Non-blocking heuristic detector for transient single-ticket case dumps embedded in formal wiki body
 * (e.g. concrete customer/order IDs + same-day HH:MM timelines + CS/ZenTao reply scripts).
 */
export function detectCaseDumpBodySmell(body, type = "reference") {
  if (!body || type === "overview") return null;
  const text = String(body);
  const cues = [];
  if (/(?:客服口径|回复口径|话术口径|禅道处理动作|禅道流转|案例现场)/.test(text)) {
    cues.push("客服口径/禅道处理动作/案例现场");
  }
  const timeMatches = text.match(/\b(?:[01]?\d|2[0-3]):[0-5]\d\b/g) || [];
  if (timeMatches.length >= 2 && /(?:时间线|自动生成|点击|触发)/.test(text)) {
    cues.push("具体当天时间线");
  }
  if (/(?:租户|店铺)/.test(text) && /(?:订单\s*id|订单号|评价\s*id|rate_?id|order_?id)/i.test(text)) {
    cues.push("具体租户/订单/评价ID现场数据");
  }
  if (cues.length >= 2) {
    return (
      `Case-dump hygiene hint: body appears to contain transient ticket-case details (${cues.join("、")}). ` +
      "Strip concrete customer/tenant/order IDs, employee names, same-day timelines, and CS reply scripts from permanent wiki entries; keep only reusable mechanisms, root causes, and generic query recipes."
    );
  }
  return null;
}

export function todayDateStr(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function normalizePosix(p) {
  return String(p || "").replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
}

/**
 * Parse logical scope: "global" | "repo:<name>" | "domain:<name>"
 */
export function parseScope(scope) {
  if (typeof scope !== "string") return null;
  const trimmed = scope.trim();
  if (trimmed === "global") {
    return { kind: "global", name: "global", raw: "global" };
  }
  if (trimmed.startsWith("repo:")) {
    const name = trimmed.slice(5).trim();
    if (!name || !SCOPE_SEGMENT_RE.test(name)) return null;
    return { kind: "repo", name, raw: `repo:${name}` };
  }
  if (trimmed.startsWith("domain:")) {
    const name = trimmed.slice(7).trim();
    if (!name || !SCOPE_SEGMENT_RE.test(name)) return null;
    return { kind: "domain", name, raw: `domain:${name}` };
  }
  return null;
}

export function sanitizeFilename(title, created = todayDateStr()) {
  if (typeof title !== "string") return "";
  let clean = title
    .replace(ILLEGAL_FILENAME_RE, "")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[\s.-]+|[\s.-]+$/g, "");

  if (!clean) return "";

  if (clean.length > 80) {
    const suffix = `-${created}`;
    const keep = Math.max(1, 80 - suffix.length);
    clean = clean.slice(0, keep).replace(/[-.\s]+$/, "") + suffix;
  }
  return clean;
}

export function hasIllegalFilenameChars(filenameWithoutExt) {
  if (!filenameWithoutExt) return true;
  if (ILLEGAL_FILENAME_RE.test(filenameWithoutExt)) {
    ILLEGAL_FILENAME_RE.lastIndex = 0;
    return true;
  }
  ILLEGAL_FILENAME_RE.lastIndex = 0;
  if (/\s/.test(filenameWithoutExt)) return true;
  if (/^[.-]|[.-]$/.test(filenameWithoutExt)) return true;
  return false;
}

export function resolveScopeBaseDir(scope, libKind = "global") {
  const parsed = parseScope(scope);
  if (!parsed) throw new Error(`Invalid scope: ${scope}`);
  if (libKind === "local") return "";
  if (parsed.kind === "global") return "global";
  if (parsed.kind === "repo") return `repos/${parsed.name}`;
  return `domains/${parsed.name}`;
}

export function resolveEntryRelPath({ scope, type, title, created = todayDateStr(), libKind = "global" }) {
  if (!ENTRY_TYPES.includes(type)) {
    throw new Error(`Invalid entry type: ${type}`);
  }
  const base = resolveScopeBaseDir(scope, libKind);
  if (type === "overview") {
    const parsed = parseScope(scope);
    if (parsed.kind === "global") {
      throw new Error("overview type is only allowed for domain:* or repo:* scopes");
    }
    return base ? `${base}/_overview.md` : "_overview.md";
  }
  const stem = sanitizeFilename(title, created);
  if (!stem) throw new Error(`Cannot derive valid filename from title: ${title}`);
  return base ? `${base}/${type}/${stem}.md` : `${type}/${stem}.md`;
}

/**
 * Infer expected { scope, type } from a file's library-relative POSIX path.
 */
export function inferScopeAndTypeFromPath(relPath, { libKind = "global", localRepoName = null } = {}) {
  const p = normalizePosix(relPath);
  const parts = p.split("/");

  if (libKind === "local") {
    const scope = localRepoName ? `repo:${localRepoName}` : null;
    if (parts.length === 1 && parts[0] === "_overview.md") {
      return { scope, type: "overview" };
    }
    if (parts.length === 2 && REGULAR_TYPES.includes(parts[0]) && parts[1].endsWith(".md")) {
      return { scope, type: parts[0] };
    }
    return null;
  }

  if (parts.length === 3 && parts[0] === "global" && REGULAR_TYPES.includes(parts[1]) && parts[2].endsWith(".md")) {
    return { scope: "global", type: parts[1] };
  }
  if (parts[0] === "repos" && parts.length === 3 && parts[2] === "_overview.md") {
    return { scope: `repo:${parts[1]}`, type: "overview" };
  }
  if (parts[0] === "repos" && parts.length === 4 && REGULAR_TYPES.includes(parts[2]) && parts[3].endsWith(".md")) {
    return { scope: `repo:${parts[1]}`, type: parts[2] };
  }
  if (parts[0] === "domains" && parts.length === 3 && parts[2] === "_overview.md") {
    return { scope: `domain:${parts[1]}`, type: "overview" };
  }
  if (parts[0] === "domains" && parts.length === 4 && REGULAR_TYPES.includes(parts[2]) && parts[3].endsWith(".md")) {
    return { scope: `domain:${parts[1]}`, type: parts[2] };
  }
  return null;
}

export function normalizeStringArray(val) {
  let rawList = val;
  if (rawList && typeof rawList === "object" && !Array.isArray(rawList) && "item" in rawList) {
    rawList = rawList.item;
  }
  if (typeof rawList === "string") {
    const trimmed = rawList.trim();
    rawList = trimmed ? [trimmed] : [];
  }
  if (!Array.isArray(rawList)) return [];
  const out = [];
  const seen = new Set();
  for (const item of rawList) {
    if (item === null || item === undefined) continue;
    const s = String(item).trim();
    if (s && !seen.has(s)) {
      seen.add(s);
      out.push(s);
    }
  }
  return out;
}

export function normalizeTags(val) {
  const out = [];
  const seen = new Set();
  for (const tag of normalizeStringArray(val)) {
    const lower = tag.toLowerCase();
    if (lower && !seen.has(lower)) {
      seen.add(lower);
      out.push(lower);
    }
  }
  return out;
}

export function effectiveRepos(data = {}) {
  const list = [];
  const seen = new Set();
  const parsed = parseScope(data.scope);
  if (parsed?.kind === "repo") {
    list.push(parsed.name);
    seen.add(parsed.name);
  }
  for (const r of normalizeStringArray(data.repos)) {
    if (!seen.has(r)) {
      seen.add(r);
      list.push(r);
    }
  }
  return list;
}

/**
 * Omit redundant `repos: [self]` on single-repo entries; persist `repos` only for
 * cross-repo entries (domain:*, global, or repo:* referencing additional repos).
 */
export function serializeReposForScope(scope, reposInput) {
  const merged = effectiveRepos({ scope, repos: reposInput });
  const parsed = parseScope(scope);
  if (parsed?.kind === "repo" && merged.length === 1 && merged[0] === parsed.name) {
    return undefined;
  }
  return merged.length > 0 ? merged : undefined;
}

/**
 * Only persist `evergreen` in frontmatter when it overrides the default for `type`.
 */
export function serializeEvergreenForType(type, evergreenInput) {
  if (typeof evergreenInput !== "boolean") return undefined;
  const defaultVal = DEFAULT_EVERGREEN_TYPES.has(type);
  return evergreenInput === defaultVal ? undefined : evergreenInput;
}

export function isEvergreen(data = {}) {
  if (typeof data.evergreen === "boolean") return data.evergreen;
  return DEFAULT_EVERGREEN_TYPES.has(data.type);
}

/**
 * Validate frontmatter fields (L001, L002, L003, L004, L017, L018).
 */
export function validateFrontmatter(data = {}, context = {}) {
  const issues = [];
  const { relPath, libKind = "global", localRepoName = null } = context;

  // L001: required fields & types
  if (typeof data.title !== "string" || data.title.trim() === "") {
    issues.push({ rule: "L001", severity: "error", message: "Missing or empty required field: title" });
  }
  if (typeof data.type !== "string" || !ENTRY_TYPES.includes(data.type)) {
    issues.push({
      rule: "L001",
      severity: "error",
      message: `Invalid or missing required field: type (${String(data.type ?? "")})`,
    });
  }
  const parsedScope = parseScope(data.scope);
  if (!parsedScope) {
    issues.push({
      rule: "L001",
      severity: "error",
      message: `Invalid or missing required field: scope (${String(data.scope ?? "")})`,
    });
  } else if (data.type === "overview" && parsedScope.kind === "global") {
    issues.push({
      rule: "L001",
      severity: "error",
      message: "type=overview cannot use scope=global",
    });
  }

  if (!Array.isArray(data.tags)) {
    issues.push({ rule: "L001", severity: "error", message: "Missing or non-array required field: tags" });
  } else {
    if (data.type !== "overview" && data.tags.length === 0) {
      issues.push({ rule: "L001", severity: "error", message: "tags must contain at least 1 tag for non-overview entries" });
    }
    const upperTags = data.tags.filter((t) => typeof t === "string" && t !== t.toLowerCase());
    if (upperTags.length > 0) {
      issues.push({
        rule: "L001",
        severity: "info",
        message: `Non-lowercase tags detected (${upperTags.join(", ")}); lowercase hyphenated tags are recommended`,
      });
    }
  }

  if (data.role !== undefined && data.role !== null && !OVERVIEW_ROLES.includes(data.role)) {
    issues.push({
      rule: "L001",
      severity: "error",
      message: `Invalid role '${data.role}' (expected one of ${OVERVIEW_ROLES.join(", ")})`,
    });
  }

  // L003: status enum
  if (typeof data.status !== "string" || !ENTRY_STATUSES.includes(data.status)) {
    issues.push({
      rule: "L003",
      severity: "error",
      message: `Invalid status '${String(data.status ?? "")}' (expected draft/active/deprecated)`,
    });
  }

  // L004: date format and updated >= created
  const createdOk = typeof data.created === "string" && DATE_RE.test(data.created);
  const updatedOk = typeof data.updated === "string" && DATE_RE.test(data.updated);
  if (!createdOk) {
    issues.push({ rule: "L004", severity: "error", message: `Invalid or missing created date: ${String(data.created ?? "")}` });
  }
  if (!updatedOk) {
    issues.push({ rule: "L004", severity: "error", message: `Invalid or missing updated date: ${String(data.updated ?? "")}` });
  }
  if (createdOk && updatedOk && data.updated < data.created) {
    issues.push({
      rule: "L004",
      severity: "error",
      message: `updated (${data.updated}) is earlier than created (${data.created})`,
    });
  }

  // L002: directory matches (scope, type)
  if (relPath && parsedScope && ENTRY_TYPES.includes(data.type)) {
    const inferred = inferScopeAndTypeFromPath(relPath, { libKind, localRepoName });
    if (!inferred || inferred.type !== data.type || (inferred.scope && inferred.scope !== parsedScope.raw)) {
      issues.push({
        rule: "L002",
        severity: "error",
        fixable: true,
        message: `File location '${relPath}' does not match frontmatter scope='${parsedScope.raw}' type='${data.type}'`,
      });
    }
  }

  // L017: missing summary
  if (typeof data.summary !== "string" || data.summary.trim() === "") {
    issues.push({
      rule: "L017",
      severity: "info",
      message: "Missing recommended field: summary",
    });
  }

  // L018: deprecated without superseded_by
  if (data.status === "deprecated" && (typeof data.superseded_by !== "string" || data.superseded_by.trim() === "")) {
    issues.push({
      rule: "L018",
      severity: "warning",
      message: "Entry is deprecated without superseded_by pointer",
    });
  }

  return issues;
}

/**
 * Iterate body lines outside fenced code blocks.
 */
function scanNonFencedLines(body, visitor) {
  const lines = String(body || "").replace(/\r\n/g, "\n").split("\n");
  let fenceChar = null;
  let fenceLen = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    const fenceMatch = /^(`{3,}|~{3,})/.exec(trimmed);
    if (fenceMatch) {
      const ch = fenceMatch[1][0];
      const len = fenceMatch[1].length;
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
    if (!fenceChar) {
      visitor(line, i, lines);
    }
  }
  return lines;
}

export function extractHeadings(body) {
  const headings = [];
  scanNonFencedLines(body, (line) => {
    const m = /^#{2,3}\s+(.+?)\s*#*\s*$/.exec(line);
    if (m) headings.push(m[1].trim());
  });
  return headings;
}

export function normalizeWikilinkTarget(rawRef) {
  let target = String(rawRef || "").trim();
  // Strip alias |...
  const pipeIdx = target.indexOf("|");
  if (pipeIdx !== -1) target = target.slice(0, pipeIdx).trim();
  // Strip heading #...
  const hashIdx = target.indexOf("#");
  if (hashIdx !== -1) target = target.slice(0, hashIdx).trim();
  // Strip trailing .md
  if (target.endsWith(".md")) target = target.slice(0, -3);
  return target;
}

export function stripWikilinkAlias(rawRef) {
  let target = String(rawRef || "").trim();
  const pipeIdx = target.indexOf("|");
  if (pipeIdx !== -1) target = target.slice(0, pipeIdx).trim();
  if (target.endsWith(".md")) target = target.slice(0, -3);
  return target;
}

const WIKILINK_RE = /(!?)\[\[((?:(?!\[\[|\]\])[^\n])+)\]\]/g;

export function extractRawWikilinks(body, frontmatter = {}) {
  const links = [];
  const seen = new Set();
  const add = (raw) => {
    const t = stripWikilinkAlias(raw);
    if (t && !t.startsWith("#") && !seen.has(t)) {
      seen.add(t);
      links.push(t);
    }
  };

  for (const item of normalizeStringArray(frontmatter.links)) {
    add(item);
  }

  scanNonFencedLines(body, (line) => {
    const withoutCode = line.replace(/`[^`]*`/g, "");
    const re = new RegExp(WIKILINK_RE.source, "g");
    let m;
    while ((m = re.exec(withoutCode)) !== null) {
      if (m[1] === "!") continue; // skip asset embeds ![[assets/...]]
      add(m[2]);
    }
  });

  return links;
}

export function extractWikilinks(body, frontmatter = {}) {
  const links = [];
  const seen = new Set();
  for (const raw of extractRawWikilinks(body, frontmatter)) {
    const t = normalizeWikilinkTarget(raw);
    if (t && !seen.has(t)) {
      seen.add(t);
      links.push(t);
    }
  }
  return links;
}

export function normalizeHeadingText(text) {
  const raw = String(text || "")
    .trim()
    .replace(/^#+\s*/, "")
    .replace(/\u3000/g, " ")
    .replace(/[\uFF01-\uFF5E]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0))
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
  return raw;
}

function stripHeadingNumbering(norm) {
  return norm
    .replace(/^(?:\d+(?:\.\d+)*|[一二三四五六七八九十]+)\s*[.、:：)\]-]\s*/, "")
    .trim();
}

function splitHeadingParens(norm) {
  const m = /^(.*?)\s*\(([^()]*)\)\s*$/.exec(norm);
  if (!m) return { base: norm, inner: null };
  return { base: m[1].trim(), inner: m[2].trim() || null };
}

function headingMatchesTarget(headingText, targetNorm) {
  const norm = normalizeHeadingText(headingText);
  const tNorm = normalizeHeadingText(targetNorm);
  if (!tNorm) return false;
  if (norm === tNorm) return true;
  const { base, inner } = splitHeadingParens(norm);
  if (base === tNorm || (inner && inner === tNorm)) return true;
  const noNum = stripHeadingNumbering(norm);
  const baseNoNum = stripHeadingNumbering(base);
  return noNum === tNorm || baseNoNum === tNorm;
}

function matchTierForHeading(headingText, targetNorm) {
  const norm = normalizeHeadingText(headingText);
  const tNorm = normalizeHeadingText(targetNorm);
  if (!tNorm) return 0;
  if (norm === tNorm) return 1;
  const { base, inner } = splitHeadingParens(norm);
  if (base === tNorm || (inner && inner === tNorm)) return 2;
  const noNum = stripHeadingNumbering(norm);
  const baseNoNum = stripHeadingNumbering(base);
  const tNoNum = stripHeadingNumbering(tNorm);
  if (noNum === tNorm || baseNoNum === tNorm || (tNoNum && (noNum === tNoNum || baseNoNum === tNoNum))) {
    return 3;
  }
  // Substring match (require target length >= 2 to avoid single-char accidents)
  if (tNorm.length >= 2 && (norm.includes(tNorm) || base.includes(tNorm) || (inner && inner.includes(tNorm)))) {
    return 4;
  }
  return 0;
}

function parseSectionHeadings(lines) {
  const headings = [];
  let fenceChar = null;
  let fenceLen = 0;
  let currentH2 = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    const fenceMatch = /^(`{3,}|~{3,})/.exec(trimmed);
    if (fenceMatch) {
      const ch = fenceMatch[1][0];
      const len = fenceMatch[1].length;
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

    const hMatch = /^(#{1,3})\s+(.+?)\s*#*\s*$/.exec(line);
    if (hMatch) {
      const level = hMatch[1].length;
      const text = hMatch[2].trim();
      if (level === 2) currentH2 = text;
      else if (level === 1) currentH2 = null;
      headings.push({
        lineIdx: i,
        level,
        text,
        parentH2: level === 3 ? currentH2 : null,
      });
    }
  }

  return headings;
}

function buildSectionRange(lines, headings, idx) {
  const h = headings[idx];
  let endLine = lines.length;
  for (let next = idx + 1; next < headings.length; next++) {
    if (headings[next].level <= h.level) {
      endLine = headings[next].lineIdx;
      break;
    }
  }
  return {
    headingLine: h.lineIdx,
    startLine: h.lineIdx + 1,
    endLine,
    level: h.level,
    text: h.text,
    parentH2: h.parentH2,
    qualifiedTitle: h.parentH2 ? `${h.parentH2} > ${h.text}` : h.text,
  };
}

function formatAvailableSections(headings) {
  const h23 = headings.filter((h) => h.level === 2 || h.level === 3);
  const textCounts = new Map();
  for (const h of h23) {
    const key = normalizeHeadingText(h.text);
    textCounts.set(key, (textCounts.get(key) || 0) + 1);
  }
  return h23.map((h) =>
    h.level === 3 && h.parentH2 && (textCounts.get(normalizeHeadingText(h.text)) || 0) > 1
      ? `${h.parentH2} > ${h.text}`
      : h.level === 3 && h.parentH2
        ? `${h.parentH2} > ${h.text}`
        : h.text
  );
}

function findSectionMatches(lines, sectionHeading) {
  const headings = parseSectionHeadings(lines);
  const availableSections = formatAvailableSections(headings);
  const rawQuery = String(sectionHeading || "").trim();
  const normFull = normalizeHeadingText(rawQuery);
  if (!normFull) return { matches: [], availableSections };

  // 1. Parent-qualified path: "H2 > H3" (supports fullwidth ＞ too)
  if (normFull.includes(">")) {
    const parts = normFull.split(">").map((p) => p.trim()).filter(Boolean);
    if (parts.length >= 2) {
      const parentQuery = parts[0];
      const childQuery = parts.slice(1).join(" > ");
      let bestScore = Infinity;
      let matched = [];
      for (let idx = 0; idx < headings.length; idx++) {
        const h = headings[idx];
        if (h.level !== 3 || !h.parentH2) continue;
        const pTier = matchTierForHeading(h.parentH2, parentQuery);
        if (!pTier) continue;
        const cTier = matchTierForHeading(h.text, childQuery);
        if (!cTier) continue;
        const combined = pTier * 10 + cTier;
        if (combined < bestScore) {
          bestScore = combined;
          matched = [buildSectionRange(lines, headings, idx)];
        } else if (combined === bestScore) {
          matched.push(buildSectionRange(lines, headings, idx));
        }
      }
      return { matches: matched, availableSections };
    }
  }

  // 2. Standard single-heading match across H2 & H3 (prefer better match tier; on tie prefer H2 over H3)
  let bestTier = Infinity;
  let tierMatches = [];
  for (let idx = 0; idx < headings.length; idx++) {
    const h = headings[idx];
    if (h.level !== 2 && h.level !== 3) continue;
    const tier = matchTierForHeading(h.text, normFull);
    if (!tier) continue;
    if (tier < bestTier) {
      bestTier = tier;
      tierMatches = [buildSectionRange(lines, headings, idx)];
    } else if (tier === bestTier) {
      tierMatches.push(buildSectionRange(lines, headings, idx));
    }
  }

  if (tierMatches.length > 1) {
    const h2Only = tierMatches.filter((m) => m.level === 2);
    if (h2Only.length > 0 && h2Only.length < tierMatches.length) {
      tierMatches = h2Only;
    }
  }

  return { matches: tierMatches, availableSections };
}

export function extractSectionDetail(body, sectionHeading) {
  const lines = String(body || "").replace(/\r\n/g, "\n").split("\n");
  const { matches, availableSections } = findSectionMatches(lines, sectionHeading);
  if (matches.length === 0) {
    return {
      found: false,
      ambiguous: false,
      body: null,
      matchedHeading: null,
      duplicates: [],
      availableSections,
    };
  }
  const first = matches[0];
  return {
    found: true,
    ambiguous: matches.length > 1,
    body: lines.slice(first.startLine, first.endLine).join("\n").trim(),
    matchedHeading: first.qualifiedTitle,
    duplicates: matches.length > 1 ? matches.map((m) => m.qualifiedTitle) : [],
    availableSections,
  };
}

export function extractSection(body, sectionHeading) {
  const res = extractSectionDetail(body, sectionHeading);
  return res.found ? res.body : null;
}

export function insertBeforeAutoIndex(body, addition) {
  const cleanBody = String(body || "").replace(/\r\n/g, "\n");
  const cleanAdd = String(addition || "").replace(/\r\n/g, "\n").trim();
  if (!cleanAdd) return cleanBody;

  const lines = cleanBody.split("\n");
  let fenceChar = null;
  let fenceLen = 0;
  let autoIdxLine = -1;

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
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
    if (/^##\s+知识索引\s*$/.test(trimmed)) {
      autoIdxLine = i;
      break;
    }
    if (trimmed.includes("<!-- pi-wiki:auto-index:start -->")) {
      autoIdxLine = i;
      break;
    }
  }

  if (autoIdxLine !== -1) {
    const before = lines.slice(0, autoIdxLine).join("\n").trimEnd();
    const after = lines.slice(autoIdxLine).join("\n").trimStart();
    return before ? `${before}\n\n${cleanAdd}\n\n${after}\n` : `${cleanAdd}\n\n${after}\n`;
  }

  const base = cleanBody.trimEnd();
  return base ? `${base}\n\n${cleanAdd}\n` : `${cleanAdd}\n`;
}

export function updateSection(body, sectionHeading, content, mode = "replace", createIfMissing = false) {
  const cleanBody = String(body || "").replace(/\r\n/g, "\n");
  const cleanContent = String(content || "").replace(/\r\n/g, "\n").trim();
  const lines = cleanBody.split("\n");
  const { matches, availableSections } = findSectionMatches(lines, sectionHeading);

  if (matches.length > 1) {
    return {
      body: cleanBody,
      matched: false,
      created: false,
      ambiguous: true,
      duplicates: matches.map((m) => m.qualifiedTitle),
      availableSections,
    };
  }

  if (matches.length === 0) {
    if (!createIfMissing) {
      return {
        body: cleanBody,
        matched: false,
        created: false,
        ambiguous: false,
        duplicates: [],
        availableSections,
      };
    }
    const headingText = sectionHeading.trim().replace(/^#+\s*/, "");
    const added = `## ${headingText}\n\n${cleanContent}`;
    return {
      body: insertBeforeAutoIndex(cleanBody, added),
      matched: false,
      created: true,
      ambiguous: false,
      duplicates: [],
      availableSections,
    };
  }

  const range = matches[0];
  // Guard against callers repeating the target section heading at the top of `content`,
  // which otherwise produces duplicate `## Heading\n\n## Heading` lines.
  let effectiveContent = cleanContent;
  if (mode === "replace" || mode === "prepend") {
    const contentLines = effectiveContent.split("\n");
    const firstHeadingMatch = /^(#{1,3})\s+(.+?)\s*#*\s*$/.exec(contentLines[0] || "");
    if (
      firstHeadingMatch &&
      firstHeadingMatch[1].length === range.level &&
      headingMatchesTarget(firstHeadingMatch[2].trim(), range.text)
    ) {
      effectiveContent = contentLines.slice(1).join("\n").trim();
    }
  }

  const existing = lines.slice(range.startLine, range.endLine).join("\n").trim();
  let nextSectionBody;
  if (mode === "append") {
    nextSectionBody = existing ? `${existing}\n\n${effectiveContent}` : effectiveContent;
  } else if (mode === "prepend") {
    nextSectionBody = existing ? `${effectiveContent}\n\n${existing}` : effectiveContent;
  } else {
    nextSectionBody = effectiveContent;
  }

  const before = lines.slice(0, range.headingLine + 1);
  const after = lines.slice(range.endLine);

  const rebuilt = [
    ...before,
    "",
    ...nextSectionBody.split("\n"),
    ...(after.length > 0 ? ["", ...after] : []),
  ]
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trimEnd();

  return {
    body: `${rebuilt}\n`,
    matched: true,
    created: false,
    ambiguous: false,
    matchedHeading: range.qualifiedTitle,
    duplicates: [],
    availableSections,
  };
}

export function renderEntry(frontmatter, body, options = {}) {
  const mergedOrder = options.keyOrder?.length
    ? [...options.keyOrder, ...CANONICAL_KEY_ORDER]
    : CANONICAL_KEY_ORDER;
  return stringifyFrontmatter(frontmatter, body, {
    keyOrder: mergedOrder,
    rawBlocks: options.rawBlocks || {},
    rawFieldBlocks: options.rawFieldBlocks || {},
    originalData: options.originalData || null,
    trailingComments: options.trailingComments || [],
  });
}

export function entryFileStem(relPath) {
  return path.posix.basename(normalizePosix(relPath), ".md");
}

/**
 * Extract all `<!-- pi-wiki:keep:start --> ... <!-- pi-wiki:keep:end -->` blocks from markdown body.
 */
export function extractKeepBlocks(body) {
  const s = String(body || "").replace(/\r\n/g, "\n");
  const blocks = [];
  let cursor = 0;
  while (cursor < s.length) {
    const startIdx = s.indexOf(KEEP_START, cursor);
    if (startIdx === -1) break;
    const endIdx = s.indexOf(KEEP_END, startIdx + KEEP_START.length);
    if (endIdx === -1) break;
    blocks.push(s.slice(startIdx, endIdx + KEEP_END.length));
    cursor = endIdx + KEEP_END.length;
  }
  return blocks;
}

/**
 * Ensure user-authored `<!-- pi-wiki:keep:start/end -->` blocks from `oldBody`
 * survive a full-body rewrite if the caller accidentally omitted them.
 */
export function preserveKeepBlocks(oldBody, nextBody) {
  const oldBlocks = extractKeepBlocks(oldBody);
  if (oldBlocks.length === 0) return { body: nextBody, preserved: false };
  const normNext = String(nextBody || "").replace(/\r\n/g, "\n");
  if (normNext.includes(KEEP_START)) return { body: normNext, preserved: false };

  const joined = oldBlocks.join("\n\n");
  const idxHeading = normNext.search(/^##\s+知识索引(?:\s|$)/m);
  let merged;
  if (idxHeading !== -1) {
    const before = normNext.slice(0, idxHeading).trimEnd();
    const after = normNext.slice(idxHeading);
    merged = before ? `${before}\n\n${joined}\n\n${after}` : `${joined}\n\n${after}`;
  } else {
    const trimmed = normNext.trimEnd();
    merged = trimmed ? `${trimmed}\n\n${joined}\n` : `${joined}\n`;
  }
  return { body: merged, preserved: true };
}

const STRUCTURAL_OVERVIEW_HEADINGS = new Set([
  "职责与边界",
  "公共技术与调研指南",
  "模块总览",
  "知识索引",
  "定位",
  "一句话定位",
  "调研重点与人工备注",
  "核心能力",
  "常用入口",
  "什么时候去这个项目调研",
]);

const GENERIC_ENTITY_NAMES = new Set([
  "businesstype",
  "business_type",
  "replymodel",
  "reply_model",
  "replytype",
  "reply_type",
  "status",
  "type",
  "id",
  "data",
]);

/**
 * Deterministic quality validator for `type: overview` entries.
 * Returns structured non-blocking warnings so agents can self-heal in-turn
 * and `wiki_lint` can report quality regressions deterministically.
 */
export function validateOverviewQuality(frontmatter = {}, body = "") {
  if (!frontmatter || frontmatter.type !== "overview") return [];

  const warnings = [];
  const h1Headings = [];
  const h2Sections = []; // { text, children: string[] }
  const allHeadings = []; // { level, text }
  const samePageAnchors = []; // { anchor, line }
  const placeholderHits = [];
  const transientTestHits = [];

  let currentH2 = null;

  scanNonFencedLines(body, (line, idx) => {
    const lineNum = idx + 1;

    const hMatch = /^(#{1,3})\s+(.+?)\s*#*\s*$/.exec(line);
    if (hMatch) {
      const level = hMatch[1].length;
      const text = hMatch[2].trim();
      if (level === 1) {
        h1Headings.push({ text, line: lineNum });
      } else {
        allHeadings.push({ level, text });
        if (level === 2) {
          currentH2 = { text, children: [] };
          h2Sections.push(currentH2);
        } else if (level === 3 && currentH2) {
          currentH2.children.push(text);
        }
      }
    }

    // Mask inline code spans before inspecting links & prose noise
    const withoutCode = line.replace(/`[^`]*`/g, "");

    const anchorRe = /\[\[#([^|\[\]\n]+)(?:\|[^\[\]\n]+)?\]\]/g;
    let am;
    while ((am = anchorRe.exec(withoutCode)) !== null) {
      samePageAnchors.push({ anchor: am[1].trim(), line: lineNum });
    }

    if (/(?:待核实|待确认|需查注解确认|TBD\b|TODO:\s*verify)/i.test(withoutCode)) {
      placeholderHits.push({ line: lineNum, sample: withoutCode.trim().slice(0, 60) });
    }

    if (
      /(?:\b\d+\s+passed\b.*\b\d+\s+(?:failed|skipped|errors?)\b|\b\d+\s+collected\b.*\b\d+\s+passed\b|实测\s*\d+\s*passed)/i.test(
        withoutCode
      )
    ) {
      transientTestHits.push({ line: lineNum, sample: withoutCode.trim().slice(0, 60) });
    }
  });

  // 1. H1 in body
  for (const h1 of h1Headings) {
    warnings.push({
      code: "OV_H1_FORBIDDEN",
      severity: "warning",
      message: `Line ${h1.line}: overview body contains H1 '# ${h1.text}'; start headings at '##' instead.`,
    });
  }

  // 2. modules <-> ## headings alignment
  const modules = normalizeStringArray(frontmatter.modules);
  if (modules.length > 0) {
    const h2Texts = h2Sections.map((s) => s.text);
    for (const mod of modules) {
      const normMod = mod.toLowerCase();
      const matched = h2Texts.some((t) => headingMatchesTarget(t, normMod));
      if (!matched) {
        warnings.push({
          code: "OV_MODULE_HEADING_MISMATCH",
          severity: "warning",
          message: `Frontmatter module '${mod}' has no matching '## ${mod}' section in overview body.`,
        });
      }
    }
    // Also flag non-structural ## headings that are not listed in modules (when modules are explicitly used)
    for (const s of h2Sections) {
      const bare = s.text.replace(/[（(][^）)]*[）)]\s*$/, "").trim();
      if (STRUCTURAL_OVERVIEW_HEADINGS.has(bare)) continue;
      const listed = modules.some((m) => headingMatchesTarget(s.text, m.toLowerCase()));
      if (!listed) {
        warnings.push({
          code: "OV_UNLISTED_MODULE_HEADING",
          severity: "info",
          message: `Section '## ${s.text}' is not listed in frontmatter 'modules' (1:1 alignment recommended).`,
        });
      }
    }
  }

  // 3. Same-page [[#heading]] anchor validity
  for (const { anchor, line } of samePageAnchors) {
    const normAnchor = anchor.toLowerCase();
    const exists = allHeadings.some((h) => headingMatchesTarget(h.text, normAnchor));
    if (!exists) {
      warnings.push({
        code: "OV_BROKEN_ANCHOR",
        severity: "warning",
        message: `Line ${line}: broken same-page anchor '[[#${anchor}]]' (no matching ## or ### heading).`,
      });
    }
  }

  // 4. entities hygiene (Impl suffix, DO/DTO/Entity class names, generic names, count cap)
  const entities = normalizeStringArray(frontmatter.entities);
  const entityLimit = modules.length >= 4 ? 20 : 12;
  for (const ent of entities) {
    if (/[A-Za-z0-9]Impl$/.test(ent)) {
      warnings.push({
        code: "OV_ENTITY_IMPL_SUFFIX",
        severity: "warning",
        message: `Entity '${ent}' ends with 'Impl'; record the contract Interface name instead.`,
      });
    }
    if (/(?:[a-z0-9](?:Do|Dto|Entity|VO|PO)|[A-Za-z0-9](?:DO|DTO))$/.test(ent)) {
      warnings.push({
        code: "OV_ENTITY_DO_SUFFIX",
        severity: "warning",
        message: `Entity '${ent}' looks like a code DO/DTO/Entity class; record the physical table/collection name or contract Interface instead.`,
      });
    }
    if (GENERIC_ENTITY_NAMES.has(ent.toLowerCase())) {
      warnings.push({
        code: "OV_ENTITY_GENERIC",
        severity: "warning",
        message: `Entity '${ent}' is an overly generic field name; keep only high-signal cross-repo contracts.`,
      });
    }
  }
  if (entities.length > entityLimit) {
    warnings.push({
      code: "OV_ENTITY_LIMIT",
      severity: "info",
      message: `Frontmatter 'entities' has ${entities.length} items (recommended <= ${entityLimit} for ${modules.length >= 4 ? "multi-module" : "standard"} overview).`,
    });
  }

  // 5. Forbidden placeholder / transient test count noise
  for (const hit of placeholderHits.slice(0, 3)) {
    warnings.push({
      code: "OV_PLACEHOLDER_NOISE",
      severity: "warning",
      message: `Line ${hit.line}: placeholder/disclaimer text detected ('${hit.sample}'); omit unverified slots instead.`,
    });
  }
  for (const hit of transientTestHits.slice(0, 3)) {
    warnings.push({
      code: "OV_TRANSIENT_TEST_COUNT",
      severity: "warning",
      message: `Line ${hit.line}: transient test execution count detected ('${hit.sample}'); keep evergreen overview free of point-in-time test counts.`,
    });
  }

  // 6. Redundant single ### shell repeating parent ## heading
  for (const sec of h2Sections) {
    if (sec.children.length === 1) {
      const parentBare = sec.text.replace(/[（(][^）)]*[）)]\s*$/, "").trim().toLowerCase();
      const childBare = sec.children[0].replace(/[（(][^）)]*[）)]\s*$/, "").trim().toLowerCase();
      if (parentBare && parentBare === childBare) {
        warnings.push({
          code: "OV_DUPLICATE_SUBHEADING",
          severity: "warning",
          message: `Redundant single '### ${sec.children[0]}' duplicates parent '## ${sec.text}'; flatten into a 2-level list.`,
        });
      }
    }
  }

  // 7. Single-app overview fragmentation / sprawl check (info)
  const stack = normalizeStringArray(frontmatter.stack).map((s) => s.toLowerCase());
  const isSingleAppStack =
    stack.some((s) => /^python|fastapi|flask|django|go\b|node|express|nestjs/i.test(s)) &&
    !stack.some((s) => /maven|gradle|monorepo/i.test(s));
  const bodyLineCount = String(body || "").split(/\r?\n/).length;
  const nonStructuralH2 = h2Sections.filter((s) => {
    const bare = s.text.replace(/[（(][^）)]*[）)]\s*$/, "").trim();
    return !STRUCTURAL_OVERVIEW_HEADINGS.has(bare);
  });
  const totalModuleH3 = nonStructuralH2.reduce((sum, s) => sum + s.children.length, 0);
  const maxH3InOne = nonStructuralH2.reduce((mx, s) => Math.max(mx, s.children.length), 0);
  if (isSingleAppStack && frontmatter.role !== "dependency" && (maxH3InOne >= 6 || (totalModuleH3 >= 15 && bodyLineCount > 260))) {
    warnings.push({
      code: "OV_SUBHEADING_SPRAWL",
      severity: "info",
      message: `Single-app overview has ${totalModuleH3} '###' subheadings across ${bodyLineCount} lines (max ${maxH3InOne} under one '##'); group homogeneous workflows into compact lists/tables or offload detail mappings to reference/*.md.`,
    });
  }

  // 8. Persistence-bearing overview missing explicit data model documentation (info)
  const hasPersistenceStack = stack.some((s) =>
    /^(?:postgresql|postgres|mysql|sqlite|sqlalchemy|milvus|mongodb|mongo|mybatis|mybatis-plus|lindorm|prisma|typeorm|sqlmodel)$/i.test(s)
  );
  if (hasPersistenceStack && frontmatter.role !== "dependency") {
    const hasDataModelSlot = /(?:数据模型|存储与数据模型|数据、模型与契约|数据源与隔离规则|向量与模型契约)/.test(
      String(body || "")
    );
    if (!hasDataModelSlot) {
      warnings.push({
        code: "OV_DATA_MODEL_MISSING",
        severity: "info",
        message: "Overview declares persistence stack (DB/vector/ORM) but lacks an explicit data model section/slot ('数据模型' / '存储与数据模型').",
      });
    }
  }

  return warnings;
}
