import type { ExtensionAPI, ExtensionContext, ToolCallEvent } from "@earendil-works/pi-coding-agent";
import { queryWarpAssignment } from "../../../pi-protocol/index.ts";
import type { Choices } from "../choice.ts";
import { logEvent } from "../diagnostics.ts";
import { checkWriteCapability } from "../governance.ts";
import { computeWorkspaceDiffFingerprint } from '../risk.ts';
import { readOnly } from "../policy.ts";
import { create, needsDesign, save, writable, type Plan } from "../state.ts";
import { coordinates, type WikiWriter } from "../wiki.ts";
import type { PlanSessionState } from "./session-state.ts";

export type ToolGuardDecision = { block: true; reason: string; terminate?: boolean } | undefined;

export const PLAN_TOOLS = ["plan_record", "plan_document", "plan_wiki", "plan_review", "plan_guide"] as const;

export const RESEARCH_FORBIDDEN_TOOLS = new Set([
  "write",
  "edit",
  "powershell",
  "wiki_task_write",
  "wiki_task_close_apply",
  "wiki_task_close_preview",
  "agent_spawn",
  "agent_assign",
  "agent_send",
  "agent_apply",
]);

export function allowsResearchTool(granted: Set<string>, name: string): boolean {
  if (granted.has(name)) return true;
  for (const tool of granted) {
    if (tool.startsWith("mcp__") && name.startsWith(`${tool}__`)) return true;
  }
  return false;
}

export interface ToolGuardContext {
  pi: ExtensionAPI;
  state: PlanSessionState;
  writer: WikiWriter;
  choices: Choices;
  managedMember: boolean;
  teamNotice: string;
  focus: (ctx: ExtensionContext, p?: Plan, persist?: boolean) => void;
  display: (ctx: ExtensionContext) => void;
}

function makeDeny(ctx: ExtensionContext, current: Plan | undefined, name: string) {
  return (reason: string): { block: true; reason: string } => {
    const action = (PLAN_TOOLS as readonly string[]).includes(name) ||
      ["bash", "write", "edit", "mcp", "wiki_task_close_preview", "wiki_task_close_apply", "wiki_task_write"].includes(name)
      ? name
      : "other";
    logEvent(ctx, current, "blocked", action, "blocked", reason.startsWith("规划只读") ? "只读限制" : "流程限制");
    return { block: true, reason };
  };
}

function guardManagedMember(
  e: ToolCallEvent,
  ctx: ExtensionContext,
  g: ToolGuardContext,
  deny: (reason: string) => { block: true; reason: string },
): { handled: true; decision: ToolGuardDecision } | { handled: false } {
  if (!g.managedMember) return { handled: false };
  const name = e.toolName;
  const dispatch = name === "agent_spawn" || name === "agent_assign";
  const chat = name === "agent_send";
  if (dispatch) return { handled: true, decision: deny("成员不可二次派工") };
  if (readOnly(e, ctx.cwd) || (PLAN_TOOLS as readonly string[]).includes(name) || g.writer.allows(e)) {
    return { handled: false };
  }
  const assignment = queryWarpAssignment(g.pi.events);
  if (
    assignment.mode &&
    assignment.allowedTools?.length &&
    !RESEARCH_FORBIDDEN_TOOLS.has(name) &&
    allowsResearchTool(new Set(assignment.allowedTools), name)
  ) {
    return { handled: true, decision: undefined };
  }
  if (name === "ask_user_question") {
    if (e.input.kind !== undefined && e.input.kind !== "question")
      return { handled: true, decision: deny("成员只能发起普通提问，重要操作授权请交由主控处理。") };
    if (e.parentToolCallId || !assignment.mode)
      return { handled: true, decision: deny("成员只能在有效派工期间直接向用户提问。") };
    if (g.state.memberQuestionCancelled)
      return { handled: true, decision: deny("用户已取消，本次派工不再追问，请向主控回报。") };
    return { handled: true, decision: undefined };
  }
  if (name === "agent_report" || name === "agent_review_verdict") {
    if (e.parentToolCallId || !assignment.mode)
      return { handled: true, decision: deny("成员只能在有效派工期间提交结构化进度或评审裁决。") };
    return { handled: true, decision: undefined };
  }
  if (chat) {
    if (e.parentToolCallId || !assignment.mode)
      return { handled: true, decision: deny("成员只能在有效派工期间直接发送团队消息。") };
  } else if (e.parentToolCallId || assignment.mode !== "worktree" || !["write", "edit", "bash"].includes(name)) {
    return { handled: true, decision: deny("成员开发操作须有独立工作树和当前任务授权") };
  }
  if (g.state.current && (!g.state.executing || g.state.grant?.cwd !== ctx.cwd)) {
    return { handled: true, decision: deny("成员本地计划尚未授权当前目录执行") };
  }
  return { handled: true, decision: undefined };
}

