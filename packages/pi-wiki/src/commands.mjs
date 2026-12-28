import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseScope } from "./entry.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const WORKFLOW_PROMPTS_DIR = path.resolve(__dirname, "../templates/prompts");

export const WIKI_SUBCOMMANDS = Object.freeze([
  // AI workflows (6)
  {
    name: "ask",
    group: "ai",
    usage: "/wiki ask <问题>",
    summary: "[AI] 先查活 Wiki 带引用综合回答，按需补读源码并提议 File-Back",
  },
  {
    name: "save",
    group: "ai",
    usage: "/wiki save [主题]",
    summary: "[AI] 沉淀指定主题，或留空复盘本轮会话/调研",
  },
  {
    name: "finish",
    group: "ai",
    usage: "/wiki finish [taskId|任务路径]",
    summary: "[AI] 结项审阅、多页级联收敛并封存活跃任务（默认当前绑定任务）",
  },
  {
    name: "ingest",
    group: "ai",
    usage: "/wiki ingest [URL|raw/路径|外部路径|粘贴内容]",
    summary: "[AI] 采集线上资料进 raw/，或只读吸收 raw/ 原件与外部历史文档编译入库",
  },
  {
    name: "onboard",
    group: "ai",
    usage: "/wiki onboard [路径|项目|域] [聚焦说明] [--force]",
    summary: "[AI] 扫描仓库/子模块/业务域，生成或增量刷新导航卡",
  },
  {
    name: "clean",
    group: "ai",
    usage: "/wiki clean [仓库|域|scope]",
    summary: "[AI] 全面体检（漂移/僵尸任务/垃圾 + 语义矛盾/漏链/合成建议）并安全清理",
  },
  // Local zero-token tools (10)
  {
    name: "status",
    group: "local",
    usage: "/wiki [status]",
    summary: "[本地] 查看当前仓路由、活跃任务、待吸收 raw 与健康预警（默认）",
  },
  {
    name: "search",
    group: "local",
    usage: "/wiki search <关键词>",
    summary: "[本地] 本地 BM25 / 实体 / 能力秒搜",
  },
  {
    name: "show",
    group: "local",
    usage: "/wiki show [仓库|域|标题|路径]",
    summary: "[本地] 终端阅读条目或项目/域 _overview.md 正文（默认当前仓）",
  },
  {
    name: "open",
    group: "local",
    usage: "/wiki open [仓库|域|标题|路径]",
    summary: "[本地] 获取本地绝对路径与 Obsidian 跳转链接（默认当前仓）",
  },
  {
    name: "tasks",
    group: "local",
    usage: "/wiki tasks [active|archived|all|use|unbind|reopen]",
    summary: "[本地] 查看活跃/归档任务，或切换/解绑/复活任务（默认 active）",
  },
  {
    name: "cancel",
    group: "local",
    usage: "/wiki cancel [taskId] [取消原因]",
    summary: "[本地] 0-Token 快捷取消当前绑定或指定活跃任务并归档（不污染正式库）",
  },
  {
    name: "raw",
    group: "local",
    usage: "/wiki raw",
    summary: "[本地] 列出 raw/ 不可变原始资料及吸收状态",
  },
  {
    name: "guard",
    group: "local",
    usage: "/wiki guard [status|off|warn|block]",
    summary: "[本地] 查看或临时调整当前会话的业务仓 Markdown 写护栏模式",
  },
  {
    name: "trash",
    group: "local",
    usage: "/wiki trash [list|restore <trashPath>]",
    summary: "[本地] 0-Token 查看或恢复 .wiki/trash/ 回收站中的条目/任务",
  },
  {
    name: "check",
    group: "local",
    usage: "/wiki check [仓库|域|scope] [--fix]",
    summary: "[本地] 一站式体检（静态 L001–L028 + 语义图谱线索，支持 --fix）",
  },
  {
    name: "scan",
    group: "local",
    usage: "/wiki scan [本地路径] [--force]",
    summary: "[本地] 静态秒扫代码仓骨架与 Git 增量/防漂移状态",
  },
  {
    name: "init",
    group: "local",
    usage: "/wiki init [schema|local] [--force]",
    summary: "[本地] 初始化库级 _schema.md+raw/（默认 schema）或随仓 .wiki/（local）",
  },
  {
    name: "stats",
    group: "local",
    usage: "/wiki stats [7d|30d|90d|all]",
    summary: "[本地] 查看使用日志统计（检索命中率、零命中缺口、阅读覆盖、省流率与护栏拦截）",
  },
  {
    name: "help",
    group: "local",
    usage: "/wiki help",
    summary: "[本地] 显示全部 /wiki 子命令分组速查卡",
  },
]);

