import fs from "node:fs";
import path from "node:path";

export const USAGE_LOG_FILENAME = "usage.jsonl";
export const USAGE_PREV_FILENAME = "usage.prev.jsonl";
export const DEFAULT_USAGE_MAX_BYTES = 5 * 1024 * 1024;

function clipStr(val, maxLen = 120) {
  if (val === null || val === undefined) return undefined;
  const s = String(val).replace(/\s+/g, " ").trim();
  if (!s) return undefined;
  return s.length > maxLen ? `${s.slice(0, maxLen - 1)}…` : s;
}

function compactObject(obj) {
  const out = {};
  for (const [k, v] of Object.entries(obj || {})) {
    if (v === undefined || v === null || v === "") continue;
    out[k] = v;
  }
  return out;
}

/**
 * Append a compact, privacy-safe usage event to `<cacheDir>/usage.jsonl`.
 * Automatically rotates to `usage.prev.jsonl` when file exceeds `maxBytes`.
 * Never throws so telemetry can never interfere with wiki operations.
 */
export function appendUsageEvent(
  cacheDir,
  payload,
  { enabled = true, maxBytes = DEFAULT_USAGE_MAX_BYTES } = {}
) {
  if (!enabled || !cacheDir || !payload || typeof payload !== "object") return false;
  try {
    fs.mkdirSync(cacheDir, { recursive: true });
    const logPath = path.join(cacheDir, USAGE_LOG_FILENAME);
    if (maxBytes > 0 && fs.existsSync(logPath)) {
      const st = fs.statSync(logPath);
      if (st.size >= maxBytes) {
        const prevPath = path.join(cacheDir, USAGE_PREV_FILENAME);
        try {
          if (fs.existsSync(prevPath)) fs.unlinkSync(prevPath);
        } catch {
          // ignore
        }
        fs.renameSync(logPath, prevPath);
      }
    }

    const record = compactObject({
      ts: payload.ts || new Date().toISOString(),
      event: clipStr(payload.event, 40),
      repo: clipStr(payload.repo, 80),
      tool: clipStr(payload.tool, 60),
      sub: clipStr(payload.sub, 40),
      group: clipStr(payload.group, 16),
      kind: clipStr(payload.kind, 40),
      ok: typeof payload.ok === "boolean" ? payload.ok : undefined,
      ms: typeof payload.ms === "number" && Number.isFinite(payload.ms) ? Math.max(0, Math.round(payload.ms)) : undefined,
      meta: payload.meta && typeof payload.meta === "object" ? compactObject(payload.meta) : undefined,
      error: clipStr(payload.error, 120),
    });

    if (record.meta && Object.keys(record.meta).length === 0) {
      delete record.meta;
    }

    fs.appendFileSync(logPath, `${JSON.stringify(record)}\n`, "utf8");
    return true;
  } catch {
    return false;
  }
}

export function parseUsageWindow(windowSpec = "30d") {
  const clean = String(windowSpec || "30d").trim().toLowerCase();
  if (!clean || clean === "all") {
    return { label: "all", days: null };
  }
  const m = /^(\d+)d$/.exec(clean);
  if (m) {
    const days = Math.max(1, Math.min(3650, Number(m[1])));
    return { label: `${days}d`, days };
  }
  return { label: "30d", days: 30 };
}

function readJsonlFile(filePath, out) {
  if (!fs.existsSync(filePath)) return;
  let raw;
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch {
    return;
  }
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && parsed.event) {
        out.push(parsed);
      }
    } catch {
      // skip corrupted line
    }
  }
}

export function readUsageEvents(cacheDir, { window = "30d", nowMs = Date.now() } = {}) {
  const parsedWin = parseUsageWindow(window);
  if (!cacheDir) return { window: parsedWin.label, events: [] };

  const all = [];
  readJsonlFile(path.join(cacheDir, USAGE_PREV_FILENAME), all);
  readJsonlFile(path.join(cacheDir, USAGE_LOG_FILENAME), all);

  if (parsedWin.days === null) {
    return { window: parsedWin.label, events: all };
  }

  const cutoffMs = nowMs - parsedWin.days * 24 * 60 * 60 * 1000;
  const filtered = all.filter((e) => {
    const t = Date.parse(e.ts || "");
    return !Number.isNaN(t) && t >= cutoffMs;
  });
  return { window: parsedWin.label, events: filtered };
}

function pct(part, total) {
  if (!total) return 0;
  return Math.round((part / total) * 1000) / 10;
}

function topCounts(map, limit = 5) {
  return [...map.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([key, count]) => ({ key, count }));
}