async function guardUnfocused(
  e: ToolCallEvent,
  ctx: ExtensionContext,
  g: ToolGuardContext,
  deny: (reason: string) => { block: true; reason: string },
): Promise<ToolGuardDecision> {
  const name = e.toolName;
  if (
    !g.managedMember &&
    name === "wiki_task_write" &&
    !e.parentToolCallId &&
    (e.input.docType === "design" || e.input.docType === "plan") &&
    ctx.hasUI &&
    !g.state.bypassWikiConfirmedThisTurn
  ) {
    const docType = String(e.input.docType);
    const labelHint = String(e.input.taskName || e.input.title || e.input.taskId || "新任务");
    const title =
      docType === "plan"
        ? `检测到未启用 pi-plan 直接写入实施计划（${labelHint}）\n直接写入会跳过“先技术方案后实施计划”、工程模板与结构校验。`
        : `检测到未启用 pi-plan 直接写入技术方案（${labelHint}）\n接入 pi-plan 可启用规范模板、分阶段审核与实施跟踪。`;
    const choice = await g.choices.choose(ctx, title, ["改用 pi-plan 规范流程（推荐）", "仅本次直接写入 Wiki"]);
    logEvent(
      ctx,
      undefined,
      "interaction",
      "wiki_bypass",
      choice === "改用 pi-plan 规范流程（推荐）"
        ? "adopt_plan"
        : choice === "仅本次直接写入 Wiki"
          ? "allow_direct"
          : "cancel",
      docType,
    );
    if (choice === "改用 pi-plan 规范流程（推荐）") {
      const rawContent = typeof e.input.content === "string" ? e.input.content : "";
      const firstPara = rawContent
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find((line) => line && !/^#{1,6}\s/.test(line) && !/^[-*>|]/.test(line));
      const goalSummary = firstPara ? `${labelHint}：${firstPara.slice(0, 100)}${firstPara.length > 100 ? "…" : ""}` : labelHint;
      const p = create(goalSummary, ctx.cwd, "wiki");
      if (typeof e.input.taskId === "string" && e.input.taskId.trim()) p.taskId = e.input.taskId.trim();
      const rawName = typeof e.input.taskName === "string" ? e.input.taskName.trim() : "";
      if (/^[^`/\\\r\n]{1,20}$/u.test(rawName)) p.taskName = rawName;
      save(p);
      g.focus(ctx, p);
      return deny(
        "已切换到 pi-plan 规范流程并激活规划工具。请先调用 plan_guide 读取对应指南，再通过 plan_document 保存技术方案（先 design，待用户确认后再写 plan）。",
      );
    }
    if (choice === "仅本次直接写入 Wiki") {
      g.state.bypassWikiConfirmedThisTurn = true;
      return undefined;
    }
    return deny("已取消直接写入 Wiki。如需规范规划请使用 /plan。");
  }
  return (PLAN_TOOLS as readonly string[]).includes(name) ? deny("未聚焦规划") : undefined;
}

function guardAdvisory(
  e: ToolCallEvent,
  ctx: ExtensionContext,
  g: ToolGuardContext,
  deny: (reason: string) => { block: true; reason: string },
): { handled: true; decision: ToolGuardDecision } | { handled: false } {
  const { advisoryGrant, executing, current } = g.state;
  if (!advisoryGrant || advisoryGrant.cwd !== ctx.cwd || executing || !current || !writable(current)) {
    return { handled: false };
  }
  const name = e.toolName;
  const teamLabel = advisoryGrant.mode === "research" ? "前沿调研团" : "专家会诊";
  if (advisoryGrant.tools.size > 0 && !RESEARCH_FORBIDDEN_TOOLS.has(name) && allowsResearchTool(advisoryGrant.tools, name)) {
    const pending = g.state.pendingAdvisoryMembers();
    if (pending.length > 0) {
      return {
        handled: true,
        decision: deny(`${teamLabel}成员（${pending.join("、")}）正在并行使用外部工具调研，请等待全员回报后再抽查复核；如需提前终止请调用 agent_abort`),
      };
    }
    return { handled: true, decision: undefined };
  }
  if (name === "agent_spawn") {
    if (e.parentToolCallId) return { handled: true, decision: deny(`${teamLabel}须由主控直接发起`) };
    if (e.input.base !== undefined) return { handled: true, decision: deny(`${teamLabel}仅允许共享只读成员，禁止传入 base 创建独立工作树`) };
    if (typeof e.input.name !== "string" || !advisoryGrant.names.has(e.input.name))
      return {
        handled: true,
        decision: deny(`${teamLabel}仅允许派发本次已批准的${advisoryGrant.mode === "research" ? "调研" : "专家"}成员：${[...advisoryGrant.names].join("、")}`),
      };
    if (advisoryGrant.strictModelArgs) {
      const { provider, model, thinking } = advisoryGrant.members.get(e.input.name)!.spec;
      const approved = { provider, model, thinking };
      for (const key of ["provider", "model", "thinking"] as const) {
        if (e.input[key] !== approved[key]) {
          return { handled: true, decision: deny(`${e.input.name} 的 ${key} 与授权不符，批准参数：${JSON.stringify(approved)}，未列出的字段请省略`) };
        }
      }
    }
    return { handled: true, decision: undefined };
  }
  if (name === "agent_send") {
    if (e.parentToolCallId) return { handled: true, decision: deny(`${teamLabel}追问须由主控直接发起`) };
    if (typeof e.input.to !== "string" || !advisoryGrant.names.has(e.input.to))
      return { handled: true, decision: deny(`${teamLabel}仅允许向本次已批准成员发送追问：${[...advisoryGrant.names].join("、")}`) };
    return { handled: true, decision: undefined };
  }
  if (name === "agent_close") {
    if (e.parentToolCallId || e.input.removeWorktree === true)
      return { handled: true, decision: deny(`${teamLabel}清理成员不可删除工作树`) };
    return { handled: true, decision: undefined };
  }
  if (name === "agent_abort" && !e.parentToolCallId) {
    return { handled: true, decision: undefined };
  }
  return { handled: false };
}

function guardDeepReview(
  e: ToolCallEvent,
  ctx: ExtensionContext,
  g: ToolGuardContext,
  deny: (reason: string) => { block: true; reason: string },
): { handled: true; decision: ToolGuardDecision } | { handled: false } {
  const { deepReviewGrant, executing, grant } = g.state;
  if (!deepReviewGrant || deepReviewGrant.cwd !== ctx.cwd || (executing && grant?.collaboration)) {
    return { handled: false };
  }
  const name = e.toolName;
  if (name === "agent_spawn") {
    if (e.parentToolCallId) return { handled: true, decision: deny("深度源码评审须由主控直接发起") };
    if (e.input.base !== undefined) return { handled: true, decision: deny("深度源码评审仅允许共享只读成员，禁止传入 base 创建独立工作树") };
    return { handled: true, decision: undefined };
  }
  if (name === "agent_send") {
    if (e.parentToolCallId) return { handled: true, decision: deny("深度源码评审补充说明须由主控直接发起") };
    return { handled: true, decision: undefined };
  }
  if (name === "agent_close") {
    if (e.parentToolCallId || e.input.removeWorktree === true)
      return { handled: true, decision: deny("深度源码评审清理成员不可删除工作树") };
    return { handled: true, decision: undefined };
  }
  if (name === "agent_abort" && !e.parentToolCallId) {
    return { handled: true, decision: undefined };
  }
  return { handled: false };
}

export async function evaluateToolCall(
  e: ToolCallEvent,
  ctx: ExtensionContext,
  g: ToolGuardContext,
): Promise<ToolGuardDecision> {
  const name = e.toolName;
  const s = g.state;
  const deny = makeDeny(ctx, s.current, name);

  if (s.handoff) return { ...deny("等待阶段压缩，停止本轮操作"), terminate: true };
  if (s.checkingWiki) {
    if ((name === "plan_wiki" && e.input.action === "check") || (name === "wiki_task_list" && e.parentToolCallId)) return;
    return deny("诊断期间只允许核对 Wiki 活跃任务清单");
  }
  if (s.justArchived) return deny("结项已完成，本轮不再执行工具");
  if (s.restoreError) return deny(s.restoreError);
  if (s.picking) return name === "plan_wiki" || name === "wiki_task_list" ? undefined : deny("请先选择规划");

  const memberResult = guardManagedMember(e, ctx, g, deny);
  if (memberResult.handled) return memberResult.decision;

  if (!s.current) return guardUnfocused(e, ctx, g, deny);
  if (g.writer.allows(e) || (PLAN_TOOLS as readonly string[]).includes(name) || readOnly(e, ctx.cwd)) return;

  const current = s.current;
  if (
    name === "wiki_task_close_preview" &&
    (s.closing || current.status === "acceptance_pending" || current.status === "completed" || (s.executing && e.parentToolCallId)) &&
    e.input.taskId === current.taskId &&
    !e.input.sourcePath
  ) {
    return;
  }
  if (
    name === "wiki_task_close_preview" &&
    current.taskId &&
    typeof e.input.taskId === "string" &&
    !e.input.sourcePath &&
    !e.parentToolCallId &&
    ctx.hasUI
  ) {
    const target = e.input.taskId.trim().replace(/^(?:pi-wiki\/)?workspace\/active\//, "").replace(/\/$/, "");
    const active = current.taskId;
    if (target && target !== active) {
      if (s.archiveScopeAskedThisTurn) return deny("本轮已询问，请停止，不再追问归档范围。");
      s.archiveScopeAskedThisTurn = true;
      const requested = `仅处理指定任务：${target}`;
      const focused = `仅处理当前任务：${active}`;
      const both = "两个都处理，先当前再指定，合并重复知识";
      const choice = await g.choices.choose(ctx, "选择归档范围 · 仅选择范围，每个任务仍需单独确认", [requested, focused, both]);
      logEvent(ctx, current, "interaction", "archive_scope", choice === requested ? "requested" : choice === focused ? "current" : choice === both ? "both" : "cancel");
      if (!choice) return deny("已取消范围选择，未归档。停止，不再追问。");
      const next = choice === requested
        ? `请提示用户通过 /plan wiki 接续 ${target}，再用 plan_record accept 验收结项。`
        : `${s.closing ? "调用 plan_wiki preview 预览当前任务。" : "请提示用户用 plan_record accept 验收结项。"}${choice === both ? `当前任务结项后再接续 ${target}，避免重复沉淀。` : ""}`;
      return deny(`跨任务预览未执行。用户已选择：${choice}。${next}不要重复询问范围。`);
    }
  }
  if (name === "wiki_task_close_apply" && s.closing && s.previewed && ctx.hasUI && !e.parentToolCallId) {
    const { taskId, actions, sourcePath, cancel } = e.input;
    if (typeof taskId === "string" && taskId === current.taskId && !sourcePath && !cancel && Array.isArray(actions)) {
      if (actions.some(a => !a.sourceDoc || (a.action === "create" && (!a.scope || !a.title || !a.type)) ||
        ((a.action === "merge" || a.action === "supersede") && !a.targetPath)))
        return deny("归档动作缺少来源或目标，请按预览补齐；整批仅归档用空数组。");
      const next = coordinates(taskId, actions);
      const checkBaseline = async () => {
        if (!current.milestones.length) return;
        const baseline = current.acceptedBaseline;
        const actual = computeWorkspaceDiffFingerprint(ctx.cwd);
        if (baseline && actual === baseline) return;
        if (!baseline && await g.choices.confirmAction(ctx, '交付基线不可比', '请人工核对验收后交付未变，确认仍可归档？') && s.current === current && s.closing) return;
        if (s.current !== current) return deny('当前任务已变化');
        const p = structuredClone(current);
        p.status = 'acceptance_pending';
        p.next = '归档前交付基线变化或不可比，请重新核对证据和遗留';
        delete p.acceptedBaseline;
        delete p.acceptedGaps;
        delete p.codeAccepted;
        if (p.autoReviewed) delete p.autoReviewed.execution;
        s.closing = false;
        s.previewed = false;
        s.previewOps = undefined;
        s.grant = undefined;
        s.executing = false;
        save(p);
        g.focus(ctx, p);
        return deny(p.next);
      };
      if (s.previewOps !== undefined && next === s.previewOps) return checkBaseline();
      const changes = [s.previewOps && `原确认：\n${s.previewOps}`, next || "仅归档，不写入正式知识库"].filter(Boolean).join("\n变更为：\n");
      s.previewed = false;
      s.previewOps = undefined;
      if (await g.choices.confirmAction(ctx, `确认归档 ${taskId} 并应用以下变更？`, changes) && s.current === current && s.closing) {
        const blocked = await checkBaseline();
        if (blocked) return blocked;
        s.previewOps = next;
        s.previewed = true;
        return;
      }
      return deny("已保留原任务，重新预览后再确认");
    }
  }
  if (name === "wiki_task_write" || name.startsWith("wiki_task_close_"))
    return deny("请使用 plan_document 或 plan_record accept 结项，不能直接写入或归档其他任务");

  const cwd = ctx.cwd;
  if (!s.executing && name === "bash" && needsDesign(current)) return;
  if (!s.executing && s.researchGrant && s.researchGrant.cwd === cwd && allowsResearchTool(s.researchGrant.tools, name)) return;

  const advisoryResult = guardAdvisory(e, ctx, g, deny);
  if (advisoryResult.handled) return advisoryResult.decision;

  const deepReviewResult = guardDeepReview(e, ctx, g, deny);
  if (deepReviewResult.handled) return deepReviewResult.decision;

  if (!s.executing) return deny(`规划只读：不允许 ${name}。使用查询工具或先由用户授权执行。`);

  const dispatch = name === "agent_spawn" || name === "agent_assign";
  const chat = name === "agent_send";
  if (name === "agent_apply" && (e.parentToolCallId || !ctx.hasUI || s.grant?.cwd !== cwd || !s.grant.collaboration))
    return deny("集成成员成果需要当前目录的协作执行授权和直接调用");
  if (dispatch || chat) {
    if (!ctx.hasUI || e.parentToolCallId || s.grant?.cwd !== cwd) return deny("协作需要当前目录的执行授权和交互确认");
    if (s.grant.collaboration) return;
    const plan = current, approved = s.grant;
    const mode = name === "agent_spawn" ? (e.input.base === undefined ? "新建 Tab，共享只读" : `新建 Tab，独立工作树，基线 ${e.input.base}`) : "复用原会话与工作区";
    const detail = `${plan.scope}\n${g.teamNotice}\n首次操作：${name} → ${chat ? e.input.to : e.input.name}（${mode}）\n${chat ? e.input.message : e.input.task}`;
    if (await g.choices.confirmAction(ctx, "允许本次计划范围内的成员协作？", detail) &&
        s.current === plan && s.executing && s.grant === approved && ctx.cwd === cwd) {
      approved.collaboration = true;
      return;
    }
    return deny("协作未批准或授权已变化，不自动重试");
  }
  if (s.grant?.cwd === ctx.cwd) {
    const spec = s.grant.grantSpec;
    if (spec) {
      if ((name === "write" || name === "edit") && typeof e.input.path === "string") {
        const violation = checkWriteCapability(cwd, e.input.path, spec);
        if (violation) return deny(violation);
      } else if (name === "bash" && spec.allowBash === false) {
        return deny("越界拦截：当前授权未允许执行 Bash 命令，如需运行请先用 request_execution(replaceScope:true) 申请范围变更");
      } else if (spec.externalPolicy === "none" && (name === "mcp" || name.startsWith("mcp__"))) {
        return deny(`越界拦截：当前授权外发策略为 none，禁止调用外部工具 ${name}，请另行确认外发授权`);
      }
    }
    return;
  }
  s.executing = false;
  s.grant = undefined;
  g.display(ctx);
  return deny(`已暂停，未授权 ${name}。先核对范围再申请授权，不自动重试。`);
}
