import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parseFrontmatter } from "./frontmatter.mjs";
import {
  REGULAR_TYPES,
  parseScope,
  renderEntry,
  resolveScopeBaseDir,
  todayDateStr,
} from "./entry.mjs";
import { entryLockPath, withFileLock } from "./lock.mjs";
import { SCHEMA_FILENAME, readWikiSchema } from "./raw.mjs";

function writeAtomic(absPath, content) {
  const dir = path.dirname(absPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.tmp.moc.${process.pid}.${crypto.randomBytes(4).toString("hex")}`);
  fs.writeFileSync(tmp, content, "utf8");
  fs.renameSync(tmp, absPath);
}

export const AUTO_INDEX_START = "<!-- pi-wiki:auto-index:start -->";
export const AUTO_INDEX_END = "<!-- pi-wiki:auto-index:end -->";

const TYPE_LABELS = {
  design: "设计（design）",
  decision: "决策（decision）",
  howto: "指南（howto）",
  reference: "参考（reference）",
  incident: "故障复盘（incident）",
  note: "笔记（note）",
};

function renderEntryBullet(relPath, entry) {
  const noExt = relPath.endsWith(".md") ? relPath.slice(0, -3) : relPath;
  const draftMark = entry.status === "draft" ? " `[draft]`" : "";
  const summaryPart = entry.summary ? ` — ${entry.summary}` : "";
  return `- [[${noExt}|${entry.title}]]${draftMark}${summaryPart}`;
}

function buildAutoIndexBlock(scope, index, libKind = "global") {
  const parsed = parseScope(scope);
  const entries = Object.entries(index.entries || {});
  const own = entries.filter(
    ([, e]) => e.scope === scope && e.type !== "overview" && e.status !== "deprecated"
  );

  const lines = [AUTO_INDEX_START];

  let anyContent = false;
  for (const type of REGULAR_TYPES) {
    const group = own
      .filter(([, e]) => e.type === type)
      .sort((a, b) => (b[1].updated || "").localeCompare(a[1].updated || "") || a[1].title.localeCompare(b[1].title));
    if (group.length === 0) continue;
    anyContent = true;
    lines.push(`### ${TYPE_LABELS[type]}`);
    for (const [relPath, entry] of group) {
      lines.push(renderEntryBullet(relPath, entry));
    }
    lines.push("");
  }

  // For repo scopes in global library, append cross-repo domain backrefs!
  if (libKind === "global" && parsed?.kind === "repo") {
    const crossPaths = index.repoBackrefs?.[parsed.name] || [];
    const crossItems = crossPaths
      .map((p) => [p, index.entries?.[p]])
      .filter(([, e]) => e && e.status !== "deprecated");
    if (crossItems.length > 0) {
      anyContent = true;
      lines.push("### 关联的跨仓业务（domains）");
      for (const [relPath, entry] of crossItems) {
        const dp = parseScope(entry.scope);
        const modHint = (entry.modules || []).length > 0 ? ` · ${entry.modules.slice(0, 2).join(", ")}` : "";
        const tag = dp ? `[${dp.name}${modHint}] ` : "";
        const noExt = relPath.endsWith(".md") ? relPath.slice(0, -3) : relPath;
        const summaryPart = entry.summary ? ` — ${entry.summary}` : "";
        lines.push(`- ${tag}[[${noExt}|${entry.title}]]${summaryPart}`);
      }
      lines.push("");
    }
  }

  if (!anyContent) {
    lines.push("_暂无活跃条目_");
  }

  // Trim trailing blank line before closing marker
  while (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  lines.push(AUTO_INDEX_END);
  return lines.join("\n");
}

function replaceAutoIndexSection(body, newBlock) {
  const norm = String(body || "").replace(/\r\n/g, "\n");
  const startIdx = norm.indexOf(AUTO_INDEX_START);
  const endIdx = norm.indexOf(AUTO_INDEX_END);

  if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
    const before = norm.slice(0, startIdx);
    const after = norm.slice(endIdx + AUTO_INDEX_END.length);
    return `${before}${newBlock}${after}`;
  }

  const trimmed = norm.trimEnd();
  if (!trimmed) {
    return `## 知识索引\n\n${newBlock}\n`;
  }
  return `${trimmed}\n\n## 知识索引\n\n${newBlock}\n`;
}

