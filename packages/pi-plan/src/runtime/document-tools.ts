import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { resolveWikiGlobalRoot } from "../config.ts";
import {
  awaitDesignApproval,
  projectTaskReadModel,
  canSimplify,
  isBugfix,
  kinds,
  localDocument,
  needsDesign,
  save,
  summary,
  text,
  writable,
} from "../state.ts";
import { output } from "./presentation.ts";
import { logEvent } from "../diagnostics.ts";
import { checkDocumentCoverage, planningFiles, previewClose, resolveClose, checkWiki, pickWiki, referencesTask, requireWiki, wiki } from "../wiki.ts";
import { pendingDocs, lintPlanDocument } from "../quality.ts";
import { auditConvergence, formatConvergenceAuditWarning, type ExtractedLedger } from "../ledger.ts";
import { type PlanRuntime, common } from "./session.ts";
import type { ReviewRuntime } from "./review-flow.ts";

export function registerDocumentTools(runtime: PlanRuntime, reviews: ReviewRuntime) {
  const { pi, session, choices, writer, get, update, focus } = runtime;
  const { choose, confirmAction } = choices;
  const { promptDesignApproval } = reviews;

  async function connectTarget(ctx: ExtensionToolContext) {
    const base = get();
    if (session.declinedWiki || !ctx.hasUI) throw new Error("未确认接续，停止，不新建任务");
    requireWiki(pi);
    const p = await pickWiki(ctx, choices, base, resolveWikiGlobalRoot());
    logEvent(ctx, base, "interaction", "wiki_target", p ? "confirm" : "cancel");
    if (!p) {
      session.declinedWiki = true;
      throw new Error("已取消接续，停止，不新建任务");
    }
    if (session.current !== base) throw new Error("当前规划已变化，未接续");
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
      if (writing && kind === "research" && session.advisoryGrant) {
        const pending = session.pendingAdvisoryMembers();
        if (pending.length > 0) {
          throw new Error(
            `调研/会诊团仍有未回报成员（${pending.join("、")}），请等待全员汇合回报后再一次性归并写入 research 文档；如需中止卡住成员请调用 agent_abort`,
          );
        }
      }
      if (referencesTask(get())) await connectTarget(ctx);
      const p = structuredClone(get());
      if (writing && !writable(p)) throw new Error("任务已结束");
      if (writing && kind === 'plan' && projectTaskReadModel(p).delivery.confirmedDesign)
        throw new Error('本次仅确认设计，未批准继续写计划。用户可用 /plan approve 明确继续。');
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
          if (!section && !sections?.length && content && value === p.documents.plan) session.latestPlanContent.set(p.id, content);
          else session.latestPlanContent.delete(p.id);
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
      const staleReviewWarning =
        writing &&
        kind === "design" &&
        session.deepReviewGrant?.stage === "design" &&
        session.deepReviewGrant.baseDesignVersion !== undefined &&
        p.designVersion !== undefined &&
        p.designVersion > session.deepReviewGrant.baseDesignVersion
          ? `\n\n⚠️ 当前存在基于旧版技术方案（v${session.deepReviewGrant.baseDesignVersion}）的在途深度评审，本次已更新至 v${p.designVersion}；请用 agent_send 同步增量变更或调用 agent_abort 中止旧评审后按最新版重审，避免旧版裁决覆盖新版设计。`
          : "";
      if (writing && kind === "design" && p.questions.length) {
        return output(
          `${value}\n注意：当前仍有 ${p.questions.length} 条未决问题（如：${p.questions[0]}），暂未进入“技术方案待确认”状态${scope ? "，本次 scope 未触发确认面板" : ""}；${session.gateBlockedThisTurn ? "本轮不再追问" : "请先解决未答项再发起确认"}。${staleReviewWarning}`,
        );
      }
      if (writing && kind === "design" && scope && p.status === "design_pending" && !p.questions.length && !session.gateBlockedThisTurn) {
        const res = await promptDesignApproval(ctx, get(), scope);
        if (staleReviewWarning && res.content[0]?.type === "text") {
          res.content[0] = { type: "text", text: res.content[0].text + staleReviewWarning };
        }
        return res;
      }
      let designSavedHint = "";
      if (writing && kind === "design" && p.status === "design_pending") {
        designSavedHint = !ctx.hasUI ? '\n技术方案已保存，等待人工确认，保持只读。' : session.gateBlockedThisTurn
          ? '\n技术方案已保存，本轮不再追问。下次继续时可从待确认方案恢复。'
          : '\n技术方案已保存（待确认）。请向用户展示方案摘要并调用 plan_record(request:{action: "request_design", scope: "..."}) 发起确认面板。';
      }
      let researchAuditHint = "";
      if (writing && kind === "research" && session.advisoryGrant) {
        const ledgers = [...session.advisoryGrant.members.values()]
          .map((m) => m.extracted)
          .filter((x): x is ExtractedLedger => Boolean(x));
        if (ledgers.length) {
          const writtenText = content ?? sections?.map((s) => `${s.section}\n${s.content}`).join("\n\n") ?? "";
          researchAuditHint = formatConvergenceAuditWarning(auditConvergence(ledgers, writtenText));
        }
      }
      return output(`${value}${designSavedHint}${researchAuditHint}${staleReviewWarning}`);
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
        if (!session.picking && session.current && referencesTask(session.current)) return output(summary(await connectTarget(ctx)));
        if (!session.picking) throw new Error("请先使用 /plan wiki 接续任务，不能直接切换当前规划");
        const p = await pickWiki(ctx, choices, undefined, resolveWikiGlobalRoot());
        if (!p) return output("未选择任务");
        save(p);
        focus(ctx, p);
        return output(summary(p));
      }
      const p = get();
      if (action !== "preview" || !p.taskId || !(session.closing || p.status === "acceptance_pending" || p.status === "completed"))
        throw new Error("请先完成全部里程碑验证，或使用 /plan done 验收");
      if (session.gateBlockedThisTurn) return output("本轮已暂缓，不再请求归档选择。");
      session.previewed = false;
      const preview = await previewClose(ctx, p.taskId);
      const result = await resolveClose(ctx, p.taskId, choices, preview);
      if (!result) {
        session.gateBlockedThisTurn = true;
        return output("归档目标未确定，已暂缓。");
      }
      if (session.previewOps !== result.ops) session.previewOps = undefined;
      session.previewed = true;
      const next = !session.closing ? '' : session.previewOps !== undefined
        ? '已批准坐标不变，直接调用 wiki_task_close_apply。'
        : '尚未批准这些坐标，调用 wiki_task_close_apply 时由守卫请求确认，不另行询问。';
      return output(`${result.content}\n${next}\n最终动作坐标：\n${result.ops}`);
    },
  });

}
