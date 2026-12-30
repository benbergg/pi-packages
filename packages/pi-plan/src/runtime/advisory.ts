import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { PI_EVENTS, PROTOCOL_VERSION, type CloseAdvisoryEvent } from "../../../pi-protocol/index.ts";
import { clearAdvisoryState, saveAdvisoryState } from "./advisory-store.ts";
import { RESEARCH_FORBIDDEN_TOOLS } from "./tool-guard.ts";
import type { AdvisoryMemberState } from "./session-state.ts";
import { writable, type Plan } from "../state.ts";
import { label, output } from "./presentation.ts";
import type { Action } from "../record.ts";
import { logEvent } from "../diagnostics.ts";
import {
  buildAdvisorBrief,
  resolveAdvisorModels,
  buildAdvisoryDispatchPrompt,
  advisoryRequestPrompt,
  buildSingleSessionAdvisoryPrompt,
  loadProjectAdvisors,
  normalizeAdvisors,
  type AdvisoryMode,
  type AdvisorSpec,
} from "../advisory.ts";
import type { PlanRuntime } from "./session.ts";

const researchForbidden = RESEARCH_FORBIDDEN_TOOLS;
export type AdvisoryRuntime = ReturnType<typeof createAdvisory>;
export function createAdvisory(runtime: PlanRuntime) {
  const { pi, session, choices, get, member, hasWarp, reviewModelConfig } = runtime;
  const { choose } = choices;

  function closeAdvisory(planId: string, strict: boolean) {
    const names = [...(session.advisoryGrant?.members ?? [])].filter(([, m]) => m.taskId).map(([name]) => name);
    clearAdvisoryState(planId, strict);
    session.advisoryGrant = undefined;
    if (names.length) {
      const event: CloseAdvisoryEvent = { protocolVersion: PROTOCOL_VERSION, names };
      pi.events.emit(PI_EVENTS.CLOSE_ADVISORY, event);
    }
  }

  function requireNewAdvisory() {
    if (session.advisoryGrant) throw new Error("已有会诊授权，请先等待在途成员回报并用 finish_advisory 收尾，再申请新阵容。");
  }

  async function confirmAdvisory(
    ctx: ExtensionContext, p: Plan, advisors: AdvisorSpec[], scope: string,
    mode: AdvisoryMode, source: "项目配置" | "动态定制", tools: string[] = [],
  ): Promise<string | undefined> {
    requireNewAdvisory();
    const single = () => buildSingleSessionAdvisoryPrompt(p, advisors, scope);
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
    if (session.current !== p) throw new Error("规划已变化，请重新核对");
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
    const kindLabel = mode === "research" ? "前沿技术只读调研团" : "规划期只读专家会诊";
    const members = new Map<string, AdvisoryMemberState>();
    for (const advisor of advisors) {
      members.set(advisor.name, {
        spec: advisor,
        brief: buildAdvisorBrief(p, advisor, scope, mode, allowedTools, advisors),
        status: "approved",
      });
    }
    session.advisoryGrant = {
      strictModelArgs: true,
      cwd: ctx.cwd,
      mode,
      scope: `${kindLabel}（${label(p)}）：${scope}；仅允许共享目录只读分析${allowedTools.length ? `及已批准只读工具（${allowedTools.join("、")}）` : ""}，禁止修改文件、创建工作树或运行 Shell`,
      names: new Set(advisors.map((a) => a.name)),
      tools: new Set(allowedTools),
      members,
      barrier: advisors.length > 1,
    };
    saveAdvisoryState(p.id, session.advisoryGrant);
    return buildAdvisoryDispatchPrompt(p, advisors, scope, mode, allowedTools);
  }
  function finishAdvisory() {
    if (member) throw new Error("仅主控可结束会诊");
    const p = get();
    if (!session.advisoryGrant) return output("无活动会诊，无需撤权。");
    const pending = session.pendingAdvisoryMembers();
    if (pending.length) throw new Error(`仍有未回报成员：${pending.join("、")}，等待终态后再收尾。`);
    const reasons = { timeout: "无进展超时", crashed: "离线或进程异常退出", closed: "成员已关闭" };
    const outcomes = [...session.advisoryGrant.members].map(([name, m]) => {
      if (m.status === "approved") return `${name}：未派发`;
      if (m.status === "reported") return `${name}：已回报`;
      if (m.status === "stale_report") return `${name}：过时参考，不计通过`;
      return `${name}：${m.abortReason ? reasons[m.abortReason] : "失败、中止或未完成"}`;
    });
    closeAdvisory(p.id, true);
    return output(`会诊授权已撤销，已请求关闭本轮派发过的共享成员，原目标不变。${outcomes.join("；")}。失败不算证据，不自动重派。必要时在只读范围内补查；原目标明确且证据充分时直接继续原任务，无需重新立项。`);
  }

  async function requestAdvisory(ctx: ExtensionContext, request: Action<"request_advisory">, project = false) {
    const p = get();
    if (session.executing || !writable(p)) throw new Error("仅在只读规划、修订或待验收阶段可研究");
    const { scope, mode = "advisory" } = request;
    if (project) {
      const loaded = loadProjectAdvisors(ctx.cwd, mode);
      if (loaded.warning) throw new Error(`${loaded.warning}；去掉 --project 可显式指定成员`);
      return confirmAdvisory(ctx, p, loaded.advisors, scope, mode, "项目配置");
    }
    const allowed = request.tools?.map(t => t.trim());
    if (allowed?.some(t => researchForbidden.has(t))) throw new Error("会诊工具仅限外部只读工具，不支持写入、命令或派工工具");
    if (!request.advisors) return advisoryRequestPrompt(scope, mode, hasWarp() && ctx.hasUI);
    const advisors = normalizeAdvisors(request.advisors);
    if (advisors.length !== request.advisors.length) throw new Error("每位成员需包含有效的 role 与 focus");
    return confirmAdvisory(ctx, p, advisors, scope, mode, "动态定制", allowed);
  }
  return { requestAdvisory, closeAdvisory, finishAdvisory };
}