export const AI_SUBCOMMANDS = new Set(
  WIKI_SUBCOMMANDS.filter((c) => c.group === "ai").map((c) => c.name)
);

const SUBCOMMAND_ALIASES = Object.freeze({
  absorb: "ingest",
  overview: "show",
  "init-schema": "init",
  "init-local": "init",
  "-h": "help",
  "--help": "help",
});

const KNOWN_FLAGS = new Set(["--fix", "--force", "--all", "--archived", "--active", "--help", "-h"]);

/**
 * Tokenize command arguments preserving simple quoted strings ("..." or '...').
 */
export function tokenizeArgs(rawArgs) {
  const input = String(rawArgs || "").trim();
  if (!input) return [];
  const tokens = [];
  let cur = "";
  let quote = null;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (cur.length > 0) {
        tokens.push(cur);
        cur = "";
      }
      continue;
    }
    cur += ch;
  }
  if (cur.length > 0) tokens.push(cur);
  return tokens;
}

/**
 * Parse `/wiki <subcommand> [positionals...] [--flags...]` with order-independent flags
 * and silent backward-compatible aliases.
 */
export function parseWikiCommand(rawArgs) {
  const rawTokens = tokenizeArgs(rawArgs);
  if (rawTokens.length === 0) {
    return { sub: "status", rawSub: "", positionals: [], flags: new Set(), rest: "" };
  }

  const rawSub = rawTokens[0].toLowerCase();
  const restTokens = rawTokens.slice(1);
  const flags = new Set();
  const positionals = [];

  for (const tok of restTokens) {
    if (KNOWN_FLAGS.has(tok.toLowerCase())) {
      flags.add(tok.toLowerCase());
    } else {
      positionals.push(tok);
    }
  }

  if (rawSub === "init-schema") {
    return {
      sub: "init",
      rawSub,
      positionals: ["schema", ...positionals],
      flags,
      rest: ["schema", ...positionals].join(" ").trim(),
    };
  }
  if (rawSub === "init-local") {
    return {
      sub: "init",
      rawSub,
      positionals: ["local", ...positionals],
      flags,
      rest: ["local", ...positionals].join(" ").trim(),
    };
  }

  const canonical = SUBCOMMAND_ALIASES[rawSub] || rawSub;
  return {
    sub: canonical,
    rawSub,
    positionals,
    flags,
    rest: positionals.join(" ").trim(),
  };
}

/**
 * Human-friendly scope resolver:
 * Accepts `repo:foo`, `domain:bar`, `global`, `.` (current repo), or bare repo/domain names (`foo`, `bar`).
 */
export function resolveSmartScope(rawTarget, loadedLibs = [], env = {}) {
  const clean = String(rawTarget || "").trim();
  if (!clean || clean.toLowerCase() === "all") return null;
  if (clean === "." || clean === "./") {
    return env.currentRepo ? `repo:${env.currentRepo}` : null;
  }
  if (parseScope(clean)) return clean;

  const lower = clean.toLowerCase();
  let matchedDomain = null;
  let matchedRepo = null;
  for (const libObj of loadedLibs || []) {
    for (const entry of Object.values(libObj.index?.entries || {})) {
      const ps = parseScope(entry.scope);
      if (!ps) continue;
      if (ps.kind === "domain" && ps.name.toLowerCase() === lower) {
        matchedDomain = ps.raw;
      } else if (ps.kind === "repo" && ps.name.toLowerCase() === lower) {
        matchedRepo = ps.raw;
      }
    }
  }
  if (matchedDomain) return matchedDomain;
  if (matchedRepo) return matchedRepo;

  const knownDomains = env.config?.knownDomains || {};
  for (const dom of Object.keys(knownDomains)) {
    if (dom.toLowerCase() === lower) return `domain:${dom}`;
  }
  if (env.currentRepo && env.currentRepo.toLowerCase() === lower) {
    return `repo:${env.currentRepo}`;
  }
  return `repo:${clean}`;
}

