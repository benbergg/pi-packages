import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { estimateTokens, SettingsManager, truncateHead, type ExtensionAPI, type ExtensionCommandContext, type ExtensionContext, type ExtensionToolContext, type ToolCallEvent } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  PI_EVENTS,
  PROTOCOL_VERSION,
  queryWarpCapabilities,
  type CloseAdvisoryEvent,
  type PlanSnapshot,
  type WarpAbortedEvent,
  type WarpDispatchedEvent,
  type WarpPolicySnapshot,
  type WarpReportedEvent,
} from "../../pi-protocol/index.ts";
import {
  readPlanSettings,
  resolveReviewModelConfig,
  resolveWikiDocPath,
  resolveWikiGlobalRoot,
  settingsPath,
  type PlanSettings,
} from "../src/config.ts";
import {
  clearAdvisoryState,
  loadAdvisoryState,
  saveAdvisoryState,
} from "../src/runtime/advisory-store.ts";
import {
  evaluateGovernanceBudget,
  formatCapabilityGrant,
  formatNormalizedVerdictBanner,
  formatUnstructuredReviewReminder,
  normalizeReviewVerdict,
  resolveGovernancePolicy,
  shouldStageCompact,
  type CapabilityGrant,
} from "../src/governance.ts";
import {
  evaluateToolCall,
  PLAN_TOOLS,
  RESEARCH_FORBIDDEN_TOOLS,
} from "../src/runtime/tool-guard.ts";
import type {
  AdvisoryGrant,
  AdvisoryMemberState,
  DeepReviewGrant,
  ExecutionGrant,
  PlanSessionState,
  ResearchGrant,
} from "../src/runtime/session-state.ts";
import {
  archive,
  atomic,
  awaitDesignApproval,
  hasCurrentProposal,
  canResumeReviewFix, canApprove,
  canStart,
  childrenOf,
  childResults,
  canSimplify,
  create,
  createChild,
  depths,
  depthLabels,
  statusLabels,
  dir,
  findPlan,
  isBugfix,
  kinds,
  list,
  load,
  localDocument,
  needsDesign,
  phase,
  recordReview,
  root,
  save,
  summary,
  syncChildCompletionToParent,
  text,
  writable,
  type Plan,
  type ReviewStage,
  type Workflow,
} from "../src/state.ts";
import { createChoices } from "../src/choice.ts";
import { acceptanceHint, executionHandoff, record, recordSchema, reviewOnly, verifiedSummary } from "../src/record.ts";
import { confirmsDesign, designConfirmationWithNote, executionRequestWithNote, explicit, instructions, readOnly } from "../src/policy.ts";
import { category, logEvent, logWarpEvent, recentReport, scorecardReport, sessionReport } from "../src/diagnostics.ts";
import { findStaleVerifiedMilestones, captureWorkspaceDiffBaseline, collectWorkspaceDiffText, computeWorkspaceDiffFingerprint, formatAcceptanceCard, scanWorkspaceDiff, type WorkspaceDiffScan } from "../src/risk.ts";
import { planningFiles, describeClose, previewClose, resolveClose, capability, checkWiki, pickWiki, referencesTask, requireWiki, wiki, WikiWriter } from "../src/wiki.ts";
import { runWebReview } from "../src/web-review.ts";
import { pendingDocs, findMissingMilestones, isPlanStale, lintPlanDocument, lintReadability } from "../src/quality.ts";

import {
  buildDeepReviewBrief,
  buildDeepReviewDispatchPrompt,
  formatReviewModelConfig,
  parseReviewModelSpec,
  review,
  REVIEW_THINKING_LEVELS,
  type DeepReviewModelConfig,
  type DeepReviewStage,
  type ReviewThinkingLevel,
} from "../src/review.ts";
import {
  buildAdvisorBrief,
  resolveAdvisorModels,
  buildAdvisoryDispatchPrompt,
  buildDynamicCompositionPrompt,
  buildSingleSessionAdvisoryPrompt,
  loadProjectAdvisors,
  normalizeAdvisors,
  type AdvisoryMode,
  type AdvisorSpec,
} from "../src/advisory.ts";
import {
  auditConvergence,
  extractReportLedger,
  formatConvergenceAuditWarning,
  type ExtractedLedger,
} from "../src/ledger.ts";
const key = "pi-plan";
const planHandoff = "读取已确认的技术方案，编写并提交实施计划。批准执行前保持只读，propose 必须提供 scope 说明批准后的执行范围与边界，审核通过即直接进入执行。";
const researchForbidden = RESEARCH_FORBIDDEN_TOOLS;
const tools: string[] = [...PLAN_TOOLS];
const guides = {
  discovery: "discovery.md",
  research: "research.md",
  design: "technical-design.md",
  plan: "implementation-plan.md",
};
const common = { defaultActive: false, executionMode: "sequential", exposure: "model-only" } as const;
function output(value: string) {
  const part = truncateHead(value);
  return {
    content: [
      { type: "text" as const, text: part.content + (part.truncated ? "\n（已截断，请按章节读取）" : "") },
    ],
    details: undefined,
  };
}
function label(p: Plan) {
  if (p.taskName) return p.taskName;
  const firstLine = p.goal.split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? p.goal;
  const cleaned = firstLine
    .replace(/^#{1,6}\s*/, "")
    .replace(/^(?:[-*+]\s+|\d+[.)、]\s+)/, "")
    .replace(/^(?:目标|需求|任务|主题)\s*[：:]\s*/, "")
    .replace(/\s+/g, " ")
    .trim();
  return (cleaned || p.goal.replace(/\s+/g, " ").trim()).slice(0, 38);
}
function allowsResearchTool(granted: Set<string>, name: string) {
  if (granted.has(name)) return true;
  for (const tool of granted) {
    if (tool.startsWith("mcp__") && name.startsWith(`${tool}__`)) return true;
  }
  return false;
}
const teamNotice = "含成员协作：可开 Tab、建工作树、派工和沟通，主控可按授权范围将预览选定的文件写入主工作区，可能产生额外模型费用。共享目录只读，独立工作树可开发。按任务阶段和工具类别授权，不隔离 Shell、绝对路径、网络或费用。";
const l3ReviewRequired = 'L3 范围须先提交正式实施计划审核，未授权。请重议计划，涉及安全或契约变更先确认设计。';
function requiresFormalPlan(p: Plan, grantSpec: CapabilityGrant | undefined) {
  return !p.documents.plan && resolveGovernancePolicy({ ...p, grantSpec }).tier === 'L3';
}

function executionTitle(
  p: Plan,
  cwd: string,
  scope: string,
  collaboration = p.collaboration,
  grantSpec: CapabilityGrant | undefined = p.grantSpec,
) {
  if (requiresFormalPlan(p, grantSpec)) throw new Error(l3ReviewRequired);
  const grantLine = grantSpec ? `结构化权限边界：${formatCapabilityGrant(grantSpec)}` : undefined;
  return [`执行计划 · ${label(p)}`, `工作目录：${cwd}`, `范围与影响：${scope}`, ...(grantLine ? [grantLine] : []), ...(collaboration ? [teamNotice] : []),
    ...proposalLines(p)].join("\n");
}
async function checkDocumentCoverage(ctx: ExtensionToolContext, p: Plan) {
  const change = p.changes?.at(-1);
  if (!change || change.proposed || change.target === 'patch' || (!p.hasExecuted && !p.milestones.some(m => m.evidence || m.outcome))) return;
  const files = await planningFiles(ctx, p);
  const missing = files.filter(f => !change.documents.some(d => d.docPath === f.path));
  if (missing.length) throw new Error('正式重议请先用 checkpoint(docImpact) 补登记章节或 unchangedReason：' + missing.map(f => f.path).join('、'));
}

function proposalLines(p: Plan) {
  if (p.validation && p.milestones.length === 1) return [`验证：${p.validation}`];
  const change = p.changes?.at(-1);
  if (!change?.proposed) return p.milestones.filter(m => !m.evidence).map(m => `• ${m.name}`);
  return [change.reason, ...p.milestones.map(m => `${change.added.includes(m.name) ? '新增' : change.affected.includes(m.name) ? '复验' : '保留'}：${m.name}`), ...change.dropped.map(n => `移除：${n}`),
    ...(p.milestones.every(m => m.evidence) ? ['确认后直接待验收，不授予写权限'] : [])];
}
function ready(p: Plan) {
  if (!writable(p)) throw new Error(`当前规划${phase(p)}，不可继续执行或改写；如需补修请先使用 /plan reopen 退回待验收或新建规划`);
  if (p.status === "design_pending") throw new Error(`请先确认技术方案。${p.next}`);
  if (!canStart(p) && !canResumeReviewFix(p)) throw new Error("请先解决待决问题并提交包含未完成里程碑的实施计划");
}

