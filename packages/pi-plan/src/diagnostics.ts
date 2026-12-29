import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { list, phase, root, statusLabels, type Plan } from "./state.ts";

const version: string = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
type Event = "compact" | "command" | "focus" | "restore" | "state" | "authorization" | "interaction" | "tool" | "wiki" | "blocked" | "warp";
export interface LogMetrics {
  durationMs?: number;
  totalTokens?: number;
  cost?: number;
  toolCalls?: number;
  turns?: number;
}
type Row = {
  time: string; version: string; session: string; plan?: string; status?: (typeof statusLabels)[Plan["status"]];
  event: Event; action: string; result: string; reason?: string; metrics?: LogMetrics;
};
function day(date: Date) {
  return [date.getFullYear(), String(date.getMonth() + 1).padStart(2, "0"), String(date.getDate()).padStart(2, "0")].join("-");
}

// Never persist the source message: Wiki errors and tool arguments can contain user data.
export function category(message: string) {
  if (/Active task not found|找不到规划/.test(message)) return "目标不存在";
  if (/ENOENT/.test(message)) return "文件不存在";
  if (/找不到章节/.test(message)) return "章节不存在";
  if (/未关联该文档/.test(message)) return "文档未关联";
  if (/未覆盖原文/.test(message)) return "覆盖保护";
  if (/请用 taskName/.test(message)) return "任务名不符合要求";
  if (/\/plan wiki/.test(message)) return "未发起接续";
  if (/\/plan done/.test(message)) return "未进入结项";
  if (/已结束/.test(message)) return "已结束只读";
  if (/待决|未完成里程碑/.test(message)) return "待决项或里程碑未就绪";
  if (/先调用 plan_guide/.test(message)) return "未先读取规划指南";
  if (/缺少必要结构/.test(message)) return "实施计划结构不完整";
  if (/未在实施计划正文中出现/.test(message)) return "里程碑与正文不一致";
  if (/基于旧版设计尚未同步/.test(message)) return "计划未同步最新设计";
  if (/已切换到 pi-plan 规范流程/.test(message)) return "已拦截直写并切入 pi-plan";
  if (/技术方案|保存 design|待确认/.test(message)) return "方案阶段不符";
  if (/Wiki/.test(message)) return "Wiki 不可用或操作失败";
  return "其他错误";
}

let warned = false;
function appendLogRow(row: Row, notify?: (msg: string) => void) {
  const now = new Date(row.time);
  const dir = join(root(), "logs");
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    appendFileSync(join(dir, `${day(now)}.jsonl`), JSON.stringify(row) + "\n", { mode: 0o600 });
  } catch (err) {
    if (!(err instanceof Error && "code" in err)) throw err;
    if (!warned && notify) notify(`pi-plan 诊断日志写入失败（${err.code}），规划操作不受影响`);
    warned = true;
  }
}

export function logEvent(ctx: ExtensionContext, p: Plan | undefined, event: Event, action: string, result = "ok", reason?: string, metrics?: LogMetrics) {
  const row: Row = {
    time: new Date().toISOString(),
    version,
    session: ctx.sessionManager.getSessionId(),
    plan: p?.id,
    status: p && statusLabels[p.status],
    event,
    action,
    result,
    reason,
    ...(metrics ? { metrics } : {}),
  };
  appendLogRow(row, (msg) => ctx.ui.notify(msg, "warning"));
}

export function logWarpEvent(
  p: Plan | undefined,
  action: string,
  result: string,
  reason?: string,
  metrics?: LogMetrics,
  sessionId = "warp",
) {
  const row: Row = {
    time: new Date().toISOString(),
    version,
    session: sessionId,
    plan: p?.id,
    status: p && statusLabels[p.status],
    event: "warp",
    action,
    result,
    reason,
    ...(metrics ? { metrics } : {}),
  };
  appendLogRow(row);
}

function counts(values: string[]) {
  const totals = new Map<string, number>();
  for (const v of values) totals.set(v, (totals.get(v) ?? 0) + 1);
  return [...totals].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([name, n]) => `${name} × ${n}`).join("\n");
}

