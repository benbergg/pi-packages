import { Type, type Static } from "typebox";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Choices } from "./choice.ts";
import { logEvent } from "./diagnostics.ts";
import { capabilityGrantSchema } from "./governance.ts";
import { pendingDocs } from './quality.ts';
import { computeWorkspaceDiffFingerprint, findStaleVerifiedMilestones } from "./risk.ts";
import {
  docImpact, evidenceSource, reopen,
  adoptionModes,
  adoptionVerdicts,
  awaitDesignApproval,
  formatAdoptionMode,
  canSimplify,
  isBugfix,
  needsDesign,
  phase,
  text,
  writable,
  type Plan,
} from "./state.ts";

const advisorDeliverables = ["candidates", "contract-audit", "verification-eval", "redteam"] as const;

const advisorInputSchema = Type.Object(
  {
    name: Type.Optional(text),
    role: text,
    focus: text,
    inputs: Type.Optional(Type.Array(text, { minItems: 1 })),
    deliverable: Type.Optional(Type.Enum(advisorDeliverables)),
    exclude: Type.Optional(Type.Array(text, { minItems: 1 })),
    provider: Type.Optional(text),
    model: Type.Optional(text),
    thinking: Type.Optional(Type.Enum(["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const)),
  },
  { additionalProperties: false },
);

const chunkInputSchema = Type.Object(
  {
    title: text,
    goal: text,
  },
  { additionalProperties: false },
);

export const recordSchema = Type.Object(
  {
    action: Type.Enum(["checkpoint", "ask", "propose", "request_research", "request_advisory", "finish_advisory", "set_goal", "split", "request_design", "request_execution", "verify", "accept", "replan"]),
    collaboration: Type.Optional(Type.Boolean({ description: "propose 或 request_execution 需要 Warp 成员时设为 true，随范围展示协作和费用" })),
    scope: Type.Optional(Type.String({ pattern: "\\S", description: "request_design 填方案要点；request_research 填只读调研范围；request_advisory 填专家会诊/前沿调研聚焦范围；propose（正式计划必填）和 request_execution 只写批准后允许的实施对象、写入与验证范围、费用、外发及不可逆影响" })),
    grantSpec: Type.Optional(capabilityGrantSchema),
    mode: Type.Optional(Type.Enum(["advisory", "research"], { description: "仅 request_advisory 可选：advisory（默认，动态专家团会诊与立项评议）；research（前沿技术调研团收集与可行性扫描）" })),
    goal: Type.Optional(Type.String({ pattern: "\\S", description: "set_goal 填收敛后的明确目标；split 单块派生时填子规划目标" })),
    chunks: Type.Optional(Type.Array(chunkInputSchema, { minItems: 1, maxItems: 8, description: "仅 split：将当前大任务拆分为 1-8 个可独立规划的子块（每块含 title 短名与 goal 目标）" })),
    chunkIndex: Type.Optional(Type.Integer({ minimum: 1, description: "仅 split 可选：指定立即派生并切换到第 N 个子块（从 1 开始）" })),
    inheritDecisions: Type.Optional(Type.Boolean({ description: "仅 split 可选：子规划是否继承父规划已定决策，默认 true" })),
    taskName: Type.Optional(Type.String({ pattern: "^[^`/\\\\\\r\\n]{1,20}$", description: "仅 set_goal 可选：同步更新 20 字以内的业务短名" })),
    adoptionMode: Type.Optional(Type.Enum(adoptionModes, { description: "仅 set_goal 可选：立项模式（poc 预研验证 / incremental 增量接入 / full 正式研发 / watch 持续观察）" })),
    sources: Type.Optional(Type.Array(text, { minItems: 1, description: "仅 set_goal 可选：关键前沿来源（URL/论文/开源项目/标杆引用）" })),
    successCriteria: Type.Optional(Type.Array(text, { minItems: 1, description: "仅 set_goal 可选：立项成功指标（可量化或可复核的验收门槛）" })),
    killCriteria: Type.Optional(Type.Array(text, { minItems: 1, description: "仅 set_goal 可选：止损线/放弃条件（触发即停止投入或降级）" })),
    verdict: Type.Optional(Type.Enum(adoptionVerdicts, { description: "仅 accept 可选：前沿/预研任务验收后的最终采纳结论（adopt 采纳推广 / iterate 继续迭代 / defer 暂缓观察 / drop 终止止损）" })),
    verdictNote: Type.Optional(Type.String({ pattern: "\\S", description: "仅 accept 可选：采纳结论的简短说明（附关键实测指标或止损理由）" })),
    advisors: Type.Optional(Type.Array(advisorInputSchema, { minItems: 1, maxItems: 5, description: "仅 request_advisory 可选：动态定制本次会诊/调研的 1-5 位只读成员（省略时只返回研究指引，不读取名单或授予权限）" })),
    replaceScope: Type.Optional(Type.Boolean({ description: "仅 request_execution：原计划不变，撤销当前执行与协作授权后重新确认范围，取消也不恢复旧权限" })),
    target: Type.Optional(Type.Enum(["patch", "plan", "design"], { description: "仅 replan：patch（局部微调：不改架构/契约/表结构或外发边界，免双审批与自动评审，可配合 patchMilestone 追加精准验收项）；plan（默认，仅修订实施计划，不重审技术方案）；design（架构/契约/核心规则重设计，退回技术方案修订）" })),
    patchMilestone: Type.Optional(text),
    docImpact: Type.Optional(Type.Array(docImpact, { description: 'replan 逐文件列出受影响章节及里程碑，或说明无需修改的原因' })),
    impactReason: Type.Optional(text),
    reuse: Type.Optional(Type.Array(Type.Object({ index: Type.Integer({ minimum: 1 }), reason: text }), { minItems: 1 })),
    gapNotes: Type.Optional(Type.Record(Type.String(), text, { description: 'accept 按里程碑名称列出遗留影响和后续处理' })),
    tools: Type.Optional(Type.Array(text, { minItems: 1, uniqueItems: true, description: "request_research 或 request_advisory：临时只读放行的外部工具名列表（如 mcp、mcp__vortex、web_search），调研团获批后将透传给共享只读成员，不可包含写入或命令工具" })),
    decisions: Type.Optional(Type.Array(text, { description: "全量替换当前全部有效决策，包含理由，不是选项编号" })),
    decisionsAppend: Type.Optional(Type.Array(text, { description: "只传新增决策（含理由），追加去重，不覆盖已有决策" })),
    supersedeDecisions: Type.Optional(Type.Array(text, { minItems: 1, description: "将已被新需求/新决定推翻的旧决策移出当前活跃列表并归档至 supersededDecisions（支持完整条目或关键片段匹配）" })),
    questions: Type.Optional(Type.Array(text, { description: "全部待决问题和选项含义；解决后传 []" })),
    next: Type.Optional(Type.String()),
    question: Type.Optional(text),
    options: Type.Optional(Type.Array(text, { minItems: 2, description: "候选方案或选项；架构/路线选型时将推荐方案放首位，并简述核心收益与代价" })),
    prompts: Type.Optional(
      Type.Array(
        Type.Object({
          question: text,
          options: Type.Array(text, { minItems: 2 }),
        }),
        {
          minItems: 1,
          maxItems: 4,
          description: "ask 一次展示 1-4 个互相独立的澄清或架构选型问题（多题面板），推荐项放首位并简述代价，与 question/options 互斥",
        },
      ),
    ),
    milestones: Type.Optional(
      Type.Array(text, { minItems: 1, uniqueItems: true, description: "按实施顺序列出全部里程碑名称" }),
    ),
    lightweight: Type.Optional(Type.Boolean({ description: "无正文简案：传 scope 和 validation，或 scope 和 milestones 清单，直接请求执行确认" })),
    validation: Type.Optional(Type.String({ pattern: "\\S", description: "简案不传 milestones 时必填，说明如何验证目标" })),
    index: Type.Optional(Type.Integer({ minimum: 1 })),
    affected: Type.Optional(Type.Array(text, { description: "propose 修订时需要重新验证的原里程碑名称" })),
    dropMilestones: Type.Optional(
      Type.Array(text, {
        minItems: 1,
        uniqueItems: true,
        description: "propose 修订时显式废弃或已改名替代的旧里程碑名称（必须引用原里程碑，且不得与 milestones 或 affected 重叠）",
      }),
    ),
    outcome: Type.Optional(Type.Enum(["passed", "failed", "unverified"])),
    evidence: Type.Optional(text),
    ...evidenceSource,
    results: Type.Optional(
      Type.Array(Type.Object({ index: Type.Integer({ minimum: 1 }), evidence: text, ...evidenceSource, outcome: Type.Optional(Type.Enum(["passed", "failed", "unverified"])) }), {
        minItems: 1,
        description: "verify 一次记录多条里程碑证据，与 index/evidence 互斥",
      }),
    ),
  },
  { additionalProperties: false },
);
export type Update = Static<typeof recordSchema>;
// 只识别开头明确限制整轮的声明，不把“不执行性能采样”等局部限制当成拒绝执行。
export function reviewOnly(scope: string) {
  return /^\s*(?:本轮|本次)?(?:仅|只)(?:审阅|评审|提交)(?:修订)?(?:实施)?计划(?:供审阅|供评审)?[，,、；;\s]*不执行(?=[。.!！；;，,\s]|$)/u.test(scope);
}

function normalizeDecisionKey(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function archiveSupersededDecisions(p: Plan, patterns: string[]): string[] {
  const archivedKeys = new Set((p.supersededDecisions ?? []).map(normalizeDecisionKey));
  const archived = [...(p.supersededDecisions ?? [])];
  const removed: string[] = [];
  const normPatterns = patterns.map(normalizeDecisionKey).filter(Boolean);
  if (!normPatterns.length) return removed;
  const remaining: string[] = [];
  for (const decision of p.decisions) {
    const key = normalizeDecisionKey(decision);
    const matched = normPatterns.some((pat) => key === pat || (pat.length >= 4 && key.includes(pat)));
    if (matched) {
      removed.push(decision);
      if (!archivedKeys.has(key)) {
        archivedKeys.add(key);
        archived.push(decision);
      }
    } else {
      remaining.push(decision);
    }
  }
  if (removed.length) {
    p.decisions = remaining;
    p.supersededDecisions = archived;
  }
  return removed;
}

type Change = NonNullable<Plan['changes']>[number];

function registerImpact(change: Change, documents: Change['documents']) {
  const names = [...change.affected, ...change.added];
  for (const d of documents) {
    if (!('sections' in d)) continue;
    const related = d.milestones ?? names;
    if (related.some(n => !names.includes(n))) throw new Error('文档关联项必须属于本次变更');
    for (const section of d.sections) change.pending.push({path: d.docPath, section, names: related});
  }
  change.documents.push(...documents);
}

export const executionHandoff = "若已到约定停点，先汇报等待；否则在当前授权范围内继续实施并逐项验证，无需重复申请已有权限。";

export function verifiedSummary(p: Plan) {
  return `已保存 · ${phase(p)}（全部 ${p.milestones.length} 项里程碑已通过）`;
}

export function acceptanceHint(p: Plan, fingerprint?: string) {
  const stale = findStaleVerifiedMilestones(p, fingerprint);
  return stale.length
    ? `验证基线已变化：${stale.join('、')}。请先核对差异，相关项补验，无关项用 verify(reuse) 逐项说明依据。`
    : "核对交付证据并处理评审意见后，用 plan_record accept 发起验收。";
}

export async function record(
  p: Plan,
  u: Update,
  ctx: ExtensionContext,
  authorized: boolean,
  save: (p: Plan) => void,
  askQuestion: Choices["askQuestion"],
  askQuestions?: Choices["askQuestions"],
  onDeferred?: () => void,
) {
  if (!writable(p)) throw new Error("已结束的任务不可改写");
  let supersededCount = 0;
  if (u.supersedeDecisions?.length) {
    supersededCount = archiveSupersededDecisions(p, u.supersedeDecisions).length;
  }
  if (u.decisions) p.decisions = u.decisions;
  if (u.decisionsAppend) {
    const seen = new Set(p.decisions.map(normalizeDecisionKey));
    for (const item of u.decisionsAppend) {
      const key = normalizeDecisionKey(item);
      if (!seen.has(key)) {
        seen.add(key);
        p.decisions.push(item);
      }
    }
  }
  if (u.questions) p.questions = u.questions;
  if (u.next !== undefined) p.next = u.next;
  if (u.action === 'checkpoint' && u.docImpact) {
    const change = p.changes?.at(-1);
    if (!change || change.target === 'patch' || change.proposed) throw new Error('仅正式重议期间可补登记文档');
    if (u.docImpact.some(d => change.documents.some(old => old.docPath === d.docPath))) throw new Error('请仅补登记缺失文件，不要覆盖已有处置');
    registerImpact(change, u.docImpact);
  }
  if (u.action === "replan") {
    const target = u.target ?? 'plan';
    const affected = new Set(u.affected);
    const patchName = u.patchMilestone?.trim();
    if (patchName && target !== 'patch') throw new Error('仅 patch 可以追加局部验收项');
    if (patchName && p.milestones.some(m => m.name === patchName)) affected.add(patchName);
    if ([...affected].some(name => !p.milestones.some(m => m.name === name))) throw new Error('affected 必须引用原里程碑');
    const added = patchName && !affected.has(patchName) ? [patchName] : [];
    const names = [...affected, ...added];
    if (target === 'patch' && !names.length) throw new Error('局部变更请指定 affected 或 patchMilestone');
    if (target === 'patch' && !u.next && !p.pendingFeedback) throw new Error('请用 next 说明变更原因和新旧差异');
    const change: Change = {
      target, reason: u.next ?? p.pendingFeedback ?? '重新核对实施范围',
      affected: [...affected], added, dropped: [], documents: [], pending: [],
    };
    registerImpact(change, u.docImpact ?? []);
    (p.changes ??= []).push(change);
    delete p.codeAccepted;
    if (p.autoReviewed) delete p.autoReviewed.execution;
    delete p.pendingFeedback;
    if (u.target === "patch") {
      if (!['acceptance_pending','executing','ready'].includes(p.status) || !p.milestones.length) {
        throw new Error("尚未进入实施阶段，局部微调请直接更新技术方案或实施计划，无需 replan(target:\"patch\")");
      }
      p.milestones = p.milestones.map(m => affected.has(m.name) ? reopen(m) : m);
      for (const name of added) p.milestones.push({ name });
      p.replanFocus = u.next?.trim() || patchName || "局部需求微调（不改架构与契约边界）";
      p.next = u.next?.trim() || "按局部微调范围直接实施并验证，无需重走设计/计划双审批";
      if (p.status === "acceptance_pending" && p.milestones.some((m) => !m.evidence)) {
        p.status = authorized ? "executing" : "ready";
      } else if (!authorized && p.status === "executing") {
        p.status = "ready";
      }
      save(p);
      const cleanupNote =
        p.decisions.length > 0 && !u.decisions && !u.supersedeDecisions?.length
          ? "\n（提示：若本次微调推翻了此前已定决策，请用 supersedeDecisions 或 decisions 清理旧条目，避免上下文冲突。）"
          : supersededCount > 0
            ? `\n已归档 ${supersededCount} 条被推翻的旧决策。`
            : "";
      const actionGuide = authorized
        ? "当前仍保留执行授权且改动在白名单内，可用 plan_document(intent:'sync') 按文件同步登记章节后实施并 verify，无需重写实施计划或重新 propose。"
        : "可用 plan_document(intent:'sync', docPath, section, content) 局部同步变更（不触发设计重审），无需重写实施计划；随后调用一次 plan_record(action:\"request_execution\", scope:...) 确认后即可执行。";
      return `已记录局部微调变更 · ${phase(p)}（未重置无关里程碑、不触发自动评审）\n${actionGuide}${cleanupNote}`;
    }
    delete p.scope;
    delete p.grantSpec;
    delete p.collaboration;
    p.governance = {
      ...(p.governance ?? {}),
      replanCount: (p.governance?.replanCount ?? 0) + 1,
    };
    const toPlan =
      (u.target ?? "plan") === "plan" &&
      (p.documents.design ? !needsDesign(p) : Boolean(p.documents.plan || p.hasExecuted));
    delete p.validation;
    p.replanFocus = u.next?.trim() || (toPlan ? "按问题或审核意见局部修订实施计划" : "按问题或审核意见局部修订技术方案");
    if (toPlan) {
      if (p.autoReviewed) {
        delete p.autoReviewed.plan;
        delete p.autoReviewed.execution;
      }
      p.pendingRevision = "plan";
      p.status = "plan_drafting";
      p.next = u.next ?? "按问题或审核意见修订实施计划，再重新提交审核";
    } else {
      if (p.autoReviewed) {
        delete p.autoReviewed.design;
        delete p.autoReviewed.execution;
        if (!p.hasExecuted) delete p.autoReviewed.plan;
      }
      p.pendingRevision = "design";
      p.status = "planning";
      p.next = u.next ?? "澄清问题，核对技术方案";
    }
  } else if (p.questions.length && needsDesign(p)) {
    delete p.scope;
    delete p.collaboration;
    p.status = "planning";
    p.next = u.next ?? "澄清问题，核对技术方案";
  } else if (needsDesign(p) && p.documents.design && u.action === "checkpoint" && !p.questions.length && p.pendingRevision !== "design") {
    awaitDesignApproval(p);
  }
  switch (u.action) {
    case "set_goal": {
      if (authorized || !needsDesign(p)) throw new Error("仅在探索或技术方案规划阶段可锁定目标；若已进入实施计划或执行阶段，请先 replan(target:\"design\")");
      if (!u.goal) throw new Error("set_goal 必须提供收敛后的明确 goal");
      const nextGoal = u.goal.trim();
      if (!p.originalGoal && p.goal !== nextGoal) p.originalGoal = p.goal;
      p.goal = nextGoal;
      if (u.taskName?.trim()) p.taskName = u.taskName.trim();
      if (u.adoptionMode || u.sources?.length || u.successCriteria?.length || u.killCriteria?.length) {
        p.charter = {
          ...(p.charter ?? {}),
          ...(u.adoptionMode ? { mode: u.adoptionMode } : {}),
          ...(u.sources?.length ? { sources: u.sources.map((s) => s.trim()).filter(Boolean) } : {}),
          ...(u.successCriteria?.length ? { successCriteria: u.successCriteria.map((s) => s.trim()).filter(Boolean) } : {}),
          ...(u.killCriteria?.length ? { killCriteria: u.killCriteria.map((s) => s.trim()).filter(Boolean) } : {}),
        };
        delete p.charter.verdict;
        delete p.charter.verdictNote;
      }
      delete p.scope;
      delete p.collaboration;
      delete p.pendingRevision;
      delete p.replanFocus;
      delete p.designSkippedConfirm;
      if (!u.questions) p.questions = [];
      p.status = "planning";
      p.next = u.next ?? "围绕已锁定目标完成源码核验与技术方案设计";
      const lockedDecision = `锁定本轮目标：${nextGoal}${p.charter?.mode ? `（${formatAdoptionMode(p.charter.mode)}）` : ""}`;
      if (!u.decisions) {
        const prior = p.decisions.filter((d) => d !== lockedDecision);
        if (prior.length) {
          const archived = new Set((p.explorationDecisions ?? []).map((d) => d.replace(/\s+/g, " ").trim()));
          const merged = [...(p.explorationDecisions ?? [])];
          for (const item of prior) {
            const key = item.replace(/\s+/g, " ").trim();
            if (!archived.has(key)) {
              archived.add(key);
              merged.push(item);
            }
          }
          p.explorationDecisions = merged;
        }
        p.decisions = [lockedDecision];
        if (u.decisionsAppend?.length) {
          const seen = new Set(p.decisions.map((d) => d.replace(/\s+/g, " ").trim()));
          for (const item of u.decisionsAppend) {
            const key = item.replace(/\s+/g, " ").trim();
            if (!seen.has(key)) {
              seen.add(key);
              p.decisions.push(item);
            }
          }
        }
      } else if (!p.decisions.includes(lockedDecision)) {
        p.decisions.push(lockedDecision);
      }
      save(p);
      const charterLines = [
        p.charter?.mode ? `立项模式：${formatAdoptionMode(p.charter.mode)}` : undefined,
        p.charter?.successCriteria?.length ? `成功指标：${p.charter.successCriteria.join("；")}` : undefined,
        p.charter?.killCriteria?.length ? `止损线：${p.charter.killCriteria.join("；")}` : undefined,
      ].filter(Boolean);
      return [
        `已锁定本轮目标：${nextGoal}`,
        p.originalGoal ? `原始探索命题已保留：${p.originalGoal}` : undefined,
        ...charterLines,
        `探索期旧决策已归档，不再污染设计阶段上下文。请勿停下等待用户再次回复“继续/同意”，立即在当前回合调用 plan_guide(topics:["design"]${p.charter ? ', template:"frontier-rd"' : ""}) 核对关键源码并直接推进技术方案设计。`,
      ]
        .filter(Boolean)
        .join("\n");
    }
    case "ask": {
      if (u.prompts && (u.question || u.options)) throw new Error("ask 用 question+options 或 prompts，不要同时传");
      const items = u.prompts ?? (u.question && u.options ? [{ question: u.question, options: u.options }] : undefined);
      if (!items?.length) throw new Error("需要 question 与 options，或 prompts");
      const formatted = items.map((q) => `${q.question}（${q.options.join(" / ")}）`);
      p.questions = [...new Set([...p.questions, ...formatted])];
      if (needsDesign(p)) p.status = "planning";
      save(p);
      if (!ctx.hasUI) return "请在回复中询问：" + formatted.join("；");
      const replies = items.length === 1
        ? (() => askQuestion(ctx, items[0].question, items[0].options).then((r) => (r ? [r] : undefined)))()
        : askQuestions
          ? askQuestions(ctx, items)
          : (async () => {
              const out = [];
              for (const q of items) {
                const r = await askQuestion(ctx, q.question, q.options);
                if (!r) return out.length ? out : undefined;
                out.push(r);
              }
              return out;
            })();
      const resolved = await replies;
      const answered: string[] = [];
      for (const [i, q] of items.entries()) {
        const reply = resolved?.[i];
        const answer = reply?.text ?? reply?.selected[0];
        logEvent(ctx, p, "interaction", "ask", !answer?.trim() ? "cancel" : reply?.text ? "free_text" : "selected");
        if (!answer?.trim()) continue;
        p.questions = p.questions.filter((existing) => existing !== formatted[i]);
        const entry = `${q.question}：${answer}`;
        if (!p.decisions.includes(entry)) p.decisions.push(entry);
        answered.push(items.length === 1 ? `用户选择：${answer}` : entry);
      }
      if (answered.length < items.length) {
        if (answered.length) save(p);
        onDeferred?.();
        return [...answered, "未答问题已保留，本轮停止追问。下次仅继续未答项。"].join("\n");
      }
      if (needsDesign(p) && p.documents.design && !p.questions.length && p.pendingRevision !== "design") awaitDesignApproval(p);
      save(p);
      const hasPriorRejectionOrReplan = Boolean(
        p.pendingRevision || p.replanFocus || (p.governance?.replanCount ?? 0) > 0 || p.reviews?.some((r) => r.verdict === "rejected"),
      );
      const cleanupHint = hasPriorRejectionOrReplan && p.decisions.length > answered.length
        ? "\n（提示：若以上新决定推翻了此前已定决策，请用 plan_record checkpoint(supersedeDecisions: [...]) 或 decisions 替换清理冲突旧条目，避免污染后续评审与压缩摘要。）"
        : "";
      return answered.join("\n") + cleanupHint;
    }
    case "propose": {
      if (u.lightweight && (p.documents.design || p.documents.plan || p.pendingRevision || p.depth === 'standard' || p.depth === 'deep'))
        throw new Error('已有正文或待修订内容，不能用轻量提交跳过审核');
      if (u.lightweight && !u.milestones) {
        if (!canSimplify(p) || !u.scope?.trim() || reviewOnly(u.scope) || !u.validation?.trim())
          throw new Error('简案仅限初次轻量或自动规划，先解决待决问题并提供 scope 和 validation');
        u.milestones = [p.goal];
        p.validation = u.validation.trim();
      } else delete p.validation;
      if (!u.milestones || p.questions.length) throw new Error("先解决待决问题并提供 milestones");
      if (needsDesign(p) && !(u.lightweight && !p.documents.design && !p.documents.plan) && !(isBugfix(p) && Boolean(p.documents.plan)))
        throw new Error("先保存技术方案并等待确认，不能用需求答复代替方案确认");
      if (p.status === "plan_drafting") throw new Error("先按已确认的技术方案保存实施计划正文");
      if (!u.lightweight && (!u.scope || reviewOnly(u.scope)))
        throw new Error("正式实施计划必须提供 scope（批准后的执行范围与边界），审核通过将直接进入执行");
      const previous = p.milestones;
      if (pendingDocs(p).length) throw new Error('请先同步变更涉及的文档');
      const revisions = p.changes?.filter(c => c.target !== 'patch' && !c.proposed) ?? [];
      if (u.dropMilestones?.some(name => !previous.some(m => m.name === name))) throw new Error("dropMilestones 必须引用原里程碑");
      if (u.dropMilestones?.some(name => u.milestones!.includes(name))) throw new Error("dropMilestones 不能包含仍在 milestones 中的名称");
      if (previous.some(m => m.evidence || m.outcome) && (p.revised || revisions.length) && !u.affected) throw new Error('请明确 affected，无影响传 [] 并说明依据');
      const affected = new Set([...u.affected ?? [], ...revisions.flatMap(c => c.affected)]);
      const dropped = new Set(u.dropMilestones);
      if (previous.length && (p.revised || revisions.length || dropped.size)) {
        const reason = u.impactReason ?? u.next ?? revisions.at(-1)?.reason;
        if (((!affected.size && previous.some(m => m.evidence || m.outcome)) || dropped.size) && !reason) throw new Error('请用 impactReason 说明沿用或移除依据');
        const change = revisions.at(-1) ?? {
          target: 'plan' as const, reason: reason ?? '修订实施计划', documents: [], pending: [],
          added: [], dropped: [], affected: [], proposed: true,
        };
        if (!revisions.length) (p.changes ??= []).push(change);
        if (u.impactReason && revisions.length) change.reason += `；${u.impactReason}`;
        change.affected = [...affected].filter(n => !dropped.has(n));
        change.dropped = [...dropped];
        change.added = u.milestones.filter(n => !previous.some(m => m.name === n));
        for (const c of revisions) c.proposed = true;
      }
      if (u.affected?.some(name => !previous.some(m => m.name === name))) throw new Error("affected 必须引用原里程碑");
      if (u.affected?.some(name => dropped.has(name))) throw new Error("affected 与 dropMilestones 不能包含同一里程碑");
      const keptPrevious = previous.map(m => m.name).filter(name => !dropped.has(name));
      const names = new Set([...u.milestones, ...keptPrevious]);
      p.milestones = [...names].map(name => {
        const old = previous.find(m => m.name === name);
        if (!old) return { name };
        if (affected.has(name)) return reopen(old);
        return old;
      });
      delete p.revised;
      p.scope = u.scope && !reviewOnly(u.scope) ? u.scope : undefined;
      p.grantSpec = p.scope ? u.grantSpec : undefined;
      p.collaboration = p.scope ? u.collaboration : undefined;
      p.status = "approval_pending";
      p.next = u.next ?? (u.lightweight ? '核对改动与执行范围' : '核对实施计划和执行范围，选择执行或提出修改意见');
      break;
    }
    case "verify": {
      if (!u.results && !u.reuse && u.index === undefined) throw new Error("单条 verify 缺少 index");
      if (u.index === undefined && (u.evidenceType || u.toolRef)) throw new Error('evidenceType 和 toolRef 请随单条 index 或 results 逐项填写');
      if (u.results && (u.index !== undefined || u.evidence !== undefined || u.outcome !== undefined))
        throw new Error("verify 用 index+evidence 或 results，不要同时传");
      const entries = u.results ?? (u.index !== undefined && u.evidence ? [{ index: u.index, evidence: u.evidence, outcome: u.outcome, evidenceType: u.evidenceType, toolRef: u.toolRef }] : []);
      if (
        !authorized ||
        (p.status !== "executing" && p.status !== "acceptance_pending") ||
        (!entries.length && !u.reuse) ||
        entries.some((e) => !p.milestones[e.index - 1] || !e.evidence)
      )
        throw new Error("仅在授权执行时，用 index+evidence 或 results 记录已验证的里程碑");
      const indices = [...entries, ...(u.reuse ?? [])].map(e => e.index);
      if (new Set(indices).size !== indices.length || indices.some(i => !p.milestones[i-1])) throw new Error('验证序号重复或不存在');
      const pending = pendingDocs(p);
      const blocked = pending.filter(d => indices.some(i => d.names.includes(p.milestones[i-1].name)));
      if (blocked.length) throw new Error('请先同步：' + blocked.map(d => `${d.names.join('、')} ${d.path} #${d.section}`).join('；'));
      if (p.pendingFeedback && !u.affected?.length) throw new Error('验收反馈请用 affected 标明全部补修项，需求改变请 replan');
      if (u.affected?.length) {
        if (u.affected.some(name => !p.milestones.some(m => m.name === name))) throw new Error('affected 必须引用原里程碑');
        p.milestones = p.milestones.map(m => u.affected!.includes(m.name) ? reopen(m) : m);
        delete p.pendingFeedback;
      }
      const currentFp = computeWorkspaceDiffFingerprint(ctx.cwd);
      for (const item of u.reuse ?? []) {
        const m = p.milestones[item.index-1];
        if ((!m.evidence && m.outcomeSource !== 'verify') || !currentFp || !m.verifiedFingerprint || currentFp === (m.reuse?.fingerprint ?? m.verifiedFingerprint)) throw new Error(`${m.name} 不能沿用，请核对验证记录`);
        m.reuse = {fingerprint: currentFp, reason: item.reason};
      }
      for (const e of entries) {
        const m = p.milestones[e.index - 1];
        delete m.reuse;
        if (currentFp) m.verifiedFingerprint = currentFp;
        else delete m.verifiedFingerprint;
        if (e.evidenceType) m.evidenceType = e.evidenceType;
        else delete m.evidenceType;
        if (e.toolRef) m.toolRef = e.toolRef;
        else delete m.toolRef;
        // 自述不是验证通过的证据；明确失败仍保留失败结论。
        const outcome = e.evidenceType === 'self_report' && e.outcome !== 'failed' ? 'unverified' : e.outcome;
        if (outcome && outcome !== "passed") {
          delete m.evidence;
          m.outcome = outcome;
          m.outcomeSource = 'verify';
          m.observation = e.evidence;
        } else {
          delete m.outcome;
          delete m.outcomeSource;
          delete m.observation;
          m.evidence = e.evidence;
        }
      }
      const remaining = p.milestones.filter(m => !m.evidence);
      if (!remaining.length && !pending.length) {
        if (u.affected?.length) delete p.codeAccepted;
        p.status = "acceptance_pending";
        p.next = acceptanceHint(p, currentFp);
        save(p);
        return `${verifiedSummary(p)}。${p.next}`;
      }
      p.status = 'executing';
      delete p.codeAccepted;
      if (p.autoReviewed) delete p.autoReviewed.execution;
      const passedCount = p.milestones.length - remaining.length;
      if (u.next?.trim()) {
        p.next = u.next;
      } else if (remaining.some(m => m.outcome === 'failed')) {
        p.next = '若仍在已授权目录与风险红线内，请直接继续原地排障并复验，勿按单轮调试停下索要许可；缺少外部凭据、环境或需越界修改时暂停。';
      } else if (pending.length) {
        p.next = '请先同步变更涉及的文档。';
      } else if (remaining.some(m => m.evidenceType === 'self_report')) {
        p.next = '模型自述 self_report 不计为通过，请补充验证证据或由用户明确接受遗留。';
      } else if (remaining[0].outcomeSource === 'verify') {
        p.next = `${remaining[0].name} 未验证，按约定补验或说明遗留影响。`;
      } else {
        p.next = `下一项：${remaining[0].name}；${executionHandoff}`;
      }
      save(p);
      return `已保存 · ${phase(p)}（已完成 ${passedCount}/${p.milestones.length}，待完成 ${remaining.length} 项）。${p.next}`;
    }
  }
  save(p);
  const pureNextCheckpoint =
    u.action === "checkpoint" &&
    u.next !== undefined &&
    !u.decisions &&
    !u.decisionsAppend &&
    !u.questions;
  return pureNextCheckpoint
    ? `已保存 · ${phase(p)}（提示：正常连续推进中无需每步单独调用 checkpoint 更新 next，仅在产生新决策、待决项或明确暂停阻塞时持久化即可）`
    : `已保存 · ${phase(p)}`;
}