/**
 * Aggregate usage events + current wiki index into an actionable effectiveness report.
 */
export function summarizeUsageStats(events = [], { loadedLibs = [], window = "30d" } = {}) {
  const repos = new Set();
  const toolCounts = new Map();
  const commandCounts = new Map();
  const errorCounts = new Map();
  const zeroHitQueries = new Map();
  const readEntryCounts = new Map();

  let toolTotal = 0;
  let toolErrors = 0;
  let toolMsSum = 0;
  let toolMsCount = 0;

  let searchTotal = 0;
  let searchHits = 0;
  let searchZeroHits = 0;

  let getTotal = 0;
  let getFound = 0;

  let saveTotal = 0;
  let saveCreated = 0;
  let saveSimilarBlocked = 0;
  let savePolicyBlocked = 0;

  let updateTotal = 0;
  let updateChanged = 0;
  let updateNoop = 0;

  let scanTotal = 0;
  let scanNoop = 0;
  let scanIncremental = 0;
  let scanFull = 0;

  let taskWriteTotal = 0;
  let tasksCreated = 0;
  let taskClosed = 0;
  let taskCancelled = 0;
  let rawIngested = 0;
  let legacyAbsorbed = 0;
  let promotedTotal = 0;

  let contextInjectCount = 0;
  let contextCharsSum = 0;
  let contextTokensSum = 0;
  let contextHealthAlerts = 0;

  let guardBlocksTotal = 0;
  let guardBlocksRepoMd = 0;
  let guardBlocksRaw = 0;

  let remindTotal = 0;
  let remindTask = 0;
  let remindDev = 0;
  let remindResearch = 0;

  for (const e of events) {
    if (e.repo) repos.add(e.repo);

    if (e.event === "tool" && e.tool) {
      toolTotal++;
      toolCounts.set(e.tool, (toolCounts.get(e.tool) || 0) + 1);
      if (typeof e.ms === "number") {
        toolMsSum += e.ms;
        toolMsCount++;
      }
      if (e.ok === false) {
        toolErrors++;
        const errKey = `${e.tool}: ${e.error || "error"}`;
        errorCounts.set(errKey, (errorCounts.get(errKey) || 0) + 1);
      }

      const m = e.meta || {};
      if (e.tool === "wiki_search" && e.ok !== false) {
        searchTotal++;
        const count = Number(m.resultCount || 0);
        if (count > 0) {
          searchHits++;
        } else {
          searchZeroHits++;
          const qLabel = m.query || m.entity || m.codePath || m.module || "(filter)";
          zeroHitQueries.set(qLabel, (zeroHitQueries.get(qLabel) || 0) + 1);
        }
      } else if (e.tool === "wiki_get") {
        getTotal++;
        if (m.found) {
          getFound++;
          if (m.path) {
            const readKey = m.lib ? `${m.lib}:${m.path}` : m.path;
            readEntryCounts.set(readKey, (readEntryCounts.get(readKey) || 0) + 1);
          }
        }
      } else if (e.tool === "wiki_save") {
        saveTotal++;
        if (e.ok) saveCreated++;
        else if (m.status === "similar_found") saveSimilarBlocked++;
        else if (m.status === "policy_rejected") savePolicyBlocked++;
      } else if (e.tool === "wiki_update") {
        updateTotal++;
        if (e.ok) {
          if (m.unchanged) updateNoop++;
          else updateChanged++;
        }
      } else if (e.tool === "wiki_scan" && e.ok !== false) {
        scanTotal++;
        if (m.updateStatus === "noop") scanNoop++;
        else if (m.updateStatus === "incremental") scanIncremental++;
        else scanFull++;
      } else if (e.tool === "wiki_task_write" && e.ok) {
        taskWriteTotal++;
        if (m.createdTask) tasksCreated++;
      } else if (e.tool === "wiki_task_close_apply" && e.ok) {
        if (m.mode === "close") taskClosed++;
        else if (m.mode === "cancel") taskCancelled++;
        else if (m.mode === "ingest") rawIngested++;
        else if (m.mode === "absorb") legacyAbsorbed++;
        promotedTotal += Number(m.promotedCount || 0);
      }
    } else if (e.event === "command" && e.sub) {
      commandCounts.set(e.sub, (commandCounts.get(e.sub) || 0) + 1);
    } else if (e.event === "context_inject") {
      const m = e.meta || {};
      contextInjectCount++;
      contextCharsSum += Number(m.charLength || 0);
      contextTokensSum += Number(m.estimatedTokens || 0);
      if (Number(m.healthAlerts || 0) > 0) contextHealthAlerts++;
    } else if (e.event === "guard_block") {
      guardBlocksTotal++;
      if (e.kind === "immutable_raw") guardBlocksRaw++;
      else guardBlocksRepoMd++;
    } else if (e.event === "remind") {
      remindTotal++;
      if (e.kind === "task") remindTask++;
      else if (e.kind === "research") remindResearch++;
      else remindDev++;
    }
  }

  // Compare read entries against current active conclusion entries to compute cold-entry ratio
  let activeEntriesTotal = 0;
  let activeEntriesRead = 0;
  for (const libObj of loadedLibs || []) {
    const libKind = libObj.libKind || "global";
    for (const [relPath, entry] of Object.entries(libObj.index?.entries || {})) {
      if (entry.status !== "active") continue;
      activeEntriesTotal++;
      if (readEntryCounts.has(`${libKind}:${relPath}`) || readEntryCounts.has(relPath)) {
        activeEntriesRead++;
      }
    }
  }
  const activeEntriesCold = Math.max(0, activeEntriesTotal - activeEntriesRead);

  return {
    window,
    totalEvents: events.length,
    activeRepos: [...repos].sort(),
    overview: {
      toolTotal,
      toolErrors,
      errorRatePct: pct(toolErrors, toolTotal),
      avgToolMs: toolMsCount > 0 ? Math.round(toolMsSum / toolMsCount) : 0,
      commandTotal: [...commandCounts.values()].reduce((a, b) => a + b, 0),
    },
    search: {
      total: searchTotal,
      hits: searchHits,
      zeroHits: searchZeroHits,
      hitRatePct: pct(searchHits, searchTotal),
      zeroHitRatePct: pct(searchZeroHits, searchTotal),
      topZeroHitQueries: topCounts(zeroHitQueries, 8),
    },
    reads: {
      total: getTotal,
      found: getFound,
      uniqueEntriesRead: readEntryCounts.size,
      topReadEntries: topCounts(readEntryCounts, 8),
      activeEntriesTotal,
      activeEntriesRead,
      activeEntriesCold,
      coveragePct: pct(activeEntriesRead, activeEntriesTotal),
    },
    workflows: {
      saveTotal,
      saveCreated,
      saveSimilarBlocked,
      savePolicyBlocked,
      updateTotal,
      updateChanged,
      updateNoop,
      scanTotal,
      scanNoop,
      scanIncremental,
      scanFull,
      scanNoopRatePct: pct(scanNoop, scanTotal),
      taskWriteTotal,
      tasksCreated,
      taskClosed,
      taskCancelled,
      rawIngested,
      legacyAbsorbed,
      promotedTotal,
    },
    context: {
      injectCount: contextInjectCount,
      avgChars: contextInjectCount > 0 ? Math.round(contextCharsSum / contextInjectCount) : 0,
      avgTokens: contextInjectCount > 0 ? Math.round(contextTokensSum / contextInjectCount) : 0,
      healthAlerts: contextHealthAlerts,
    },
    governance: {
      guardBlocksTotal,
      guardBlocksRepoMd,
      guardBlocksRaw,
      remindTotal,
      remindTask,
      remindDev,
      remindResearch,
    },
    topTools: topCounts(toolCounts, 8),
    topCommands: topCounts(commandCounts, 8),
    topErrors: topCounts(errorCounts, 5),
  };
}

