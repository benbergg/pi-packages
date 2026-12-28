/**
 * Zero-dependency YAML frontmatter subset parser & lossless serializer.
 * Compatible with Obsidian Properties output and 1-level flat maps (e.g. task docs).
 */

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const NUMBER_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/;
const TOP_KEY_RE = /^([A-Za-z0-9_.-]+)\s*:(.*)$/;
const SUB_KEY_RE = /^([A-Za-z0-9_.-]+)\s*:(.*)$/;

function stripInlineComment(raw) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === "'" && !inDouble) {
      if (inSingle && raw[i + 1] === "'") {
        i++;
        continue;
      }
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle) {
      if (inDouble && raw[i - 1] === "\\") {
        continue;
      }
      inDouble = !inDouble;
    } else if (ch === "#" && !inSingle && !inDouble) {
      if (i === 0 || /\s/.test(raw[i - 1])) {
        return raw.slice(0, i).trimEnd();
      }
    }
  }
  return raw.trimEnd();
}

function unescapeDoubleQuoted(inner) {
  let out = "";
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch === "\\" && i + 1 < inner.length) {
      const next = inner[i + 1];
      if (next === "n") out += "\n";
      else if (next === "r") out += "\r";
      else if (next === "t") out += "\t";
      else if (next === '"') out += '"';
      else if (next === "\\") out += "\\";
      else out += next;
      i++;
    } else {
      out += ch;
    }
  }
  return out;
}

function parseScalar(rawInput) {
  const s = rawInput.trim();
  if (s === "" || s === "null" || s === "~") return null;
  if (s === "true") return true;
  if (s === "false") return false;
  if (s.startsWith('"')) {
    if (s.length >= 2 && s.endsWith('"')) {
      return unescapeDoubleQuoted(s.slice(1, -1));
    }
    throw new Error(`Unterminated double-quoted string: ${s}`);
  }
  if (s.startsWith("'")) {
    if (s.length >= 2 && s.endsWith("'")) {
      return s.slice(1, -1).replace(/''/g, "'");
    }
    throw new Error(`Unterminated single-quoted string: ${s}`);
  }
  if (DATE_RE.test(s)) return s;
  if (NUMBER_RE.test(s)) return Number(s);
  return s;
}

function parseInlineArray(rawInput) {
  const trimmed = rawInput.trim();
  if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) {
    throw new Error(`Invalid inline array: ${trimmed}`);
  }
  const inner = trimmed.slice(1, -1).trim();
  if (inner === "") return [];
  const items = [];
  let buf = "";
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch === "'" && !inDouble) {
      if (inSingle && inner[i + 1] === "'") {
        buf += "''";
        i++;
        continue;
      }
      inSingle = !inSingle;
      buf += ch;
    } else if (ch === '"' && !inSingle) {
      if (inDouble && inner[i - 1] === "\\") {
        buf += ch;
        continue;
      }
      inDouble = !inDouble;
      buf += ch;
    } else if (ch === "," && !inSingle && !inDouble) {
      items.push(parseScalar(buf));
      buf = "";
    } else {
      buf += ch;
    }
  }
  if (inSingle || inDouble) {
    throw new Error(`Unterminated quote in inline array: ${trimmed}`);
  }
  if (buf.trim() !== "") {
    items.push(parseScalar(buf));
  }
  return items;
}

function getIndent(line) {
  let count = 0;
  while (count < line.length && line[count] === " ") count++;
  return count;
}

function parseBlockScalar(lines, startIdx, indicator) {
  const folded = indicator.startsWith(">");
  const chomp = indicator.endsWith("-") ? "strip" : indicator.endsWith("+") ? "keep" : "clip";
  const collected = [];
  let blockIndent = null;
  let idx = startIdx;

  while (idx < lines.length) {
    const line = lines[idx];
    if (line.trim() === "") {
      collected.push("");
      idx++;
      continue;
    }
    const indent = getIndent(line);
    if (indent === 0) break;
    if (blockIndent === null) blockIndent = indent;
    if (indent < blockIndent) break;
    collected.push(line.slice(blockIndent));
    idx++;
  }

  let trailingNewlines = 0;
  while (collected.length > 0 && collected[collected.length - 1] === "") {
    collected.pop();
    trailingNewlines++;
  }

  let value;
  if (folded) {
    const paragraphs = [];
    let current = [];
    for (const l of collected) {
      if (l === "") {
        if (current.length > 0) {
          paragraphs.push(current.join(" "));
          current = [];
        }
        paragraphs.push("");
      } else {
        current.push(l);
      }
    }
    if (current.length > 0) paragraphs.push(current.join(" "));
    value = paragraphs.join("\n").replace(/\n{3,}/g, "\n\n");
  } else {
    value = collected.join("\n");
  }

  if (chomp === "keep" && trailingNewlines > 0) {
    value += "\n".repeat(trailingNewlines);
  }
  return { value, nextIdx: idx };
}