export default function planExtension(pi: ExtensionAPI) {
  const choices = createChoices(pi);
  const { choose, confirmAction, askQuestion, askQuestions, selectTask } = choices;
  let current: Plan | undefined;
  let grant: ExecutionGrant | undefined;
  let researchGrant: ResearchGrant | undefined;
  let advisoryGrant: AdvisoryGrant | undefined;
  let deepReviewGrant: DeepReviewGrant | undefined;
  function pendingAdvisoryMembers(): string[] {
    if (!advisoryGrant) return [];
    const pending: string[] = [];
    for (const [memberName, state] of advisoryGrant.members) {
      if (state.status === "dispatched") pending.push(memberName);
    }
    return pending;
  }
  let executing = false,
    picking = false,
    collapsed = false;
  let closing = false,
    previewed = false,
    previewOps: string | undefined,
    reviewRequested = false;
  let justArchived = false;
  let archiveScopeAskedThisTurn = false;
  let askCountThisTurn = 0;
  let gateBlockedThisTurn = false;
  let bypassWikiConfirmedThisTurn = false;
  let checkingWiki = false;
  let declinedWiki = false;
  let restoreError: string | undefined;
  let pendingSessionSwitch: { planId: string; kickoff?: string } | undefined;
  let added: string[] = [];
  let hiddenAsk = false;
  const latestPlanContent = new Map<string, string>();
  const writer = new WikiWriter();
  const settings = settingsPath();
  const readSettings = readPlanSettings;
  const autoWiki = () => readSettings().wiki !== false;
  const autoCompact = () => readSettings().compact !== false;
  const autoReview = () => readSettings().autoReview !== false;
  const hasWarp = () => queryWarpCapabilities(pi.events).available || pi.getAllTools().some((t) => t.name === "agent_spawn");
  function reviewModelConfig(): DeepReviewModelConfig {
    return resolveReviewModelConfig(readSettings());
  }
  function deepReviewOptionLabel(): string {
    const cfg = reviewModelConfig();
    const hint = cfg.model || cfg.thinking ? `，${formatReviewModelConfig(cfg)}` : "";
    return `深度源码评审（Warp 只读成员${hint}）`;
  }
  function availableExternalTools(): string[] {
    const builtin = new Set([
      ...tools,
      ...researchForbidden,
      "bash",
      "read",
      "find",
      "grep",
      "ls",
      "codegraph",
      "ask_user_question",
      "agent_list",
      "agent_changes",
      "agent_close",
      "agent_abort",
      "agent_report",
    ]);
    const seen = new Set<string>();
    const out: string[] = [];
    for (const t of pi.getAllTools()) {
      const name = t.name;
      if (builtin.has(name) || name.startsWith("wiki_")) continue;
      if (readOnly({ toolName: name, input: {} } as ToolCallEvent)) continue;
      const parts = name.split("__");
      const normalized = parts[0] === "mcp" && parts.length >= 3 ? `mcp__${parts[1]}` : name;
      if (readOnly({ toolName: normalized, input: {} } as ToolCallEvent)) continue;
      if (seen.has(normalized)) continue;
      seen.add(normalized);
      out.push(normalized);
      if (out.length >= 12) break;
    }
    return out;
  }
  function closeAdvisory(planId: string, strict: boolean) {
    const names = [...(advisoryGrant?.members ?? [])].filter(([, m]) => m.taskId).map(([name]) => name);
    clearAdvisoryState(planId, strict);
    advisoryGrant = undefined;
    if (names.length) {
      const event: CloseAdvisoryEvent = { protocolVersion: PROTOCOL_VERSION, names };
      pi.events.emit(PI_EVENTS.CLOSE_ADVISORY, event);
    }
  }

  function requireNewAdvisory() {
    if (advisoryGrant) throw new Error("已有会诊授权，请先等待在途成员回报并用 finish_advisory 收尾，再申请新阵容。");
  }

  async function confirmAdvisory(
    ctx: ExtensionContext, p: Plan, advisors: AdvisorSpec[], scope: string,
    mode: AdvisoryMode, source: "项目配置" | "动态定制", tools: string[] = [],
  ): Promise<string | undefined> {
    requireNewAdvisory();
    const single = () => buildSingleSessionAdvisoryPrompt(p, advisors, scope, mode);
    const research = mode === "research";
    const action = research ? "scout" : "advisory";
    if (!hasWarp() || !ctx.hasUI) {
      logEvent(ctx, p, "interaction", action, "fallback_single");
      return `${!hasWarp() ? "当前未加载 pi-warp" : "当前无交互界面"}，未授权派工。\n${single()}`;
    }
    const approve = advisors.length === 1 ? "允许单人只读研究（Warp）" : research ? "允许并发前沿调研团（Warp 只读成员）" : "允许并发专家会诊（Warp 只读成员）";
    const local = "改为当前会话只读研究";
    const pick = "指定 1 位项目专家";
    const resolved = resolveAdvisorModels(advisors, reviewModelConfig(), ctx.modelRegistry.getAvailable(), ctx.model, source === "动态定制");
    const labels = resolved.map(({ spec: a, source: origin }) => {
      const model = a.model ? `${a.provider}/${a.model}（${origin}）` : origin;
      return `• ${a.role} (${a.name}) — ${a.focus}${a.inputs?.length ? ` · 入口：${a.inputs[0]}` : ""} · ${model} · thinking：${a.thinking ?? "使用默认，不显式覆盖"}`;
    });
    const title = [
      `${research ? "前沿调研" : "专家会诊"} · ${label(p)}`, `工作目录：${ctx.cwd}`, `研究范围：${scope}`,
      `${source} · ${advisors.length} 位 · 默认模型与覆盖见各成员`,
      ...labels, ...(tools.length ? [`透传外部只读工具：${tools.join("、")}`] : []),
      "共享目录只读，禁止写文件、建工作树或运行 Shell。仅追问已批准成员，派工会产生额外模型调用费用。",
    ].join("\n");
    const canPick = source === "项目配置" && !research && advisors.length > 1;
    const choice = await choose(ctx, title, [approve, ...(canPick ? [pick] : []), local], "permission");
    if (current !== p) throw new Error("规划已变化，请重新核对");
    if (canPick && choice === pick) {
      const picked = await choose(ctx, "选择参与会诊的只读专家", labels);
      if (!picked) return;
      return confirmAdvisory(ctx, p, [advisors[labels.indexOf(picked)]], scope, mode, source, tools);
    }
    logEvent(ctx, p, "interaction", action, choice === approve ? "approve" : choice === local ? "single_session" : "cancel");
    if (choice === local) return single();
    if (choice !== approve) return;
    requireNewAdvisory();
    return grantAdvisory(ctx, p, resolved.map(item => item.spec), scope, mode, tools);
  }

  function grantAdvisory(
    ctx: ExtensionContext,
    p: Plan,
    advisors: AdvisorSpec[],
    scope: string,
    mode: AdvisoryMode = "advisory",
    allowedTools: string[] = [],
  ): string {
    const cleanTools = allowedTools.filter((t) => t.trim() && !researchForbidden.has(t));
    const kindLabel = mode === "research" ? "前沿技术只读调研团" : "规划期只读专家会诊";
    const members = new Map<string, AdvisoryMemberState>();
    for (const advisor of advisors) {
      members.set(advisor.name, {
        spec: advisor,
        brief: buildAdvisorBrief(p, advisor, scope, mode, cleanTools, advisors),
        status: "approved",
      });
    }
    advisoryGrant = {
      strictModelArgs: true,
      cwd: ctx.cwd,
      mode,
      scope: `${kindLabel}（${label(p)}）：${scope}；仅允许共享目录只读分析${cleanTools.length ? `及已批准只读工具（${cleanTools.join("、")}）` : ""}，禁止修改文件、创建工作树或运行 Shell`,
      names: new Set(advisors.map((a) => a.name)),
      tools: new Set(cleanTools),
      members,
      barrier: advisors.length > 1,
    };
    saveAdvisoryState(p.id, advisoryGrant);
    return buildAdvisoryDispatchPrompt(p, advisors, scope, mode, cleanTools);
  }
  function grantDeepReview(
    ctx: ExtensionContext,
    p: Plan,
    stage: DeepReviewStage,
    autoMode = false,
    incremental = false,
    hasExecutionGrant = false,
  ): string {
    const replanFocus = stage !== "execution" ? p.replanFocus : undefined;
    const stageText = stage === "execution" ? (incremental ? "实施结果增量复审" : "实施结果 Code Review") : stage === "plan" ? "实施计划" : "技术方案";
    deepReviewGrant = {
      cwd: ctx.cwd,
      scope: `只读深度源码评审（${stageText}：${label(p)}），仅允许共享目录只读核验，禁止修改文件、创建工作树或运行 Shell`,
      brief: buildDeepReviewBrief(p, stage, { incremental, replanFocus }),
      stage,
      baseDesignVersion: stage === "design" ? p.designVersion : undefined,
    };
    return buildDeepReviewDispatchPrompt(p, stage, reviewModelConfig(), {
      autoMode,
      incremental,
      hasExecutionGrant,
      replanFocus,
      launchMode: readSettings().reviewLaunchMode,
    });
  }
  function shouldAutoReview(p: Plan, stage: DeepReviewStage, cwd?: string): boolean {
    if (!autoReview() || !hasWarp() || managedMember) return false;
    const gov = resolveGovernancePolicy(p);
    if (stage !== "execution") {
      if (gov.maxDesignPlanReviews <= 0) return false;
      const isReplanDesign = stage === "design" && Boolean(p.replanFocus);
      if (isReplanDesign) {
        if (!gov.allowReplanAutoReview || gov.maxReplanDesignReviews <= 0) return false;
        const replanDesignCount = p.governance?.replanDesignReviewCount ?? 0;
        if (replanDesignCount >= gov.maxReplanDesignReviews) return false;
      } else {
        const totalDesignPlan =
          p.governance?.autoReviewCount ??
          ((p.autoReviewRounds?.design ?? 0) + (p.autoReviewRounds?.plan ?? 0));
        if (totalDesignPlan >= gov.maxDesignPlanReviews) return false;
        if (p.replanFocus && !gov.allowReplanAutoReview) return false;
        if (p.hasExecuted && p.replanFocus && (p.autoReviewRounds?.[stage] ?? 0) >= 2) return false;
      }
    } else if (!gov.allowExecutionAutoReview) {
      return false;
    }
    if (!p.autoReviewed?.[stage]) return true;
    if (stage === "execution" && cwd && p.executionReviewFingerprint) {
      const currentFp = computeWorkspaceDiffFingerprint(cwd);
      return Boolean(currentFp && currentFp !== p.executionReviewFingerprint);
    }
    return false;
  }
  function triggerAutoReview(ctx: ExtensionContext, p: Plan, stage: DeepReviewStage): string {
    const next = structuredClone(p);
    const incremental = stage === "execution" && Boolean(p.autoReviewed?.execution);
    next.autoReviewed = { ...next.autoReviewed, [stage]: true };
    if (stage !== "execution") {
      next.autoReviewRounds = {
        ...next.autoReviewRounds,
        [stage]: (next.autoReviewRounds?.[stage] ?? 0) + 1,
      };
      const isReplanDesign = stage === "design" && Boolean(p.replanFocus);
      next.governance = {
        ...(next.governance ?? {}),
        autoReviewCount: (next.governance?.autoReviewCount ?? 0) + 1,
        ...(isReplanDesign
          ? { replanDesignReviewCount: (next.governance?.replanDesignReviewCount ?? 0) + 1 }
          : {}),
      };
    }
    if (stage === "execution") {
      const fp = computeWorkspaceDiffFingerprint(ctx.cwd);
      if (fp) next.executionReviewFingerprint = fp;
      next.next = `先核对本轮评审及处置情况。处理完成后：${acceptanceHint(next, fp)}`;
      next.executionReviewRound = (next.executionReviewRound ?? 0) + 1;
    }
    const keepExecutionForReviewFix = stage === "execution" && grant?.cwd === ctx.cwd;
    update(ctx, next, `auto_review_${stage}`);
    if (keepExecutionForReviewFix) {
      executing = true;
      display(ctx);
    }
    logEvent(ctx, next, "interaction", `auto_review_${stage}`, incremental ? "incremental_trigger" : "trigger");
    return grantDeepReview(ctx, next, stage, true, incremental, keepExecutionForReviewFix);
  }
  function get() {
    if (!current) throw new Error("请先使用 /plan 选择规划");
    return current;
  }
  function display(ctx: ExtensionContext) {
    if (!ctx.hasUI) return;
    const p = current;
    const stage = p && (p.status === "executing" && !executing ? "待继续" : phase(p));
    const status = restoreError
      ? "恢复失败 · 只读"
      : picking
        ? "选择 Wiki 任务"
        : p
          ? `${executing ? "" : "只读 · "}${stage} · ${label(p)}`
          : "";
    ctx.ui.setStatus(key, status ? `PLAN · ${status}` : undefined);
    const lines: string[] = [];
    if (p && !collapsed && !picking) {
      const done = p.milestones.filter((m) => m.evidence).length;
      if (p.validation && p.milestones.length === 1) lines.push(`验证：${p.validation}`);
      else if (p.milestones.length && hasCurrentProposal(p)) {
        lines.push(`里程碑 ${done}/${p.milestones.length}`);
        const first = p.milestones.findIndex((m) => !m.evidence);
        const start = Math.max(0, (first < 0 ? done : first) - 2);
        for (const [i, m] of p.milestones.entries())
          if (i >= start && i < start + 5)
            lines.push(`${m.evidence ? "✓" : i === first && executing ? "●" : "○"} ${m.name}`);
      }
      if (p.questions.length) lines.push(`待确认：${p.questions[0]}`);
      else if (p.next) lines.push(`下一步：${p.next}`);
      if (p.status === "design_pending" && !p.questions.length && p.documents.design)
        lines.push("F6 确认技术方案 · /plan 更多操作");
      else if (p.status === "plan_ready")
        lines.push("F6 继续提交实施计划里程碑 · /plan 更多操作");
      else if (p.status === "approval_pending" && canStart(p))
        lines.push(p.documents.plan ? "F6 评审实施计划 · /plan 更多操作" : "F6 核对执行范围 · /plan 更多操作");
      else if (p.status === "ready" && canStart(p))
        lines.push("F6 核对范围并执行 · /plan 更多操作");
      else if (p.status === "executing" && !executing && (canStart(p) || canResumeReviewFix(p)))
        lines.push("F6 核对范围并继续执行 · /plan 更多操作");
      else if (p.status === "acceptance_pending")
        lines.push("F6 验收与结项 · /plan 更多操作");
    }
    ctx.ui.setWidget(key, lines.length ? lines : undefined);
  }
  function sync(ctx: ExtensionContext) {
    const active = pi.getActiveTools();
    const enabled = !!current || picking;
    const hideAsk = enabled && !managedMember;
    const desired = enabled ? [...tools, "grep", "find", "ls"] : [];
    const hadAsk = active.includes("ask_user_question");
    if (hideAsk && hadAsk) hiddenAsk = true;
    const restoreAsk = !hideAsk && hiddenAsk;
    if (restoreAsk) hiddenAsk = false;
    const keep = active.filter(
      (t) => !added.includes(t) && (!tools.includes(t) || enabled) && !(hideAsk && t === "ask_user_question"),
    );
    added = desired.filter((t) => !keep.includes(t));
    const next = [...keep, ...added, ...(restoreAsk && !keep.includes("ask_user_question") ? ["ask_user_question"] : [])];
    if (next.length !== active.length || next.some((t) => !active.includes(t))) pi.setActiveTools(next);
    display(ctx);
  }
  function buildChildKickoff(child: Plan): string {
    const refDocs = child.parentDocuments ? Object.entries(child.parentDocuments) : [];
    const docHint = refDocs.length
      ? `\n父规划参考文档（只读）：${refDocs.map(([k, v]) => `${k}=${v}`).join("，")}`
      : "";
    return `已在新会话中启动子规划「${label(child)}」。请先读取父规划参考文档（如有），围绕本块目标独立判断是否需要清单、实施计划或技术方案：\n${child.goal}${docHint}`;
  }
  async function openPlanInFreshSession(
    ctx: ExtensionCommandContext,
    planId: string,
    kickoff?: string,
  ) {
    const found = findPlan(planId);
    if (!found || found.archived) throw new Error(`找不到活跃规划：${planId}`);
    const target = found.plan;
    const parentSession = ctx.sessionManager.getSessionFile();
    const targetId = target.id;
    const message = kickoff?.trim() || undefined;
    let setupCalled = false;
    try {
      const res = await ctx.newSession({
        ...(parentSession ? { parentSession } : {}),
        setup: async (sm) => {
          setupCalled = true;
          sm.appendCustomEntry(key, targetId);
        },
        ...(message
          ? {
              withSession: async (nextCtx) => {
                await nextCtx.sendUserMessage(message);
              },
            }
          : {}),
      });
      if (res.cancelled || !setupCalled) {
        focus(ctx, target);
        ctx.ui.notify(
          res.cancelled
            ? `新会话已取消，已在当前会话切换到：${label(target)}`
            : `当前环境不支持新会话切换，已在当前会话切换到：${label(target)}`,
          res.cancelled ? "warning" : "info",
        );
        if (message) pi.sendUserMessage(message);
      }
    } catch {
      focus(ctx, target);
      ctx.ui.notify(`当前环境不支持新会话切换，已在当前会话切换到：${label(target)}`, "info");
      if (message) pi.sendUserMessage(message);
    }
  }
  async function launchPlanInNewSession(ctx: ExtensionContext, target: Plan, kickoff?: string) {
    if ("newSession" in ctx && typeof ctx.newSession === "function") {
      await openPlanInFreshSession(ctx as ExtensionCommandContext, target.id, kickoff);
      return;
    }
    if (ctx.isIdle()) {
      const payload = kickoff ? `${target.id}\n${kickoff}` : target.id;
      pi.sendUserMessage(`/plan-session ${payload}`, { expandPromptTemplates: true });
      return;
    }
    pendingSessionSwitch = { planId: target.id, kickoff };
  }
  function focus(ctx: ExtensionContext, p?: Plan, persist = true) {
    handoff = undefined;
    pendingSessionSwitch = undefined;
    grant = undefined;
    researchGrant = undefined;
    advisoryGrant = undefined;
    deepReviewGrant = undefined;
    executing = picking = closing = previewed = reviewRequested = justArchived = false;
    previewOps = undefined;
    restoreError = undefined;
    if (p || current) logEvent(ctx, p ?? current, persist ? "focus" : "restore", p ? "select" : "exit");
    // 历史计划中的仅评审声明不能作为快捷执行入口的授权范围。
    current = p?.scope && reviewOnly(p.scope) ? { ...p, scope: undefined, collaboration: undefined } : p;
    if (current && writable(current)) {
      advisoryGrant = loadAdvisoryState(current.id, ctx.cwd);
    }
    if (persist) pi.appendEntry(key, p?.id ?? null);
    sync(ctx);
    if (p?.storage === "wiki" && capability(pi) !== "ready")
      ctx.ui.notify("Wiki 暂不可用。保留原关联，不能读写托管正文。", "warning");
  }
  function restore(ctx: ExtensionContext) {
    const ref = ctx.sessionManager.getBranch().findLast((e) => e.type === "custom" && e.customType === key);
    const id = ref?.type === "custom" ? ref.data : null;
    let p: Plan | undefined;
    if (typeof id === "string") {
      try {
        if (!existsSync(dir(id, true))) p = load(id);
      } catch (err) {
        focus(ctx, undefined, false);
        restoreError = String(err);
        logEvent(ctx, undefined, "restore", "load", "error", category(restoreError));
        display(ctx);
        ctx.ui.notify(`无法恢复，保持只读：${err}。可 /plan resume 或 /plan pause`, "error");
        return;
      }
    }
    focus(ctx, p, false);
  }
  function update(ctx: ExtensionContext, p: Plan, cause?: string) {
    const prevStatus = current?.status;
    save(p);
    if (current && current.status !== p.status) logEvent(ctx, p, "state", statusLabels[current.status], "ok", cause);
    current = p;
    const keepReviewFixExecution =
      p.status === "acceptance_pending" &&
      prevStatus === "acceptance_pending" &&
      executing &&
      grant?.cwd === ctx.cwd;
    if (p.status !== "executing" && !keepReviewFixExecution) executing = false;
    if (!executing && p.status !== "acceptance_pending") grant = undefined;
    display(ctx);
  }
  // 工具内确认先结束本轮；Pi 的原生 compact 会 abort 正在运行的 agent。
  let handoff: { plan: Plan; stage: "编写计划" | "开始实施"; message: string; running: boolean } | undefined;
  function prepareStage(ctx: ExtensionContext, message: string) {
    const plan = get();
    const stage = executing ? "开始实施" : "编写计划";
    if (!autoCompact()) {
      logEvent(ctx, plan, "compact", stage, "skip");
      return false;
    }
    const keep = SettingsManager.inMemory(pi.getSettings()).getCompactionKeepRecentTokens(ctx.model);
    const { messages } = ctx.sessionManager.buildSessionProjection();
    let tailTokens = 0;
    // 除了保留的近期消息，还必须有更早的对话可供摘要。
    for (let i = messages.length - 1; i > 0 && tailTokens < keep; i--) {
      if (messages[i].role !== "compactionSummary") tailTokens += estimateTokens(messages[i]);
    }
    let totalTokens = 0;
    for (const msg of messages) totalTokens += estimateTokens(msg);
    if (
      !shouldStageCompact({
        totalTokens,
        nonSummaryTailTokens: tailTokens,
        keepRecentTokens: keep,
        contextWindow: ctx.model?.contextWindow,
        thresholdRatio: readSettings().compactThresholdRatio,
      })
    ) {
      logEvent(ctx, plan, "compact", stage, "skip");
      return false;
    }
    handoff = { plan, stage, message, running: false };
    if (ctx.isIdle()) startCompact(ctx);
    return true;
  }
  function stopHandoff(ctx: ExtensionContext) {
    const pending = handoff;
    handoff = undefined;
    if (!pending || pending.plan !== current) return;
    logEvent(ctx, current, "compact", pending.stage, "cancel");
    if (executing) {
      const next = { ...pending.plan };
      delete next.hasExecuted;
      approvePlan(ctx, next);
      ctx.ui.notify("已取消阶段压缩，执行授权已暂缓并回到待执行。可按 F6 或 /plan execute 重新启动。", "warning");
    } else if (pending.stage === "编写计划") {
      ctx.ui.notify("已取消阶段压缩，当前处于实施计划编写中。可直接回复继续编写计划。", "info");
    }
  }
  function startCompact(ctx: ExtensionContext) {
    const pending = handoff;
    if (!pending || pending.running) return;
    const { plan, stage, message } = pending;
    if (plan !== current || ctx.hasPendingMessages()) return stopHandoff(ctx);
    pending.running = true;
    const finishStage = (result: "ok" | "error" | "skip") => {
      if (handoff !== pending) return;
      if (current !== plan || !ctx.isIdle() || ctx.hasPendingMessages()) return stopHandoff(ctx);
      handoff = undefined;
      logEvent(ctx, plan, "compact", stage, result);
      const next = stage === "编写计划" ? planHandoff : `按需读取尚未在上下文中的实施计划或设计章节。${executionHandoff}`;
      pi.sendUserMessage(`${message}\n${next}`);
    };
    ctx.compact({
      customInstructions: [
        `pi-plan 即将${stage}。以下为当前最新已生效状态（以本快照为最高权威，严禁把已确认设计或已授权执行写成未确认/待评审/阻塞）：`,
        summary(plan),
        "输出严格控制在 3500 字以内。仅保留当前目标、最新有效决策及原因、待决事项、结构化权限边界、里程碑状态与关键文档路径。直接丢弃已被新版本覆盖的旧草稿、历史压缩摘要中的过时细节、已解决的中间排障过程、凭据与冗长工具输出，禁止在旧摘要上不断叠加复述。摘要本身不额外授予超出当前状态的执行权限。",
      ].join("\n"),
      onComplete: () => finishStage("ok"),
      onError: error => finishStage(/^(Already compacted|Nothing to compact)/.test(error.message) ? "skip" : "error"),
    });
  }
  pi.on("session_compact_failed", (e, ctx) => {
    if (handoff?.running && e.reason === "manual" && e.aborted) stopHandoff(ctx);
  });
  async function readDocForReview(ctx: ExtensionContext, p: Plan, stage: ReviewStage) {
    const docPath = p.documents[stage];
    if (!docPath) throw new Error(stage === "design" ? "未找到技术方案文档" : "未找到实施计划文档");
    if (p.storage === "local") {
      if (!existsSync(docPath)) throw new Error(`文档不存在：${docPath}`);
      return { docPath, markdown: readFileSync(docPath, "utf8") };
    }
    if ("executeTool" in ctx && typeof ctx.executeTool === "function") {
      const res = await wiki(ctx as ExtensionToolContext, "wiki_get", { path: docPath });
      const details = res.details as { body?: unknown } | undefined;
      return { docPath, markdown: typeof details?.body === "string" ? details.body : res.content };
    }
    const { absPath, checked } = await resolveWikiDocPath(docPath, ctx.cwd);
    if (!absPath) throw new Error(`无法读取 Wiki 文档：${docPath}（已检查：${checked.join("、")}）`);
    return { docPath: absPath, markdown: readFileSync(absPath, "utf8") };
  }
  function nextReviewRound(p: Plan, stage: ReviewStage) {
    return (p.reviews?.filter((r) => r.stage === stage).length ?? 0) + 1;
  }
  function rejectReview(ctx: ExtensionContext, p: Plan, stage: ReviewStage, reason: string) {
    askCountThisTurn = 0;
    const next = structuredClone(p);
    const entry = recordReview(next, stage, "rejected", reason);
    if (stage === "design") delete next.autoReviewed;
    else if (next.autoReviewed) {
      delete next.autoReviewed.plan;
      delete next.autoReviewed.execution;
    }
    update(ctx, next, `${stage}_rejected`);
    return entry;
  }
  function approveDesign(ctx: ExtensionContext, p: Plan, message: string, note?: string) {
    if (!p.documents.design || p.questions.length) throw new Error("请先保存技术方案并解决待决问题");
    researchGrant = undefined;
    advisoryGrant = undefined;
    clearAdvisoryState(p.id);
    const skipCompact = Boolean(p.hasExecuted);
    const next = structuredClone(p);
    recordReview(next, "design", "approved", note);
    delete next.replanFocus;
    next.status = "plan_drafting";
    next.next = planHandoff;
    update(ctx, next, "design_approved");
    return !skipCompact && prepareStage(ctx, message);
  }
  function approvePlan(ctx: ExtensionContext, p: Plan) {
    ready(p);
    if (canApprove(p) && p.milestones.every(m => m.evidence)) {
      const approved = structuredClone(p);
      recordReview(approved, 'plan', 'approved');
      grant = undefined;
      update(ctx, { ...approved, status: 'acceptance_pending', next: '计划已确认，无剩余实施项，请核对交付证据' }, 'plan_approved');
      return;
    }
    update(ctx, { ...p, status: "ready", next: "" });
  }
  function withdrawSimpleProposal(ctx: ExtensionContext, p: Plan) {
    update(ctx, { ...p, status: 'planning', milestones: [], scope: undefined, grantSpec: undefined,
      collaboration: undefined, validation: undefined, next: '根据意见调整后重新提交' });
  }

  function authorize(
    ctx: ExtensionContext,
    source: "input" | "dialog" | "command",
    message: string,
    scope = get().scope,
    collaboration = false,
    reviewNote?: string,
    grantSpec: CapabilityGrant | undefined = source === 'dialog' ? undefined : get().grantSpec,
  ) {
    const p = get();
    ready(p);
    if (canApprove(p) && p.milestones.every(m => m.evidence)) {
      approvePlan(ctx, p);
      ctx.ui.notify('计划已确认，无剩余工作，进入待验收，未授予写权限。', 'info');
      return true;
    }
    if (!scope || reviewOnly(scope)) {
      pi.sendUserMessage("当前计划尚未说明范围与影响，保持只读。请用 plan_record request_execution 提供 scope，请用户核对后再实施。");
      return true;
    }
    if (requiresFormalPlan(p, grantSpec)) throw new Error(l3ReviewRequired);
    if (p.storage === "wiki" && p.taskId) requireWiki(pi);
    const firstExecution = !p.hasExecuted;
    const next = structuredClone(p);
    if (p.status === "approval_pending") recordReview(next, "plan", "approved", reviewNote);
    if (p.status === "acceptance_pending" && next.autoReviewed) delete next.autoReviewed.execution;
    next.scope = scope;
    next.grantSpec = grantSpec;
    next.collaboration = collaboration;
    delete next.replanFocus;
    next.status = "executing";
    next.hasExecuted = true;
    next.next = "";
    if (!next.executionBaseline) {
      const baseline = captureWorkspaceDiffBaseline(ctx.cwd);
      if (baseline) next.executionBaseline = baseline;
    }
    update(ctx, next, "plan_approved");
    grant = { cwd: ctx.cwd, collaboration, ...(grantSpec ? { grantSpec } : {}) };
    researchGrant = undefined;
    deepReviewGrant = undefined;
    executing = true;
    logEvent(ctx, p, "authorization", source);
    display(ctx);
    return firstExecution && !!p.documents.plan && prepareStage(ctx, message);
  }
  function executeApproved(
    ctx: ExtensionContext,
    scope: string,
    collaboration = false,
    reviewNote?: string,
    grantSpec?: CapabilityGrant,
  ) {
    const noteLine = reviewNote ? `\n审核附注：${reviewNote}` : "";
    const grantLine = grantSpec ? `\n结构化权限边界：${formatCapabilityGrant(grantSpec)}` : "";
    if (authorize(ctx, "dialog", `已确认的执行范围：${scope}${grantLine}${noteLine}`, scope, collaboration, reviewNote, grantSpec))
      return { ...output(get().status === 'acceptance_pending' ? '计划已确认，进入待验收，未授予写权限。' : '已授权，等待阶段压缩后继续。'), terminate: true };
    const verifyHint = get().validation ? `\n验证：${get().validation}，用 verify(index:1,evidence:实际结果) 记录。` : '';
    return output(`用户已授权：${scope}${grantLine}${noteLine}${verifyHint}\n已切换到执行模式。${executionHandoff}超范围先暂停重议，未授权的外发、额外费用或不可逆操作须另行确认。`);
  }
  function finish(ctx: ExtensionContext, p: Plan) {
    clearAdvisoryState(p.id);
    save(p);
    if (p.status === "completed" && p.parentId) {
      syncChildCompletionToParent(p);
    }
    archive(p);
    logEvent(ctx, p, "focus", "archive");
    focus(ctx);
    ctx.ui.notify(`${phase(p)} · ${label(p)}`, "info");
  }
  const member = Boolean(process.env.PI_WARP_MEMBER);
  const managedMember = member && process.env.PI_WARP_MANAGED === "1";
  let memberQuestionCancelled = false;
  let stopped = false;
  pi.on("session_start", (_, ctx) => {
    stopped = false;
    return restore(ctx);
  });
  pi.on("session_tree", (_, ctx) => restore(ctx));
  pi.on("session_shutdown", (_, ctx) => {
    stopped = true;
    handoff = undefined;
    pendingSessionSwitch = undefined;
    current = undefined;
    grant = undefined;
    researchGrant = undefined;
    advisoryGrant = undefined;
    deepReviewGrant = undefined;
    executing = picking = closing = previewed = false;
    previewOps = undefined;
    display(ctx);
  });
  pi.on("agent_settled", (event, ctx) => {
    memberQuestionCancelled = false;
    if (event.aborted) {
      stopHandoff(ctx);
      pendingSessionSwitch = undefined;
    } else if (pendingSessionSwitch) {
      const req = pendingSessionSwitch;
      pendingSessionSwitch = undefined;
      const payload = req.kickoff ? `${req.planId}\n${req.kickoff}` : req.planId;
      pi.sendUserMessage(`/plan-session ${payload}`, { expandPromptTemplates: true });
    } else {
      startCompact(ctx);
    }
    reviewRequested = justArchived = checkingWiki = false;
    if (picking) {
      picking = false;
      sync(ctx);
    } else if (current) display(ctx);
  });
  pi.on("input", async (e, ctx) => {
    if (handoff) stopHandoff(ctx);
    if (e.source === "interactive" && !e.streamingBehavior && !e.images?.length) {
      const planCommand = /^\s*\/plan(?:\s+([\s\S]*))?$/.exec(e.text);
      if (planCommand) {
        await runPlanCommand(planCommand[1] ?? "", ctx);
        return { action: "handled" };
      }
    }
    if (current && !executing && ctx.isIdle()) {
      const p = current;
      try {
        if (p.status === "design_pending" && confirmsDesign(e)) {
          if (approveDesign(ctx, p, e.text)) return { action: "handled" };
        } else if (
          p.status === "design_pending" &&
          designConfirmationWithNote(e) &&
          ctx.hasUI &&
          !p.questions.length &&
          p.documents.design
        ) {
          const choice = await choose(
            ctx,
            `确认技术方案并附带以下说明进入实施计划编写？\n${e.text.trim()}`,
            ["确认方案并附带说明继续", "仅作为反馈，暂不确认方案"],
            "permission",
          );
          if (current !== p || !ctx.isIdle()) return;
          if (choice === "确认方案并附带说明继续" && approveDesign(ctx, p, e.text)) return { action: "handled" };
        } else if (explicit(e) && (p.status === "design_pending" || canStart(p) || canResumeReviewFix(p))) {
          if (authorize(ctx, "input", e.text)) return { action: "handled" };
        } else if (executionRequestWithNote(e) && (canStart(p) || canResumeReviewFix(p)) && ctx.hasUI && p.scope) {
          const choice = await choose(
            ctx,
            `${executionTitle(p, ctx.cwd, p.scope)}\n附带说明：${e.text.trim()}`,
            ["确认并附带说明执行", "仅作为消息，暂不授权"],
            "permission",
          );
          if (current !== p || !ctx.isIdle()) return;
          if (choice === "确认并附带说明执行" && authorize(ctx, "input", e.text, p.scope, p.collaboration))
            return { action: "handled" };
        }
      } catch (err) {
        logEvent(ctx, current, "authorization", "input", "error", category(String(err)));
        ctx.ui.notify(String(err), "warning");
        return { action: "handled" };
      }
    }
  });
  pi.on("before_agent_start", (e) => {
    archiveScopeAskedThisTurn = gateBlockedThisTurn = bypassWikiConfirmedThisTurn = declinedWiki = false;
    askCountThisTurn = 0;
    if (checkingWiki) e.systemPromptOptions.sections[key] = "只读诊断：仅调用 plan_wiki check，展示结果后停止。";
    else if (picking)
      e.systemPromptOptions.sections[key] = "仅调用 plan_wiki pick，请用户选择需要接续的任务，无选择则停止。";
    else if (current)
      e.systemPromptOptions.sections[key] =
        instructions(current, executing) +
        (referencesTask(current) ? "\n目标已给出 Wiki 任务标识。需要接续或保存到该目录时先调用 plan_wiki pick，唯一匹配直接接续，不要让用户输入命令或再选列表。" : "") +
        (closing
          ? previewed && previewOps !== undefined
            ? "\n已确认验收：直接调用 wiki_task_close_apply，taskId 与 actions 按已确认坐标，不改条目标题与路径。"
            : "\n仅处理结项：调用 plan_wiki preview，展示目标和建议变更。使用 wiki_task_close_apply，由守卫核对并在需要时请求批准，不另行询问。请显式传入当前 taskId 与确认的 actions，禁止 sourcePath。"
          : "");
  });
  const guardStateAdapter = {
    get current() { return current; },
    set current(v) { current = v; },
    get grant() { return grant; },
    set grant(v) { grant = v; },
    get researchGrant() { return researchGrant; },
    set researchGrant(v) { researchGrant = v; },
    get advisoryGrant() { return advisoryGrant; },
    set advisoryGrant(v) { advisoryGrant = v; },
    get deepReviewGrant() { return deepReviewGrant; },
    set deepReviewGrant(v) { deepReviewGrant = v; },
    get handoff() { return handoff; },
    set handoff(v) { handoff = v; },
    get executing() { return executing; },
    set executing(v) { executing = v; },
    get picking() { return picking; },
    set picking(v) { picking = v; },
    get closing() { return closing; },
    set closing(v) { closing = v; },
    get previewed() { return previewed; },
    set previewed(v) { previewed = v; },
    get previewOps() { return previewOps; },
    set previewOps(v) { previewOps = v; },
    get justArchived() { return justArchived; },
    set justArchived(v) { justArchived = v; },
    get archiveScopeAskedThisTurn() { return archiveScopeAskedThisTurn; },
    set archiveScopeAskedThisTurn(v) { archiveScopeAskedThisTurn = v; },
    get bypassWikiConfirmedThisTurn() { return bypassWikiConfirmedThisTurn; },
    set bypassWikiConfirmedThisTurn(v) { bypassWikiConfirmedThisTurn = v; },
    get checkingWiki() { return checkingWiki; },
    set checkingWiki(v) { checkingWiki = v; },
    get restoreError() { return restoreError; },
    set restoreError(v) { restoreError = v; },
    get memberQuestionCancelled() { return memberQuestionCancelled; },
    set memberQuestionCancelled(v) { memberQuestionCancelled = v; },
    pendingAdvisoryMembers,
  } as unknown as PlanSessionState;

  pi.on("tool_call", (e, ctx) =>
    evaluateToolCall(e, ctx, {
      pi,
      state: guardStateAdapter,
      writer,
      choices,
      managedMember,
      teamNotice,
      focus,
      display,
    }),
  );
  pi.events.on(PI_EVENTS.WARP_POLICY, data => {
    const policy = data as WarpPolicySnapshot;
    policy.protocolVersion = PROTOCOL_VERSION;
    policy.ready = !stopped && (member ? managedMember : Boolean(current));
    policy.taskPolicy = policy.ready;
    if (policy.ready && !member) {
      if (executing && grant?.collaboration) {
        policy.scope = current?.scope;
        policy.grant = grant;
      } else if (deepReviewGrant) {
        policy.scope = deepReviewGrant.scope;
        policy.grant = deepReviewGrant;
        policy.memberBriefs = { reviewer: deepReviewGrant.brief };
      } else if (advisoryGrant) {
        policy.scope = advisoryGrant.scope;
        policy.grant = advisoryGrant;
        if (advisoryGrant.tools.size > 0) policy.allowedTools = [...advisoryGrant.tools];
        policy.memberBriefs = Object.fromEntries(
          [...advisoryGrant.members.entries()].map(([memberName, state]) => [memberName, state.brief]),
        );
        if (advisoryGrant.barrier) policy.barrier = true;
      }
    }
  });
  pi.events.on(PI_EVENTS.PLAN_SNAPSHOT, data => {
    const snap = data as PlanSnapshot;
    snap.protocolVersion = PROTOCOL_VERSION;
    snap.active = Boolean(current);
    if (current) {
      snap.plan = {
        id: current.id,
        ...(current.taskName ? { title: current.taskName } : {}),
        goal: current.goal,
        ...(current.originalGoal ? { originalGoal: current.originalGoal } : {}),
        status: statusLabels[current.status],
        depth: depthLabels[current.depth],
        storage: current.storage,
        documents: { ...current.documents },
        milestoneCount: current.milestones.length,
        completedMilestones: current.milestones.filter(m => Boolean(m.evidence && m.outcome !== "failed" && m.outcome !== "unverified")).length,
        openQuestions: current.questions.length,
        decisionCount: current.decisions.length,
        ...(current.reviews?.length ? { reviewRounds: current.reviews.length } : {}),
      };
      const grants: NonNullable<PlanSnapshot["grants"]> = {};
      if (grant) grants.execution = { collaboration: grant.collaboration };
      if (researchGrant) grants.research = { scope: researchGrant.scope, tools: [...researchGrant.tools] };
      if (advisoryGrant) {
        grants.advisory = {
          mode: advisoryGrant.mode,
          scope: advisoryGrant.scope,
          barrier: advisoryGrant.barrier,
          tools: [...advisoryGrant.tools],
          members: [...advisoryGrant.members.entries()].map(([memberName, state]) => ({
            name: memberName,
            ...(state.spec.role ? { role: state.spec.role } : {}),
            status: state.status,
            ...(state.taskId ? { taskId: state.taskId } : {}),
            ...(state.extracted ? {
              sourcesCount: state.extracted.sources.length,
              codeRefsCount: state.extracted.codeRefs.length,
              risksCount: state.extracted.risks.length,
            } : {}),
          })),
        };
      }
      if (deepReviewGrant) grants.deepReview = { scope: deepReviewGrant.scope };
      if (Object.keys(grants).length) snap.grants = grants;
    }
  });
  pi.events.on(PI_EVENTS.WARP_DISPATCHED, data => {
    if (!advisoryGrant) return;
    const d = data as Partial<WarpDispatchedEvent>;
    const state = d.name ? advisoryGrant.members.get(d.name) : undefined;
    if (state) {
      state.status = "dispatched";
      state.taskId = d.taskId;
      delete state.abortReason;
      if (current) saveAdvisoryState(current.id, advisoryGrant);
    }
  });
  pi.events.on(PI_EVENTS.WARP_REPORTED, data => {
    const d = data as Partial<WarpReportedEvent>;
    const ok = d.status === "已回报" && (!d.progress || d.progress.state === "completed");
    logWarpEvent(
      current,
      d.name ? `report:${d.name}` : "report",
      ok ? "ok" : "error",
      d.status && d.status !== "已回报" ? d.status : d.progress?.state,
      {
        ...(d.durationMs !== undefined ? { durationMs: d.durationMs } : {}),
        ...(d.usage?.totalTokens !== undefined ? { totalTokens: d.usage.totalTokens } : {}),
        ...(d.usage?.cost !== undefined ? { cost: d.usage.cost } : {}),
        ...(d.usage?.toolCalls !== undefined ? { toolCalls: d.usage.toolCalls } : {}),
        ...(d.usage?.turns !== undefined ? { turns: d.usage.turns } : {}),
      },
    );
    if (current && writable(current) && typeof d.usage?.cost === "number" && d.usage.cost > 0) {
      const nextCost = Number(((current.governance?.totalCostUsd ?? 0) + d.usage.cost).toFixed(4));
      current.governance = { ...(current.governance ?? {}), totalCostUsd: nextCost };
      save(current);
    }
    if (current && deepReviewGrant && d.reviewVerdict) {
      const gov = resolveGovernancePolicy(current);
      const normalized = normalizeReviewVerdict(d.reviewVerdict, gov.tier);
      const staleDesign =
        deepReviewGrant.stage === "design" &&
        deepReviewGrant.baseDesignVersion !== undefined &&
        current.designVersion !== undefined &&
        current.designVersion > deepReviewGrant.baseDesignVersion;
      const stalePrefix = staleDesign
        ? `⚠️ [已过期裁决：本评审基于 design v${deepReviewGrant.baseDesignVersion}，当前技术方案已更新至 v${current.designVersion}，此裁决不可视为最新版已通过]\n`
        : "";
      pi.sendMessage(
        {
          customType: "pi-plan-review-verdict",
          content: `${stalePrefix}${formatNormalizedVerdictBanner(normalized)}`,
          display: true,
          details: {
            normalized,
            tier: gov.tier,
            ...(staleDesign
              ? {
                  stale: true,
                  baseDesignVersion: deepReviewGrant.baseDesignVersion,
                  currentDesignVersion: current.designVersion,
                }
              : {}),
          },
        },
        { triggerTurn: false, deliverAs: "followUp" },
      );
    } else if (current && deepReviewGrant && !d.reviewVerdict && d.text) {
      const gov = resolveGovernancePolicy(current);
      const staleDesign =
        deepReviewGrant.stage === "design" &&
        deepReviewGrant.baseDesignVersion !== undefined &&
        current.designVersion !== undefined &&
        current.designVersion > deepReviewGrant.baseDesignVersion;
      const stalePrefix = staleDesign
        ? `⚠️ [已过期评审回复：基于 design v${deepReviewGrant.baseDesignVersion}，当前已更新至 v${current.designVersion}]\n`
        : "";
      pi.sendMessage(
        {
          customType: "pi-plan-review-verdict",
          content: `${stalePrefix}${formatUnstructuredReviewReminder(gov)}`,
          display: true,
          details: {
            unstructuredFallback: true,
            tier: gov.tier,
            ...(staleDesign
              ? {
                  stale: true,
                  baseDesignVersion: deepReviewGrant.baseDesignVersion,
                  currentDesignVersion: current.designVersion,
                }
              : {}),
          },
        },
        { triggerTurn: false, deliverAs: "followUp" },
      );
    }
    if (!advisoryGrant) return;
    const state = d.name ? advisoryGrant.members.get(d.name) : undefined;
    if (state?.status === "dispatched" && state.taskId === d.taskId) {
      state.status = ok ? "reported" : "aborted";
      if (d.text && d.name) state.extracted = extractReportLedger(d.name, d.text);
      if (current) saveAdvisoryState(current.id, advisoryGrant);
    }
  });
  pi.events.on(PI_EVENTS.WARP_ABORTED, data => {
    if (!advisoryGrant) return;
    const d = data as Partial<WarpAbortedEvent>;
    const state = d.name ? advisoryGrant.members.get(d.name) : undefined;
    if (state?.status === "dispatched" && state.taskId === d.taskId && d.reason !== "manual") {
      state.status = "aborted";
      state.abortReason = d.reason;
      if (current) saveAdvisoryState(current.id, advisoryGrant);
    }
  });
  pi.on("turn_end", ({ message }) => {
    if (!current || !writable(current) || message.role !== "assistant") return;
    const turnCost = (message as { usage?: { cost?: { total?: number } } }).usage?.cost?.total;
    if (typeof turnCost !== "number" || turnCost <= 0) return;
    const nextCost = Number(((current.governance?.totalCostUsd ?? 0) + turnCost).toFixed(4));
    current.governance = { ...(current.governance ?? {}), totalCostUsd: nextCost };
  });
  pi.on("tool_result", (e, ctx) => {
    if (managedMember && e.toolName === "ask_user_question" && e.details && typeof e.details === "object" &&
        "status" in e.details && e.details.status === "cancelled") memberQuestionCancelled = true;
    const planTool = tools.includes(e.toolName);
    if (planTool || (current && ["wiki_task_write", "wiki_task_close_preview", "wiki_task_close_apply"].includes(e.toolName))) {
      const op = e.input.action;
      const allowed = ["checkpoint", "ask", "request_research", "request_advisory", "finish_advisory", "set_goal", "split", "request_design", "request_execution", "propose", "verify", "accept", "replan", "pick", "preview", "check"];
      const action = typeof op === "string" && allowed.includes(op) ? `${e.toolName}.${op}` : e.toolName;
      const text = e.content[0]?.type === "text" ? e.content[0].text : "";
      logEvent(ctx, current, planTool ? "tool" : "wiki", action, e.isError ? "error" : "ok", e.isError ? category(text) : undefined);
    }
    if (!current || !closing || e.toolName !== "wiki_task_close_apply" || e.isError) return;
    const details: unknown = e.details;
    if (
      details &&
      typeof details === "object" &&
      "archivedTo" in details &&
      typeof details.archivedTo === "string" &&
      "taskId" in details &&
      details.taskId === current.taskId
    ) {
      const p = structuredClone(current);
      p.archivedTo = details.archivedTo;
      for (const [k, path] of Object.entries(p.documents))
        p.documents[k] = path.replace(`workspace/active/${p.taskId}`, details.archivedTo);
      finish(ctx, p);
      justArchived = true;
    }
  });

  pi.registerTool({
    ...common,
    name: "plan_review",
    label: "独立文档评审",
    description: "仅在用户通过 /plan 发起独立评审后调用一次，使用独立上下文，不执行工具。",
    parameters: Type.Object({}),
    async execute(_id, _args, _signal, _on, ctx) {
      if (!reviewRequested) throw new Error("需要用户从 /plan review 发起独立评审");
      reviewRequested = false;
      return output(await review(pi, ctx, get()));
    },
  });
  async function openWebAcceptance(
    ctx: ExtensionContext,
    p: Plan,
    diffScan?: WorkspaceDiffScan,
    closeSummary?: string,
    hasCloseConflicts = false,
  ) {
    let docPath = p.documents.report ?? p.documents.plan ?? p.documents.design ?? ctx.cwd;
    let markdown = "";
    if (p.documents.report) {
      try {
        if (p.storage === "local") {
          markdown = existsSync(p.documents.report) ? readFileSync(p.documents.report, "utf8") : "";
        } else if ("executeTool" in ctx && typeof ctx.executeTool === "function") {
          const res = await wiki(ctx as ExtensionToolContext, "wiki_get", { path: p.documents.report });
          const details = res.details as { body?: unknown } | undefined;
          markdown = typeof details?.body === "string" ? details.body : res.content;
        } else {
          const { absPath } = await resolveWikiDocPath(p.documents.report, ctx.cwd);
          if (absPath) markdown = readFileSync(absPath, "utf8");
        }
      } catch {
        markdown = "";
      }
    }
    if (!markdown.trim()) {
      markdown = `# 交付验收摘要 · ${label(p)}\n\n${summary(p)}`;
    }
    const diffBundle = collectWorkspaceDiffText(ctx.cwd);
    const riskSummary = formatAcceptanceCard(p, diffScan, computeWorkspaceDiffFingerprint(ctx.cwd));
    return runWebReview(ctx, {
      stage: "acceptance",
      round: nextReviewRound(p, "acceptance"),
      title: label(p),
      goal: p.goal,
      docPath,
      markdown,
      scope: p.scope,
      milestones: p.milestones.map((m) => `${m.evidence ? "✓" : "○"} ${m.name}`),
      decisions: p.decisions,
      history: p.reviews,
      diffText: diffBundle?.diffText ?? "",
      riskSummary,
      closeSummary,
      hasCloseConflicts,
      allowCodeOnlyApprove: true,
    });
  }
  async function openWebReviewForStage(ctx: ExtensionContext, p: Plan, stage: ReviewStage, scope?: string) {
    const { docPath, markdown } = await readDocForReview(ctx, p, stage);
    return runWebReview(ctx, {
      stage,
      round: nextReviewRound(p, stage),
      title: label(p),
      goal: p.goal,
      docPath,
      markdown,
      scope: scope ?? p.scope,
      milestones: stage === "plan" ? p.milestones.filter((m) => !m.evidence).map((m) => m.name) : undefined,
      decisions: p.decisions,
      history: p.reviews,
      collaborationNotice: stage === "plan" && p.collaboration ? teamNotice : undefined,
    });
  }
  async function promptDesignApproval(ctx: ExtensionToolContext, p: Plan, scope: string) {
    if (shouldAutoReview(p, "design")) {
      return output(triggerAutoReview(ctx, p, "design"));
    }
    if (!ctx.hasUI) return output('可回复“确认方案”继续，或提出修改意见。');
    const deepLabel = hasWarp() ? deepReviewOptionLabel() : undefined;
    const answer = await askQuestion(ctx, `技术方案 · ${label(p)}\n${scope}\n${p.documents.design}`, [
      "在网页中查看并审核",
      "确认方案并编写实施计划",
      "独立评审方案",
      ...(deepLabel ? [deepLabel] : []),
      "调整方案",
      "暂不继续",
    ]);
    if (answer?.text !== undefined) {
      logEvent(ctx, p, "interaction", "design", "adjust");
      return output(`用户提出以下意见（未确认方案，不授权执行），请回应并在必要时修订技术方案后重新发起确认：\n${answer.text}`);
    }
    const choice = answer?.selected[0];
    logEvent(
      ctx,
      p,
      "interaction",
      "design",
      choice === "在网页中查看并审核"
        ? "web_review"
        : choice === "确认方案并编写实施计划"
          ? "approve"
          : choice === "独立评审方案"
            ? "review"
            : deepLabel && choice === deepLabel
              ? "deep_review"
              : choice === "调整方案"
                ? "adjust"
                : "cancel",
    );
    if (choice === "在网页中查看并审核") {
      if (current !== p) throw new Error("规划已变化，请重新核对技术方案");
      const res = await openWebReviewForStage(ctx, p, "design", scope);
      if (current !== p) throw new Error("规划已变化，请重新核对技术方案");
      if (res.status === "approved") {
        logEvent(ctx, p, "interaction", "design", "approve");
        const msg = res.note ? `技术方案已通过审核（附注：${res.note}）。` : "技术方案已通过审核。";
        if (approveDesign(ctx, p, msg, res.note)) return { ...output("已确认，等待阶段压缩后继续。"), terminate: true };
        return output(`${msg}${planHandoff}`);
      }
      if (res.status === "rejected") {
        logEvent(ctx, p, "interaction", "design", "reject");
        const entry = rejectReview(ctx, p, "design", res.reason);
        return output(`技术方案第 ${entry.round} 轮审核未通过（已退回规划中，未确认方案，不授权执行），请根据以下审核意见修订技术方案后重新发起确认：\n${res.reason}`);
      }
      gateBlockedThisTurn = true;
      return output("保留方案，暂不继续，不再追问。");
    }
    if (choice === "独立评审方案") {
      if (current !== p) throw new Error("规划已变化，请重新核对技术方案");
      const report = await review(pi, ctx, p);
      return output(
        `独立评审结果（尚未确认方案，不编写实施计划）：\n\n${report}\n\n请向用户展示以上评审结论；若有阻断级问题，先按结论修订技术方案再重新发起 request_design，无阻断问题则展示结论后直接调用 request_design 返回原方案确认面板，不另行询问。`,
      );
    }
    if (deepLabel && choice === deepLabel) {
      if (current !== p) throw new Error("规划已变化，请重新核对技术方案");
      return output(grantDeepReview(ctx, p, "design"));
    }
    if (choice === "调整方案") {
      const feedback = (await ctx.ui.input("请输入对技术方案的调整意见（留空则由对话补充）：", undefined, { signal: ctx.signal }))?.trim();
      if (feedback) {
        logEvent(ctx, p, "interaction", "design", "reject");
        const entry = rejectReview(ctx, p, "design", feedback);
        return output(`技术方案第 ${entry.round} 轮审核未通过（已退回规划中，未确认方案，不授权执行），请根据以下审核意见修订技术方案后重新发起确认：\n${feedback}`);
      }
      gateBlockedThisTurn = true;
      return output("等待用户补充调整意见，本轮不再追问。");
    }
    if (choice !== "确认方案并编写实施计划") {
      gateBlockedThisTurn = true;
      return output("保留方案，暂不继续，不再追问。");
    }
    if (current !== p) throw new Error("规划已变化，请重新核对技术方案");
    if (approveDesign(ctx, p, "技术方案已确认。")) return { ...output("已确认，等待阶段压缩后继续。"), terminate: true };
    return output(`技术方案已确认。${planHandoff}`);
  }
  pi.registerTool({
    ...common,
    name: "plan_record",
    label: "规划记录",
    description:
      "checkpoint 保存有效决策、待决项和下一步（支持 supersedeDecisions 将被推翻的旧决策归档）；ask 提出澄清问题或写设计前的多方案架构选型（支持单题 question+options 或 1-4 个独立问题的 prompts，推荐项放首位并简述代价），普通对话用 checkpoint 记录待决项；request_research 在调研阶段申请外部只读工具临时放行（传 scope 与 tools）；request_advisory 传 scope，省略 advisors 仅获取研判指引，显式传成员申请只读会诊或前沿调研（mode=research，可选 tools）；finish_advisory 待回报后结束会诊授权并保留原目标，换团前先收尾；set_goal 在探索/立项拍板后锁定本轮明确目标（传 goal，可选 adoptionMode/sources/successCriteria/killCriteria 记录立项指标与止损线，原始探索保留在 originalGoal）；split 将大任务拆分为多个可独立规划的子块（传 chunks:[{title,goal}]，可选 chunkIndex 指定立即在新会话派生并启动第 N 块，或仅传 goal 单块派生）；request_design 展示 scope 中的技术方案要点并请求确认，通过即进入实施计划；propose 简案传 lightweight:true、scope 与 validation 或 milestones 清单，直接请求确认；正式计划必须传 scope 描述批准后的完整执行范围（修订时仅用 affected 标注真正受影响的里程碑、用 dropMilestones 显式废弃或替换旧里程碑），审核通过即直接进入执行；request_execution 用于轻量计划或单独更换执行范围（replaceScope:true）；verify 记录实际验证；accept 预览收敛变更并确认结项（前沿/预研任务可传 verdict 与 verdictNote 记录最终采纳结论）；replan 变更分级修订：target=patch 用于不改架构/契约/外发边界的局部微调（免双审批与自动评审，可传 patchMilestone 与 supersedeDecisions），target=plan（默认）仅修订实施计划，target=design 用于架构/契约重设计并退回技术方案。",
    parameters: recordSchema,
    async execute(_, u, _s, _on, ctx) {
      if (u.action === "split") {
        const p = get();
        if (!writable(p)) throw new Error("已结束的规划不可拆分子规划");
        if (p.parentId) throw new Error("当前已是子规划，请回到父规划管理子块拆分");
        if (!u.chunks?.length && u.chunkIndex === undefined && !u.goal?.trim()) {
          throw new Error("split 必须提供 chunks（子块清单）、chunkIndex（已有子块序号）或 goal（单块子规划目标）");
        }
        const next = structuredClone(p);
        const existing = next.workstreams ?? [];
        if (u.chunks?.length) {
          const prevByTitle = new Map(existing.map((w) => [w.title.trim(), w.planId]));
          next.workstreams = u.chunks.map((c) => {
            const title = c.title.trim();
            const prevPlanId = prevByTitle.get(title);
            return {
              title,
              goal: c.goal.trim(),
              ...(prevPlanId ? { planId: prevPlanId } : {}),
            };
          });
        } else if (u.goal?.trim()) {
          const goalText = u.goal.trim();
          const title = (u.taskName?.trim() || goalText.replace(/\s+/g, " ").slice(0, 20)).trim();
          next.workstreams = [...existing, { title, goal: goalText }];
        }
        const workstreams = next.workstreams ?? [];
        if (!workstreams.length) throw new Error("当前规划尚未定义子块，请先传入 chunks");
        let targetIdx = u.chunkIndex !== undefined ? u.chunkIndex - 1 : (!u.chunks?.length && u.goal?.trim() ? workstreams.length - 1 : undefined);
        if (targetIdx !== undefined && (targetIdx < 0 || targetIdx >= workstreams.length)) {
          throw new Error(`chunkIndex 超出范围（1-${workstreams.length}）`);
        }
        update(ctx, next, "split");

        const spawnAndQueue = (idx: number) => {
          const latest = structuredClone(get());
          const ws = latest.workstreams![idx];
          let child: Plan | undefined;
          let reused = false;
          if (ws.planId) {
            const found = findPlan(ws.planId);
            if (found && !found.archived) {
              child = found.plan;
              reused = true;
            }
          }
          if (!child) {
            child = createChild(latest, {
              title: ws.title,
              goal: ws.goal,
              inheritDecisions: u.inheritDecisions,
            });
            save(child);
            ws.planId = child.id;
            latest.next = `已派生子规划「${ws.title}」(${child.id.slice(0, 8)})，可随时通过 /plan split 切换或派生下一块`;
            update(ctx, latest, "split_spawn");
          }
          const kickoff = reused
            ? `已在新会话中接续子规划「${label(child)}」。请先读取当前子规划与父规划参考文档，继续推进。`
            : buildChildKickoff(child);
          pendingSessionSwitch = { planId: child.id, kickoff };
          logEvent(ctx, child, "interaction", "split_launch", reused ? "resume" : "spawn");
          return {
            ...output(
              `${reused ? "已切换到已有子规划" : "已派生子规划"}「${label(child)}」(${child.id.slice(0, 8)})，本轮结束后将自动在新会话中启动。`,
            ),
            terminate: true,
          };
        };

        if (!ctx.hasUI) {
          if (targetIdx !== undefined) return spawnAndQueue(targetIdx);
          return output(`已保存 ${workstreams.length} 个子规划拆解清单：\n${summary(get())}`);
        }

        if (targetIdx !== undefined) {
          const ws = workstreams[targetIdx];
          const ok = await confirmAction(
            ctx,
            `在新会话中启动子规划 · ${ws.title}`,
            `目标：${ws.goal}\n继承父规划已定决策：${u.inheritDecisions === false ? "否" : `是（${next.decisions.length} 条）`}`,
          );
          if (!ok) {
            gateBlockedThisTurn = true;
            return output(`已保存子块拆解清单，暂未启动「${ws.title}」。可随时运行 /plan split 启动。`);
          }
          return spawnAndQueue(targetIdx);
        }

        const stayOption = "仅保存拆分清单，留在当前父规划";
        const optionList = workstreams.map((ws, i) => {
          const linked = ws.planId ? findPlan(ws.planId) : undefined;
          if (linked && !linked.archived) return `切到第 ${i + 1} 块（新会话）：${ws.title} (${linked.plan.id.slice(0, 8)} · ${phase(linked.plan)})`;
          if (linked?.archived) return `重新派生第 ${i + 1} 块（新会话）：${ws.title}（原规划${phase(linked.plan)}）`;
          return `启动第 ${i + 1} 块（新会话）：${ws.title}`;
        });
        const panelTitle = [
          `子规划拆解 · ${label(next)}`,
          ...workstreams.map((ws, i) => `${i + 1}. ${ws.title} — ${ws.goal}`),
        ].join("\n");
        const picked = await choose(ctx, panelTitle, [...optionList, stayOption]);
        if (!picked || picked === stayOption) {
          gateBlockedThisTurn = true;
          return output(`已保存 ${workstreams.length} 个子块拆解清单。可随时通过 /plan split 选择任一块在新会话中启动。`);
        }
        const pickedIdx = optionList.indexOf(picked);
        if (pickedIdx >= 0) return spawnAndQueue(pickedIdx);
        return output(`已保存 ${workstreams.length} 个子块拆解清单。`);
      }
      if (u.action === "accept") {
        if (gateBlockedThisTurn) throw new Error("本轮已暂缓或仅通过代码验收，不再发起验收。");
        let p = get();
        const children = childResults(p);
        if (children.pending.length) throw new Error(`子规划尚未验收：${children.pending.join('、')}`);
        const aggregate = children.lines.length > 0 && !p.milestones.length;
        if (aggregate && (p.questions.length || p.pendingFeedback || p.pendingRevision || isPlanStale(p) || !['planning', 'acceptance_pending'].includes(p.status)))
          throw new Error('父规划仍有未完成的确认或修订，不能结项');
        const researchOnly = aggregate || (!p.milestones.length && !p.questions.length &&
          (Boolean(p.documents.research) || Boolean(p.documents.report) || p.status === "acceptance_pending"));
        const ownGaps = p.milestones.filter(m => !m.evidence).map(m => m.name);
        const gaps = [...ownGaps, ...children.gaps.map(g => g.name)];
        const gapNotes = children.gaps.length ? { ...u.gapNotes, ...Object.fromEntries(children.gaps.map(g => [g.name, g.note])) } : u.gapNotes;
        const partial = gaps.length > 0 && (aggregate || p.status === 'acceptance_pending' || (executing && p.status === 'executing'));
        if (!researchOnly) {
          if (p.pendingFeedback || p.questions.length || isPlanStale(p)) throw new Error('仍有反馈、待决问题或文档未同步，请先处理');
          const missing = p.milestones.filter(m => !m.evidence && m.outcome !== 'failed' && m.outcomeSource !== 'verify');
          if (missing.length) throw new Error('先完成全部里程碑验证，待复验：' + missing.map(m => m.name).join('、'));
          for (const name of ownGaps) if (!u.gapNotes?.[name]?.trim()) throw new Error(`请用 gapNotes 说明 ${name} 的影响与后续处理`);
        }
        if (!researchOnly && ((!partial && p.status !== "acceptance_pending") || !p.milestones.length))
          throw new Error("先完成全部里程碑验证，再发起验收");
        const currentFp = researchOnly ? undefined : computeWorkspaceDiffFingerprint(ctx.cwd);
        const stale = findStaleVerifiedMilestones(p, currentFp);
        if (stale.length) throw new Error(`验证后代码已变：${stale.join('、')}。请补验，或 verify(reuse) 说明无关依据`);
        if (!researchOnly && shouldAutoReview(p, "execution", ctx.cwd)) {
          return output(triggerAutoReview(ctx, p, "execution"));
        }
        if (!ctx.hasUI) return output("请在回复中确认验收并结项");
        const finalOption = gaps.length ? "接受以上遗留并结项（不计为通过）" : "验收并结项并应用以上变更";
        const iterateOption = "验收归档并开启下一轮迭代规划";
        const codeOnlyOption = "通过代码验收（暂不归档，可继续提交/联调）";
        const feedbackOption = "提出修改意见并补修";
        const webOption = "在网页中查看交付与 Diff 并验收";
        const verified = p.milestones.filter((m) => m.evidence).length;
        if (u.verdict || u.verdictNote) {
          const withVerdict = structuredClone(p);
          withVerdict.charter = {
            ...(withVerdict.charter ?? {}),
            ...(u.verdict ? { verdict: u.verdict } : {}),
            ...(u.verdictNote?.trim() ? { verdictNote: u.verdictNote.trim() } : {}),
          };
          const keepExec = executing;
          update(ctx, withVerdict);
          if (keepExec) {
            executing = true;
            display(ctx);
          }
          p = withVerdict;
        }
        const canContinueIterate = p.charter?.verdict === "iterate" && !p.taskId;
        if (p.taskId) requireWiki(pi);
        const preview = p.taskId ? await previewClose(ctx, p.taskId) : undefined;
        const conflictCount = preview?.conflicts?.length ?? 0;
        const hasConflicts = conflictCount > 0;
        const closeOption = hasConflicts ? "继续处理归档冲突（尚未批准写入）" : finalOption;
        const options = aggregate ? [closeOption, '暂不结项'] : partial ? [closeOption, feedbackOption, '回到执行模式补充验证', '暂不结项'] : researchOnly
          ? [...(canContinueIterate ? [iterateOption] : []), closeOption, "暂不结项"]
          : [
              ...(canContinueIterate ? [iterateOption] : []),
              webOption,
              closeOption,
              codeOnlyOption,
              feedbackOption,
              "回到执行模式补充验证",
              "暂不结项",
            ];
        const diffScan = researchOnly ? undefined : scanWorkspaceDiff(ctx.cwd, p.executionBaseline);
        function checkDelivery() {
          if (children.lines.length && children.lines.join('\n') !== childResults(p).lines.join('\n')) throw new Error('子规划结果已变化，请重新核对后验收');
          if (current !== p || (!researchOnly && currentFp !== computeWorkspaceDiffFingerprint(ctx.cwd))) throw new Error('交付已变化，请重新核对后验收');
        }
        const head = [
          `验收并结项 · ${label(p)}`,
          ...(aggregate ? ['子规划汇总验收'] : [p.goal !== label(p) ? p.goal : '', ...children.lines]),
          aggregate ? '' : researchOnly ? "纯调研结项（无实施里程碑）" : p.validation ? `验证要求：${p.validation}` : `里程碑 ${verified}/${p.milestones.length} 已验证`,
        ];
        let nextOps: string | undefined;
        let closeContent: string | undefined;
        let body = aggregate ? children.lines.join('\n') : researchOnly ? summary(p) : formatAcceptanceCard({ ...p, gapNotes }, diffScan, currentFp);
        if (preview && p.taskId) {
          if (hasConflicts) {
            closeContent = `有 ${conflictCount} 处归档目标冲突，仅结项时需要处理。`;
          } else {
            const resolved = describeClose(p.taskId, preview.recommendedActions);
            nextOps = resolved.ops;
            closeContent = resolved.content;
          }
          if (!hasConflicts) body += "\n" + closeContent;
        }
        const deferAcceptance = () => {
          gateBlockedThisTurn = true;
          executing = false;
          if (partial) grant = undefined;
          display(ctx);
          return output(partial ? "未通过项已保留，暂停执行，未归档。" : "保持待验收只读，未归档。");
        };
        const finalizeArchive = async (plan: Plan, note?: string) => {
          checkDelivery();
          if (hasConflicts && plan.taskId && preview) {
            const resolved = await resolveClose(ctx, plan.taskId, choices, preview);
            if (!resolved) return deferAcceptance();
            const decision = await choose(ctx, [...head, body, resolved.content].join("\n"), [finalOption, "暂不结项"], "permission");
            checkDelivery();
            logEvent(ctx, plan, "interaction", "accept", decision === finalOption ? "approve" : "defer");
            if (decision !== finalOption) return deferAcceptance();
            nextOps = resolved.ops;
          }
          const done = structuredClone(plan);
          if (!researchOnly || aggregate) {
            recordReview(done, 'acceptance', 'approved', partial ? `接受遗留（不计为通过）：${gaps.join('、')}` : note);
            done.gapNotes = gapNotes;
            if (!aggregate && done.taskId) done.acceptedBaseline = currentFp ?? null;
            if (partial) delete done.codeAccepted;
          }
          done.status = "completed";
          done.acceptedGaps = gaps;
          done.next = "";
          update(ctx, done, "accepted");
          if (!done.taskId) {
            finish(ctx, get());
            justArchived = true;
            return output("已验收并归档本地规划。");
          }
          closing = true;
          previewed = true;
          previewOps = nextOps;
          return output(
            `已确认验收。调用 wiki_task_close_apply：taskId=${done.taskId}，actions 按以下最终坐标填写，taskId 仅传顶层，单来源可省 sourceDocs，保留多来源并补充提炼正文；无动作传 []：\n${nextOps}`,
          );
        };
        const acceptCodeOnly = (plan: Plan, note?: string) => {
          checkDelivery();
          gateBlockedThisTurn = true;
          const next = structuredClone(plan);
          recordReview(next, "acceptance", "approved", note || "代码验收通过（暂不归档）");
          next.codeAccepted = true;
          next.status = "acceptance_pending";
          next.next = "代码验收已通过（暂未归档），可按约定完成提交/推送或联调后再次调用 plan_record accept 结项归档";
          const keepExec = grant?.cwd === ctx.cwd;
          update(ctx, next, "code_accepted");
          if (keepExec) {
            executing = true;
            display(ctx);
          }
          return output(
            `已通过代码验收${note ? `（附注：${note}）` : ""}，任务暂未归档。可按约定继续提交/推送或联调；全部收尾后再次调用 plan_record accept 完成结项归档。`,
          );
        };
        const reenterForFeedback = async (plan: Plan, feedback: string) => {
          const next = structuredClone(plan);
          const entry = recordReview(next, "acceptance", "rejected", feedback);
          if (grant?.cwd === ctx.cwd) {
            executing = true;
            update(ctx, next, "acceptance_rejected");
            display(ctx);
            return output(
              `代码验收第 ${entry.round} 轮提出以下修改意见，已进入执行模式，请按原执行范围原地补修并复验（无需修改实施计划，verify 用 affected 标明全部补修项）：\n${feedback}`,
            );
          }
          update(ctx, next, "acceptance_rejected");
          if (next.scope && !reviewOnly(next.scope)) {
            const reconfirm = await choose(
              ctx,
              executionTitle(next, ctx.cwd, next.scope, !!next.collaboration),
              ["确认并执行", "暂不执行"],
              "permission",
            );
            if (current !== next) throw new Error("规划已变化，请重新核对执行范围");
            if (reconfirm === "确认并执行") {
              authorize(ctx, 'dialog', feedback, next.scope, next.collaboration, undefined, next.grantSpec);
              return output(
                `代码验收第 ${entry.round} 轮提出以下修改意见，已重新核对范围并进入执行模式，请原地补修并复验（无需修改实施计划，verify 用 affected 标明全部补修项）：\n${feedback}`,
              );
            }
            gateBlockedThisTurn = true;
            return output(`代码验收第 ${entry.round} 轮修改意见已记录，但暂未恢复执行授权（保持只读）：\n${feedback}`);
          }
          return output(
            `代码验收第 ${entry.round} 轮提出以下修改意见，当前会话无原授权，请用 plan_record request_execution 核对范围后原地补修，verify 用 affected 标明全部补修项：\n${feedback}`,
          );
        };
        const finalizeArchiveAndIterate = (plan: Plan) => {
          checkDelivery();
          const done = structuredClone(plan);
          if (!researchOnly) recordReview(done, "acceptance", "approved");
          done.status = "completed";
          done.acceptedGaps = gaps;
          done.next = "";
          update(ctx, done, "accepted");
          finish(ctx, get());
          const archivedDocs = Object.entries(done.documents).map(
            ([k]) => `${k}: ${join(dir(done.id, true), `${k}.md`)}`,
          );
          const nextGoal = done.charter?.verdictNote
            ? `继续迭代（承接 ${label(done)}）：${done.charter.verdictNote}`
            : `继续迭代：${done.goal}`;
          const nextPlan = create(nextGoal, ctx.cwd, done.storage);
          nextPlan.depth = done.depth;
          nextPlan.originalGoal = done.originalGoal ?? done.goal;
          nextPlan.decisions = [
            `承接上轮验收结论（继续迭代）：${done.charter?.verdictNote ?? done.goal}`,
            ...(archivedDocs.length ? [`上轮归档参考文档：${archivedDocs.join("；")}`] : []),
          ];
          nextPlan.next = "围绕上轮未验证项或下一阶段目标，先明确本轮范围再进入设计";
          save(nextPlan);
          focus(ctx, nextPlan);
          return output(
            `已验收并归档上轮规划，并自动开启下一轮迭代规划（${nextPlan.id.slice(0, 8)}，当前只读规划中）。请先与用户确认本轮迭代范围，再按规范编写技术方案。`,
          );
        };
        const choice = await choose(ctx, [...head, body, hasConflicts ? closeContent : ""].filter(Boolean).join("\n"), options, "permission");
        logEvent(
          ctx,
          p,
          "interaction",
          "accept",
          choice === iterateOption
            ? "approve_iterate"
            : choice === webOption
              ? "web_accept"
              : choice === closeOption
                ? hasConflicts ? "resolve_conflicts" : "approve"
                : choice === codeOnlyOption
                  ? "approve_code_only"
                  : choice === feedbackOption
                    ? "adjust"
                    : choice === "回到执行模式补充验证"
                      ? "reverify"
                      : "defer",
          diffScan?.assessment.level,
        );
        if (current !== p) throw new Error("规划已变化，请重新核对");
        if ((partial || aggregate) && choice && !options.includes(choice)) throw new Error('存在遗留，不能标记通过');
        if (choice === iterateOption) {
          return finalizeArchiveAndIterate(p);
        }
        if (choice === webOption) {
          const res = await openWebAcceptance(ctx, p, diffScan, closeContent, hasConflicts);
          if (current !== p) throw new Error("规划已变化，请重新核对");
          if (res.status === "approved") {
            logEvent(ctx, p, "interaction", "accept", hasConflicts ? "resolve_conflicts" : "approve", diffScan?.assessment.level);
            return finalizeArchive(p, res.note);
          }
          if (res.status === "approved_code_only") {
            logEvent(ctx, p, "interaction", "accept", "approve_code_only", diffScan?.assessment.level);
            return acceptCodeOnly(p, res.note);
          }
          if (res.status === "rejected") {
            logEvent(ctx, p, "interaction", "accept", "reject", diffScan?.assessment.level);
            return reenterForFeedback(p, res.reason);
          }
          return deferAcceptance();
        }
        if (choice === codeOnlyOption) {
          return acceptCodeOnly(p);
        }
        if (choice === feedbackOption) {
          const feedback = (
            await ctx.ui.input("请输入代码修改意见（将原地补修并复验，不修改实施计划）：", undefined, { signal: ctx.signal })
          )?.trim();
          if (feedback) return reenterForFeedback(p, feedback);
          gateBlockedThisTurn = true;
          return output("等待用户补充修改意见，本轮不再追问。");
        }
        if (choice !== closeOption && choice !== "回到执行模式补充验证") {
          return deferAcceptance();
        }
        if (choice === "回到执行模式补充验证") {
          const next = structuredClone(p);
          next.status = "executing";
          if (next.autoReviewed) delete next.autoReviewed.execution;
          if (grant?.cwd === ctx.cwd) {
            executing = true;
            update(ctx, next);
            display(ctx);
            return output("已回到执行模式，范围与决策不变；补充验证后用 plan_record verify 记录。");
          }
          update(ctx, next);
          if (next.scope && !reviewOnly(next.scope)) {
            const reconfirm = await choose(
              ctx,
              executionTitle(next, ctx.cwd, next.scope, !!next.collaboration),
              ["确认并执行", "暂不执行"],
              "permission",
            );
            if (current !== next) throw new Error("规划已变化，请重新核对执行范围");
            if (reconfirm === "确认并执行") {
              authorize(ctx, 'dialog', '补充验证', next.scope, next.collaboration, undefined, next.grantSpec);
              return output("已重新核对范围并回到执行模式，补充验证后用 plan_record verify 记录。");
            }
            gateBlockedThisTurn = true;
            return output("暂不执行，保持只读；如需恢复执行可调用 plan_record request_execution 或按 F6。");
          }
          return output("当前会话没有原授权，保持只读，请用 plan_record request_execution 提供执行范围后恢复执行。");
        }
        return finalizeArchive(p);
      }
      if (u.action === "request_research") {
        if (gateBlockedThisTurn) throw new Error("本轮已处理确认或暂缓，请先响应用户反馈，不再重复弹窗。");
        const p = get();
        if (executing || !needsDesign(p)) throw new Error("仅在调研/技术方案规划阶段可申请调研期临时只读放行");
        if (!u.scope || !u.tools?.length) throw new Error("request_research 必须提供 scope 与 tools");
        if (u.tools.some((t) => researchForbidden.has(t)))
          throw new Error("调研期临时放行仅限外部只读工具，不支持写入、命令或派工工具");
        const title = [`调研期只读工具放行 · ${label(p)}`, `工作目录：${ctx.cwd}`, `放行工具：${u.tools.join("、")}`, `只读范围：${u.scope}`].join("\n");
        if (!ctx.hasUI) {
          gateBlockedThisTurn = true;
          return output(`${title}\n当前无交互界面，未放行外部工具，请仅使用本地只读工具完成调研。`);
        }
        const choice = await choose(ctx, title, ["允许调研只读访问", "拒绝，仅用本地资料"], "permission");
        logEvent(ctx, p, "interaction", "research", choice === "允许调研只读访问" ? "approve" : "cancel");
        if (current !== p) throw new Error("规划已变化，请重新核对");
        if (choice !== "允许调研只读访问") {
          gateBlockedThisTurn = true;
          return output("用户未授权外部调研工具，请仅使用本地只读工具完成调研，不再追问。");
        }
        researchGrant = { cwd: ctx.cwd, tools: new Set(u.tools), scope: u.scope };
        return output(`已授予调研期临时只读访问（${u.tools.join("、")}），仅限当前会话与调研阶段，进入实施计划后自动收回。请严格按以下范围执行只读查证：${u.scope}`);
      }
      if (u.action === "finish_advisory") {
        if (member) throw new Error("仅主控可结束会诊");
        const p = get();
        if (!advisoryGrant) return output("无活动会诊，无需撤权。");
        const pending = pendingAdvisoryMembers();
        if (pending.length) throw new Error(`仍有未回报成员：${pending.join("、")}，等待终态后再收尾。`);
        const reasons = { timeout: "无进展超时", crashed: "离线或进程异常退出", closed: "成员已关闭" };
        const outcomes = [...advisoryGrant.members].map(([name, m]) => {
          if (m.status === "approved") return `${name}：未派发`;
          if (m.status === "reported") return `${name}：已回报`;
          return `${name}：${m.abortReason ? reasons[m.abortReason] : "失败、中止或未完成"}`;
        });
        closeAdvisory(p.id, true);
        return output(`会诊授权已撤销，已请求关闭本轮派发过的共享成员，原目标不变。${outcomes.join("；")}。失败不算证据，不自动重派。必要时在只读范围内补查；原目标明确且证据充分时直接继续原任务，无需重新立项。`);
      }
      if (u.action === "request_advisory") {
        if (gateBlockedThisTurn) throw new Error("本轮已处理确认或暂缓，请先响应用户反馈，不再重复弹窗。");
        const p = get();
        if (executing || !writable(p)) throw new Error("仅在只读规划、修订或待验收阶段可发起动态专家团或调研团");
        if (!u.scope) throw new Error("request_advisory 必须提供 scope 说明本次会诊/调研聚焦范围");
        const allowedTools = u.tools?.map(t => t.trim()).filter(Boolean);
        if (allowedTools?.some(t => researchForbidden.has(t)))
          throw new Error("专家团/调研团透传工具仅限外部只读工具，不支持写入、命令或派工工具");
        const mode: AdvisoryMode = u.mode ?? "advisory";
        if (!u.advisors) return output(buildDynamicCompositionPrompt(p, u.scope, mode, availableExternalTools(), hasWarp() && ctx.hasUI));
        const advisors = normalizeAdvisors(u.advisors as AdvisorSpec[]);
        if (!advisors.length || advisors.length !== u.advisors.length) throw new Error("每位成员需包含有效的 role 与 focus");
        const prompt = await confirmAdvisory(ctx, p, advisors, u.scope, mode, "动态定制", allowedTools);
        if (!prompt) gateBlockedThisTurn = true;
        return output(prompt ?? "用户暂缓研究，保持只读，不再追问。");
      }
      if (u.action === "request_design") {
        if (gateBlockedThisTurn) throw new Error("本轮已处理确认或暂缓，请先响应用户反馈，不再重复弹窗。");
        const p = get();
        if (!u.scope) throw new Error("request_design 必须提供 scope 概述技术方案要点与关键取舍");
        if (p.questions.length) {
          throw new Error(
            `当前仍有 ${p.questions.length} 条未决问题（如：${p.questions[0]}），请先解决未答项再发起技术方案确认`,
          );
        }
        if (!p.documents.design || p.status !== "design_pending") {
          throw new Error(`需先保存技术方案并进入“技术方案待确认”状态（当前：${phase(p)}）`);
        }
        return promptDesignApproval(ctx, p, u.scope);
      }
      const confirmExecution = async (scope: string, collaboration?: boolean, grantSpec?: CapabilityGrant) => {
        const p = get();
        const candidate = { ...p, scope, grantSpec, collaboration };
        const title = executionTitle(candidate, ctx.cwd, scope);
        if (!ctx.hasUI) {
          gateBlockedThisTurn = true;
          update(ctx, candidate);
          return output(`${title}\n尚未授权。请展示上述范围，邀请用户回复“按计划执行”。`);
        }
        const options = ['确认并执行', '调整方案', '暂不执行'];
        const choice = await choose(ctx, title, options, 'permission');
        logEvent(ctx, p, 'interaction', 'execution', choice ? `option_${options.indexOf(choice) + 1}` : 'cancel');
        if (current !== p) throw new Error('规划已变化，请重新核对执行范围');
        if (choice === '确认并执行') return executeApproved(ctx, scope, collaboration, undefined, grantSpec);
        if (choice !== '调整方案') {
          gateBlockedThisTurn = true;
          return output('暂不执行，保留计划并停止，不再追问。');
        }
        if (!p.hasExecuted && !p.documents.plan && !p.documents.design) withdrawSimpleProposal(ctx, p);
        const feedback = (await ctx.ui.input('请输入调整意见（留空则由对话补充）：', undefined, { signal: ctx.signal }))?.trim();
        if (!feedback) gateBlockedThisTurn = true;
        return output(feedback ? `未授权执行，请根据以下意见调整后重新申请：\n${feedback}` : '未授权，等待用户补充意见，本轮不再追问。');
      };
      if (u.action === "request_execution") {
        if (gateBlockedThisTurn) throw new Error("本轮已处理确认或暂缓，请先响应用户反馈，不再重复弹窗。");
        let p = get();
        ready(p);
        if (!u.scope || reviewOnly(u.scope)) throw new Error("scope 只写批准后允许执行的操作、影响和停止点，不能填仅审阅计划、不执行");
        if (executing) {
          if (!u.replaceScope) throw new Error("已在执行中。原计划不变，仅更换授权请用 request_execution 并传 replaceScope:true；修改计划才用 replan");
          executing = false;
          grant = undefined;
          p = { ...p, status: p.milestones.some((m) => !m.evidence) ? "ready" : "acceptance_pending", scope: undefined, grantSpec: undefined, collaboration: undefined, next: "" };
          update(ctx, p);
        }
        return confirmExecution(u.scope, u.collaboration, u.grantSpec);
      }
      if ((u.action === "ask" || u.action === "set_goal") && advisoryGrant) {
        const pending = pendingAdvisoryMembers();
        if (pending.length > 0) {
          throw new Error(
            `调研/会诊团仍有未回报成员（${pending.join("、")}），请等待全员汇合回报后再发起立项决策或锁定目标；如需中止卡住成员请调用 agent_abort`,
          );
        }
      }
      if (u.action === "ask") {
        if (gateBlockedThisTurn) throw new Error("用户已暂缓，本轮不再弹窗或文字追问。");
        if (askCountThisTurn >= 2) {
          throw new Error("本轮已达到弹窗提问上限，不再重复弹窗。若仍有阻塞设计的未决问题，请在正文简洁列出该问题与推荐选项，等用户下一轮回复后再继续。");
        }
        askCountThisTurn += 1;
      }
      if (u.action === 'propose') {
        if (gateBlockedThisTurn) throw new Error('本轮已暂缓，不再提交或请求执行。');
        if (requiresFormalPlan(get(), u.grantSpec)) throw new Error(l3ReviewRequired);
        await checkDocumentCoverage(ctx, get());
      }
      if (u.action === "propose" && !u.lightweight) {
        const cur = get();
        if (cur.documents.plan && isPlanStale(cur)) {
          throw new Error("技术方案已更新，当前实施计划基于旧版设计尚未同步。请先读取最新技术方案并更新实施计划，再调用 propose。");
        }
        if (cur.documents.plan && u.milestones?.length && cur.depth !== "light") {
          let planText = latestPlanContent.get(cur.id);
          if (planText === undefined) {
            try {
              planText = (await readDocForReview(ctx, cur, "plan")).markdown;
            } catch {
              planText = undefined;
            }
          }
          if (planText !== undefined) {
            const missing = findMissingMilestones(u.milestones, planText);
            if (missing.length) {
              throw new Error(
                `提交的里程碑未在实施计划正文中出现，请保持正文里程碑总览与 propose.milestones 同名同序：${missing.join("、")}`,
              );
            }
          }
        }
      }
      let budgetWarningSuffix = "";
      if (u.action === "replan" && u.target !== "patch") {
        const cur = get();
        const budget = evaluateGovernanceBudget(cur);
        const hitCircuitBreaker =
          budget.replanCount >= budget.policy.maxTotalReplans ||
          (budget.costLimitUsd > 0 && budget.totalCostUsd >= budget.costLimitUsd);
        if (hitCircuitBreaker) {
          const reasonText = budget.reasons.join("；") || `已重规划 ${budget.replanCount} 次`;
          if (ctx.hasUI) {
            const optDirect = "继续局部修订（跳过自动评审，直达人工确认）";
            const optFreeze = "冻结当前方案，按现有计划继续推进";
            const optStop = "终止止损（取消当前规划）";
            const cbTitle = [
              `⚠️ 治理预算与收敛熔断 · ${label(cur)}（${budget.policy.label}）`,
              `触发原因：${reasonText}`,
              `本次 replan 目标：${u.target ?? "plan"}${u.next ? ` — ${u.next}` : ""}`,
              "建议避免陷入反复重规划/复审循环，请选择下一步收敛策略：",
            ].join("\n");
            const choice = await choose(ctx, cbTitle, [optDirect, optFreeze, optStop], "permission");
            logEvent(
              ctx,
              cur,
              "interaction",
              "governance_circuit_breaker",
              choice === optDirect ? "continue_direct" : choice === optFreeze ? "freeze" : choice === optStop ? "stop" : "cancel",
            );
            if (current !== cur) throw new Error("规划已变化，请重新核对");
            if (choice === optStop) {
              const cancelled = structuredClone(cur);
              cancelled.status = "cancelled";
              cancelled.next = "";
              finish(ctx, cancelled);
              gateBlockedThisTurn = true;
              return output("已按用户选择终止止损并归档取消当前规划。");
            }
            if (choice !== optDirect) {
              gateBlockedThisTurn = true;
              return output("已冻结当前方案，未执行 replan。请按现有计划或已定决策继续推进，不再反复重规划。");
            }
            // User chose optDirect: cap autoReviewCount and replanDesignReviewCount so subsequent request_design/propose goes straight to human panel
            const capped = structuredClone(cur);
            capped.governance = {
              ...(capped.governance ?? {}),
              autoReviewCount: Math.max(capped.governance?.autoReviewCount ?? 0, budget.policy.maxDesignPlanReviews),
              replanDesignReviewCount: Math.max(capped.governance?.replanDesignReviewCount ?? 0, budget.policy.maxReplanDesignReviews),
              budgetWarned: true,
            };
            update(ctx, capped);
          } else {
            budgetWarningSuffix = `\n\n⚠️ [治理预算预警] ${reasonText}。建议收敛方案、尽快进入最小验证，避免继续扩大重规划循环。`;
          }
        }
      }
      if ((u.action === 'replan' && u.target === 'patch') || u.docImpact) {
        const files = await planningFiles(ctx, get());
        const missing = files.filter(f => !u.docImpact?.some(d => d.docPath === f.path));
        if ((u.target === 'patch' && missing.length) || u.docImpact?.some(d => !files.some(f => f.path === d.docPath)))
          throw new Error('请按已有文件填写 docImpact（sections 或 unchangedReason）：' + files.map(f => f.path).join('、'));
      }
      const previous = get();
      const prevStatus = previous.status;
      // 独立评审后仅重显待审计划，不能用省略参数的提交覆盖范围和证据。
      const resumePanel = u.action === 'propose' && Object.keys(u).length === 1 &&
        prevStatus === 'approval_pending' && previous.documents.plan && previous.scope;
      const result = resumePanel ? '继续审核当前实施计划' : await record(
        structuredClone(get()),
        u,
        ctx,
        executing,
        (p) => update(ctx, structuredClone(p), u.action),
        askQuestion,
        askQuestions,
        () => { gateBlockedThisTurn = true; },
      );
      let goalAuditSuffix = "";
      if (u.action === "set_goal" && advisoryGrant) {
        const ledgers = [...advisoryGrant.members.values()]
          .map((m) => m.extracted)
          .filter((x): x is ExtractedLedger => Boolean(x));
        if (ledgers.length && u.sources?.length) {
          const audit = auditConvergence(ledgers, "", u.sources);
          if (audit.missingSources.length) {
            goalAuditSuffix = `\n提示：调研成员曾上报但未列入 set_goal.sources 的来源：${audit.missingSources
              .slice(0, 6)
              .map((s) => `[${s.member}] ${s.url}`)
              .join("、")}`;
          }
        }
        closeAdvisory(get().id, false);
      } else if (u.action === "set_goal") {
        advisoryGrant = undefined;
        clearAdvisoryState(get().id);
      }
      const p = get();
      if (u.action === "verify" && prevStatus === "executing" && p.status === "acceptance_pending" && shouldAutoReview(p, "execution", ctx.cwd)) {
        return output(`${verifiedSummary(p)}\n\n${triggerAutoReview(ctx, p, "execution")}`);
      }
      if (u.action === 'propose' && u.lightweight && p.scope && canStart(p))
        return confirmExecution(p.scope, p.collaboration, p.grantSpec);
      if (u.action !== "propose" || u.lightweight || !ctx.hasUI || !canStart(p)) return output(`${result}${goalAuditSuffix}${budgetWarningSuffix}`);
      if (shouldAutoReview(p, "plan")) {
        return output(triggerAutoReview(ctx, p, "plan"));
      }
      const grantLine = p.grantSpec ? `结构化权限边界：${formatCapabilityGrant(p.grantSpec)}` : undefined;
      const title = [`${isBugfix(p) ? "Bug 修复单评审" : "实施计划评审"} · ${label(p)}`, p.documents.plan, `工作目录：${ctx.cwd}`,
        `范围与影响：${p.scope}`,
        ...(grantLine ? [grantLine] : []),
        ...(p.collaboration ? [teamNotice] : []),
        ...proposalLines(p)].join("\n");
      const deepLabel = hasWarp() ? deepReviewOptionLabel() : undefined;
      const options = [
        "在网页中查看并审核",
        "确认计划并执行",
        "独立评审计划",
        ...(deepLabel ? [deepLabel] : []),
        "提出修改意见",
        "稍后评审",
      ];
      const choice = await choose(ctx, title, options, "permission");
      logEvent(
        ctx,
        p,
        "interaction",
        "plan_review",
        choice === "在网页中查看并审核"
          ? "web_review"
          : choice === "确认计划并执行"
            ? "approve"
            : choice === "独立评审计划"
              ? "review"
              : deepLabel && choice === deepLabel
                ? "deep_review"
                : choice === "提出修改意见"
                  ? "adjust"
                  : "cancel",
      );
      if (current !== p) throw new Error("规划已变化，请重新核对实施计划");
      if (choice === "在网页中查看并审核") {
        const res = await openWebReviewForStage(ctx, p, "plan");
        if (current !== p) throw new Error("规划已变化，请重新核对实施计划");
        if (res.status === "approved" && p.scope) {
          logEvent(ctx, p, "interaction", "plan_review", "approve");
          return executeApproved(ctx, p.scope, p.collaboration, res.note, p.grantSpec);
        }
        if (res.status === "rejected") {
          logEvent(ctx, p, "interaction", "plan_review", "reject");
          const entry = rejectReview(ctx, p, "plan", res.reason);
          return output(`实施计划第 ${entry.round} 轮审核未通过（已退回实施计划编写中，未授权执行），请根据以下审核意见修订实施计划后重新调用 plan_record propose 提交审核：\n${res.reason}`);
        }
        gateBlockedThisTurn = true;
        return output(`${result}，暂缓评审，保持只读，不再追问。`);
      }
      if (choice === "确认计划并执行" && p.scope) return executeApproved(ctx, p.scope, p.collaboration, undefined, p.grantSpec);
      if (choice === "独立评审计划") {
        const report = await review(pi, ctx, p);
        return output(
          `独立评审结果（尚未确认计划，保持只读，不授权执行）：\n\n${report}\n\n请向用户展示以上评审结论；若有阻断级问题，先按结论修订实施计划并重新 propose（标注 affected），无阻断问题则展示结论后直接调用 plan_record({action:"propose"})，不带其他参数，重显当前计划面板，不重提计划或另行询问。`,
        );
      }
      if (deepLabel && choice === deepLabel) {
        return output(grantDeepReview(ctx, p, "plan"));
      }
      if (choice === "提出修改意见") {
        const feedback = (await ctx.ui.input("请输入对实施计划的修改意见（留空则由对话补充）：", undefined, { signal: ctx.signal }))?.trim();
        if (feedback) {
          logEvent(ctx, p, "interaction", "plan_review", "reject");
          const entry = rejectReview(ctx, p, "plan", feedback);
          return output(`实施计划第 ${entry.round} 轮审核未通过（已退回实施计划编写中，未授权执行），请根据以下审核意见修订实施计划后重新调用 plan_record propose 提交审核：\n${feedback}`);
        }
        gateBlockedThisTurn = true;
        return output("计划待修改，等待用户补充意见，本轮不再追问。");
      }
      gateBlockedThisTurn = true;
      return output(`${result}，暂缓评审，保持只读，不再追问。`);
    },
  });
  pi.registerTool({
    ...common,
    name: "plan_guide",
    label: "工程规划指南",
    description: "读取工程指南。discovery 用于方向未定时的迭代探索与专家会诊；design 传 template 选择主模板，省略只读选型说明；plan 自动附实施计划模板；bugfix 读取轻量《Bug 修复单》单文档模板。",
    parameters: Type.Object({
      topics: Type.Array(Type.Enum(["discovery", "research", "design", "plan", "bugfix"]), { minItems: 1, uniqueItems: true }),
      template: Type.Optional(Type.Enum(
        ["refactoring", "integration", "feature", "business-change", "complex-business", "workflow-audit", "frontier-rd"],
        { description: "refactoring 简化重构（含同时补功能）；integration 已有能力开放或链路融合；feature 新功能；business-change 局部规则调整；complex-business 多场景规则升级；workflow-audit 工作流梳理；frontier-rd 前沿技术预研与 PoC 落地研发。" },
      )),
    }, { additionalProperties: false }),
    async execute(_id, { topics, template }, _signal, _on, ctx) {
      if (template && !topics.includes("design")) throw new Error("技术方案模板仅用于 design");
      const sections: string[] = [];
      for (const topic of topics) {
        if (topic === "bugfix") {
          sections.push(readFileSync(new URL("../templates/plan/bugfix.md", import.meta.url), "utf8"));
          continue;
        }
        sections.push(readFileSync(new URL(`../guides/${guides[topic]}`, import.meta.url), "utf8"));
        const file = topic === "plan" ? "plan/implementation" : topic === "design" && template ? `design/${template}` : undefined;
        if (file) sections.push(readFileSync(new URL(`../templates/${file}.md`, import.meta.url), "utf8"));
        if (topic === "design" && (template === "refactoring" || template === "integration")) {
          sections.push(readFileSync(new URL(`../examples/design/${template}.md`, import.meta.url), "utf8"));
        }
      }
      if (topics.includes("plan") && current) {
        const next = structuredClone(current);
        next.planGuideLoaded = true;
        update(ctx, next);
      }
      return output(sections.join("\n"));
    },
  });
  async function connectTarget(ctx: ExtensionToolContext) {
    const base = get();
    if (declinedWiki || !ctx.hasUI) throw new Error("未确认接续，停止，不新建任务");
    requireWiki(pi);
    const p = await pickWiki(ctx, choices, base, resolveWikiGlobalRoot());
    logEvent(ctx, base, "interaction", "wiki_target", p ? "confirm" : "cancel");
    if (!p) {
      declinedWiki = true;
      throw new Error("已取消接续，停止，不新建任务");
    }
    if (current !== base) throw new Error("当前规划已变化，未接续");
    save(p);
    focus(ctx, p);
    return p;
  }
  pi.registerTool({
    ...common,
    name: "plan_document",
    label: "规划文档",
    description:
      "省略 content/sections 读取，提供 content 或 sections 保存。首次保存提供 taskName。自动模式路径明确可用 standalone:true 独立写 plan；关键取舍先保存 design 等用户确认，再写 plan。section 为二级标题（不含 ##），省略即整稿；修订多个章节时优先传 sections 批量更新以减少轮次。已有计划时新增测试计划用 kind=plan、section=新计划标题，用户可选单独成文或写入同一文件。有旧稿才先读原文。输出上限 50KB/2000行。",
    parameters: Type.Object(
      {
        intent: Type.Optional(Type.Enum(["revise", "add", "sync"])),
        docPath: Type.Optional(text),
        kind: Type.Enum(kinds), content: Type.Optional(text), section: Type.Optional(text),
        sections: Type.Optional(
          Type.Array(
            Type.Object({ section: text, content: text }, { additionalProperties: false }),
            { minItems: 1, description: "批量更新多个二级标题章节，与 content/section 互斥" },
          ),
        ),
        taskName: Type.Optional(Type.String({ pattern: "^[^`/\\\\\\r\\n]{1,20}$", description: "20 字以内的业务短名，不含模板前缀和路径" })),
        standalone: Type.Optional(Type.Boolean({ description: '自动模式首次独立编写实施计划，不授权执行' })),
        direct: Type.Optional(Type.Boolean({ description: "仅用户已有确认方案或明确要求同时生成时，请求跳过单独方案确认，须用户现场同意" })),
        scope: Type.Optional(Type.String({ pattern: "\\S", description: "保存 design 时可选附带方案要点，保存成功后直接拉起技术方案确认面板，省去单独调用 request_design" })),
      },
      { additionalProperties: false },
    ),
    async execute(id, { kind, content, section, sections, taskName, direct, standalone, intent, scope, docPath }, _s, _on, ctx) {
      if (sections && (content !== undefined || section !== undefined)) {
        throw new Error("批量更新章节请只传 sections，不要同时传 content 或 section");
      }
      if (sections && intent === "add") {
        throw new Error("新增独立计划请使用 section + content，不要传 sections");
      }
      const writing = content !== undefined || Boolean(sections?.length);
      if (writing && kind === "research" && advisoryGrant) {
        const pending = pendingAdvisoryMembers();
        if (pending.length > 0) {
          throw new Error(
            `调研/会诊团仍有未回报成员（${pending.join("、")}），请等待全员汇合回报后再一次性归并写入 research 文档；如需中止卡住成员请调用 agent_abort`,
          );
        }
      }
      if (referencesTask(get())) await connectTarget(ctx);
      const p = structuredClone(get());
      if (writing && !writable(p)) throw new Error("任务已结束");
      if (standalone && (!canSimplify(p) || p.depth !== 'auto' || kind !== 'plan' || !content || direct || intent || section || sections || docPath))
        throw new Error('standalone 仅限自动规划首次独立写入完整实施计划，不能跳过待审设计或修订');
      if (writing && (kind === 'plan' || kind === 'design')) await checkDocumentCoverage(ctx, p);
      const sync = intent === 'sync';
      const keys = sections?.map(item => item.section) ?? (section ? [section] : []);
      const files = docPath || sync || (writing && intent !== 'add' && !direct && p.taskId && p.documents[kind] && (kind === 'design' || kind === 'plan'))
        ? (await planningFiles(ctx, p)).filter(f => f.kind === kind) : [];
      const existing = docPath ? files.find(f => f.path === docPath) : files.length === 1 ? files[0] : undefined;
      if ((docPath || sync || files.length > 1) && (!existing || intent === 'add')) throw new Error('请用 docPath 指定本任务已有文件：' + files.map(f => f.path).join('、'));
      const path = existing?.path ?? p.documents[kind];
      if (sync) {
        const allowed = p.changes?.filter(c => c.target === 'patch').flatMap(c => c.pending) ?? [];
        if (!keys.length || !['executing','ready','acceptance_pending'].includes(p.status) || keys.some(key => !allowed.some(d => d.path === path && d.section === key)))
          throw new Error('sync 仅限已登记的局部变更章节');
      }
      if (writing && kind === 'design' && p.hasExecuted && ['executing','acceptance_pending','ready'].includes(p.status) && !sync) throw new Error('先用 replan 登记设计影响，再按章节 sync 或正式修订');
      if (writing && kind === 'plan' && pendingDocs(p).some(d => d.path === p.documents.design)) throw new Error('请先同步技术方案');
      if (writing && existing && p.storage === 'wiki' && (sync || docPath)) {
        for (const key of keys) await wiki(ctx, 'wiki_get', {path, section: key});
      }
      let separateTitle: string | undefined;
      const placement = content && kind === "plan" && p.storage === "wiki" && p.documents.plan &&
        (intent ? intent === "add" : direct || p.status === "plan_drafting");
      if (intent && !writing) throw new Error("intent 仅用于保存规划文档");
      if (intent === "add" && kind !== "plan") throw new Error("intent=add 仅用于新增实施计划");
      if (intent === "revise" && !p.documents[kind]) {
        const kindLabel = kind === "design" ? "技术方案" : kind === "plan" ? "计划" : kind === "research" ? "调研文档" : "完成说明";
        throw new Error(`未关联可修订的${kindLabel}`);
      }
      if (writing && kind === "plan" && needsDesign(p) && isBugfix(p) && p.questions.length)
        throw new Error("请先澄清未决问题，再保存 Bug 修复单。");
      if (writing && kind === "plan" && needsDesign(p) && !isBugfix(p) && !standalone && (p.questions.length || !direct || !ctx.hasUI))
        throw new Error("先澄清问题并保存 design，等待方案确认。本轮停止，不提交里程碑。");
      if (placement && !section) throw new Error("任务已有实施计划，请传 section 指明新计划标题，供用户选择独立文件或写入原文件。");
      if (writing && kind === "plan" && needsDesign(p) && !isBugfix(p) && !standalone && !placement) {
        if (!(await confirmAction(
          ctx, "直接编写实施计划？", "使用已有方案或同时生成两份文档，略过单独的技术方案确认。不授权开发。",
        ))) throw new Error("未同意略过技术方案确认。本轮停止，不提交里程碑。");
        p.designSkippedConfirm = true;
      }
      if (placement && section) {
        if (!ctx.hasUI) throw new Error("需要交互确认计划保存位置，未写入");
        const filename = section.trim().replace(/[^\p{L}\p{N}_]+/gu, "-").replace(/^-|-$/g, "");
        if (!filename || [...filename].length > 80) throw new Error("请使用简短的新计划标题，未写入");
        const prompt = ["新实施计划如何保存？", `原文件：${p.documents.plan}`, `新文件：${filename}.md，章节：${section}`,
          needsDesign(p) ? "使用已有方案，跳过单独的设计确认，不授权执行。" : "不授权执行。"].join("\n");
        const choice = await choose(ctx, prompt, ["单独保存为新文件", "写入原文件的同名章节", "取消"]);
        const separate = choice === "单独保存为新文件";
        const merge = choice === "写入原文件的同名章节";
        logEvent(ctx, p, "interaction", "plan_file", separate ? "separate" : merge ? "section" : "cancel");
        if (separate) {
          separateTitle = filename;
          if (Object.values(p.documents).some(path => path.endsWith(`/${separateTitle}.md`)))
            throw new Error("任务中已有同名文档，请换用新标题，未覆盖原文");
        } else if (!merge) throw new Error("已取消保存，未写入，不提交里程碑。");
      }
      if (writing && !p.taskName && !p.taskId) {
        const name = taskName?.trim() || p.goal.trim();
        if (/^[^`/\\\r\n]{1,20}$/u.test(name) && !/^目标[:：]/.test(name)) p.taskName = name;
        else if (p.storage === "wiki") throw new Error("请用 taskName 提炼 20 字以内的业务短名，不要截断原始需求");
      }
      if (content && kind === "plan" && !section && isBugfix(p)) {
        const issues = lintPlanDocument(content, { bugfix: true });
        if (issues.length) {
          throw new Error(`Bug 修复单缺少必要信息，未保存，请补齐后重新保存：\n- ${issues.join("\n- ")}`);
        }
      } else if (content && kind === "plan" && !section && p.depth !== "light") {
        if (p.documents.design && !p.documents.plan && !p.planGuideLoaded) {
          throw new Error('编写正式实施计划前，请先调用 plan_guide(topics:["plan"]) 读取实施计划指南与模板。');
        }
        const issues = lintPlanDocument(content, { verificationOnly: intent === "add" });
        if (issues.length) {
          throw new Error(`实施计划缺少必要结构，未保存，请补齐后重新保存：\n- ${issues.join("\n- ")}`);
        }
      }
      if (
        content &&
        p.documents[kind] &&
        !section &&
        p.pendingRevision !== kind &&
        !(intent === "revise" && Boolean(p.replanFocus)) &&
        (!ctx.hasUI ||
          !(await confirmAction(
            ctx, "替换整篇文档？",
            `${p.documents[kind]}\n仅更新章节时请取消并指定 section。`,
          )))
      )
        throw new Error("未覆盖原文，请按章节修改");
      if (writing && !sync && kind === "plan" && p.documents.plan && !placement) p.revised = true;
      let value: string;
      const strictSection = sync || intent === "revise" || Boolean(sections?.length);
      if (sections?.length) {
        if (p.storage !== "local") requireWiki(pi);
        let last = "";
        for (const item of sections) {
          last = p.storage === "local"
            ? await localDocument(p, kind, item.content, item.section, { strictSection: true })
            : await writer.write(ctx, id, p, kind, item.content, item.section, undefined, existing);
        }
        value = last;
      } else if (p.storage === "local") {
        value = await localDocument(p, kind, content, section, { strictSection });
      } else {
        requireWiki(pi);
        if (!content) {
          if (!path) {
            if (section) throw new Error("未关联该文档，无法读取指定章节");
            return output(`当前规划尚未创建 ${kind} 文档。`);
          }
          return output((await wiki(ctx, "wiki_get", { path, ...(section ? { section } : {}) })).content);
        }
        value = await writer.write(ctx, id, p, kind, content, separateTitle ? undefined : section, separateTitle, existing);
      }
      if (writing) {
        const revision = p.changes?.at(-1);
        if (!path && (kind === 'design' || kind === 'plan') && revision && !revision.proposed && revision.target !== 'patch') {
          revision.documents.push({ docPath: value, sections: ['全文'] });
        }
        for (const c of p.changes ?? []) {
          c.pending = c.pending.filter(d => d.path !== value || (keys.length > 0 && !keys.includes(d.section)));
        }
        if (kind === "design") {
          p.designVersion = (p.designVersion ?? 0) + 1;
        } else if (kind === "plan") {
          if (!pendingDocs(p).length) {
            if (p.designVersion !== undefined) p.planDesignVersion = p.designVersion;
            delete p.planStale;
          }
          if (!section && !sections?.length && content && value === p.documents.plan) latestPlanContent.set(p.id, content);
          else latestPlanContent.delete(p.id);
        }
        if (sync) {
          if (pendingDocs(p).length) p.planStale = true;
          else {
            if (p.documents.plan) p.planDesignVersion = p.designVersion;
            delete p.planStale;
          }
        } else if (kind === "plan" && (p.revised || placement)) {
          if (p.pendingRevision === "plan") delete p.pendingRevision;
          p.status = "plan_ready";
          p.next = "重新提交里程碑，标明受影响项 affected";
        } else if (kind === "design" && !p.questions.length) {
          if (p.designSkippedConfirm && p.documents.plan && !p.pendingRevision && !p.hasExecuted) {
            p.status = "plan_drafting";
            p.planStale = true;
            p.next = "已同步修订技术方案，请更新实施计划后重新提交评审";
          } else {
            awaitDesignApproval(p);
          }
        } else if (kind === "plan" && (needsDesign(p) || p.status === "plan_drafting")) {
          if (p.pendingRevision === "plan") delete p.pendingRevision;
          p.status = "plan_ready";
          p.next = "按实施计划提交里程碑，等待用户确认";
        }
        try {
          update(ctx, p);
        } catch (err) {
          throw new Error(`正文已写入 ${value}，关联记录未保存：${err}。请先接续已有任务，不要重复新建。`);
        }
      }
      const readabilityInput = sections?.length ? sections.map((s) => s.content).join("\n\n") : content;
      const readabilityWarnings =
        readabilityInput && (kind === "design" || kind === "plan") ? lintReadability(readabilityInput) : [];
      const staleReviewWarning =
        writing &&
        kind === "design" &&
        deepReviewGrant?.stage === "design" &&
        deepReviewGrant.baseDesignVersion !== undefined &&
        p.designVersion !== undefined &&
        p.designVersion > deepReviewGrant.baseDesignVersion
          ? `\n\n⚠️ 当前存在基于旧版技术方案（v${deepReviewGrant.baseDesignVersion}）的在途深度评审，本次已更新至 v${p.designVersion}；请用 agent_send 同步增量变更或调用 agent_abort 中止旧评审后按最新版重审，避免旧版裁决覆盖新版设计。`
          : "";
      const warningSuffix = readabilityWarnings.length
        ? `\n\n可读性提示（非阻塞，建议按条目/表格拆分）：\n- ${readabilityWarnings.join("\n- ")}`
        : "";
      const combinedSuffix = `${staleReviewWarning}${warningSuffix}`;
      if (writing && kind === "design" && p.questions.length) {
        return output(
          `${value}\n注意：当前仍有 ${p.questions.length} 条未决问题（如：${p.questions[0]}），暂未进入“技术方案待确认”状态${scope ? "，本次 scope 未触发确认面板" : ""}；${gateBlockedThisTurn ? "本轮不再追问" : "请先解决未答项再发起确认"}。${combinedSuffix}`,
        );
      }
      if (writing && kind === "design" && scope && p.status === "design_pending" && !p.questions.length && !gateBlockedThisTurn) {
        const res = await promptDesignApproval(ctx, get(), scope);
        if (combinedSuffix && res.content[0]?.type === "text") {
          res.content[0] = { type: "text", text: res.content[0].text + combinedSuffix };
        }
        return res;
      }
      let designSavedHint = "";
      if (writing && kind === "design" && p.status === "design_pending") {
        designSavedHint = gateBlockedThisTurn
          ? '\n技术方案已保存，本轮不再追问。下次继续时可从待确认方案恢复。'
          : '\n技术方案已保存（待确认）。请向用户展示方案摘要并调用 plan_record(action: "request_design", scope: "...") 发起确认面板。';
      }
      let researchAuditHint = "";
      if (writing && kind === "research" && advisoryGrant) {
        const ledgers = [...advisoryGrant.members.values()]
          .map((m) => m.extracted)
          .filter((x): x is ExtractedLedger => Boolean(x));
        if (ledgers.length) {
          const writtenText = content ?? sections?.map((s) => `${s.section}\n${s.content}`).join("\n\n") ?? "";
          researchAuditHint = formatConvergenceAuditWarning(auditConvergence(ledgers, writtenText));
        }
      }
      return output(`${value}${designSavedHint}${researchAuditHint}${combinedSuffix}`);
    },
  });
  pi.registerTool({
    ...common,
    name: "plan_wiki",
    label: "Wiki 协作",
    description: "目标包含明确 Wiki 任务 ID 或路径时直接 pick 请求确认，或通过 /plan wiki 选取，验收时 preview，诊断时 check 只读核对当前目录规划关联。",
    parameters: Type.Object({ action: Type.Enum(["pick", "preview", "check"]) }),
    async execute(_id, { action }, _s, _on, ctx) {
      requireWiki(pi);
      if (action === "check") return output(await checkWiki(ctx));
      if (action === "pick") {
        if (!picking && current && referencesTask(current)) return output(summary(await connectTarget(ctx)));
        if (!picking) throw new Error("请先使用 /plan wiki 接续任务，不能直接切换当前规划");
        const p = await pickWiki(ctx, choices, undefined, resolveWikiGlobalRoot());
        if (!p) return output("未选择任务");
        save(p);
        focus(ctx, p);
        return output(summary(p));
      }
      const p = get();
      if (action !== "preview" || !p.taskId || !(closing || p.status === "acceptance_pending" || p.status === "completed"))
        throw new Error("请先完成全部里程碑验证，或使用 /plan done 验收");
      if (gateBlockedThisTurn) return output("本轮已暂缓，不再请求归档选择。");
      previewed = false;
      const preview = await previewClose(ctx, p.taskId);
      const result = await resolveClose(ctx, p.taskId, choices, preview);
      if (!result) {
        gateBlockedThisTurn = true;
        return output("归档目标未确定，已暂缓。");
      }
      if (previewOps !== result.ops) previewOps = undefined;
      previewed = true;
      const next = !closing ? '' : previewOps !== undefined
        ? '已批准坐标不变，直接调用 wiki_task_close_apply。'
        : '尚未批准这些坐标，调用 wiki_task_close_apply 时由守卫请求确认，不另行询问。';
      return output(`${result.content}\n${next}\n最终动作坐标：\n${result.ops}`);
    },
  });

  function startExecution(ctx: ExtensionContext, collaboration = false, reviewNote?: string) {
    const message = reviewNote
      ? `只在本次授权范围内执行并验证，到约定停止点即停。审核附注：${reviewNote}`
      : "只在本次授权范围内执行并验证，到约定停止点即停。";
    if (!authorize(ctx, "command", message, get().scope, collaboration, reviewNote)) pi.sendUserMessage(message);
  }
  async function handleCommandWebReview(ctx: ExtensionContext, p: Plan, stage: ReviewStage) {
    const res = await openWebReviewForStage(ctx, p, stage);
    if (current !== p || !ctx.isIdle()) return;
    if (stage === "design") {
      if (res.status === "approved") {
        const message = res.note ? `技术方案已通过审核（附注：${res.note}）。` : "技术方案已通过审核。";
        if (!approveDesign(ctx, p, message, res.note)) pi.sendUserMessage(message + planHandoff);
      } else if (res.status === "rejected") {
        const entry = rejectReview(ctx, p, "design", res.reason);
        pi.sendUserMessage(`技术方案第 ${entry.round} 轮审核未通过，请按以下审核意见修订技术方案并重新提交审核：\n${res.reason}`);
      }
      return;
    }
    if (res.status === "approved" && p.scope) {
      startExecution(ctx, p.collaboration, res.note);
    } else if (res.status === "rejected") {
      const entry = rejectReview(ctx, p, "plan", res.reason);
      pi.sendUserMessage(`实施计划第 ${entry.round} 轮审核未通过，请按以下审核意见修订实施计划并重新调用 plan_record propose 提交审核：\n${res.reason}`);
    }
  }
  pi.registerShortcut("f6", {
    description: "按当前阶段一键确认、评审或继续执行",
    async handler(ctx) {
      const p = current;
      if (!ctx.hasUI || !ctx.isIdle() || picking || !p) return;
      if (p.status === "design_pending" && !p.questions.length && p.documents.design) {
        const deepLabel = hasWarp() ? deepReviewOptionLabel() : undefined;
        const choice = await choose(
          ctx,
          `技术方案 · ${label(p)}\n${p.documents.design}`,
          ["在网页中查看并审核", "确认方案并编写实施计划", "独立评审方案", ...(deepLabel ? [deepLabel] : []), "调整方案", "暂不继续"],
          "permission",
        );
        if (current !== p || !ctx.isIdle()) return;
        if (choice === "在网页中查看并审核") {
          await handleCommandWebReview(ctx, p, "design");
        } else if (choice === "确认方案并编写实施计划") {
          const message = "技术方案已确认。";
          if (!approveDesign(ctx, p, message)) pi.sendUserMessage(message + planHandoff);
        } else if (choice === "独立评审方案") {
          reviewRequested = true;
          pi.sendUserMessage("请调用 plan_review，展示独立评审结论，不改稿。");
        } else if (deepLabel && choice === deepLabel) {
          pi.sendUserMessage(grantDeepReview(ctx, p, "design"));
        } else if (choice === "调整方案") {
          const feedback = (await ctx.ui.input("请输入对技术方案的调整意见：", undefined, { signal: ctx.signal }))?.trim();
          if (feedback && current === p && ctx.isIdle()) {
            const entry = rejectReview(ctx, p, "design", feedback);
            pi.sendUserMessage(`技术方案第 ${entry.round} 轮审核未通过，请按以下审核意见修订技术方案并重新提交审核：\n${feedback}`);
          }
        }
        return;
      }
      if (p.status === "plan_ready") {
        pi.sendUserMessage("按已保存的实施计划调用 plan_record propose 提交里程碑。审批前保持只读，scope 只写批准后的操作与停止点；只评审时省略 scope。");
        return;
      }
      if (p.status === "approval_pending" && canStart(p)) {
        if (requiresFormalPlan(p, p.grantSpec)) return ctx.ui.notify(l3ReviewRequired, 'warning');
        const title = [
          `${p.documents.plan ? '实施计划评审' : '核对执行范围'} · ${label(p)}`,
          p.documents.plan,
          `工作目录：${ctx.cwd}`,
          p.scope ? `范围与影响：${p.scope}` : "尚未说明执行范围，请先补充 scope。",
          p.grantSpec && `结构化权限边界：${formatCapabilityGrant(p.grantSpec)}`,
          ...(p.scope && p.collaboration ? [teamNotice] : []),
          ...proposalLines(p),
        ].filter(Boolean).join("\n");
        const deepLabel = hasWarp() ? deepReviewOptionLabel() : undefined;
        const options = p.documents.plan ? ["独立评审计划", ...(deepLabel ? [deepLabel] : []), "提出修改意见", "稍后评审"] : ['提出修改意见', '暂不执行'];
        if (p.scope) options.unshift("确认计划并执行");
        if (p.documents.plan) options.unshift("在网页中查看并审核");
        const choice = await choose(ctx, title, options, "permission");
        if (current !== p || !ctx.isIdle()) return;
        if (choice === "在网页中查看并审核") await handleCommandWebReview(ctx, p, "plan");
        else if (choice === "确认计划并执行" && p.scope) startExecution(ctx, p.collaboration);
        else if (choice === "独立评审计划") {
          reviewRequested = true;
          pi.sendUserMessage("请调用 plan_review，展示独立评审结论，不改稿。");
        } else if (deepLabel && choice === deepLabel) {
          pi.sendUserMessage(grantDeepReview(ctx, p, "plan"));
        } else if (choice === "提出修改意见") {
          const feedback = (await ctx.ui.input("请输入对实施计划的修改意见：", undefined, { signal: ctx.signal }))?.trim();
          if (feedback && current === p && ctx.isIdle()) {
            if (!p.documents.plan && !p.hasExecuted) {
              withdrawSimpleProposal(ctx, p);
              pi.sendUserMessage(`请根据反馈调整简案后重新提交：${feedback}`);
              return;
            }
            const entry = rejectReview(ctx, p, "plan", feedback);
            pi.sendUserMessage(`实施计划第 ${entry.round} 轮审核未通过，请按以下审核意见修订实施计划并重新调用 plan_record propose 提交审核：\n${feedback}`);
          }
        }
        return;
      }
      if ((p.status === "ready" && canStart(p)) || (p.status === "executing" && !executing && (canStart(p) || canResumeReviewFix(p)))) {
        if (requiresFormalPlan(p, p.grantSpec)) return ctx.ui.notify(l3ReviewRequired, 'warning');
        if (p.scope) {
          const choice = await choose(ctx, executionTitle(p, ctx.cwd, p.scope), ["开始执行", "暂不执行"], "permission");
          if (choice !== "开始执行" || current !== p || !ctx.isIdle()) return;
        }
        startExecution(ctx, p.collaboration);
        return;
      }
      if (p.status === "acceptance_pending") {
        pi.sendUserMessage("调用 plan_record accept 发起验收与结项。");
      }
    },
  });

  const actions = {
    show: "查看成果",
    split: "拆分子规划（新会话）",
    scout: "动态前沿调研（--project 使用项目名单）",
    consult: "按问题研究（--project 使用项目名单）",
    approve: "确认实施计划并执行",
    execute: "确认并执行",
    review: "评审方案",
    progress: "展开或收起进度",
    depth: "规划深度",
    pause: "暂停并退出",
    done: "验收与结项",
    reopen: "退回待验收（继续补修）",
    new: "新建规划",
    fix: "轻量修复 Bug",
    resume: "恢复或切换",
    wiki: "接续 Wiki 任务",
    cancel: "取消任务",
    archive: "查看归档",
    settings: "规划设置",
    doctor: "使用诊断",
  };
  function actionLabel(name: string, title: string) {
    return name === "approve" && current?.status === "design_pending" ? "确认技术方案并编写实施计划" : title;
  }
  async function runPlanCommand(args: string, ctx: ExtensionContext) {
      let action = "menu";
      let outcome = "ok";
      let reason: string | undefined;
      if (!ctx.isIdle()) {
        logEvent(ctx, current, "command", "busy", "blocked");
        return ctx.ui.notify("请等待当前运行结束，或先按 Esc 停止", "warning");
      }
      try {
        let cmd = args.trim();
        if (!cmd) {
          const menu = Object.entries(actions).filter(([k]) => {
            if (k === "wiki") return capability(pi) === "ready";
            if (["new", "fix", "resume", "archive", "settings", "doctor"].includes(k)) return true;
            if (!current) return false;
            if (!writable(current)) {
              const allowed = ["show", "pause", "done"];
              if (current.status === "completed" && !current.archivedTo) allowed.push("reopen");
              return allowed.includes(k);
            }
            if (k === "reopen") return false;
            if (k === "scout" || k === "consult" || k === "split") return !executing && writable(current);
            if (k === "approve") return current.status === "design_pending" || (current.status === "approval_pending" && canStart(current));
            if (k === "execute") return !executing && (canStart(current) || canResumeReviewFix(current));
            if (k === "progress")
              return !!current.next || !!current.milestones.length || !!current.questions.length;
            return true;
          });
          const selected = await choose(ctx,
            current ? `Plan · ${label(current)} · ${phase(current)}` : "Plan · 选择起点",
            menu.map(([k, v]) => actionLabel(k, v)),
          );
          if (!selected) { outcome = "cancel"; return; }
          cmd = menu.find(([k, v]) => actionLabel(k, v) === selected)![0];
        }
        const looksLikeBugGoal = (goal: string) =>
          /\b(?:bug|hotfix)\b|缺陷|故障|报错|异常排查|禅道\s*#?\d+/i.test(goal);
        const createAndFocusPlan = async (
          goal: string,
          options?: { workflow?: Workflow; depth?: Plan["depth"] },
        ): Promise<Plan | undefined> => {
          const cap = capability(pi);
          const useWiki = autoWiki() && cap === "ready";
          if (
            autoWiki() &&
            ["legacy", "disabled"].includes(cap) &&
            !(await confirmAction(ctx, "Wiki 需升级或启用", "仅将本次规划保存到本地？"))
          )
            return undefined;
          const p = create(goal, ctx.cwd, useWiki ? "wiki" : "local", options);
          save(p);
          focus(ctx, p);
          return p;
        };
        const startPlan = async (goal: string, options?: { workflow?: Workflow; depth?: Plan["depth"] }) => {
          let resolvedOptions = options;
          if (!resolvedOptions?.workflow && ctx.hasUI && looksLikeBugGoal(goal)) {
            const bugOpt = "轻量 Bugfix（单文档修补单，1 次确认直达执行，推荐）";
            const stdOpt = "标准规划（技术方案 + 实施计划双文档）";
            const picked = await choose(ctx, `检测到缺陷/故障类目标，选择规划模式：\n${goal}`, [bugOpt, stdOpt]);
            if (!picked) return;
            if (picked === bugOpt) resolvedOptions = { ...resolvedOptions, workflow: "bugfix" };
          }
          const p = await createAndFocusPlan(goal, resolvedOptions);
          if (p) pi.sendUserMessage(goal);
        };
        const fixed = /^fix(?:\s+([\s\S]+))?$/.exec(cmd);
        if (fixed) {
          action = "fix";
          const goal = fixed[1]?.trim() || (await askQuestion(ctx, "要诊断或修复哪个 Bug？"))?.text?.trim();
          if (!goal) return;
          await startPlan(goal, { workflow: "bugfix" });
          return;
        }
        const created = /^new(?:\s+([\s\S]+))?$/.exec(cmd);
        if (created) {
          action = "new";
          const goal = created[1]?.trim() || (await askQuestion(ctx, "希望完成什么？"))?.text?.trim();
          if (!goal) return;
          await startPlan(goal);
          return;
        }
        if (/^execute\s/i.test(cmd)) {
          action = "execute";
          outcome = "error";
          reason = "命令附带文字";
          ctx.ui.notify("未执行，当前规划未切换。请单独发送 /plan execute；如需调整计划，请直接回复。", "warning");
          return;
        }
        const extra = /^(\S+)\s+([\s\S]+)$/.exec(cmd);
        if (
          extra &&
          ["show", "pause", "done", "reopen", "cancel", "archive", "settings", "doctor", "list", "depth", "progress", "review", "wiki"].includes(extra[1])
        ) {
          action = extra[1];
          outcome = "error";
          reason = "命令附带文字";
          ctx.ui.notify(`未执行，当前规划未切换。请单独发送 /plan ${extra[1]}；如需新建规划，请用 /plan new <目标>。`, "warning");
          return;
        }
        const approval = /^ap{1,2}rove(?:\s+([\s\S]+))?$/i.exec(cmd);
        if (approval) cmd = "approve";
        const advisoryCmd = /^(scout|consult)(?:\s+(--project)(?=\s|$))?(?:\s+([\s\S]+))?$/i.exec(cmd);
        if (advisoryCmd) cmd = advisoryCmd[1].toLowerCase();
        const splitCmd = /^split(?:\s+([\s\S]+))?$/i.exec(cmd);
        if (splitCmd) cmd = "split";
        action = Object.hasOwn(actions, cmd) ? cmd : cmd.startsWith("resume ") ? "resume" : cmd === "list" ? "list" : "new";
        if (cmd === "doctor") {
          const wikiCheckOption = "核对 Wiki 关联（使用当前模型，只读）";
          const options = ["分析当前会话", "最近 7 天使用情况", "高频错误与拦截", "任务产出记分卡", wikiCheckOption];
          const choice = ctx.hasUI ? await choose(ctx, "pi-plan · 使用诊断", options) : options[0];
          if (!choice) return;
          if (choice === wikiCheckOption) {
            if (!current) throw new Error("请先恢复当前目录的规划，再核对 Wiki 关联");
            requireWiki(pi);
            checkingWiki = true;
            pi.sendUserMessage("仅调用 plan_wiki check，原样展示本目录规划与 Wiki 清单核对结果，不修改任务、文档或绑定。");
          } else {
            const report =
              choice === "分析当前会话"
                ? sessionReport(ctx, current, executing)
                : choice === "任务产出记分卡"
                  ? scorecardReport()
                  : recentReport(choice === "高频错误与拦截");
            if (ctx.hasUI) ctx.ui.notify(report, "info");
            else pi.sendMessage({ customType: "pi-plan-doctor", content: report, display: true });
          }
          return;
        }
        if (cmd === "pause") {
          focus(ctx);
          return;
        }
        if (cmd === "settings") {
          const currentSettings = readSettings();
          const wikiLabel = `默认保存方式：${currentSettings.wiki !== false ? "自动发现 Wiki" : "仅本地"}`;
          const compactLabel = `阶段自动压缩：${currentSettings.compact !== false ? "开启" : "关闭"}`;
          const autoReviewLabel = `阶段自动评审：${currentSettings.autoReview !== false ? "开启（Warp 只读成员）" : "关闭"}`;
          const reviewModelLabel = `深度评审模型：${formatReviewModelConfig(reviewModelConfig())}`;
          const item = await choose(ctx, "pi-plan 设置", [wikiLabel, compactLabel, autoReviewLabel, reviewModelLabel]);
          if (item === wikiLabel) {
            const choice = await choose(ctx, "新规划默认保存方式（不迁移已有任务）", [
              "自动发现 Wiki",
              "仅本地",
            ]);
            if (choice) atomic(settings, JSON.stringify({ ...currentSettings, wiki: choice === "自动发现 Wiki" }));
          } else if (item === compactLabel) {
            const choice = await choose(ctx, "阶段切换时自动压缩上下文（确认方案 / 首次执行）", [
              "开启自动压缩",
              "关闭自动压缩",
            ]);
            if (choice) atomic(settings, JSON.stringify({ ...currentSettings, compact: choice === "开启自动压缩" }));
          } else if (item === autoReviewLabel) {
            const choice = await choose(ctx, "技术方案 / 实施计划 / 实施验收前自动触发 Warp 只读深度评审（轻量深度自动跳过）", [
              "开启阶段自动评审",
              "关闭阶段自动评审",
            ]);
            if (choice) atomic(settings, JSON.stringify({ ...currentSettings, autoReview: choice === "开启阶段自动评审" }));
          } else if (item === reviewModelLabel) {
            const sub = await choose(ctx, "Warp 深度源码评审模型设置", [
              "选择评审模型（从可用模型中选择或手输）",
              "设置推理档位（thinking）",
              "恢复默认（跟随当前模型）",
            ]);
            if (sub === "选择评审模型（从可用模型中选择或手输）") {
              const available = ctx.modelRegistry.getAvailable();
              const enabledPatterns = SettingsManager.inMemory(pi.getSettings()).getEnabledModels() ?? [];
              const seen = new Set<string>();
              const modelMap = new Map<string, { provider?: string; model: string; thinking?: ReviewThinkingLevel }>();
              const modelOptions: string[] = [];
              const addEntry = (
                entry: { provider?: string; model: string; thinking?: ReviewThinkingLevel },
                name?: string,
              ) => {
                const spec = entry.provider ? `${entry.provider}/${entry.model}` : entry.model;
                const key = entry.thinking ? `${spec}:${entry.thinking}` : spec;
                if (seen.has(key)) return;
                seen.add(key);
                const displayLabel = name && name !== entry.model ? `${key} — ${name}` : key;
                modelMap.set(displayLabel, entry);
                modelOptions.push(displayLabel);
              };
              if (enabledPatterns.length > 0) {
                for (const rawPattern of enabledPatterns) {
                  const trimmed = rawPattern.trim();
                  if (!trimmed) continue;
                  let pattern = trimmed;
                  let thinking: ReviewThinkingLevel | undefined;
                  const colon = trimmed.lastIndexOf(":");
                  if (colon > 0) {
                    const maybeThinking = trimmed.slice(colon + 1).trim();
                    if ((REVIEW_THINKING_LEVELS as readonly string[]).includes(maybeThinking)) {
                      thinking = maybeThinking as ReviewThinkingLevel;
                      pattern = trimmed.slice(0, colon).trim();
                    }
                  }
                  const hasGlob = pattern.includes("*") || pattern.includes("?");
                  if (hasGlob) {
                    const regex = new RegExp(
                      `^${pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`,
                      "i",
                    );
                    for (const m of available) {
                      const full = `${m.provider}/${m.id}`;
                      if (regex.test(full) || (!pattern.includes("/") && regex.test(m.id))) {
                        addEntry({ provider: m.provider, model: m.id, ...(thinking ? { thinking } : {}) }, m.name);
                      }
                    }
                  } else {
                    const slash = pattern.indexOf("/");
                    const exact = slash > 0
                      ? available.find((m) => m.provider === pattern.slice(0, slash) && m.id === pattern.slice(slash + 1))
                      : available.find((m) => m.id === pattern);
                    if (exact) {
                      addEntry({ provider: exact.provider, model: exact.id, ...(thinking ? { thinking } : {}) }, exact.name);
                    } else {
                      const parsed = parseReviewModelSpec(pattern);
                      addEntry({ ...parsed, ...(thinking ? { thinking } : {}) });
                    }
                  }
                }
              } else {
                const sorted = [...available].sort((a, b) => `${a.provider}/${a.id}`.localeCompare(`${b.provider}/${b.id}`));
                for (const m of sorted) {
                  addEntry({ provider: m.provider, model: m.id }, m.name);
                }
              }
              const manualOption = "手动输入模型名...";
              const picked = modelOptions.length
                ? await selectTask(
                    ctx,
                    enabledPatterns.length ? "选择深度评审模型（来自 scoped-models）" : "选择深度评审模型",
                    [...modelOptions, manualOption],
                  )
                : manualOption;
              if (picked === manualOption) {
                const raw = (await ctx.ui.input(
                  "输入评审模型（支持 model 或 provider/model，留空取消）：",
                  currentSettings.reviewProvider && currentSettings.reviewModel
                    ? `${currentSettings.reviewProvider}/${currentSettings.reviewModel}`
                    : currentSettings.reviewModel,
                ))?.trim();
                if (raw) {
                  const parsed = parseReviewModelSpec(raw);
                  const next: PlanSettings = { ...currentSettings, reviewModel: parsed.model };
                  if (parsed.provider) next.reviewProvider = parsed.provider;
                  else delete next.reviewProvider;
                  atomic(settings, JSON.stringify(next));
                  ctx.ui.notify(`已设置深度评审模型：${formatReviewModelConfig(reviewModelConfig())}`, "info");
                }
              } else if (picked && modelMap.has(picked)) {
                const chosen = modelMap.get(picked)!;
                const next: PlanSettings = {
                  ...currentSettings,
                  reviewModel: chosen.model,
                };
                if (chosen.provider) next.reviewProvider = chosen.provider;
                else delete next.reviewProvider;
                if (chosen.thinking) next.reviewThinking = chosen.thinking;
                atomic(settings, JSON.stringify(next));
                ctx.ui.notify(`已设置深度评审模型：${formatReviewModelConfig(reviewModelConfig())}`, "info");
              }
            } else if (sub === "设置推理档位（thinking）") {
              const level = await choose(ctx, "深度评审推理档位（thinking）", ["默认（不指定）", ...REVIEW_THINKING_LEVELS]);
              if (level) {
                const next: PlanSettings = { ...currentSettings };
                if (level === "默认（不指定）") delete next.reviewThinking;
                else next.reviewThinking = level as ReviewThinkingLevel;
                atomic(settings, JSON.stringify(next));
                ctx.ui.notify(`已设置深度评审模型：${formatReviewModelConfig(reviewModelConfig())}`, "info");
              }
            } else if (sub === "恢复默认（跟随当前模型）") {
              const next: PlanSettings = { ...currentSettings };
              delete next.reviewModel;
              delete next.reviewProvider;
              delete next.reviewThinking;
              atomic(settings, JSON.stringify(next));
              ctx.ui.notify("已恢复深度评审模型为跟随当前模型", "info");
            }
          }
          return;
        }
        if (cmd === "wiki") {
          requireWiki(pi);
          if (!ctx.hasUI) throw new Error("需要交互界面");
          executing = closing = previewed = false;
          previewOps = undefined;
          picking = true;
          sync(ctx);
          pi.sendUserMessage("调用 plan_wiki pick，接续已有任务。");
          return;
        }
        if (["list", "resume", "archive"].includes(cmd) || cmd.startsWith("resume ")) {
          const archived = cmd === "archive";
          const items = list(archived);
          if (!items.length) return ctx.ui.notify("没有对应的规划", "info");
          const labels = items.map((p) => `${p.id.slice(0, 8)} · ${phase(p)} · ${label(p)}`);
          if (!ctx.hasUI && !cmd.startsWith("resume ")) {
            pi.sendMessage({ customType: key, content: labels.join("\n"), display: true });
            return;
          }
          const selected = cmd.startsWith("resume ")
            ? cmd.slice(7).trim()
            : await selectTask(ctx, archived ? "已归档" : "选择规划", labels);
          if (!selected) return;
          const p = items.find(
            (v, i) => labels[i] === selected || v.id === selected || v.id.slice(0, 8) === selected,
          );
          if (!p) throw new Error("找不到规划");
          if (!archived) focus(ctx, p);
          ctx.ui.notify(summary(p), "info");
          return;
        }
        if (!Object.hasOwn(actions, cmd)) {
          await startPlan(cmd);
          return;
        }
        if (!current && (cmd === "scout" || cmd === "consult")) {
          const topic = advisoryCmd?.[3]?.trim();
          if (topic) {
            const createdPlan = await createAndFocusPlan(topic);
            if (!createdPlan) return;
          }
        }
        const p = get();
        switch (cmd) {
          case "depth": {
            const depth = await choose(ctx, "规划深度", Object.values(depthLabels));
            const match = depths.find(d => depthLabels[d] === depth);
            if (match) {
              const next = structuredClone(p);
              next.depth = match;
              if (isBugfix(next) && (match === "standard" || match === "deep") && !next.documents.plan) {
                next.workflow = "standard";
              }
              update(ctx, next);
            }
            break;
          }
          case "show": {
            ctx.ui.notify(summary(p), "info");
            const keys = Object.keys(p.documents);
            if (!keys.length) break;
            const k = await choose(ctx, "查看正文", keys);
            if (!k) break;
            if (p.storage === "local") ctx.ui.notify(readFileSync(p.documents[k], "utf8"), "info");
            else {
              requireWiki(pi);
              pi.sendUserMessage(`调用 wiki_get 读取并展示 ${p.documents[k]}，不作修改。`);
            }
            break;
          }
          case "split": {
            if (executing || !writable(p)) throw new Error("仅在只读规划、修订或待验收阶段可管理子规划拆分");
            if (p.parentId) {
              const parentFound = findPlan(p.parentId);
              if (!parentFound) throw new Error(`找不到父规划：${p.parentId.slice(0, 8)}`);
              const parent = parentFound.plan;
              const opts = [
                ...(parentFound.archived ? [] : [`回到父规划（新会话）：${label(parent)} (${parent.id.slice(0, 8)})`, `回到父规划（当前会话）：${label(parent)}`]),
                "查看父规划摘要",
              ];
              const pick = await choose(ctx, `当前为子规划 · 父规划：${label(parent)}`, opts);
              if (!pick) break;
              if (pick === "查看父规划摘要") {
                ctx.ui.notify(summary(parent), "info");
              } else if (pick.includes("新会话")) {
                await launchPlanInNewSession(ctx, parent);
              } else {
                focus(ctx, parent);
                ctx.ui.notify(summary(parent), "info");
              }
              break;
            }
            const directGoal = splitCmd?.[1]?.trim();
            if (directGoal) {
              const title = directGoal.replace(/\s+/g, " ").slice(0, 20);
              const child = createChild(p, { title, goal: directGoal });
              save(child);
              const nextParent = structuredClone(p);
              nextParent.workstreams = [...(nextParent.workstreams ?? []), { title, goal: directGoal, planId: child.id }];
              nextParent.next = `已派生子规划「${title}」(${child.id.slice(0, 8)})，可随时通过 /plan split 切换或派生下一块`;
              update(ctx, nextParent, "split_spawn");
              await launchPlanInNewSession(ctx, child, buildChildKickoff(child));
              break;
            }
            const workstreams = p.workstreams ?? [];
            const linkedIds = new Set(workstreams.map((w) => w.planId).filter((id): id is string => Boolean(id)));
            const extras = childrenOf(p.id).filter((item) => !linkedIds.has(item.plan.id));
            const entries: Array<{ label: string; run: () => Promise<void> }> = [];
            for (const [i, ws] of workstreams.entries()) {
              const found = ws.planId ? findPlan(ws.planId) : undefined;
              if (found && !found.archived) {
                entries.push({
                  label: `切到第 ${i + 1} 块（新会话）：${ws.title} [${found.plan.id.slice(0, 8)} · ${phase(found.plan)}]`,
                  run: async () => {
                    await launchPlanInNewSession(
                      ctx,
                      found.plan,
                      `已在新会话中接续子规划「${label(found.plan)}」。请先读取当前子规划与父规划参考文档，继续推进。`,
                    );
                  },
                });
              } else {
                entries.push({
                  label: `${found?.archived ? "重新派生" : "启动"}第 ${i + 1} 块（新会话）：${ws.title}${found?.archived ? `（原规划${phase(found.plan)}）` : ""}`,
                  run: async () => {
                    const child = createChild(p, { title: ws.title, goal: ws.goal });
                    save(child);
                    const nextParent = structuredClone(p);
                    nextParent.workstreams![i].planId = child.id;
                    nextParent.next = `已派生子规划「${ws.title}」(${child.id.slice(0, 8)})，可随时通过 /plan split 切换或派生下一块`;
                    update(ctx, nextParent, "split_spawn");
                    await launchPlanInNewSession(ctx, child, buildChildKickoff(child));
                  },
                });
              }
            }
            for (const extra of extras) {
              if (extra.archived) continue;
              entries.push({
                label: `切到子规划（新会话）：${label(extra.plan)} [${extra.plan.id.slice(0, 8)} · ${phase(extra.plan)}]`,
                run: async () => {
                  await launchPlanInNewSession(
                    ctx,
                    extra.plan,
                    `已在新会话中接续子规划「${label(extra.plan)}」。请先读取当前子规划与父规划参考文档，继续推进。`,
                  );
                },
              });
            }
            const addOption = "手动新建一个子块规划（新会话）";
            const autoOption = "让 Agent 按当前方案自动拆分大块";
            const pick = await choose(
              ctx,
              `子规划拆解 · ${label(p)}`,
              [...entries.map((e) => e.label), addOption, autoOption],
            );
            if (!pick) break;
            if (pick === autoOption) {
              pi.sendUserMessage(
                "请基于当前规划的目标、已定决策和已有文档，将其拆分为 2-4 个边界清晰、可独立设计与验收的大块，调用 plan_record(action:\"split\", chunks:[{title, goal}, ...]) 供我选择启动。",
              );
              break;
            }
            if (pick === addOption) {
              const goal = (await askQuestion(ctx, "子块规划的目标是什么？"))?.text?.trim();
              if (!goal) break;
              const title = goal.replace(/\s+/g, " ").slice(0, 20);
              const child = createChild(p, { title, goal });
              save(child);
              const nextParent = structuredClone(p);
              nextParent.workstreams = [...(nextParent.workstreams ?? []), { title, goal, planId: child.id }];
              nextParent.next = `已派生子规划「${title}」(${child.id.slice(0, 8)})，可随时通过 /plan split 切换或派生下一块`;
              update(ctx, nextParent, "split_spawn");
              await launchPlanInNewSession(ctx, child, buildChildKickoff(child));
              break;
            }
            const matched = entries.find((e) => e.label === pick);
            if (matched) await matched.run();
            break;
          }
          case "scout":
          case "consult": {
            if (executing || !writable(p)) throw new Error("仅在只读规划、修订或待验收阶段可研究");
            const mode = cmd === "scout" ? "research" : "advisory";
            const scope = advisoryCmd?.[3]?.trim() || p.goal;
            if (!advisoryCmd?.[2]) {
              pi.sendUserMessage(buildDynamicCompositionPrompt(p, scope, mode, availableExternalTools(), hasWarp() && ctx.hasUI));
              break;
            }
            const loaded = loadProjectAdvisors(ctx.cwd, mode);
            if (loaded.warning) throw new Error(`${loaded.warning}；去掉 --project 可动态研判`);
            const prompt = await confirmAdvisory(ctx, p, loaded.advisors, scope, mode, "项目配置");
            if (prompt) pi.sendUserMessage(prompt);
            break;
          }
          case "review": {
            const webStage: ReviewStage | undefined =
              p.status === "design_pending" && !p.questions.length && p.documents.design
                ? "design"
                : p.status === "approval_pending" && canStart(p) && p.documents.plan
                  ? "plan"
                  : undefined;
            const deepStage: DeepReviewStage =
              p.status === "acceptance_pending" || p.status === "executing"
                ? "execution"
                : p.documents.plan && !needsDesign(p) && p.status !== "plan_drafting"
                  ? "plan"
                  : "design";
            const deepLabel = hasWarp() ? deepReviewOptionLabel() : undefined;
            const methods = [
              ...(webStage ? ["网页人工审核（在浏览器中查看文档并提交通过/不通过）"] : []),
              "当前会话自审",
              "独立文档评审（当前模型，新上下文，额外一次调用）",
              ...(deepLabel ? [deepLabel] : []),
            ];
            const method = await choose(ctx, "评审方式", methods);
            if (!method) break;
            if (method.startsWith("网页") && webStage) {
              await handleCommandWebReview(ctx, p, webStage);
              break;
            }
            if (deepLabel && method === deepLabel) {
              const next = structuredClone(p);
              const incremental = deepStage === "execution" && Boolean(p.autoReviewed?.execution);
              next.autoReviewed = { ...next.autoReviewed, [deepStage]: true };
              if (deepStage === "execution") {
                const fp = computeWorkspaceDiffFingerprint(ctx.cwd);
                if (fp) next.executionReviewFingerprint = fp;
                next.executionReviewRound = (next.executionReviewRound ?? 0) + 1;
              }
              const keepExecutionForReviewFix = deepStage === "execution" && grant?.cwd === ctx.cwd;
              update(ctx, next, `manual_review_${deepStage}`);
              if (keepExecutionForReviewFix) {
                executing = true;
                display(ctx);
              }
              pi.sendUserMessage(grantDeepReview(ctx, next, deepStage, false, incremental, keepExecutionForReviewFix));
              break;
            }
            executing = false;
            display(ctx);
            reviewRequested = method.startsWith("独立");
            pi.sendUserMessage(
              reviewRequested
                ? "请调用 plan_review，展示独立评审结论，不改稿。"
                : "只读评审当前方案，核实目标、事实、可行性、必要性和验收依据，报告有实际影响的问题。",
            );
            break;
          }
          case "progress":
            collapsed = !collapsed;
            display(ctx);
            break;
          case "approve":
            if (p.questions.length) {
              pi.sendUserMessage(`先问我一个最重要的待决问题，暂不确认方案。${approval?.[1] ?? ""}`);
              break;
            }
            if (p.status === "design_pending") {
              const message = `技术方案已确认。${approval?.[1] ?? ""}`;
              if (!approveDesign(ctx, p, message)) pi.sendUserMessage(`${message}\n${planHandoff}`);
              break;
            }
            if (p.status !== "approval_pending") throw new Error("当前没有待确认的技术方案或实施计划");
            if (approval?.[1]) throw new Error("确认实施计划请单独使用 /plan approve，修改意见请直接回复");
            startExecution(ctx, p.collaboration);
            break;
          case "execute":
            startExecution(ctx);
            break;
          case "cancel":
            if (writable(p) && (await confirmAction(ctx, "取消当前规划？", "本地归档，不修改 Wiki 任务。")))
              finish(ctx, { ...p, status: "cancelled" });
            break;
          case "reopen": {
            if (p.status !== "completed" || p.archivedTo) throw new Error("仅尚未归档的已完成任务可退回待验收");
            if (ctx.hasUI && !(await confirmAction(ctx, "退回待验收状态？", "取消当前结项态，恢复为待验收以便继续补修、复验或重新验收。"))) break;
            closing = false;
            previewed = false;
            previewOps = undefined;
            const next = structuredClone(p);
            next.status = "acceptance_pending";
            next.next = "已退回待验收，可继续补修、复验或调用 plan_record accept 重新发起验收";
            update(ctx, next, "reopen");
            ctx.ui.notify(`已退回待验收 · ${label(next)}`, "info");
            break;
          }
          case "done": {
            if (p.status !== 'completed' && (p.status === 'acceptance_pending' || p.milestones.length || childResults(p).lines.length)) {
              pi.sendUserMessage("调用 plan_record accept 发起验收与结项。");
              break;
            }
            if (p.status !== "completed") update(ctx, { ...p, status: "completed", next: "" });
            if (!p.taskId) {
              finish(ctx, get());
              return;
            }
            requireWiki(pi);
            closing = true;
            previewed = false;
            pi.sendUserMessage(`调用 plan_wiki preview，预览 ${p.taskId} 的结项动作。`);
            break;
          }
        }
      } catch (err) {
        checkingWiki = false;
        outcome = "error";
        reason = category(String(err));
        ctx.ui.notify(String(err), "error");
      } finally {
        if (action !== "doctor") logEvent(ctx, current, "command", action, outcome, reason);
      }
  }
  pi.registerCommand("plan", {
    description: "规划目标、管理任务和执行进度",
    getArgumentCompletions: (prefix) =>
      Object.entries(actions)
        .filter(([k]) => k.startsWith(prefix))
        .map(([value, label]) => ({ value, label: actionLabel(value, label) })),
    handler: runPlanCommand,
  });
  pi.registerCommand("plan-session", {
    description: "在独立新会话中切换并启动指定规划（pi-plan 内部交接入口）",
    handler: async (args, ctx) => {
      const trimmed = args.trim();
      if (!trimmed) return;
      const newline = trimmed.indexOf("\n");
      const planId = (newline >= 0 ? trimmed.slice(0, newline) : trimmed).trim();
      const kickoff = newline >= 0 ? trimmed.slice(newline + 1).trim() : undefined;
      try {
        await openPlanInFreshSession(ctx, planId, kickoff);
      } catch (err) {
        ctx.ui.notify(String(err), "error");
      }
    },
  });
}
