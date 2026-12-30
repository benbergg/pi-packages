import { type ExtensionContext, type ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { childrenOf, createChild, findPlan, phase, save, summary, writable, type Plan } from "../state.ts";
import { label, output } from "./presentation.ts";
import type { Action } from "../record.ts";
import { logEvent } from "../diagnostics.ts";
import type { PlanRuntime } from "./session.ts";

export type SplitRuntime = ReturnType<typeof createSplit>;
export function createSplit(runtime: PlanRuntime) {
  const { pi, session, choices, get, update, focus, buildChildKickoff, launchPlanInNewSession } = runtime;
  const { choose, confirmAction, askQuestion } = choices;

  async function splitPlan(ctx: ExtensionToolContext, u: Action<"split">) {
    const p = get();
    if (!writable(p)) throw new Error("已结束的规划不可拆分子规划");
    if (p.parentId) throw new Error("当前已是子规划，请回到父规划管理子块拆分");
    const next = structuredClone(p);
    const existing = next.workstreams ?? [];
    if ("chunks" in u) {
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
    } else if ("goal" in u) {
      const goalText = u.goal.trim();
      const title = (u.taskName?.trim() || goalText.replace(/\s+/g, " ").slice(0, 20)).trim();
      next.workstreams = [...existing, { title, goal: goalText }];
    }
    const workstreams = next.workstreams ?? [];
    if (!workstreams.length) throw new Error("当前规划尚未定义子块，请先传入 chunks");
    const targetIdx = "goal" in u ? workstreams.length - 1 : u.chunkIndex === undefined ? undefined : u.chunkIndex - 1;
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
      session.pendingSessionSwitch = { planId: child.id, kickoff };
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
        session.gateBlockedThisTurn = true;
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
      session.gateBlockedThisTurn = true;
      return output(`已保存 ${workstreams.length} 个子块拆解清单。可随时通过 /plan split 选择任一块在新会话中启动。`);
    }
    const pickedIdx = optionList.indexOf(picked);
    if (pickedIdx >= 0) return spawnAndQueue(pickedIdx);
    return output(`已保存 ${workstreams.length} 个子块拆解清单。`);
  }

  async function splitCommand(ctx: ExtensionContext, p: Plan, directGoal?: string) {
    if (session.executing || !writable(p)) throw new Error("仅在只读规划、修订或待验收阶段可管理子规划拆分");
    if (p.parentId) {
      const parentFound = findPlan(p.parentId);
      if (!parentFound) throw new Error(`找不到父规划：${p.parentId.slice(0, 8)}`);
      const parent = parentFound.plan;
      const opts = [
        ...(parentFound.archived ? [] : [`回到父规划（新会话）：${label(parent)} (${parent.id.slice(0, 8)})`, `回到父规划（当前会话）：${label(parent)}`]),
        "查看父规划摘要",
      ];
      const pick = await choose(ctx, `当前为子规划 · 父规划：${label(parent)}`, opts);
      if (!pick) return;
      if (pick === "查看父规划摘要") {
        ctx.ui.notify(summary(parent), "info");
      } else if (pick.includes("新会话")) {
        await launchPlanInNewSession(ctx, parent);
      } else {
        focus(ctx, parent);
        ctx.ui.notify(summary(parent), "info");
      }
      return;
    }
    if (directGoal) {
      const title = directGoal.replace(/\s+/g, " ").slice(0, 20);
      const child = createChild(p, { title, goal: directGoal });
      save(child);
      const nextParent = structuredClone(p);
      nextParent.workstreams = [...(nextParent.workstreams ?? []), { title, goal: directGoal, planId: child.id }];
      nextParent.next = `已派生子规划「${title}」(${child.id.slice(0, 8)})，可随时通过 /plan split 切换或派生下一块`;
      update(ctx, nextParent, "split_spawn");
      await launchPlanInNewSession(ctx, child, buildChildKickoff(child));
      return;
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
    if (!pick) return;
    if (pick === autoOption) {
      pi.sendUserMessage(
        "请基于当前规划的目标、已定决策和已有文档，将其拆分为多个边界清晰、可独立设计与验收的大块，调用 plan_record(request:{action:\"split\", chunks:[{title, goal}, ...]}) 供我选择启动。",
      );
      return;
    }
    if (pick === addOption) {
      const goal = (await askQuestion(ctx, "子块规划的目标是什么？"))?.text?.trim();
      if (!goal) return;
      const title = goal.replace(/\s+/g, " ").slice(0, 20);
      const child = createChild(p, { title, goal });
      save(child);
      const nextParent = structuredClone(p);
      nextParent.workstreams = [...(nextParent.workstreams ?? []), { title, goal, planId: child.id }];
      nextParent.next = `已派生子规划「${title}」(${child.id.slice(0, 8)})，可随时通过 /plan split 切换或派生下一块`;
      update(ctx, nextParent, "split_spawn");
      await launchPlanInNewSession(ctx, child, buildChildKickoff(child));
      return;
    }
    const matched = entries.find((e) => e.label === pick);
    if (matched) await matched.run();
  }
  return { splitPlan, splitCommand };
}