function deepCloneSimple(val) {
  if (val === null || val === undefined || typeof val !== "object") return val;
  if (Array.isArray(val)) return val.map(deepCloneSimple);
  const out = {};
  for (const [k, v] of Object.entries(val)) out[k] = deepCloneSimple(v);
  return out;
}

function deepEqualSimple(a, b) {
  if (a === b) return true;
  if (a === null || b === null || a === undefined || b === undefined) return false;
  if (typeof a !== typeof b) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!deepEqualSimple(a[i], b[i])) return false;
    }
    return true;
  }
  if (typeof a === "object") {
    const ka = Object.keys(a).filter((k) => a[k] !== undefined);
    const kb = Object.keys(b).filter((k) => b[k] !== undefined);
    if (ka.length !== kb.length) return false;
    for (const k of ka) {
      if (!deepEqualSimple(a[k], b[k])) return false;
    }
    return true;
  }
  return false;
}

/**
 * Parse YAML frontmatter from Markdown text.
 * Preserves per-field raw lines, comments, block-scalar chomp indicators, and list styles for lossless round-trip.
 */
export function parseFrontmatter(text) {
  const normalized = text.replace(/\r\n/g, "\n");
  const result = {
    data: {},
    originalData: {},
    body: normalized,
    raw: "",
    hasFrontmatter: false,
    rawBlocks: {},
    rawFieldBlocks: {},
    trailingComments: [],
    keyOrder: [],
    parseWarnings: [],
  };

  if (!normalized.startsWith("---\n") && normalized !== "---") {
    return result;
  }

  const lines = normalized.split("\n");
  let endIdx = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim() === "---") {
      endIdx = i;
      break;
    }
  }

  if (endIdx === -1) {
    result.hasFrontmatter = true;
    result.parseError = "Frontmatter closing delimiter '---' not found";
    return result;
  }

  result.hasFrontmatter = true;
  const fmLines = lines.slice(1, endIdx);
  result.raw = fmLines.join("\n");
  const bodyLines = lines.slice(endIdx + 1);
  // Strip single leading blank line after closing ---
  if (bodyLines.length > 0 && bodyLines[0] === "") {
    bodyLines.shift();
  }
  result.body = bodyLines.join("\n");

  let i = 0;
  let pendingComments = [];
  const recordFieldMeta = (key, startIdx, endExclusiveIdx, style = {}) => {
    const rawLines = fmLines.slice(startIdx, endExclusiveIdx).join("\n");
    result.rawFieldBlocks[key] = {
      leadingComments: pendingComments.length > 0 ? [...pendingComments] : [],
      rawLines,
      style,
    };
    if (key in result.data) {
      result.originalData[key] = deepCloneSimple(result.data[key]);
    }
    pendingComments = [];
  };

  try {
    while (i < fmLines.length) {
      const line = fmLines[i];
      if (line.trim() === "" || line.trim().startsWith("#")) {
        pendingComments.push(line);
        i++;
        continue;
      }
      if (getIndent(line) > 0) {
        throw new Error(`Unexpected indentation at frontmatter line ${i + 1}: ${line}`);
      }
      const match = TOP_KEY_RE.exec(line);
      if (!match) {
        throw new Error(`Invalid frontmatter line ${i + 1}: ${line}`);
      }
      const key = match[1];
      const rawRest = stripInlineComment(match[2]).trim();
      const keyStart = i;
      result.keyOrder.push(key);

      if (rawRest === "|" || rawRest === "|-" || rawRest === "|+" || rawRest === ">" || rawRest === ">-" || rawRest === ">+") {
        const parsed = parseBlockScalar(fmLines, i + 1, rawRest);
        result.data[key] = parsed.value;
        recordFieldMeta(key, keyStart, parsed.nextIdx, { blockScalarIndicator: rawRest });
        i = parsed.nextIdx;
        continue;
      }

      if (rawRest.startsWith("[")) {
        result.data[key] = parseInlineArray(rawRest);
        recordFieldMeta(key, keyStart, i + 1, { isBlockList: false });
        i++;
        continue;
      }

      if (rawRest.startsWith("{")) {
        // Inline object: preserve as raw block
        result.rawBlocks[key] = line;
        recordFieldMeta(key, keyStart, i + 1, {});
        result.parseWarnings.push(`Preserved inline object for key '${key}' as raw block`);
        i++;
        continue;
      }

      if (rawRest !== "") {
        result.data[key] = parseScalar(rawRest);
        recordFieldMeta(key, keyStart, i + 1, {});
        i++;
        continue;
      }

      // Empty value on key line: inspect indented children
      const blockStart = i;
      i++;
      const childLines = [];
      while (i < fmLines.length) {
        const nextLine = fmLines[i];
        if (nextLine.trim() === "") {
          childLines.push(nextLine);
          i++;
          continue;
        }
        if (getIndent(nextLine) === 0) break;
        childLines.push(nextLine);
        i++;
      }

      // Separate any trailing blank lines that actually belong before the next key
      let effectiveEnd = i;
      const trailingBlanks = [];
      while (effectiveEnd > blockStart + 1 && fmLines[effectiveEnd - 1].trim() === "") {
        trailingBlanks.unshift(fmLines[effectiveEnd - 1]);
        effectiveEnd--;
      }

      const nonEmptyChildren = childLines.filter((l) => l.trim() !== "" && !l.trim().startsWith("#"));
      if (nonEmptyChildren.length === 0) {
        result.data[key] = null;
        recordFieldMeta(key, blockStart, effectiveEnd, {});
        pendingComments.push(...trailingBlanks);
        continue;
      }

      const firstIndent = getIndent(nonEmptyChildren[0]);
      const allListItems = nonEmptyChildren.every(
        (l) => getIndent(l) === firstIndent && /^-\s*(.*)$/.test(l.trim())
      );

      if (allListItems) {
        const arr = [];
        let complex = false;
        for (const l of nonEmptyChildren) {
          const itemStr = stripInlineComment(l.trim().slice(1)).trim();
          if (itemStr === "" || itemStr.startsWith("{") || itemStr.startsWith("[") || /^[A-Za-z0-9_.-]+\s*:\s/.test(itemStr)) {
            complex = true;
            break;
          }
          arr.push(parseScalar(itemStr));
        }
        if (complex) {
          result.rawBlocks[key] = [fmLines[blockStart], ...childLines].join("\n").trimEnd();
          recordFieldMeta(key, blockStart, effectiveEnd, {});
          result.parseWarnings.push(`Preserved complex list for key '${key}' as raw block`);
        } else {
          result.data[key] = arr;
          recordFieldMeta(key, blockStart, effectiveEnd, { isBlockList: true });
        }
        pendingComments.push(...trailingBlanks);
        continue;
      }

      // Check 1-level flat key: value map
      const allFlatMap = nonEmptyChildren.every(
        (l) => getIndent(l) === firstIndent && SUB_KEY_RE.test(l.trim())
      );
      if (allFlatMap) {
        const obj = {};
        let complex = false;
        for (const l of nonEmptyChildren) {
          const m = SUB_KEY_RE.exec(l.trim());
          const subKey = m[1];
          const subValRaw = stripInlineComment(m[2]).trim();
          if (subValRaw.startsWith("{") || subValRaw === "|" || subValRaw === ">") {
            complex = true;
            break;
          }
          obj[subKey] = subValRaw.startsWith("[")
            ? parseInlineArray(subValRaw)
            : parseScalar(subValRaw);
        }
        if (complex) {
          result.rawBlocks[key] = [fmLines[blockStart], ...childLines].join("\n").trimEnd();
          recordFieldMeta(key, blockStart, effectiveEnd, {});
          result.parseWarnings.push(`Preserved complex map for key '${key}' as raw block`);
        } else {
          result.data[key] = obj;
          recordFieldMeta(key, blockStart, effectiveEnd, {});
        }
        pendingComments.push(...trailingBlanks);
        continue;
      }

      // Deeply nested or unsupported YAML block: preserve verbatim
      result.rawBlocks[key] = [fmLines[blockStart], ...childLines].join("\n").trimEnd();
      recordFieldMeta(key, blockStart, effectiveEnd, {});
      result.parseWarnings.push(`Preserved unsupported nested YAML for key '${key}' as raw block`);
      pendingComments.push(...trailingBlanks);
    }
    if (pendingComments.length > 0) {
      result.trailingComments = pendingComments;
    }
  } catch (err) {
    result.parseError = err instanceof Error ? err.message : String(err);
  }

  return result;
}