export function formatUsageStatsText(stats) {
  if (!stats || stats.totalEvents === 0) {
    return `pi-wiki 使用效果统计（窗口：${stats?.window || "30d"}）：暂无使用日志记录（日志文件：.wiki/usage.jsonl）。`;
  }

  const lines = [
    `# pi-wiki 使用效果统计（窗口：${stats.window}）`,
    `总事件：${stats.totalEvents} ｜ 活跃仓库：${stats.activeRepos.length}（${stats.activeRepos.slice(0, 6).join(", ") || "-"}${stats.activeRepos.length > 6 ? "…" : ""}）`,
    `工具调用：${stats.overview.toolTotal}（错误率 ${stats.overview.errorRatePct}%，均耗时 ${stats.overview.avgToolMs}ms）｜ /wiki 命令：${stats.overview.commandTotal}`,
    "",
    "## 1. 检索与知识复用（Recall & Compounding）",
    `- wiki_search：${stats.search.total} 次｜命中率 ${stats.search.hitRatePct}%（命中 ${stats.search.hits} / 零命中 ${stats.search.zeroHits}）`,
    `- wiki_get：${stats.reads.total} 次（命中 ${stats.reads.found}）｜读过 ${stats.reads.uniqueEntriesRead} 篇条目｜活跃库覆盖率 ${stats.reads.coveragePct}%（已读 ${stats.reads.activeEntriesRead}/${stats.reads.activeEntriesTotal}，未读冷条目 ${stats.reads.activeEntriesCold}）`,
  ];

  if (stats.search.topZeroHitQueries.length > 0) {
    lines.push(
      `- Top 零命中查询（知识缺口信号）：${stats.search.topZeroHitQueries.map((q) => `「${q.key}」×${q.count}`).join("、")}`
    );
  }
  if (stats.reads.topReadEntries.length > 0) {
    lines.push(
      `- Top 高频阅读条目：${stats.reads.topReadEntries.slice(0, 5).map((r) => `${r.key} (×${r.count})`).join("、")}`
    );
  }

  const w = stats.workflows;
  lines.push(
    "",
    "## 2. 沉淀闭环与省流效率（Write & Efficiency）",
    `- 结论态写入：wiki_save 新建 ${w.saveCreated}/${w.saveTotal}（相似查重防碎片拦截 ${w.saveSimilarBlocked} 次｜工单/过程报告拦截 ${w.savePolicyBlocked} 次）｜wiki_update 变更 ${w.updateChanged} / 无变化跳过 ${w.updateNoop}`,
    `- 任务与原料收敛：新建任务 ${w.tasksCreated}（写文档 ${w.taskWriteTotal} 次）｜结项收敛 ${w.taskClosed} / 取消 ${w.taskCancelled}｜raw 吸收 ${w.rawIngested} / 历史吸收 ${w.legacyAbsorbed}｜累计沉淀 ${w.promotedTotal} 篇`,
    `- 静态扫描 wiki_scan：${w.scanTotal} 次（Clean No-Op 短路 ${w.scanNoop} 次，占比 ${w.scanNoopRatePct}%｜增量 ${w.scanIncremental}｜全量 ${w.scanFull}）`,
    `- 会话上下文注入：${stats.context.injectCount} 次（均值 ${stats.context.avgChars} chars / ~${stats.context.avgTokens} tokens｜带健康预警 ${stats.context.healthAlerts} 次）`
  );

  const g = stats.governance;
  lines.push(
    "",
    "## 3. 护栏、提醒与命令排行",
    `- 写护栏拦截：${g.guardBlocksTotal} 次（业务仓野 .md=${g.guardBlocksRepoMd}，不可变 raw/=${g.guardBlocksRaw}）`,
    `- 里程碑提醒：${g.remindTotal} 次（活跃任务=${g.remindTask}，开发=${g.remindDev}，纯调研 File-Back=${g.remindResearch}）`
  );

  if (stats.topCommands.length > 0) {
    lines.push(
      `- Top /wiki 子命令：${stats.topCommands.map((c) => `${c.key} (×${c.count})`).join("、")}`
    );
  }
  if (stats.topErrors.length > 0) {
    lines.push(
      `- Top 工具异常：${stats.topErrors.map((e) => `${e.key} (×${e.count})`).join("；")}`
    );
  }

  return lines.join("\n");
}

