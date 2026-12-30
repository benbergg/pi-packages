import { existsSync } from "node:fs";
import { type ExtensionAPI, type ExtensionCommandContext, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { queryWarpCapabilities } from "../../../pi-protocol/index.ts";
import { readPlanSettings, resolveReviewModelConfig, type DeepReviewModelConfig } from "../config.ts";
import { clearAdvisoryState, loadAdvisoryState } from "./advisory-store.ts";
import { PLAN_TOOLS } from "./tool-guard.ts";
import { PlanSessionState } from "./session-state.ts";
import {
  archive,
  statusLabels,
  dir,
  findPlan,
  load,
  phase,
  save,
  summary,
  syncChildCompletionToParent,
  writable,
  type Plan,
} from "../state.ts";
import { displayPlan, label } from "./presentation.ts";
import { createChoices } from "../choice.ts";
import { reviewOnly } from "../record.ts";
import { category, logEvent } from "../diagnostics.ts";
import { capability, WikiWriter } from "../wiki.ts";

export const key = "pi-plan";
export const tools: string[] = [...PLAN_TOOLS];
export const common = { defaultActive: false, executionMode: "sequential", exposure: "model-only" } as const;

export function createSession(pi: ExtensionAPI) {
  const choices = createChoices(pi);
  const session = new PlanSessionState();
  const writer = new WikiWriter();
  const display = (ctx: ExtensionContext) => displayPlan(ctx, session, key);
  const readSettings = readPlanSettings;
  const autoWiki = () => readSettings().wiki !== false;
  const hasWarp = () => queryWarpCapabilities(pi.events).available || pi.getAllTools().some((t) => t.name === "agent_spawn");
  function reviewModelConfig(): DeepReviewModelConfig {
    return resolveReviewModelConfig(readSettings());
  }
  const member = Boolean(process.env.PI_WARP_MEMBER);
  const managedMember = member && process.env.PI_WARP_MANAGED === "1";
  function get() {
    if (!session.current) throw new Error("请先使用 /plan 选择规划");
    return session.current;
  }
  function sync(ctx: ExtensionContext) {
    const active = pi.getActiveTools();
    const enabled = !!session.current || session.picking;
    const desired = enabled ? [...tools, "grep", "find", "ls"] : [];
    const keep = active.filter(
      (t) => !session.addedTools.includes(t) && (!tools.includes(t) || enabled),
    );
    session.addedTools = desired.filter((t) => !keep.includes(t));
    const next = [...keep, ...session.addedTools];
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
    session.pendingSessionSwitch = { planId: target.id, kickoff };
  }
  function focus(ctx: ExtensionContext, p?: Plan, persist = true) {
    const previous = session.current;
    // 历史计划中的仅评审声明不能作为快捷执行入口的授权范围。
    session.focus(p?.scope && reviewOnly(p.scope) ? { ...p, scope: undefined, collaboration: undefined } : p);
    if (p || previous) logEvent(ctx, p ?? previous, persist ? "focus" : "restore", p ? "select" : "exit");
    if (session.current && writable(session.current)) {
      session.advisoryGrant = loadAdvisoryState(session.current.id, ctx.cwd);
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
        session.restoreError = String(err);
        logEvent(ctx, undefined, "restore", "load", "error", category(session.restoreError));
        display(ctx);
        ctx.ui.notify(`无法恢复，保持只读：${err}。可 /plan resume 或 /plan pause`, "error");
        return;
      }
    }
    focus(ctx, p, false);
    if (session.current && ctx.hasUI) ctx.ui.notify(summary(session.current, session.readModel(session.current, ctx.cwd)), 'info');
  }
  function update(ctx: ExtensionContext, p: Plan, cause?: string) {
    save(p);
    if (session.current && session.current.status !== p.status) logEvent(ctx, p, "state", statusLabels[session.current.status], "ok", cause);
    session.updateCurrent(p, ctx.cwd);
    display(ctx);
  }
  function finish(ctx: ExtensionContext, p: Plan) {
    if (p.status === "completed") session.requireAdvisorySettled();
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
  return {
    pi, session, choices, writer, get, update, display, focus, sync, restore, finish,
    buildChildKickoff, openPlanInFreshSession, launchPlanInNewSession,
    managedMember, member, hasWarp, reviewModelConfig, autoWiki,
  };
}
export type PlanRuntime = ReturnType<typeof createSession>;