/**
 * Refresh the auto-index block in a domain/repo _overview.md without touching hand-written content.
 */
export function refreshOverviewAutoIndex(
  libRoot,
  scope,
  index,
  { libKind = "global", createIfMissing = false, role = "primary", cacheDir = null } = {}
) {
  const parsed = parseScope(scope);
  if (!parsed || parsed.kind === "global") return { updated: false, path: null };

  const baseDir = resolveScopeBaseDir(scope, libKind);
  const relPath = baseDir ? `${baseDir}/_overview.md` : "_overview.md";
  const absPath = path.join(libRoot, relPath);
  const autoBlock = buildAutoIndexBlock(scope, index, libKind);

  const runUpdate = () => {
    if (!fs.existsSync(absPath)) {
      if (!createIfMissing) return { updated: false, path: relPath };
      fs.mkdirSync(path.dirname(absPath), { recursive: true });
      const today = todayDateStr();
      const label = parsed.kind === "domain" ? `${parsed.name} 业务域概览` : `${parsed.name} 项目概览`;
      const fm = {
        title: label,
        type: "overview",
        scope,
        ...(parsed.kind === "repo" ? { role } : {}),
        summary: "",
        tags: ["overview", parsed.name.toLowerCase()],
        status: "active",
        created: today,
        updated: today,
      };
      const body = `## 定位\n\n（待补充）\n\n## 知识索引\n\n${autoBlock}\n`;
      writeAtomic(absPath, renderEntry(fm, body));
      return { updated: true, created: true, path: relPath };
    }

    const raw = fs.readFileSync(absPath, "utf8");
    const parsedMd = parseFrontmatter(raw);
    if (parsedMd.parseError) {
      return { updated: false, path: relPath, skippedParseError: parsedMd.parseError };
    }
    const nextBody = replaceAutoIndexSection(parsedMd.body, autoBlock);
    const nextContent = parsedMd.hasFrontmatter
      ? renderEntry(parsedMd.data, nextBody, {
          keyOrder: parsedMd.keyOrder,
          rawBlocks: parsedMd.rawBlocks,
          rawFieldBlocks: parsedMd.rawFieldBlocks,
          originalData: parsedMd.originalData,
          trailingComments: parsedMd.trailingComments,
        })
      : nextBody;

    if (nextContent === raw) {
      return { updated: false, path: relPath };
    }
    writeAtomic(absPath, nextContent);
    return { updated: true, created: false, path: relPath };
  };

  const resolvedCache = cacheDir || path.join(libRoot, libKind === "local" ? ".cache" : ".wiki");
  return withFileLock(entryLockPath(resolvedCache, relPath), runUpdate);
}

/**
 * Regenerate global _index.md (Active tasks, Domains, Repo catalog grouped by role, Global, Recent updates).
 */