/**
 * Lightweight usage feedback snapshot for closing the telemetry -> retrieval/governance loop.
 * Returns empty structures when usage logs are absent or unreadable.
 */
export function loadUsageFeedback(cacheDir, { window = "30d", minZeroHitCount = 2 } = {}) {
  const readCounts = new Map();
  const zeroHitMap = new Map();
  if (!cacheDir) return { readCounts, zeroHitQueries: [] };

  try {
    const { events } = readUsageEvents(cacheDir, { window });
    for (const e of events) {
      if (e.event !== "tool") continue;
      const m = e.meta || {};
      if (e.tool === "wiki_get" && m.found && m.path) {
        const key = m.lib ? `${m.lib}:${m.path}` : m.path;
        readCounts.set(key, (readCounts.get(key) || 0) + 1);
      } else if (e.tool === "wiki_search" && e.ok !== false && Number(m.resultCount || 0) === 0) {
        const qLabel = String(m.query || m.entity || "").trim();
        if (qLabel && qLabel !== "(filter)") {
          zeroHitMap.set(qLabel, (zeroHitMap.get(qLabel) || 0) + 1);
        }
      }
    }
  } catch {
    return { readCounts, zeroHitQueries: [] };
  }

  const zeroHitQueries = [...zeroHitMap.entries()]
    .filter(([, count]) => count >= minZeroHitCount)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([query, count]) => ({ query, count }));

  return { readCounts, zeroHitQueries };
}
