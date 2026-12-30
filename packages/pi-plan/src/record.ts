import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { capabilityGrantSchema } from "./capability.ts";
import { ADVISOR_DELIVERABLES, MAX_ADVISORS, REVIEW_THINKING_LEVELS } from "./config.ts";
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

const advisorInputSchema = Type.Object(
  {
    name: Type.Optional(text),
    role: text,
    focus: text,
    inputs: Type.Optional(Type.Array(text, { minItems: 1 })),
    deliverable: Type.Optional(Type.Enum(ADVISOR_DELIVERABLES)),
    exclude: Type.Optional(Type.Array(text, { minItems: 1 })),
    provider: Type.Optional(text),
    model: Type.Optional(text),
    thinking: Type.Optional(Type.Enum(REVIEW_THINKING_LEVELS)),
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

const closed = { additionalProperties: false };
const progress = {
  decisions: Type.Optional(Type.Array(text, { description: "全量替换当前全部有效决策，包含理由，不是选项编号" })),
  decisionsAppend: Type.Optional(Type.Array(text, { description: "只传新增决策（含理由），追加去重，不覆盖已有决策" })),
  supersedeDecisions: Type.Optional(Type.Array(text, { minItems: 1, description: "将已被新需求/新决定推翻的旧决策移出当前活跃列表并归档至 supersededDecisions（支持完整条目或关键片段匹配）" })),
  questions: Type.Optional(Type.Array(text, { description: "全部待决问题和选项含义；解决后传 []" })),
  next: Type.Optional(Type.String()),
};
const execution = {
  scope: Type.Optional(text),
  collaboration: Type.Optional(Type.Boolean({ description: "propose 或 request_execution 需要 Warp 成员时设为 true，随范围展示协作和费用" })),
  grantSpec: Type.Optional(capabilityGrantSchema),
};
const tools = Type.Array(text, { minItems: 1, uniqueItems: true, description: "额外只读工具名称" });
const affected = Type.Optional(Type.Array(text, { description: "受影响的原里程碑名称" }));
const docChanges = {
  docImpact: Type.Optional(Type.Array(docImpact, { description: 'replan 逐文件列出受影响章节及里程碑，或说明无需修改的原因' })),
};
const verification = {
  index: Type.Integer({ minimum: 1 }), evidence: text, ...evidenceSource,
  outcome: Type.Optional(Type.Enum(["passed", "failed", "unverified"])),
};
const reuse = Type.Array(Type.Object({ index: verification.index, reason: text }, closed), { minItems: 1 });
const verify = {
  action: Type.Literal("verify"), ...progress, affected,
  reuse: Type.Optional(reuse),
};
const proposal = {
  action: Type.Literal("propose"), ...progress, ...execution, affected,
  impactReason: Type.Optional(text),
  dropMilestones: Type.Optional(Type.Array(text, { minItems: 1, uniqueItems: true, description: "修订时明确移除或改名替换的原里程碑" })),
};
const replan = { action: Type.Literal("replan"), ...progress, ...docChanges, affected };
const coreActions = [
  Type.Object({ action: Type.Literal("checkpoint"), ...progress, ...docChanges }, closed),
  Type.Object({ action: Type.Literal("request_design"), scope: text }, closed),
  Type.Object({ action: Type.Literal("request_execution"), ...execution, scope: text, replaceScope: Type.Optional(Type.Boolean()) }, closed),
  Type.Object({ ...proposal, lightweight: Type.Literal(true), scope: text, validation: text }, closed),
  Type.Object({
    ...proposal, lightweight: Type.Optional(Type.Boolean()),
    memberTargets: Type.Optional(Type.Array(Type.Object({ member: text, targetMilestones: Type.Array(text, { minItems: 1, uniqueItems: true }) }, closed), { description: '成员及交付里程碑名称，不含主控集成项' })),
    integrationMilestones: Type.Optional(Type.Array(text, { minItems: 1, uniqueItems: true, description: '跨成员接口、联调等主控必须独立 verify 的里程碑名称' })),
    milestones: Type.Optional(Type.Array(text, { minItems: 1, uniqueItems: true, description: "提交全部里程碑；仅重显待审提案可省略" })),
  }, closed),
  Type.Object({ ...verify, ...verification }, closed),
  Type.Object({ ...verify, results: Type.Array(Type.Object(verification, closed), { minItems: 1 }) }, closed),
  Type.Object({ ...verify, reuse }, closed),
  Type.Object({ ...replan, target: Type.Literal("patch"), patchMilestone: Type.Optional(text) }, closed),
  Type.Object({ ...replan, target: Type.Optional(Type.Enum(["plan", "design"] as const)) }, closed),
  Type.Object({
    action: Type.Literal("accept"),
    gapNotes: Type.Optional(Type.Record(Type.String(), text, { description: 'accept 按里程碑名称列出遗留影响和后续处理' })),
    verdict: Type.Optional(Type.Enum(adoptionVerdicts, { description: "仅 accept 可选：前沿/预研任务验收后的最终采纳结论（adopt 采纳推广 / iterate 继续迭代 / defer 暂缓观察 / drop 终止止损）" })),
    verdictNote: Type.Optional(Type.String({ pattern: "\\S", description: "仅 accept 可选：采纳结论的简短说明（附关键实测指标或止损理由）" })),
  }, closed),
] as const;

const charter = {
  adoptionMode: Type.Optional(Type.Enum(adoptionModes, { description: "仅 set_goal 可选：立项模式（poc 预研验证 / incremental 增量接入 / full 正式研发 / watch 持续观察）" })),
  sources: Type.Optional(Type.Array(text, { minItems: 1, description: "仅 set_goal 可选：关键前沿来源（URL/论文/开源项目/标杆引用）" })),
  successCriteria: Type.Optional(Type.Array(text, { minItems: 1, description: "仅 set_goal 可选：立项成功指标（可量化或可复核的验收门槛）" })),
  killCriteria: Type.Optional(Type.Array(text, { minItems: 1, description: "仅 set_goal 可选：止损线/放弃条件（触发即停止投入或降级）" })),
};
const split = { action: Type.Literal("split"), inheritDecisions: Type.Optional(Type.Boolean()) };
const chunkIndex = Type.Integer({ minimum: 1 });
const specialistActions = [
  Type.Object({ action: Type.Literal("set_goal"), goal: text, ...progress, ...charter,
    taskName: Type.Optional(Type.String({ pattern: "^[^`/\\\\\\r\\n]{1,20}$", description: "仅 set_goal 可选：同步更新 20 字以内的业务短名" })),
  }, closed),
  Type.Object({ ...split, goal: text, taskName: Type.Optional(text) }, closed),
  Type.Object({ ...split, chunkIndex }, closed),
  Type.Object({ ...split, chunks: Type.Array(chunkInputSchema, { minItems: 1, maxItems: 8 }), chunkIndex: Type.Optional(chunkIndex) }, closed),
  Type.Object({ action: Type.Literal("request_research"), scope: text, tools }, closed),
  Type.Object({
    action: Type.Literal("request_advisory"), scope: text, tools: Type.Optional(tools),
    mode: Type.Optional(Type.Enum(["advisory", "research"] as const)),
    advisors: Type.Optional(Type.Array(advisorInputSchema, { minItems: 1, maxItems: MAX_ADVISORS })),
  }, closed),
  Type.Object({ action: Type.Literal("finish_advisory") }, closed),
] as const;

// 宿主要求工具根节点为 object；判别联合放在 request 内，避免根级 anyOf 被供应商丢弃。
const request = Type.Union([...coreActions, ...specialistActions]);
export const recordSchema = Type.Object({ request }, closed);
export const recordActions = request.anyOf.map(schema => schema.properties.action.const);
export type Update = Static<typeof recordSchema>["request"];
export type Action<K extends Update["action"]> = Extract<Update, { action: K }>;

// 旧会话仍可能按平铺参数续接，统一走同一套动作校验。
export function prepareRecord(input: unknown): Static<typeof recordSchema> {
  const args = input && typeof input === "object" && "action" in input ? { request: input } : input;
  if (!Value.Check(recordSchema, args)) {
    const request = args && typeof args === "object" && "request" in args ? args.request : undefined;
    if (request && typeof request === "object" && "action" in request && request.action === "verify")
      throw new Error("verify 参数与动作不匹配：单条用 index + evidence，批量用 results，不要同时传；沿用证据用 reuse。");
    throw new Error("plan_record 参数与动作不匹配，请按 request.action 提交对应字段。");
  }
  return args;
}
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
  u: Action<"checkpoint" | "propose" | "set_goal" | "verify" | "replan">,
  ctx: ExtensionContext,
  authorized: boolean,
  save: (p: Plan) => void,
) {
  if (!writable(p)) throw new Error("已结束的任务不可改写");
  const replaced = u.decisions && (u.decisions.length !== p.decisions.length ||
    u.decisions.some((item, i) => normalizeDecisionKey(item) !== normalizeDecisionKey(p.decisions[i])));
  let supersededCount = 0;
  if (u.supersedeDecisions?.length) {
    supersededCount = archiveSupersededDecisions(p, u.supersedeDecisions).length;
  }
  if (u.action === "replan" || supersededCount || replaced || (u.action === "set_goal" &&
      (u.goal.trim() !== p.goal || (!u.decisions && p.decisions.some(d => !d.startsWith(`锁定本轮目标：${p.goal}`))))))
    p.decisionRevision = (p.decisionRevision ?? 0) + 1;
  if (u.decisions) p.decisions = u.decisions;
  if (u.decisionsAppend && (u.action !== "set_goal" || u.decisions)) {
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
    const patchName = u.target === "patch" ? u.patchMilestone?.trim() : undefined;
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
        : "可用 plan_document(intent:'sync', docPath, section, content) 局部同步变更（不触发设计重审），无需重写实施计划；随后调用一次 plan_record(request:{action:\"request_execution\", scope:...}) 确认后即可执行。";
      return `已记录局部微调变更 · ${phase(p)}（未重置无关里程碑）\n${actionGuide}${cleanupNote}`;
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
      p.pendingRevision = "plan";
      p.status = "plan_drafting";
      p.next = u.next ?? "按问题或审核意见修订实施计划，再重新提交审核";
    } else {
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
        "探索期旧决策已归档。立即核对关键源码并推进技术方案设计，无需再次请求继续。",
      ]
        .filter(Boolean)
        .join("\n");
    }
    case "propose": {
      if (u.lightweight && (p.depth === 'standard' || p.depth === 'deep'))
        throw new Error('当前任务要求正式计划，不能用简案跳过审核');
      if (u.lightweight && (p.documents.design || p.documents.plan || p.pendingRevision))
        throw new Error('已有正文或待修订内容，不能用轻量提交跳过审核');
      const milestones = "validation" in u ? [p.goal] : u.milestones;
      if ("validation" in u) {
        if (!canSimplify(p) || reviewOnly(u.scope))
          throw new Error('简案仅限初次轻量或自动规划，先解决待决问题并提供 scope 和 validation');
        p.validation = u.validation.trim();
      } else delete p.validation;
      if (!milestones || p.questions.length) throw new Error("先解决待决问题并提供 milestones");
      if (needsDesign(p) && !(u.lightweight && !p.documents.design && !p.documents.plan) && !(isBugfix(p) && Boolean(p.documents.plan)))
        throw new Error("先保存技术方案并等待确认，不能用需求答复代替方案确认");
      if (p.status === "plan_drafting") throw new Error("先按已确认的技术方案保存实施计划正文");
      if (!u.lightweight && (!u.scope || reviewOnly(u.scope)))
        throw new Error("正式实施计划必须提供 scope（批准后的执行范围与边界），审核通过将直接进入执行");
      const previous = p.milestones;
      if (pendingDocs(p).length) throw new Error('请先同步变更涉及的文档');
      const revisions = p.changes?.filter(c => c.target !== 'patch' && !c.proposed) ?? [];
      if (u.dropMilestones?.some(name => !previous.some(m => m.name === name))) throw new Error("dropMilestones 必须引用原里程碑");
      if (u.dropMilestones?.some(name => milestones.includes(name))) throw new Error("dropMilestones 不能包含仍在 milestones 中的名称");
      const affected = new Set([...u.affected ?? [], ...revisions.flatMap(c => c.affected)]);
      const dropped = new Set(u.dropMilestones);
      if (u.affected?.some(name => !previous.some(m => m.name === name))) throw new Error("affected 必须引用原里程碑");
      if (u.affected?.some(name => dropped.has(name))) throw new Error("affected 与 dropMilestones 不能包含同一里程碑");
      const missing = previous.filter(m => !milestones.includes(m.name) && !affected.has(m.name) && !dropped.has(m.name));
      if (missing.length) throw new Error(`请逐项核销原承诺：${missing.map(m => m.name).join('、')}。保留列入 milestones，重开列入 affected，取消列入 dropMilestones 并说明原因。`);
      if (previous.some(m => m.evidence || m.outcome) && (p.revised || revisions.length) && !u.affected)
        throw new Error('请明确 affected，无影响传 [] 并说明依据');
      const added = milestones.filter(n => !previous.some(m => m.name === n));
      if (revisions.length || (previous.length && (p.revised || affected.size || dropped.size || added.length))) {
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
        change.added = added;
        for (const c of revisions) c.proposed = true;
      }
      const names = new Set([...milestones, ...[...affected].filter(name => !dropped.has(name))]);
      p.milestones = [...names].map(name => {
        const old = previous.find(m => m.name === name);
        if (!old) return { name };
        if (affected.has(name)) return reopen(old);
        return old;
      });
      if ("memberTargets" in u) {
        for (const m of p.milestones) delete m.member;
        for (const { member, targetMilestones } of u.memberTargets ?? []) {
          for (const name of targetMilestones) {
            const m = p.milestones.find(item => item.name === name);
            if (!m || m.member || m.integration) throw new Error(`成员交付项必须是唯一的非集成里程碑：${name}`);
            m.member = member;
          }
        }
      }
      if ("integrationMilestones" in u) {
        for (const name of u.integrationMilestones ?? []) {
          const m = p.milestones.find(item => item.name === name);
          if (!m || m.member) throw new Error(`主控集成项必须是未分配给成员的里程碑：${name}`);
          if (!m.integration && m.evidence) throw new Error(`改为主控集成项须先用 affected 重开：${name}`);
          m.integration = true;
        }
      }
      delete p.revised;
      p.scope = u.scope && !reviewOnly(u.scope) ? u.scope : undefined;
      p.grantSpec = p.scope ? u.grantSpec : undefined;
      p.collaboration = p.scope ? u.collaboration : undefined;
      p.status = "approval_pending";
      p.next = u.next ?? (u.lightweight ? '核对改动与执行范围' : '核对实施计划和执行范围，选择执行或提出修改意见');
      break;
    }
    case "verify": {
      const entries = "results" in u ? u.results : "index" in u ? [u] : [];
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
        const passing = (!e.outcome || e.outcome === 'passed') && e.evidenceType !== 'self_report';
        const refs = [e.toolRef?.trim(), e.evidence.trim()];
        const dispatch = p.dispatches?.find(d => refs.includes(d.taskId) || refs.includes(`warp:${d.taskId}`));
        if (passing && (dispatch || e.toolRef?.startsWith('warp:'))) {
          const stale = dispatch && dispatch.dispatchedAtRevision < (p.decisionRevision ?? 0);
          throw new Error(`${stale ? 'stale_report · 过时参考' : '成员回报'}不能作为验证证据，请主控独立 verify：${m.name}`);
        }
        if (m.integration && passing &&
            e.evidenceType !== 'inspection' && e.evidenceType !== 'tool_output')
          throw new Error(`主控须独立 verify 集成项 ${m.name}，提供实际联调结果和 evidenceType: tool_output 或 inspection`);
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
  return `已保存 · ${phase(p)}`;
}