export function refreshGlobalIndexMd(globalRoot, index) {
  const schema = readWikiSchema(globalRoot);
  const rawSourcesList = Object.values(index.rawSources || {});
  const pendingRaw = rawSourcesList
    .filter((r) => r.status === "unprocessed" || r.status === "updated_since_ingest")
    .sort((a, b) => (b.updated || "").localeCompare(a.updated || "") || a.path.localeCompare(b.path));

  const headerMeta = [
    `最近索引时间：${index.generatedAt || new Date().toISOString()}`,
    `结论态条目：${index.docCount || 0}`,
  ];
  if (rawSourcesList.length > 0) {
    headerMeta.push(`原始资料：${rawSourcesList.length}（待吸收 ${pendingRaw.length}）`);
  }
  if (schema.exists) {
    headerMeta.push(`规约：[[${SCHEMA_FILENAME.replace(/\.md$/, "")}|_schema.md]]`);
  }

  const lines = [
    "<!-- auto-generated by pi-wiki; manual edits will be overwritten -->",
    "",
    "# pi-wiki 知识地图",
    "",
    `> ${headerMeta.join(" ｜ ")}`,
    "",
  ];

  // 0. Pending raw sources (shown only when unprocessed/updated raw files exist)
  if (pendingRaw.length > 0) {
    lines.push("## 待吸收原始资料（raw）", "");
    lines.push("| 原始文件 | 状态 | 更新日期 | 建议操作 |");
    lines.push("|---|---|---|---|");
    for (const r of pendingRaw.slice(0, 20)) {
      const op = r.status === "updated_since_ingest" ? `\`/wiki ingest ${r.path}\`（原件已更新）` : `\`/wiki ingest ${r.path}\``;
      lines.push(`| \`${r.path}\` | \`${r.status}\` | ${r.updated || "-"} | ${op} |`);
    }
    if (pendingRaw.length > 20) {
      lines.push(`| _... (+${pendingRaw.length - 20} more)_ | - | - | \`/wiki raw\` |`);
    }
    lines.push("");
  }

  // 1. Active tasks
  const activeTasks = Object.values(index.activeTasks || {}).sort((a, b) =>
    (b.updated || "").localeCompare(a.updated || "")
  );
  lines.push("## 当前活跃任务（workspace/active）", "");
  if (activeTasks.length === 0) {
    lines.push("_当前无进行中的任务_", "");
  } else {
    lines.push("| 任务 | 状态 | 业务域 | 关联仓库 | 更新日期 |");
    lines.push("|---|---|---|---|---|");
    for (const t of activeTasks) {
      const cardNoExt = t.cardRelPath.replace(/\.md$/, "");
      lines.push(
        `| [[${cardNoExt}\\|${t.title}]] | \`${t.status}\` | ${t.domain || "-"} | ${(t.repos || []).join(", ") || "-"} | ${t.updated || "-"} |`
      );
    }
    lines.push("");
  }

  // Gather entries by scope
  const entries = Object.entries(index.entries || {});
  const domainMap = new Map();
  const repoMap = new Map();
  const globalEntries = [];

  for (const [relPath, e] of entries) {
    const p = parseScope(e.scope);
    if (!p) continue;
    if (p.kind === "domain") {
      if (!domainMap.has(p.name)) domainMap.set(p.name, { overview: null, count: 0, repos: new Set() });
      const d = domainMap.get(p.name);
      if (e.type === "overview") d.overview = { relPath, entry: e };
      else if (e.status !== "deprecated") d.count++;
      for (const r of e.repos || []) d.repos.add(r);
    } else if (p.kind === "repo") {
      if (!repoMap.has(p.name)) repoMap.set(p.name, { overview: null, count: 0 });
      const r = repoMap.get(p.name);
      if (e.type === "overview") r.overview = { relPath, entry: e };
      else if (e.status !== "deprecated") r.count++;
    } else {
      if (e.status !== "deprecated") globalEntries.push([relPath, e]);
    }
  }

  // 2. Domains
  lines.push("## 业务域（domains）", "");
  if (domainMap.size === 0) {
    lines.push("_暂无跨仓业务域_", "");
  } else {
    lines.push("| 业务域 | 定位摘要 | 活跃条目 | 关联仓库 |");
    lines.push("|---|---|---|---|");
    for (const [name, info] of [...domainMap.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      const link = info.overview
        ? `[[domains/${name}/_overview\\|${name}]]`
        : name;
      const summary = info.overview?.entry?.summary || "-";
      const reposStr = [...info.repos].sort().join(", ") || "-";
      lines.push(`| ${link} | ${summary} | ${info.count} | ${reposStr} |`);
    }
    lines.push("");
  }

  // 3. Repo Catalog (grouped by role: primary vs dependency/reference)
  const primaryRepos = [];
  const depRepos = [];
  for (const [name, info] of [...repoMap.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const role = info.overview?.entry?.role || "primary";
    if (role === "dependency" || role === "reference") depRepos.push([name, info, role]);
    else primaryRepos.push([name, info, role]);
  }

  lines.push("## 项目通讯录（repos）", "");
  lines.push("### 主力项目（primary）", "");
  if (primaryRepos.length === 0) {
    lines.push("_暂无主力项目_", "");
  } else {
    lines.push("| 项目 | 定位摘要 | 本仓条目 | 关联跨仓 | 本地路径 |");
    lines.push("|---|---|---|---|---|");
    for (const [name, info] of primaryRepos) {
      const link = info.overview ? `[[repos/${name}/_overview\\|${name}]]` : name;
      const summary = info.overview?.entry?.summary || "-";
      const crossCount = (index.repoBackrefs?.[name] || []).length;
      const localPath = info.overview?.entry?.localPath ? `\`${info.overview.entry.localPath}\`` : "-";
      lines.push(`| ${link} | ${summary} | ${info.count} | ${crossCount} | ${localPath} |`);
    }
    lines.push("");
  }

  lines.push("### 依赖与参考项目（dependency / reference）", "");
  if (depRepos.length === 0) {
    lines.push("_暂无依赖/参考项目名片_", "");
  } else {
    lines.push("| 项目 | 角色 | 定位摘要 | 核心能力 | 本地路径 |");
    lines.push("|---|---|---|---|---|");
    for (const [name, info, role] of depRepos) {
      const link = info.overview ? `[[repos/${name}/_overview\\|${name}]]` : name;
      const summary = info.overview?.entry?.summary || "-";
      const caps = (info.overview?.entry?.capabilities || []).slice(0, 3).join("；") || "-";
      const localPath = info.overview?.entry?.localPath ? `\`${info.overview.entry.localPath}\`` : "-";
      lines.push(`| ${link} | \`${role}\` | ${summary} | ${caps} | ${localPath} |`);
    }
    lines.push("");
  }

  // 4. Global
  lines.push("## 通用知识（global）", "");
  if (globalEntries.length === 0) {
    lines.push("_暂无跨项目通用条目_", "");
  } else {
    for (const [relPath, e] of globalEntries.sort((a, b) => (b[1].updated || "").localeCompare(a[1].updated || ""))) {
      lines.push(renderEntryBullet(relPath, e));
    }
    lines.push("");
  }

  // 5. Full Content Catalog (Karpathy index.md: every active non-overview domain/repo page with 1-line summary)
  const catalogEntries = entries
    .filter(([, e]) => e.type !== "overview" && e.status !== "deprecated" && e.scope !== "global")
    .sort((a, b) => a[1].scope.localeCompare(b[1].scope) || (b[1].updated || "").localeCompare(a[1].updated || "") || a[1].title.localeCompare(b[1].title));
  lines.push("## 条目目录（Catalog）", "");
  if (catalogEntries.length === 0) {
    lines.push("_暂无域/仓常规结论条目_", "");
  } else {
    const MAX_CATALOG = 150;
    const shown = catalogEntries.slice(0, MAX_CATALOG);
    let currentScope = null;
    for (const [relPath, e] of shown) {
      if (e.scope !== currentScope) {
        if (currentScope !== null) lines.push("");
        currentScope = e.scope;
        lines.push(`### ${currentScope}`);
      }
      const noExt = relPath.endsWith(".md") ? relPath.slice(0, -3) : relPath;
      const draftMark = e.status === "draft" ? " `[draft]`" : "";
      const summaryPart = e.summary ? ` — ${e.summary}` : "";
      const srcCount = (e.sources || []).length;
      const metaBits = [e.updated || ""];
      if (srcCount > 0) metaBits.push(`${srcCount} sources`);
      const metaPart = metaBits.filter(Boolean).length ? ` _(${metaBits.filter(Boolean).join(", ")})_` : "";
      lines.push(`- [${e.type}] [[${noExt}|${e.title}]]${draftMark}${summaryPart}${metaPart}`);
    }
    if (catalogEntries.length > MAX_CATALOG) {
      lines.push("", `_... 其余 ${catalogEntries.length - MAX_CATALOG} 篇条目可通过 \`wiki_search\` 或 \`wiki_list\` 检索_`);
    }
    lines.push("");
  }

  // 6. Recent updates
  const recent = entries
    .filter(([, e]) => e.status !== "deprecated")
    .sort((a, b) => (b[1].updated || "").localeCompare(a[1].updated || "") || (b[1].mtimeMs || 0) - (a[1].mtimeMs || 0))
    .slice(0, 15);
  lines.push("## 最近更新", "");
  if (recent.length === 0) {
    lines.push("_暂无条目_", "");
  } else {
    for (const [relPath, e] of recent) {
      const noExt = relPath.replace(/\.md$/, "");
      lines.push(`- \`${e.updated || "-"}\` [${e.scope}/${e.type}] [[${noExt}|${e.title}]]`);
    }
    lines.push("");
  }

  const outPath = path.join(globalRoot, "_index.md");
  writeAtomic(outPath, lines.join("\n"));
  return { path: "_index.md" };
}

const GENERIC_UPDATE_REASONS = new Set(["", "更新内容", "update", "updated"]);

export function appendLogEntry(globalRoot, { action, scope, targetPath, title, reason = "" }) {
  const lockPath = entryLockPath(path.join(globalRoot, ".wiki"), "_log.md");
  return withFileLock(lockPath, () => {
    const logPath = path.join(globalRoot, "_log.md");
    if (!fs.existsSync(logPath)) {
      fs.writeFileSync(logPath, "# pi-wiki 变更日志\n\n", "utf8");
    }
    const today = todayDateStr();
    const cleanScope = scope || "global";
    const noExt = String(targetPath || "").replace(/\.md$/, "");
    const link = noExt ? `[[${noExt}|${title || noExt}]]` : title || "";
    const cleanReason = String(reason || "").trim();
    const heading = `## [${today}] [${action}] \`${cleanScope}\`${link ? ` | ${link}` : ""}`;

    // Coalesce consecutive same-day `update` micro-edits on the same target to prevent log spam
    if (action === "update" && noExt) {
      try {
        const existing = fs.readFileSync(logPath, "utf8").replace(/\r\n/g, "\n");
        const lastHeadingIdx = existing.lastIndexOf("\n## [");
        const tailBlock = lastHeadingIdx !== -1 ? existing.slice(lastHeadingIdx + 1) : existing;
        const firstLine = tailBlock.split("\n")[0] || "";
        if (firstLine === heading) {
          if (GENERIC_UPDATE_REASONS.has(cleanReason.toLowerCase())) {
            return;
          }
          const bullet = `- ${cleanReason}`;
          if (tailBlock.split("\n").some((l) => l.trim() === bullet)) {
            return;
          }
          const prefix = existing.endsWith("\n") ? "" : "\n";
          fs.appendFileSync(logPath, `${prefix}${bullet}\n`, "utf8");
          return;
        }
      } catch {
        // fall through to standard append
      }
    }

    const bodyLine = cleanReason ? `- ${cleanReason}\n` : "";
    const existingTail = fs.existsSync(logPath) ? fs.readFileSync(logPath, "utf8") : "";
    const sep = existingTail.length > 0 && !existingTail.endsWith("\n\n")
      ? (existingTail.endsWith("\n") ? "\n" : "\n\n")
      : "";
    fs.appendFileSync(logPath, `${sep}${heading}\n${bodyLine}`, "utf8");
  });
}

export function syncAllAffectedMocs(libRoot, affectedScopes, index, config, { libKind = "global", cacheDir = null } = {}) {
  if (config?.autoUpdateMoc === false) return [];
  const updated = [];
  const uniqueScopes = [...new Set((affectedScopes || []).filter(Boolean))];
  for (const sc of uniqueScopes) {
    const res = refreshOverviewAutoIndex(libRoot, sc, index, { libKind, createIfMissing: false, cacheDir });
    if (res.updated && res.path) updated.push(res.path);
  }
  if (libKind === "global") {
    refreshGlobalIndexMd(libRoot, index);
    updated.push("_index.md");
  }
  return updated;
}
