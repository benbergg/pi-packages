import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { normalizePosix } from "./entry.mjs";

export const GROUNDING_VERSION = 1;
export const IGNORE_FILE_NAMES = [".openwikiignore", ".piwikiignore"];

const SENSITIVE_BASENAME_RE =
  /^(?:\.env(?:\..+)?|id_rsa(?:\.pub)?|id_ed25519(?:\.pub)?|.*\.pem|.*\.key|.*\.p12|.*\.pfx|.*\.jks|.*\.keystore)$/i;
const SAFE_ENV_EXAMPLE_RE = /^\.env\.(?:example|sample|template|dist)$/i;

/**
 * Check whether a repo-relative path points to a sensitive/credential file that
 * must never be read or hashed during static scan or grounding.
 */
export function isSensitiveFilePath(relPath) {
  const norm = normalizeIgnorePath(relPath);
  if (!norm) return false;
  const base = path.posix.basename(norm);
  if (SAFE_ENV_EXAMPLE_RE.test(base)) return false;
  return SENSITIVE_BASENAME_RE.test(base);
}

/**
 * Canonicalize a path into a safe repo-relative POSIX form so `./secrets/x` or
 * `a/../secrets/x` cannot bypass anchored ignore rules.
 */
export function normalizeIgnorePath(filePath) {
  const slashed = String(filePath || "").replace(/\\/g, "/");
  const normalized = path.posix.normalize(`/${slashed.replace(/^\/+/, "")}`);
  return normalized.replace(/^\/+/, "").replace(/\/+$/, "");
}

function escapeRegex(str) {
  return str.replace(/[|\\{}()[\]^$+*?.]/g, "\\$&");
}

function globToRegexSource(pattern) {
  let out = "";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    const next = pattern[i + 1];
    if (ch === "*" && next === "*") {
      if (pattern[i + 2] === "/") {
        out += "(?:.*/)?";
        i += 2;
      } else {
        out += ".*";
        i += 1;
      }
      continue;
    }
    if (ch === "*") {
      out += "[^/]*";
      continue;
    }
    if (ch === "?") {
      out += "[^/]";
      continue;
    }
    out += escapeRegex(ch);
  }
  return out;
}

function compileIgnoreRule(rawLine) {
  const trimmed = String(rawLine || "").trim();
  if (!trimmed || trimmed.startsWith("#")) return null;

  let pat = trimmed.replace(/\\/g, "/");
  const negated = pat.startsWith("!");
  if (negated) pat = pat.slice(1);

  pat = pat.replace(/^\.\/+/, "").replace(/\/+/g, "/");
  const anchored = pat.startsWith("/");
  const directoryOnly = pat.endsWith("/");
  pat = pat.replace(/^\/+/, "").replace(/\/+$/, "");
  if (!pat) return null;

  const hasSlash = pat.includes("/");
  const source = globToRegexSource(pat);
  const matcher =
    anchored || hasSlash
      ? new RegExp(`^${source}(?:/.*)?$`, "i")
      : new RegExp(`(^|/)${source}(/.*)?$`, "i");

  return {
    negated,
    directoryOnly,
    matcher,
    matches(normPath, isDirectory) {
      if (!matcher.test(normPath)) return false;
      if (!directoryOnly) return true;
      return isDirectory || normPath.includes("/");
    },
  };
}

/**
 * Compile gitignore-style patterns with last-match-wins semantics, `!` negation,
 * root `/` anchoring, trailing `/` directory scoping, and case-insensitive matching.
 */