function loadWorkflowTemplate(name) {
  const filePath = path.join(WORKFLOW_PROMPTS_DIR, `${name}.md`);
  if (!fs.existsSync(filePath)) {
    throw new Error(`Workflow template not found: '${name}.md'`);
  }
  return fs.readFileSync(filePath, "utf8").trim();
}

const interaction = [
  "需要选择或确认时，使用 `ask_user_question`，以完整路径和动作区分候选，固定选项设 `allowOther: false`。",
  "工具不可用时改用文字明确询问；用户取消则停止，不重复提问。规划内沿用 pi-plan 的确认入口。",
  "候选选择不代表批准写入。需审批时展示当前清单，单独询问确认、调整或取消；调整后重新展示并确认，取消不写入。",
].join("");

function renderTemplate(template, vars) {
  if (template.includes("{{INTERACTION}}")) vars = { ...vars, INTERACTION: interaction };
  return template.replace(/\{\{([A-Z0-9_]+)\}\}/g, (_m, key) =>
    key in vars ? String(vars[key]) : ""
  );
}

/**
 * Build the expanded LLM prompt for any of the 6 AI subcommands (`ask`, `save`, `finish`, `ingest`, `onboard`, `clean`).
 */
export function buildWorkflowPrompt(parsed, { env = {}, loadedLibs = [] } = {}) {
  const { sub, positionals, flags, rest } = parsed;

  if (sub === "ask") {
    if (!rest) {
      return { ok: false, error: "Usage: /wiki ask <要查询、对比或综合分析的问题>" };
    }
    const text = renderTemplate(loadWorkflowTemplate("ask"), { QUERY: rest });
    return { ok: true, prompt: text, label: `ask: ${rest.slice(0, 40)}` };
  }

  if (sub === "save") {
    const topicDesc = rest || "复盘本次会话全部有长期价值的结论";
    const text = renderTemplate(loadWorkflowTemplate("save"), { TOPIC_DESC: topicDesc });
    return { ok: true, prompt: text, label: rest ? `save: ${rest}` : "save (session review)" };
  }

  if (sub === "finish") {
    const target = positionals[0] || "";
    const text = renderTemplate(loadWorkflowTemplate("finish"), {
      TASK_DESC: target || "（留空：默认当前绑定/唯一活跃任务）",
      TASK_ARG: target ? `{ taskId: ${JSON.stringify(target)} }` : "{}",
    });
    return { ok: true, prompt: text, label: target ? `finish: ${target}` : "finish" };
  }

  if (sub === "ingest") {
    const target = rest || "";
    const isUrl = /^https?:\/\//i.test(target);
    const sourceDesc = !target
      ? "（留空：先列出 raw/ 下全部待吸收原件供我选择）"
      : isUrl
        ? `线上链接 ${target}（先抓取/提取正文并用 wiki_raw_save 落 raw/，再按用户意愿囤档或编译入库）`
        : target;
    const text = renderTemplate(loadWorkflowTemplate("ingest"), {
      SOURCE_DESC: sourceDesc,
      SOURCE_JSON: target ? JSON.stringify(target) : '"<用户选定的路径>"',
    });
    return { ok: true, prompt: text, label: target ? `ingest: ${target}` : "ingest (list raw)" };
  }

  if (sub === "onboard") {
    const target = positionals[0] || "";
    const focus = positionals.slice(1).join(" ").trim();
    const force = flags.has("--force");
    const text = renderTemplate(loadWorkflowTemplate("onboard"), {
      TARGET_DESC: target || "当前工作目录",
      FOCUS_DESC: focus || "无",
      FORCE_NOTE: force ? "；已开启 `--force` 全量刷新（请传 `forceFull: true` 给 `wiki_scan`）" : "",
    });
    return { ok: true, prompt: text, label: target ? `onboard: ${target}` : "onboard (cwd)" };
  }

  if (sub === "clean") {
    const smartScope = rest ? resolveSmartScope(rest, loadedLibs, env) : null;
    const text = renderTemplate(loadWorkflowTemplate("clean"), {
      SCOPE_DESC: smartScope || "全库",
      GC_ARGS: smartScope ? `{ mode: "scan", scope: ${JSON.stringify(smartScope)} }` : `{ mode: "scan" }`,
    });
    return { ok: true, prompt: text, label: smartScope ? `clean: ${smartScope}` : "clean (all)" };
  }

  return { ok: false, error: `Unknown AI workflow subcommand: '${sub}'` };
}