function needsQuoting(str) {
  if (str === "") return true;
  if (/^\s|\s$/.test(str)) return true;
  if (str === "true" || str === "false" || str === "null" || str === "~") return true;
  if (NUMBER_RE.test(str)) return true;
  if (/^[\[\]{}&*!|>%@`#?,\-'"]/.test(str)) return true;
  if (str.includes(": ") || str.endsWith(":") || str.includes(" #") || str.includes("\n")) return true;
  return false;
}

function formatScalar(val) {
  if (val === null || val === undefined) return "";
  if (typeof val === "boolean") return val ? "true" : "false";
  if (typeof val === "number") return String(val);
  const str = String(val);
  if (DATE_RE.test(str)) return str;
  if (!needsQuoting(str)) return str;
  const escaped = str
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\n/g, "\\n")
    .replace(/\r/g, "\\r")
    .replace(/\t/g, "\\t");
  return `"${escaped}"`;
}

function formatField(key, value, style = null) {
  if (value === null || value === undefined) {
    return `${key}:`;
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return `${key}: []`;
    const rendered = value.map((v) => formatScalar(v));
    const inline = `[${rendered.join(", ")}]`;
    const useBlock =
      style?.isBlockList === true ||
      inline.length > 88 ||
      value.some((v) => typeof v === "string" && (v.includes(",") || v.includes("\n") || v.includes(":")));
    if (!useBlock) {
      return `${key}: ${inline}`;
    }
    return `${key}:\n${rendered.map((r) => `  - ${r}`).join("\n")}`;
  }
  if (typeof value === "object") {
    const entries = Object.entries(value).filter(([, v]) => v !== undefined);
    if (entries.length === 0) return `${key}:`;
    const lines = [`${key}:`];
    for (const [k, v] of entries) {
      if (Array.isArray(v)) {
        const rendered = v.map((x) => formatScalar(x));
        lines.push(`  ${k}: [${rendered.join(", ")}]`);
      } else {
        lines.push(`  ${k}: ${formatScalar(v)}`);
      }
    }
    return lines.join("\n");
  }
  if (typeof value === "string" && value.includes("\n")) {
    const indicator = style?.blockScalarIndicator || "|-";
    const blockLines = value.split("\n").map((l) => `  ${l}`);
    return `${key}: ${indicator}\n${blockLines.join("\n")}`;
  }
  return `${key}: ${formatScalar(value)}`;
}

/**
 * Serialize frontmatter object + body back to Markdown losslessly.
 */
export function stringifyFrontmatter(data, body = "", options = {}) {
  const {
    keyOrder = [],
    rawBlocks = {},
    rawFieldBlocks = {},
    originalData = null,
    trailingComments = [],
  } = options;
  const seen = new Set();
  const orderedKeys = [];

  for (const k of keyOrder) {
    if ((k in data && data[k] !== undefined) || k in rawBlocks) {
      if (!seen.has(k)) {
        orderedKeys.push(k);
        seen.add(k);
      }
    }
  }
  for (const k of Object.keys(data)) {
    if (data[k] !== undefined && !seen.has(k)) {
      orderedKeys.push(k);
      seen.add(k);
    }
  }
  for (const k of Object.keys(rawBlocks)) {
    if (!seen.has(k)) {
      orderedKeys.push(k);
      seen.add(k);
    }
  }

  const lines = ["---"];
  for (const k of orderedKeys) {
    const fieldMeta = rawFieldBlocks[k];
    if (fieldMeta?.leadingComments?.length) {
      for (const c of fieldMeta.leadingComments) lines.push(c);
    }
    if (k in data && data[k] !== undefined) {
      if (
        fieldMeta &&
        originalData &&
        k in originalData &&
        deepEqualSimple(data[k], originalData[k])
      ) {
        lines.push(fieldMeta.rawLines);
      } else {
        lines.push(formatField(k, data[k], fieldMeta?.style));
      }
    } else if (k in rawBlocks) {
      lines.push(rawBlocks[k]);
    }
  }
  if (Array.isArray(trailingComments) && trailingComments.length > 0) {
    for (const c of trailingComments) lines.push(c);
  }
  lines.push("---");

  const cleanBody = (body ?? "").replace(/^\n+/, "");
  if (cleanBody === "") {
    return `${lines.join("\n")}\n`;
  }
  return `${lines.join("\n")}\n\n${cleanBody.endsWith("\n") ? cleanBody : `${cleanBody}\n`}`;
}