export function parseIgnorePatterns(contents) {
  const patterns = [];
  const rules = [];
  const negatedPrefixes = [];
  let hasUnanchoredNegation = false;
  for (const line of String(contents || "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const rule = compileIgnoreRule(trimmed);
    if (rule) {
      patterns.push(trimmed);
      rules.push(rule);
      if (rule.negated) {
        const cleanNeg = trimmed.slice(1).replace(/\\/g, "/").replace(/^\/+/, "");
        if (!cleanNeg.includes("/") || cleanNeg.startsWith("*")) {
          hasUnanchoredNegation = true;
        } else {
          negatedPrefixes.push(cleanNeg.toLowerCase());
        }
      }
    }
  }
  return {
    patterns,
    isActive: rules.length > 0,
    mayHaveUnignoredDescendant(dirPath) {
      if (hasUnanchoredNegation) return true;
      if (negatedPrefixes.length === 0) return false;
      const normDir = normalizeIgnorePath(dirPath).toLowerCase();
      if (!normDir) return true;
      const prefix = `${normDir}/`;
      return negatedPrefixes.some((p) => p.startsWith(prefix) || p === normDir);
    },
    ignores(filePath, isDirectory = false) {
      if (rules.length === 0) return false;
      const norm = normalizeIgnorePath(filePath);
      if (!norm) return false;
      let ignored = false;
      for (const rule of rules) {
        if (rule.matches(norm, isDirectory)) {
          ignored = !rule.negated;
        }
      }
      return ignored;
    },
  };
}

/**
 * Load `.openwikiignore` and `.piwikiignore` from repo root (`.piwikiignore`
 * evaluated after `.openwikiignore` so project-specific pi-wiki rules win).
 */
export function createRepoIgnore(rootDir) {
  const loadedFiles = [];
  const chunks = [];
  for (const name of IGNORE_FILE_NAMES) {
    const p = path.join(rootDir, name);
    try {
      if (fs.existsSync(p) && fs.statSync(p).isFile()) {
        chunks.push(fs.readFileSync(p, "utf8"));
        loadedFiles.push(name);
      }
    } catch {
      // ignore unreadable ignore file
    }
  }
  const matcher = parseIgnorePatterns(chunks.join("\n"));
  return {
    ...matcher,
    loadedFiles,
  };
}

/**
 * Resolve real root directory safely for symlink containment checks.
 */
export function resolveRealRoot(rootDir) {
  try {
    return fs.realpathSync(rootDir);
  } catch {
    return path.resolve(rootDir);
  }
}

/**
 * Verify that `absPath` is a non-symlink regular file (or directory when
 * `allowDir=true`) physically contained within `realRootDir`.
 */
export function isContainedPath(realRootDir, absPath, { allowDir = false } = {}) {
  try {
    const lst = fs.lstatSync(absPath);
    if (lst.isSymbolicLink()) return false;
    if (!allowDir && !lst.isFile()) return false;
    if (allowDir && !lst.isDirectory() && !lst.isFile()) return false;
    const realTarget = fs.realpathSync(absPath);
    const rel = path.relative(realRootDir, realTarget);
    if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

const ARCH_IGNORED_DIRS = new Set([
  ".git",
  ".hg",
  ".svn",
  ".venv",
  "venv",
  "env",
  "__pycache__",
  ".pytest_cache",
  "node_modules",
  "target",
  "build",
  "dist",
  "out",
  ".next",
  ".nuxt",
  ".gradle",
  ".idea",
  ".vscode",
  "logs",
  "tmp",
  "temp",
  "coverage",
  ".cache",
  ".wiki",
  ".obsidian",
]);

const C_LIKE_EXTS = new Set([".java", ".kt", ".js", ".mjs", ".cjs", ".ts", ".tsx", ".go", ".rs"]);
const HASH_COMMENT_EXTS = new Set([".py", ".yml", ".yaml", ".toml", ".ini", ".sh", ".properties"]);
const XML_COMMENT_EXTS = new Set([".xml", ".html", ".htm", ".md"]);
const ARCH_CODE_EXTS = new Set([".java", ".kt", ".py", ".ts", ".tsx", ".js", ".mjs", ".cjs", ".go", ".prisma"]);

/**
 * Strip language comments while preserving string literals, then normalize whitespace
 * so comment-only or formatting-only edits do not cause false grounding drift.
 */
export function stripCommentsForGrounding(text, filePath = "") {
  const ext = path.extname(String(filePath || "")).toLowerCase();
  const src = String(text || "").replace(/\r\n/g, "\n");

  if (XML_COMMENT_EXTS.has(ext)) {
    return src
      .replace(/<!--[\s\S]*?-->/g, "")
      .replace(/[ \t]+$/gm, "")
      .replace(/\n{2,}/g, "\n")
      .trim();
  }

  if (C_LIKE_EXTS.has(ext) || ext === ".sql") {
    const isSql = ext === ".sql";
    const isJsTs = [".js", ".mjs", ".cjs", ".ts", ".tsx"].includes(ext);
    const REGEX_PREV_RE = /[=(\[{,:;!?&|+\-~*^%<>]$/;
    let out = "";
    let i = 0;
    let quote = null;
    while (i < src.length) {
      const ch = src[i];
      const next = src[i + 1];
      if (quote) {
        out += ch;
        if (ch === "\\" && quote !== "'" && i + 1 < src.length) {
          out += next;
          i += 2;
          continue;
        }
        if (ch === quote) {
          if (isSql && quote === "'" && next === "'") {
            out += next;
            i += 2;
            continue;
          }
          quote = null;
        }
        i++;
        continue;
      }
      if (ch === '"' || ch === "'" || (!isSql && ch === "`")) {
        quote = ch;
        out += ch;
        i++;
        continue;
      }
      // Block comment /* ... */
      if (ch === "/" && next === "*") {
        const end = src.indexOf("*/", i + 2);
        if (end === -1) break;
        i = end + 2;
        continue;
      }
      // Line comment // or SQL --
      if ((!isSql && ch === "/" && next === "/") || (isSql && ch === "-" && next === "-")) {
        const nl = src.indexOf("\n", i + 2);
        if (nl === -1) break;
        out += "\n";
        i = nl + 1;
        continue;
      }
      // JS/TS regex literal /.../flags so quotes or // inside regexes are not misparsed
      if (isJsTs && ch === "/" && next && next !== "/" && next !== "*" && next !== "\n") {
        const trimmedOut = out.trimEnd();
        const prevWordMatch = /(?:^|[^A-Za-z0-9_$])(return|case|throw|in|of|typeof|delete|void|yield|await)$/.exec(trimmedOut);
        if (!trimmedOut || REGEX_PREV_RE.test(trimmedOut) || prevWordMatch) {
          let j = i + 1;
          let inClass = false;
          let closed = false;
          while (j < src.length && src[j] !== "\n") {
            const rc = src[j];
            if (rc === "\\" && j + 1 < src.length && src[j + 1] !== "\n") {
              j += 2;
              continue;
            }
            if (rc === "[") inClass = true;
            else if (rc === "]") inClass = false;
            else if (rc === "/" && !inClass) {
              closed = true;
              j++;
              while (j < src.length && /[a-z]/i.test(src[j])) j++;
              break;
            }
            j++;
          }
          if (closed) {
            out += src.slice(i, j);
            i = j;
            continue;
          }
        }
      }
      out += ch;
      i++;
    }
    return out
      .replace(/[ \t]+$/gm, "")
      .replace(/^[ \t]+/gm, (m) => (m.length > 0 ? " " : ""))
      .replace(/\n{2,}/g, "\n")
      .trim();
  }

  if (HASH_COMMENT_EXTS.has(ext)) {
    let out = "";
    let i = 0;
    let quote = null; // "'", '"', "'''", '"""'
    let skipDocstring = false;
    while (i < src.length) {
      const ch = src[i];
      if (quote) {
        if (quote.length === 3) {
          if (src.slice(i, i + 3) === quote) {
            if (!skipDocstring) out += quote;
            quote = null;
            skipDocstring = false;
            i += 3;
            continue;
          }
          if (ch === "\\" && i + 1 < src.length) {
            if (!skipDocstring) out += ch + src[i + 1];
            i += 2;
            continue;
          }
          if (!skipDocstring) out += ch;
          i++;
          continue;
        }
        out += ch;
        if (ch === "\\" && i + 1 < src.length) {
          out += src[i + 1];
          i += 2;
          continue;
        }
        if (ch === quote || ch === "\n") quote = null;
        i++;
        continue;
      }
      if (ext === ".py" && (src.slice(i, i + 3) === '"""' || src.slice(i, i + 3) === "'''")) {
        quote = src.slice(i, i + 3);
        // Standalone triple-quoted string at start of line (optionally preceded by r/u/f prefix) is a docstring -> strip
        const lastNl = out.lastIndexOf("\n");
        const linePrefix = out.slice(lastNl + 1);
        if (/^[ \t]*(?:[rRuUfFbB]{1,2})?$/.test(linePrefix)) {
          skipDocstring = true;
          // Remove any bare string prefix right before the docstring (e.g. r"""...""")
          if (/[rRuUfFbB]+$/.test(linePrefix)) {
            out = out.slice(0, lastNl + 1) + linePrefix.replace(/[rRuUfFbB]+$/, "");
          }
        } else {
          skipDocstring = false;
          out += quote;
        }
        i += 3;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        out += ch;
        i++;
        continue;
      }
      if (ch === "#") {
        const nl = src.indexOf("\n", i + 1);
        if (nl === -1) break;
        out += "\n";
        i = nl + 1;
        continue;
      }
      out += ch;
      i++;
    }
    return out
      .replace(/[ \t]+$/gm, "")
      .replace(/\n{2,}/g, "\n")
      .trim();
  }

  return src.replace(/[ \t]+$/gm, "").replace(/\n{2,}/g, "\n").trim();
}

function streamSha256Sync(absPath, maxBytes = 64 * 1024 * 1024) {
  const fd = fs.openSync(absPath, "r");
  try {
    const hash = crypto.createHash("sha256");
    const chunk = Buffer.allocUnsafe(64 * 1024);
    let total = 0;
    while (true) {
      const n = fs.readSync(fd, chunk, 0, chunk.length, null);
      if (n <= 0) break;
      total += n;
      if (total > maxBytes) return null;
      hash.update(n === chunk.length ? chunk : chunk.subarray(0, n));
    }
    return `sha256:${hash.digest("hex")}`;
  } finally {
    fs.closeSync(fd);
  }
}

export function hashFileSha256(absPath, maxBytes = 64 * 1024 * 1024) {
  try {
    const st = fs.statSync(absPath);
    if (!st.isFile() || st.size > maxBytes) return null;
    if (st.size <= 2 * 1024 * 1024) {
      const buf = fs.readFileSync(absPath);
      return `sha256:${crypto.createHash("sha256").update(buf).digest("hex")}`;
    }
    return streamSha256Sync(absPath, maxBytes);
  } catch {
    return null;
  }
}

export function computeFileGroundingFingerprint(absPath, relPath = "", { normMaxBytes = 2 * 1024 * 1024, maxBytes = 64 * 1024 * 1024 } = {}) {
  try {
    const st = fs.statSync(absPath);
    if (!st.isFile()) return null;
    if (st.size > maxBytes) {
      return {
        sha256: null,
        normalizedSha256: null,
        sizeBytes: st.size,
        largeFile: true,
        skippedReason: `exceeds ${Math.round(maxBytes / (1024 * 1024))}MB limit`,
      };
    }
    if (st.size > normMaxBytes) {
      const sha256 = streamSha256Sync(absPath, maxBytes);
      return sha256
        ? { sha256, normalizedSha256: null, sizeBytes: st.size, mtimeMs: Math.trunc(st.mtimeMs), largeFile: true }
        : null;
    }
    const buf = fs.readFileSync(absPath);
    const sha256 = `sha256:${crypto.createHash("sha256").update(buf).digest("hex")}`;
    // Skip comment normalization on binary buffers (NUL byte)
    const isBinary = buf.includes(0);
    let normalizedSha256 = null;
    if (!isBinary) {
      const normalized = stripCommentsForGrounding(buf.toString("utf8"), relPath || absPath);
      normalizedSha256 = `normsha256:${crypto.createHash("sha256").update(normalized, "utf8").digest("hex")}`;
    }
    return { sha256, normalizedSha256, sizeBytes: st.size, mtimeMs: Math.trunc(st.mtimeMs), largeFile: false };
  } catch {
    return null;
  }
}

function isArchitectureSignalFile(relPath, content) {
  const ext = path.extname(relPath).toLowerCase();
  if (ext === ".prisma") return true;
  if (/(?:^|\/)(?:test|tests|__tests__|fixtures|__fixtures__|eval|evals)\//i.test(relPath)) return false;

  if (ext === ".java" || ext === ".kt") {
    if (/@(?:RestController|Controller|DubboService|FeignClient|RocketMQMessageListener|ONS|OnsConsumer|RocketMQConsumer|XxlJob|Scheduled|TableName|Table|Document)\b/.test(content)) {
      return true;
    }
    return /(?:Controller|Consumer|Listener)\.(?:java|kt)$/i.test(relPath);
  }
  if (ext === ".py") {
    return /\b(?:FastAPI|APIRouter|FieldSchema|StateGraph|RocketMQClient|PushConsumer|BackgroundScheduler|AsyncIOScheduler)\s*\(|__tablename__\s*=|@(?:app|celery)\.task\b|@shared_task\b/.test(
      content
    );
  }
  if (ext === ".ts" || ext === ".tsx" || ext === ".js" || ext === ".mjs" || ext === ".cjs") {
    return /\b(?:express|fastify|NestFactory\.create|registerTool)\s*\(|@Controller\s*\(|\bnew\s+(?:Queue|Worker)\s*\(/.test(
      content
    );
  }
  if (ext === ".go") {
    return /\bfunc\s+main\s*\(\s*\)|\bRegister[A-Za-z0-9_]+Server\s*\(|\bTableName\s*\(\s*\)\s*string\b|\.(?:GET|POST|PUT|DELETE|PATCH|Group)\s*\(/.test(
      content
    );
  }
  return false;
}

/**
 * Lightweight scan of architecture-significant files (Controllers, MQ Consumers,
 * ORM models, Schedulers, Routers) so newly added architecture files trigger drift alerts.
 */
export function collectRepoArchitectureFiles(localRoot, { maxFiles = 3000 } = {}) {
  if (!localRoot || !fs.existsSync(localRoot)) return [];
  const realRoot = resolveRealRoot(localRoot);
  const ignore = createRepoIgnore(localRoot);
  const found = [];
  let visited = 0;

  const walk = (absDir, relPrefix) => {
    if (visited >= maxFiles) return;
    let dirents;
    try {
      dirents = fs.readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const d of dirents) {
      if (visited >= maxFiles) break;
      if (d.name.startsWith(".") && d.name !== ".prisma") continue;
      if (d.isDirectory() && (ARCH_IGNORED_DIRS.has(d.name) || d.name.endsWith(".egg-info"))) continue;
      const rel = normalizePosix(relPrefix ? `${relPrefix}/${d.name}` : d.name);
      const abs = path.join(absDir, d.name);
      if (d.isSymbolicLink()) continue;
      if (d.isDirectory()) {
        if (ignore.ignores(rel, true) && !ignore.mayHaveUnignoredDescendant(rel)) continue;
        walk(abs, rel);
      } else if (d.isFile()) {
        const ext = path.extname(d.name).toLowerCase();
        if (!ARCH_CODE_EXTS.has(ext)) continue;
        visited++;
        if (isSensitiveFilePath(rel) || ignore.ignores(rel, false)) continue;
        if (!isContainedPath(realRoot, abs)) continue;
        try {
          const st = fs.statSync(abs);
          if (st.size > 256 * 1024) continue;
          const raw = fs.readFileSync(abs, "utf8");
          if (isArchitectureSignalFile(rel, raw)) {
            found.push(rel);
          }
        } catch {
          // skip unreadable
        }
      }
    }
  };

  walk(localRoot, "");
  return found.sort();
}

function sanitizeRepoSlug(repoName) {
  return String(repoName || "")
    .trim()
    .replace(/[^A-Za-z0-9._\u4e00-\u9fff-]+/g, "_");
}

export function groundingFilePath(cacheDir, repoName) {
  return path.join(cacheDir, "grounding", `${sanitizeRepoSlug(repoName)}.json`);
}

export function readRepoGrounding(cacheDir, repoName) {
  if (!cacheDir || !repoName) return null;
  const file = groundingFilePath(cacheDir, repoName);
  if (!fs.existsSync(file)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!parsed || parsed.version !== GROUNDING_VERSION || typeof parsed.files !== "object") {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function writeRepoGrounding(cacheDir, repoName, payload) {
  if (!cacheDir || !repoName) return null;
  const file = groundingFilePath(cacheDir, repoName);
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });

  const sortedFiles = {};
  for (const k of Object.keys(payload.files || {}).sort()) {
    sortedFiles[k] = payload.files[k];
  }

  const record = {
    version: GROUNDING_VERSION,
    repo: repoName,
    localPath: payload.localPath || null,
    sourceCommit: payload.sourceCommit || null,
    updatedAt: payload.updatedAt || new Date().toISOString(),
    files: sortedFiles,
    ...(Array.isArray(payload.architectureFiles) ? { architectureFiles: [...new Set(payload.architectureFiles)].sort() } : {}),
  };

  const tmp = path.join(dir, `.grounding.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`);
  fs.writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, "utf8");
  fs.renameSync(tmp, file);
  return { path: file, record };
}

function normalizeGroundedInputs(groundedFiles, existingPaths = [], fallbackSection = null) {
  // Returns Map<relPath, Set<string>>
  const map = new Map();
  const add = (rawPath, sections = []) => {
    const clean = normalizePosix(String(rawPath || "").replace(/^repo:\/\//i, "").split("#")[0]);
    if (!clean || clean.includes("*") || clean.includes("?")) return;
    // Strip `<repo>:` prefix if present
    const colonIdx = clean.indexOf(":");
    const rel = colonIdx > 0 && !/^[A-Za-z]:\//.test(clean) ? clean.slice(colonIdx + 1) : clean;
    const norm = normalizeIgnorePath(rel);
    if (!norm || isSensitiveFilePath(norm)) return;
    if (!map.has(norm)) map.set(norm, new Set());
    const set = map.get(norm);
    for (const s of sections) {
      const trimmed = String(s || "").trim();
      if (trimmed) set.add(trimmed);
    }
  };

  if (Array.isArray(groundedFiles)) {
    for (const item of groundedFiles) {
      if (typeof item === "string") {
        add(item, fallbackSection ? [fallbackSection] : []);
      } else if (item && typeof item === "object" && typeof item.path === "string") {
        const secs = Array.isArray(item.sections)
          ? item.sections
          : item.section
            ? [item.section]
            : fallbackSection
              ? [fallbackSection]
              : [];
        add(item.path, secs);
      }
    }
  } else if (groundedFiles && typeof groundedFiles === "object") {
    for (const [k, v] of Object.entries(groundedFiles)) {
      const secs = Array.isArray(v) ? v : typeof v === "string" ? [v] : [];
      add(k, secs);
    }
  }

  for (const p of existingPaths || []) {
    add(p, []);
  }

  return map;
}

/**
 * Record SHA-256 hashes of grounded hub/evidence files for a repository overview.
 */
export function recordOverviewGrounding({
  cacheDir,
  repoName,
  localPath,
  sourceCommit = null,
  groundedFiles = null,
  existingPaths = [],
  section = null,
  merge = false,
} = {}) {
  if (!cacheDir || !repoName || !localPath || !fs.existsSync(localPath)) {
    return null;
  }

  const realRoot = resolveRealRoot(localPath);
  const ignore = createRepoIgnore(localPath);
  const prev = merge ? readRepoGrounding(cacheDir, repoName) : null;
  const nextFiles = prev ? { ...prev.files } : {};

  const requested = normalizeGroundedInputs(groundedFiles, existingPaths, section);
  const warnings = [];
  for (const [relPath, sectionSet] of requested.entries()) {
    if (ignore.ignores(relPath, false)) continue;
    const abs = path.join(localPath, relPath);
    if (!isContainedPath(realRoot, abs)) continue;
    const fp = computeFileGroundingFingerprint(abs, relPath);
    if (!fp) continue;
    if (!fp.sha256) {
      warnings.push(`Grounding skipped large file '${relPath}' (${fp.skippedReason || "too large"}).`);
      continue;
    }
    const prevSections = prev?.files?.[relPath]?.sections || [];
    const mergedSections = [...new Set([...(merge ? prevSections : []), ...sectionSet])].sort();
    nextFiles[relPath] = {
      sha256: fp.sha256,
      ...(fp.normalizedSha256 ? { normalizedSha256: fp.normalizedSha256 } : {}),
      ...(fp.sizeBytes != null ? { size: fp.sizeBytes } : {}),
      ...(fp.mtimeMs != null ? { mtimeMs: fp.mtimeMs } : {}),
      ...(fp.largeFile ? { largeFile: true, sizeBytes: fp.sizeBytes } : {}),
      ...(mergedSections.length > 0 ? { sections: mergedSections } : {}),
    };
  }

  // If merging and no new groundedFiles were passed, refresh hashes of existing tracked files only when sourceCommit advanced
  if (merge && !groundedFiles && prev && Object.keys(nextFiles).length > 0 && sourceCommit && sourceCommit !== prev.sourceCommit) {
    for (const [relPath, info] of Object.entries(nextFiles)) {
      const abs = path.join(localPath, relPath);
      if (isContainedPath(realRoot, abs)) {
        const fp = computeFileGroundingFingerprint(abs, relPath);
        if (fp?.sha256) {
          nextFiles[relPath] = {
            ...info,
            sha256: fp.sha256,
            ...(fp.normalizedSha256 ? { normalizedSha256: fp.normalizedSha256 } : {}),
            ...(fp.sizeBytes != null ? { size: fp.sizeBytes } : {}),
            ...(fp.mtimeMs != null ? { mtimeMs: fp.mtimeMs } : {}),
            ...(fp.largeFile ? { largeFile: true, sizeBytes: fp.sizeBytes } : {}),
          };
        }
      }
    }
  }

  if (Object.keys(nextFiles).length === 0 && !sourceCommit) {
    return null;
  }

  const architectureFiles =
    !merge || !Array.isArray(prev?.architectureFiles) || (sourceCommit && sourceCommit !== prev?.sourceCommit)
      ? collectRepoArchitectureFiles(localPath)
      : prev.architectureFiles;

  const written = writeRepoGrounding(cacheDir, repoName, {
    repo: repoName,
    localPath,
    sourceCommit: sourceCommit || prev?.sourceCommit || null,
    files: nextFiles,
    architectureFiles,
  });
  return written ? { ...written, warnings } : null;
}

function runGitQuick(cwd, args) {
  try {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 2000,
    });
  } catch {
    return null;
  }
}

/**
 * Fast git-delta path for detecting newly added architecture files since `grounding.sourceCommit`.
 * Returns `null` when git or `sourceCommit` is unavailable so callers can fall back to full walk.
 */
function collectAddedArchitectureFilesViaGit(localRoot, sourceCommit, baselineSet, trackedSet, realRoot, ignore) {
  if (!sourceCommit) return null;
  const gitTop = runGitQuick(localRoot, ["rev-parse", "--show-toplevel"]);
  if (!gitTop || !gitTop.trim()) return null;
  const gitRoot = path.resolve(gitTop.trim());
  const verified = runGitQuick(gitRoot, ["rev-parse", "--verify", `${sourceCommit}^{commit}`]);
  if (!verified || !verified.trim()) return null;

  const relSub = path.relative(gitRoot, path.resolve(localRoot)).replace(/\\/g, "/");
  const subPrefix = relSub && !relSub.startsWith("..") ? `${relSub}/` : "";
  const toLocalRel = (gitRel) => {
    const norm = normalizePosix(gitRel);
    if (!norm) return null;
    if (subPrefix) {
      if (!norm.startsWith(subPrefix)) return null;
      return norm.slice(subPrefix.length);
    }
    return norm;
  };

  const candidates = new Set();
  const diffOut = runGitQuick(gitRoot, ["diff", "--name-only", "--diff-filter=AR", `${verified.trim()}..HEAD`]);
  if (diffOut === null) return null;
  for (const line of diffOut.split(/\r?\n/)) {
    const rel = toLocalRel(line.trim());
    if (rel) candidates.add(rel);
  }

  const statusOut = runGitQuick(gitRoot, ["status", "--porcelain", "--untracked-files=all"]);
  if (statusOut === null) return null;
  for (const rawLine of statusOut.split(/\r?\n/)) {
    if (!rawLine || rawLine.length < 4) continue;
    let body = rawLine.slice(3).trim();
    if (body.includes(" -> ")) body = body.split(" -> ").pop().trim();
    if (body.startsWith('"') && body.endsWith('"')) body = body.slice(1, -1);
    const rel = toLocalRel(body);
    if (rel) candidates.add(rel);
  }

  const added = [];
  for (const relPath of [...candidates].sort()) {
    if (baselineSet.has(relPath) || trackedSet.has(relPath)) continue;
    if (ignore.ignores(relPath, false) || isSensitiveFilePath(relPath)) continue;
    const parts = relPath.split("/");
    if (parts.some((seg) => seg.startsWith(".") || ARCH_IGNORED_DIRS.has(seg.toLowerCase()))) continue;
    const ext = path.extname(relPath).toLowerCase();
    if (!ARCH_CODE_EXTS.has(ext)) continue;
    const abs = path.join(localRoot, relPath);
    if (!isContainedPath(realRoot, abs)) continue;
    let st;
    try {
      st = fs.statSync(abs);
    } catch {
      continue;
    }
    if (!st.isFile() || st.size > 256 * 1024) continue;
    let content = "";
    try {
      content = fs.readFileSync(abs, "utf8");
    } catch {
      continue;
    }
    if (isArchitectureSignalFile(relPath, content)) {
      added.push(relPath);
    }
  }
  return added;
}

/**
 * Compare recorded hub-file SHA-256 hashes against current repository files on disk.
 */
export function checkRepoGroundingDrift(localRoot, grounding, { includeArchitectureScan = true } = {}) {
  if (!localRoot || !grounding || !grounding.files || !fs.existsSync(localRoot)) {
    return { totalChecked: 0, drifted: [], affectedSections: [] };
  }

  const realRoot = resolveRealRoot(localRoot);
  const ignore = createRepoIgnore(localRoot);
  const drifted = [];
  const addedArchitectureFiles = [];
  const affectedSections = new Set();
  let totalChecked = 0;

  for (const [relPath, meta] of Object.entries(grounding.files)) {
    if (!meta || !meta.sha256) continue;
    totalChecked++;
    const sections = Array.isArray(meta.sections) ? meta.sections : [];
    const abs = path.join(localRoot, relPath);

    if (ignore.ignores(relPath, false) || isSensitiveFilePath(relPath) || !isContainedPath(realRoot, abs)) {
      drifted.push({ file: relPath, status: "missing", sections });
      for (const s of sections) affectedSections.add(s);
      continue;
    }

    // Fast path: skip disk read & SHA-256 when (size, mtimeMs) is unchanged
    if (meta.size != null && meta.mtimeMs != null) {
      try {
        const st = fs.statSync(abs);
        if (st.isFile() && st.size === meta.size && Math.trunc(st.mtimeMs) === meta.mtimeMs) {
          continue;
        }
      } catch {
        // fall through to full check
      }
    }

    const currentFp = computeFileGroundingFingerprint(abs, relPath);
    if (!currentFp || !currentFp.sha256) {
      drifted.push({ file: relPath, status: "missing", sections });
      for (const s of sections) affectedSections.add(s);
    } else if (meta.normalizedSha256 && currentFp.normalizedSha256) {
      if (currentFp.normalizedSha256 !== meta.normalizedSha256) {
        drifted.push({ file: relPath, status: "modified", sections });
        for (const s of sections) affectedSections.add(s);
      }
    } else if (currentFp.sha256 !== meta.sha256) {
      drifted.push({ file: relPath, status: "modified", sections });
      for (const s of sections) affectedSections.add(s);
    }
  }

  // Detect newly added architecture-significant files not present in grounding snapshot.
  // Prefer fast git-delta inspection when sourceCommit is valid; fall back to full walk otherwise.
  let architectureScanMode = "skipped";
  if (includeArchitectureScan && Array.isArray(grounding.architectureFiles)) {
    const baselineSet = new Set(grounding.architectureFiles);
    const trackedSet = new Set(Object.keys(grounding.files || {}));
    const gitAdded = collectAddedArchitectureFilesViaGit(
      localRoot,
      grounding.sourceCommit,
      baselineSet,
      trackedSet,
      realRoot,
      ignore
    );
    if (gitAdded !== null) {
      architectureScanMode = "git-delta";
      for (const relPath of gitAdded) {
        addedArchitectureFiles.push(relPath);
        if (addedArchitectureFiles.length <= 10) {
          drifted.push({ file: relPath, status: "added_architecture", sections: [] });
        }
      }
    } else {
      architectureScanMode = "full-walk";
      const currentArch = collectRepoArchitectureFiles(localRoot);
      for (const relPath of currentArch) {
        if (!baselineSet.has(relPath) && !trackedSet.has(relPath)) {
          addedArchitectureFiles.push(relPath);
          if (addedArchitectureFiles.length <= 10) {
            drifted.push({ file: relPath, status: "added_architecture", sections: [] });
          }
        }
      }
    }
  }

  return {
    totalChecked,
    drifted,
    addedArchitectureFiles,
    architectureScanMode,
    affectedSections: [...affectedSections].sort(),
  };
}
