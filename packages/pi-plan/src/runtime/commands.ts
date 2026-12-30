import { readFileSync } from "node:fs";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  canResumeReviewFix,
  projectTaskReadModel,
  canStart,
  create,
  canRequireFormalPlan,
  isBugfix,
  list,
  phase,
  save,
  summary,
  writable,
  type Plan,
} from "../state.ts";
import { executionCandidate, planHandoff } from "./approval.ts";
import { label } from "./presentation.ts";
import { category, logEvent, recentReport, sessionReport } from "../diagnostics.ts";
import { capability, requireWiki } from "../wiki.ts";
import { type PlanRuntime, key } from "./session.ts";
import type { ApprovalRuntime } from "./approval.ts";
import type { ReviewRuntime } from "./review-flow.ts";
import type { AdvisoryRuntime } from "./advisory.ts";
import type { SplitRuntime } from "./split.ts";
import type { Acceptance } from "./acceptance.ts";
import { openSettings } from "./settings.ts";

export function registerCommands(
  runtime: PlanRuntime,
  approval: ApprovalRuntime,
  reviews: ReviewRuntime,
  advisory: AdvisoryRuntime,
  split: SplitRuntime,
  acceptance: Acceptance,
) {
  const { pi, session, choices, get, update, display, focus, sync, finish, openPlanInFreshSession, autoWiki } = runtime;
  const { choose, confirmAction, askQuestion, selectTask } = choices;
  const { approveDesign, continueDesign, withdrawSimpleProposal, startExecution } = approval;
  const { reviewCommand } = reviews;
  const { requestAdvisory } = advisory;
  const { splitCommand } = split;
  const { done } = acceptance;

  const actions = {
    show: "查看成果",
    split: "拆分子规划（新会话）",
    scout: "申请只读调研（--project 使用项目名单）",
    consult: "申请只读会诊（--project 使用项目名单）",
    approve: "确认实施计划并执行",
    execute: "确认并执行",
    review: "评审方案",
    progress: "展开或收起进度",
    formal: "要求正式计划",
    pause: "暂停并退出",
    done: "验收与结项",
    reopen: "退回待验收（继续补修）",
    new: "新建规划",
    resume: "恢复或切换",
    wiki: "接续 Wiki 任务",
    cancel: "取消任务",
    archive: "查看归档",
    settings: "规划设置",
    doctor: "使用诊断",
  };
  function actionLabel(name: string, title: string) {
    if (name === 'approve' && session.current && projectTaskReadModel(session.current).delivery.confirmedDesign) return '继续编写实施计划';
    return name === "approve" && session.current?.status === "design_pending" ? "确认技术方案并编写实施计划" : title;
  }
  async function runPlanCommand(args: string, ctx: ExtensionContext) {
    let action = "menu";
    let outcome = "ok";
    let reason: string | undefined;
    if (!ctx.isIdle()) {
      logEvent(ctx, session.current, "command", "busy", "blocked");
      return ctx.ui.notify("请等待当前运行结束，或先按 Esc 停止", "warning");
    }
    try {
      let cmd = args.trim();
      if (!cmd) {
        const menu = Object.entries(actions).filter(([k]) => {
          if (k === "wiki") return capability(pi) === "ready";
          if (["new", "resume", "archive", "settings", "doctor"].includes(k)) return true;
          if (!session.current) return false;
          if (!writable(session.current)) {
            const allowed = ["show", "pause", "done"];
            if (session.current.status === "completed" && !session.current.archivedTo) allowed.push("reopen");
            return allowed.includes(k);
          }
          if (k === "formal") return canRequireFormalPlan(session.current);
          if (k === "reopen") return false;
          if (k === "scout" || k === "consult" || k === "split") return !session.executing && writable(session.current);
          if (k === "approve") return projectTaskReadModel(session.current).delivery.confirmedDesign || session.current.status === "design_pending" || (session.current.status === "approval_pending" && canStart(session.current));
          if (k === "execute") return !session.executing && (canStart(session.current) || canResumeReviewFix(session.current));
          if (k === "progress")
            return !!session.current.next || !!session.current.milestones.length || !!session.current.questions.length;
          return true;
        });
        const selected = await choose(ctx,
          session.current ? `Plan · ${label(session.current)} · ${phase(session.current)}` : "Plan · 选择起点",
          menu.map(([k, v]) => actionLabel(k, v)),
        );
        if (!selected) { outcome = "cancel"; return; }
        cmd = menu.find(([k, v]) => actionLabel(k, v) === selected)![0];
      }
      const createAndFocusPlan = async (goal: string): Promise<Plan | undefined> => {
        const cap = capability(pi);
        const useWiki = autoWiki() && cap === "ready";
        if (
          autoWiki() &&
          ["legacy", "disabled"].includes(cap) &&
          !(await confirmAction(ctx, "Wiki 需升级或启用", "仅将本次规划保存到本地？"))
        )
          return undefined;
        const p = create(goal, ctx.cwd, useWiki ? "wiki" : "local");
        save(p);
        focus(ctx, p);
        return p;
      };
      const startPlan = async (goal: string) => {
        const p = await createAndFocusPlan(goal);
        if (p) pi.sendUserMessage(goal);
      };
      const removed = /^(fix|depth)(?:\s|$)/i.exec(cmd);
      if (removed) {
        action = removed[1];
        outcome = "error";
        reason = "命令已移除";
        ctx.ui.notify(`/plan ${action} 已移除。新建任务请用 /plan new <目标>，要求正式计划请用 /plan formal。`, "warning");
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
        ["show", "pause", "done", "reopen", "cancel", "archive", "settings", "doctor", "list", "formal", "progress", "review", "wiki"].includes(extra[1])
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
        const options = ["分析当前会话", "最近 7 天使用情况", "高频错误与拦截", wikiCheckOption];
        const choice = ctx.hasUI ? await choose(ctx, "pi-plan · 使用诊断", options) : options[0];
        if (!choice) return;
        if (choice === wikiCheckOption) {
          if (!session.current) throw new Error("请先恢复当前目录的规划，再核对 Wiki 关联");
          requireWiki(pi);
          session.checkingWiki = true;
          pi.sendUserMessage("仅调用 plan_wiki check，原样展示本目录规划与 Wiki 清单核对结果，不修改任务、文档或绑定。");
        } else {
          const report =
            choice === "分析当前会话"
              ? sessionReport(ctx, session.current, session.executing)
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
      if (cmd === "settings") return await openSettings(runtime, ctx);
      if (cmd === "wiki") {
        requireWiki(pi);
        if (!ctx.hasUI) throw new Error("需要交互界面");
        session.pauseExecution();
        session.closing = session.previewed = false;
        session.previewOps = undefined;
        session.picking = true;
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
      if (!session.current && (cmd === "scout" || cmd === "consult")) {
        const topic = advisoryCmd?.[3]?.trim();
        if (topic) {
          const createdPlan = await createAndFocusPlan(topic);
          if (!createdPlan) return;
        }
      }
      const p = get();
      switch (cmd) {
        case "formal": {
          if (!canRequireFormalPlan(p)) throw new Error("仅可在编写实施计划前要求正式计划，当前任务未变更。");
          const next: Plan = { ...p, depth: "deep" };
          if (isBugfix(next)) delete next.workflow;
          if (p.status === "approval_pending") withdrawSimpleProposal(ctx, next);
          else update(ctx, next);
          ctx.ui.notify("已要求正式计划（L3），提交实施计划并获批后才能执行。", "info");
          break;
        }
        case "show": {
          ctx.ui.notify(summary(p, session.readModel(p, ctx.cwd)), "info");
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
          await splitCommand(ctx, p, splitCmd?.[1]?.trim());
          break;
        }
        case "scout":
        case "consult": {
          const prompt = await requestAdvisory(ctx, {
            action: "request_advisory", mode: cmd === "scout" ? "research" : "advisory",
            scope: advisoryCmd?.[3]?.trim() || p.goal,
          }, Boolean(advisoryCmd?.[2]));
          if (prompt) pi.sendUserMessage(prompt);
          break;
        }
        case "review": await reviewCommand(ctx, p); break;
        case "progress":
          session.collapsed = !session.collapsed;
          display(ctx);
          break;
        case "approve":
          if (p.questions.length) {
            pi.sendUserMessage(`先问我一个最重要的待决问题，暂不确认方案。${approval?.[1] ?? ""}`);
            break;
          }
          if (projectTaskReadModel(p).delivery.confirmedDesign) return continueDesign(ctx, p);
          if (p.status === "design_pending") {
            const message = `技术方案已确认。${approval?.[1] ?? ""}`;
            approveDesign(ctx, p);
            pi.sendUserMessage(`${message}\n${planHandoff}`);
            break;
          }
          if (p.status !== "approval_pending") throw new Error("当前没有待确认的技术方案或实施计划");
          if (approval?.[1]) throw new Error("确认实施计划请单独使用 /plan approve，修改意见请直接回复");
          startExecution(ctx, executionCandidate(p));
          break;
        case "execute":
          startExecution(ctx, { ...executionCandidate(p), collaboration: false });
          break;
        case "cancel":
          if (writable(p) && (await confirmAction(ctx, "取消当前规划？", "本地归档，不修改 Wiki 任务。")))
            finish(ctx, { ...p, status: "cancelled" });
          break;
        case "reopen": {
          if (p.status !== "completed" || p.archivedTo) throw new Error("仅尚未归档的已完成任务可退回待验收");
          if (ctx.hasUI && !(await confirmAction(ctx, "退回待验收状态？", "取消当前结项态，恢复为待验收以便继续补修、复验或重新验收。"))) break;
          session.closing = false;
          session.previewed = false;
          session.previewOps = undefined;
          const next = structuredClone(p);
          next.status = "acceptance_pending";
          next.next = "已退回待验收，可继续补修、复验或调用 plan_record accept 重新发起验收";
          update(ctx, next, "reopen");
          ctx.ui.notify(`已退回待验收 · ${label(next)}`, "info");
          break;
        }
        case "done": {
          await done(ctx, p);
          break;
        }
      }
    } catch (err) {
      session.checkingWiki = false;
      outcome = "error";
      reason = category(String(err));
      ctx.ui.notify(String(err), "error");
    } finally {
      if (action !== "doctor") logEvent(ctx, session.current, "command", action, outcome, reason);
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
  return runPlanCommand;
}