/**
 * Autocomplete provider for `pi.registerCommand("wiki", { getArgumentCompletions })`.
 */
export function getWikiCommandCompletions(prefix) {
  const raw = String(prefix || "");
  const hasSpace = /\s/.test(raw);

  if (!hasSpace) {
    const q = raw.trim().toLowerCase();
    const matches = WIKI_SUBCOMMANDS.filter((c) => !q || c.name.startsWith(q)).map((c) => ({
      value: c.name,
      label: c.name,
      description: c.summary,
    }));
    return matches.length > 0 ? matches : null;
  }

  // Second-level completions for common subcommands
  const parts = raw.split(/\s+/);
  const sub = (parts[0] || "").toLowerCase();
  const argPrefix = (parts[parts.length - 1] || "").toLowerCase();
  const basePrefix = parts.slice(0, -1).join(" ");

  const secondLevelMap = {
    init: [
      { arg: "schema", desc: "初始化库级 _schema.md 与 raw/（默认）" },
      { arg: "local", desc: "在当前仓启用随仓 .wiki/" },
      { arg: "--force", desc: "强制覆盖已有 _schema.md" },
    ],
    tasks: [
      { arg: "active", desc: "进行中的活跃任务（默认）" },
      { arg: "archived", desc: "已归档/已取消任务" },
      { arg: "all", desc: "全部任务" },
      { arg: "use", desc: "绑定指定活跃任务到当前会话（/wiki tasks use <taskId>）" },
      { arg: "unbind", desc: "解除当前会话绑定的任务" },
      { arg: "reopen", desc: "从 archive 复活已归档/取消任务（/wiki tasks reopen <taskId>）" },
    ],
    guard: [
      { arg: "status", desc: "查看当前会话写护栏状态（默认）" },
      { arg: "off", desc: "本会话临时关闭业务仓 Markdown 写护栏" },
      { arg: "warn", desc: "本会话降级为仅提示不拦截" },
      { arg: "block", desc: "本会话恢复严格拦截模式" },
    ],
    trash: [
      { arg: "list", desc: "列出 .wiki/trash/ 回收站内容（默认）" },
      { arg: "restore", desc: "恢复回收站条目或任务（/wiki trash restore <trashPath>）" },
    ],
    check: [{ arg: "--fix", desc: "安全备份并自动修复可修复规则 + 重写双链" }],
    onboard: [{ arg: "--force", desc: "跳过 Clean No-Op，强制全量复核" }],
    scan: [{ arg: "--force", desc: "忽略增量基线，执行全量扫描" }],
    stats: [
      { arg: "7d", desc: "最近 7 天使用统计" },
      { arg: "30d", desc: "最近 30 天使用统计（默认）" },
      { arg: "90d", desc: "最近 90 天使用统计" },
      { arg: "all", desc: "全部历史使用统计" },
    ],
  };

  const options = secondLevelMap[sub];
  if (!options) return null;
  const filtered = options
    .filter((o) => !argPrefix || o.arg.startsWith(argPrefix))
    .map((o) => ({
      value: `${basePrefix} ${o.arg}`,
      label: o.arg,
      description: o.desc,
    }));
  return filtered.length > 0 ? filtered : null;
}

export function formatWikiHelp() {
  const aiLines = WIKI_SUBCOMMANDS.filter((c) => c.group === "ai").map(
    (c) => `  ${c.usage.padEnd(40)} ${c.summary.replace(/^\[AI\]\s*/, "")}`
  );
  const localLines = WIKI_SUBCOMMANDS.filter((c) => c.group === "local").map(
    (c) => `  ${c.usage.padEnd(40)} ${c.summary.replace(/^\[本地\]\s*/, "")}`
  );
  return [
    "pi-wiki 统一命令速查（单入口 /wiki <子命令>）：",
    "",
    "【AI 工作流（触发 Agent 编译/问答/整理）】",
    ...aiLines,
    "",
    "【本地速查与运维（0 Token 瞬间返回）】",
    ...localLines,
    "",
    "提示：目标参数支持直接写仓库名/域名/`.`; 旧别名 lint / insights / overview / absorb / init-schema / init-local 仍静默兼容。",
  ].join("\n");
}