export function sessionReport(ctx: ExtensionContext, p: Plan | undefined, executing: boolean) {
  let calls = 0;
  const errors: string[] = [];
  const focus: string[] = [];
  const picks = new Set<string>();
  for (const entry of ctx.sessionManager.getBranch()) {
    if (entry.type === "custom" && entry.customType === "pi-plan")
      focus.push(typeof entry.data === "string" ? entry.data.slice(0, 8) : "退出");
    if (entry.type !== "message") continue;
    const m = entry.message;
    if (m.role === "assistant") {
      for (const part of m.content) {
        if (part.type === "toolCall" && part.name === "plan_wiki" && part.arguments.action === "pick") picks.add(part.id);
      }
    }
    if (m.role !== "toolResult") continue;
    if (!m.toolName.startsWith("plan_")) continue;
    calls++;
    if (m.isError) {
      const text = m.content[0]?.type === "text" ? m.content[0].text : "";
      const reason = picks.has(m.toolCallId) && text.includes("/plan done") ? "旧版接续误提示结项" : category(text);
      errors.push(`${m.toolName} · ${reason}`);
    }
  }
  return ["当前会话 · 当前分支（含历史版本）", `聚焦：${focus.join(" → ") || "无"}`,
    p && `${phase(p)} · ${executing ? "已授权" : "只读"} · 待决 ${p.questions.length} · 未完成 ${p.milestones.filter(m => !m.evidence).length}`,
    `plan_* 结果 ${calls}，错误返回 ${errors.length}（含正常拦截）`, counts(errors)].filter(Boolean).join("\n");
}

function readRecentLogs(days: number, now = new Date()): Row[] {
  const rows: Row[] = [];
  for (let n = days - 1; n >= 0; n--) {
    const date = new Date(now);
    date.setDate(date.getDate() - n);
    const file = join(root(), "logs", `${day(date)}.jsonl`);
    if (!existsSync(file)) continue;
    for (const line of readFileSync(file, "utf8").split("\n")) {
      if (!line) continue;
      try {
        rows.push(JSON.parse(line) as Row);
      } catch {
        /* ignore malformed log line */
      }
    }
  }
  return rows;
}

export function recentReport(errorsOnly: boolean, now = new Date()) {
  const rows = readRecentLogs(7, now);
  if (!rows.length) return "最近 7 天没有诊断事件。历史会话请用“分析当前会话”。";
  const failures = rows.filter(r => r.result === "error");
  const blocked = rows.filter(r => r.event === "blocked");
  const tools = rows.filter(r => r.event === "tool");
  const compact = rows.filter(r => r.event === "compact");
  return ["最近 7 个自然日 · 本机日志（错误返回不等于缺陷）",
    !errorsOnly && `${new Set(rows.map(r => r.session)).size} 个会话 · plan_* 工具结果 ${tools.length} · 授权 ${rows.filter(r => r.event === "authorization" && r.result === "ok").length} 次`,
    !errorsOnly && counts(rows.filter(r => r.event === "state").map(r => `${r.action} → ${r.status}`)),
    !errorsOnly && compact.length > 0 && `阶段压缩 · ${counts(compact.map(r => r.action))}\n成功 ${compact.filter(r => r.result === "ok").length}，跳过 ${compact.filter(r => r.result === "skip").length}，取消 ${compact.filter(r => r.result === "cancel").length}，失败 ${compact.filter(r => r.result === "error").length}`,
    `错误事件 ${failures.length}，策略拦截 ${blocked.length}`,
    counts([...failures, ...blocked].map(r => `${r.action} · ${r.reason ?? r.result}`))].filter(Boolean).join("\n");
}

function formatDuration(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  if (minutes < 60) return `${minutes} 分钟`;
  const hours = minutes / 60;
  if (hours < 24) return `${hours.toFixed(1)} 小时`;
  return `${(hours / 24).toFixed(1)} 天`;
}

function safeList(archived: boolean): Plan[] {
  try {
    return list(archived);
  } catch {
    return [];
  }
}

const TOUCH_RESULTS = new Set(["reject", "adjust", "reverify", "selected", "free_text"]);

/**
 * Outcome-oriented scorecard across local active/archived plans and recent 30-day logs.
 * Strictly aggregated counts/rates — never exposes task titles, goals, paths, or reasons.
 */
