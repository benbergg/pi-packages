import { recordActions } from "../record.ts";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { canResumeReviewFix, canStart, writable } from "../state.ts";
import { executionCandidate, executionTitle } from "./approval.ts";
import { confirmsDesign, designConfirmationWithNote, executionRequestWithNote, explicit, instructions } from "../policy.ts";
import { category, logEvent } from "../diagnostics.ts";
import { referencesTask } from "../wiki.ts";
import { type PlanRuntime, key, tools } from "./session.ts";
import type { ApprovalRuntime } from "./approval.ts";

export function registerSessionEvents(
  runtime: PlanRuntime,
  approval: ApprovalRuntime,
  runPlanCommand: (args: string, ctx: ExtensionContext) => Promise<void>,
) {
  const { pi, session, choices, display, sync, restore, finish, managedMember } = runtime;
  const { choose } = choices;
  const { decide, chooseExecution, approveDesign, authorize } = approval;

  pi.on("session_start", (_, ctx) => {
    session.stopped = false;
    return restore(ctx);
  });
  pi.on("session_tree", (_, ctx) => restore(ctx));
  pi.on("session_shutdown", (_, ctx) => {
    session.resetForShutdown();
    display(ctx);
  });
  pi.on("agent_settled", (event, ctx) => {
    session.memberQuestionCancelled = false;
    if (event.aborted) {
      session.pendingSessionSwitch = undefined;
    } else if (session.pendingSessionSwitch) {
      const req = session.pendingSessionSwitch;
      session.pendingSessionSwitch = undefined;
      const payload = req.kickoff ? `${req.planId}\n${req.kickoff}` : req.planId;
      pi.sendUserMessage(`/plan-session ${payload}`, { expandPromptTemplates: true });
    }
    session.reviewRequested = session.justArchived = session.checkingWiki = false;
    if (session.picking) {
      session.picking = false;
      sync(ctx);
    } else if (session.current) display(ctx);
  });
  pi.on("input", async (e, ctx) => {
    if (e.source === "interactive" && !e.streamingBehavior && !e.images?.length) {
      const planCommand = /^\s*\/plan(?:\s+([\s\S]*))?$/.exec(e.text);
      if (planCommand) {
        await runPlanCommand(planCommand[1] ?? "", ctx);
        return { action: "handled" };
      }
    }
    if (session.current && !session.executing && ctx.isIdle()) {
      const p = session.current;
      try {
        if (p.status === "design_pending" && confirmsDesign(e)) {
          approveDesign(ctx, p);
        } else if (
          p.status === "design_pending" &&
          designConfirmationWithNote(e) &&
          ctx.hasUI &&
          !p.questions.length &&
          p.documents.design
        ) {
          const choice = await decide(ctx, p, () => choose(
            ctx,
            `确认技术方案并附带以下说明进入实施计划编写？\n${e.text.trim()}`,
            ["确认方案并附带说明继续", "仅作为反馈，暂不确认方案"],
            "permission",
          ));
          if (session.current !== p || !ctx.isIdle()) return;
          if (choice === "确认方案并附带说明继续") approveDesign(ctx, p);
        } else if (explicit(e) && (p.status === "design_pending" || canStart(p) || canResumeReviewFix(p))) {
          if (authorize(ctx, "input", { ...executionCandidate(p), collaboration: false })) return { action: "handled" };
        } else if (executionRequestWithNote(e) && (canStart(p) || canResumeReviewFix(p)) && ctx.hasUI && p.scope) {
          const candidate = executionCandidate(p);
          const choice = await chooseExecution(ctx, p, candidate,
            `${executionTitle(p, ctx.cwd, candidate)}\n附带说明：${e.text.trim()}`,
            ["确认并附带说明执行", "仅作为消息，暂不授权"], "确认并附带说明执行");
          if (session.current !== p || !ctx.isIdle()) return;
          if (choice === "确认并附带说明执行" && authorize(ctx, "input", candidate))
            return { action: "handled" };
        }
      } catch (err) {
        logEvent(ctx, session.current, "authorization", "input", "error", category(String(err)));
        ctx.ui.notify(String(err), "warning");
        return { action: "handled" };
      }
    }
  });
  pi.on("before_agent_start", (e, ctx) => {
    session.resetTurnFlags();
    if (session.checkingWiki) e.systemPromptOptions.sections[key] = "只读诊断：仅调用 plan_wiki check，展示结果后停止。";
    else if (session.picking)
      e.systemPromptOptions.sections[key] = "仅调用 plan_wiki pick，请用户选择需要接续的任务，无选择则停止。";
    else if (session.current)
      e.systemPromptOptions.sections[key] =
        instructions(session.current, session.executing, session.readModel(session.current, ctx.cwd)) +
        (referencesTask(session.current) ? "\n目标已给出 Wiki 任务标识。需要接续或保存到该目录时先调用 plan_wiki pick，唯一匹配直接接续，不要让用户输入命令或再选列表。" : "") +
        (session.closing
          ? session.previewed && session.previewOps !== undefined
            ? "\n已确认验收：直接调用 wiki_task_close_apply，taskId 与 actions 按已确认坐标，不改条目标题与路径。"
            : "\n仅处理结项：调用 plan_wiki preview，展示目标和建议变更。使用 wiki_task_close_apply，由守卫核对并在需要时请求批准，不另行询问。请显式传入当前 taskId 与确认的 actions，禁止 sourcePath。"
          : "");
  });
  pi.on("turn_end", ({ message }) => {
    if (!session.current || !writable(session.current) || message.role !== "assistant") return;
    const turnCost = (message as { usage?: { cost?: { total?: number } } }).usage?.cost?.total;
    if (typeof turnCost !== "number" || turnCost <= 0) return;
    const nextCost = Number(((session.current.governance?.totalCostUsd ?? 0) + turnCost).toFixed(4));
    session.current.governance = { ...(session.current.governance ?? {}), totalCostUsd: nextCost };
  });
  pi.on("tool_result", (e, ctx) => {
    if (managedMember && e.toolName === "ask_user_question" && e.details && typeof e.details === "object" &&
        "status" in e.details && e.details.status === "cancelled") session.memberQuestionCancelled = true;
    const planTool = tools.includes(e.toolName);
    if (planTool || (session.current && ["wiki_task_write", "wiki_task_close_preview", "wiki_task_close_apply"].includes(e.toolName))) {
      const request = e.input.request;
      const op = request && typeof request === "object" && "action" in request ? request.action : e.input.action;
      const allowed = [...recordActions, "pick", "preview", "check"];
      const action = typeof op === "string" && allowed.includes(op) ? `${e.toolName}.${op}` : e.toolName;
      const text = e.content[0]?.type === "text" ? e.content[0].text : "";
      logEvent(ctx, session.current, planTool ? "tool" : "wiki", action, e.isError ? "error" : "ok", e.isError ? category(text) : undefined);
    }
    if (!session.current || !session.closing || e.toolName !== "wiki_task_close_apply" || e.isError) return;
    const details: unknown = e.details;
    if (
      details &&
      typeof details === "object" &&
      "archivedTo" in details &&
      typeof details.archivedTo === "string" &&
      "taskId" in details &&
      details.taskId === session.current.taskId
    ) {
      const p = structuredClone(session.current);
      p.archivedTo = details.archivedTo;
      for (const [k, path] of Object.entries(p.documents))
        p.documents[k] = path.replace(`workspace/active/${p.taskId}`, details.archivedTo);
      finish(ctx, p);
      session.justArchived = true;
    }
  });

}