export function scorecardReport(now = new Date()) {
  const active = safeList(false);
  const archived = safeList(true);
  const all = [...active, ...archived];
  if (!all.length) return "任务产出记分卡 · 暂无本地规划记录。";

  const completed = archived.filter((p) => p.status === "completed");
  const cancelled = archived.filter((p) => p.status === "cancelled");
  const closed = completed.length + cancelled.length;
  const lines: string[] = [
    "任务产出记分卡 · 本机规划与近 30 天日志",
    `任务总览：共 ${all.length} 个（进行中 ${active.length} · 已完成 ${completed.length} · 已取消 ${cancelled.length}）`,
  ];

  if (closed > 0) {
    const closeRate = Math.round((completed.length / closed) * 100);
    const overallRate = Math.round((completed.length / all.length) * 100);
    const lowHint = closed >= 2 && closeRate < 50 ? " ⚠️ 低于 50%，建议核查前期需求清晰度" : "";
    lines.push(`完成率：已结项中 ${completed.length}/${closed} (${closeRate}%) · 占全部 ${completed.length}/${all.length} (${overallRate}%)${lowHint}`);
  } else {
    lines.push("完成率：尚无已结项任务");
  }

  if (completed.length > 0) {
    const clean = completed.filter((p) => !p.acceptedGaps?.length).length;
    lines.push(`无遗留验收：${clean}/${completed.length} (${Math.round((clean / completed.length) * 100)}%)`);
  }

  const reviewed = all.filter((p) => p.reviews && p.reviews.length > 0);
  if (reviewed.length > 0) {
    let designRejects = 0;
    let planRejects = 0;
    for (const p of reviewed) {
      for (const r of p.reviews ?? []) {
        if (r.verdict !== "rejected") continue;
        if (r.stage === "design") designRejects++;
        else planRejects++;
      }
    }
    const totalRejects = designRejects + planRejects;
    const avgRejects = (totalRejects / reviewed.length).toFixed(2);
    lines.push(
      `审核驳回：共 ${totalRejects} 次（设计 ${designRejects} / 计划 ${planRejects}），均值 ${avgRejects} 次/任务（统计 ${reviewed.length} 个含审核任务）`,
    );
  }

  const rows = readRecentLogs(30, now);
  const touchesByPlan = new Map<string, number>();
  const plansInLogs = new Set<string>();
  for (const r of rows) {
    if (!r.plan) continue;
    plansInLogs.add(r.plan);
    if (r.event === "interaction" && TOUCH_RESULTS.has(r.result)) {
      touchesByPlan.set(r.plan, (touchesByPlan.get(r.plan) ?? 0) + 1);
    }
  }
  if (plansInLogs.size > 0) {
    const totalTouches = [...touchesByPlan.values()].reduce((a, b) => a + b, 0);
    const avgTouches = totalTouches / plansInLogs.size;
    const touchHint = avgTouches > 2 ? " ⚠️ 超过 2 次，可关注前期澄清与范围切分" : "";
    lines.push(`人工介入（近 30 天）：均值 ${avgTouches.toFixed(2)} 次/任务（${plansInLogs.size} 个任务共 ${totalTouches} 次交互纠偏/问答）${touchHint}`);
  }

  const durations = completed
    .filter((p) => typeof p.created === "number" && p.updated >= p.created)
    .map((p) => p.updated - (p.created as number));
  if (durations.length > 0) {
    const avgMs = durations.reduce((a, b) => a + b, 0) / durations.length;
    lines.push(`平均结项周期：${formatDuration(avgMs)}（统计 ${durations.length} 个带创建时间任务）`);
  }

  const warpRows = rows.filter((r) => r.event === "warp");
  if (warpRows.length > 0) {
    const okCount = warpRows.filter((r) => r.result === "ok").length;
    const failCount = warpRows.length - okCount;
    const totalTokens = warpRows.reduce((sum, r) => sum + (r.metrics?.totalTokens ?? 0), 0);
    const totalCost = warpRows.reduce((sum, r) => sum + (r.metrics?.cost ?? 0), 0);
    const warpDurations = warpRows
      .map((r) => r.metrics?.durationMs)
      .filter((v): v is number => typeof v === "number" && v >= 0);
    const avgDur = warpDurations.length
      ? ` · 平均耗时 ${Math.round(warpDurations.reduce((a, b) => a + b, 0) / warpDurations.length / 1000)}s`
      : "";
    const tokenPart = totalTokens > 0 ? ` · 累计 ${totalTokens.toLocaleString("en-US")} tokens` : "";
    const costPart = totalCost > 0 ? ` · 估算 $${totalCost.toFixed(4)}` : "";
    lines.push(
      `多 Agent 协作（近 30 天）：共 ${warpRows.length} 次（正常 ${okCount} / 异常 ${failCount}${avgDur}${tokenPart}${costPart}）`,
    );
  }

  return lines.join("\n");
}
