import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import {
  getAgentDir,
  withFileMutationQueue,
} from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import {
  capabilityGrantSchema,
  formatCapabilityGrant,
  governanceMetricsSchema,
  classifyGrant, depthLabels, workflows, adoptionModes,
} from "./capability.ts";

export const kinds = [
  "research",
  "design",
  "plan",
  "verify",
  "report",
] as const;
export type Kind = (typeof kinds)[number];
// 中文标签同时是历史 plan.json 和 PlanSnapshot 的外部格式。
export { depthLabels, workflows, adoptionModes };
export const statusLabels = {
  planning: '规划中', design_pending: '技术方案待确认', plan_drafting: '实施计划编写中',
  plan_ready: '实施计划待提交', approval_pending: '待确认', ready: '待执行',
  executing: '执行中', acceptance_pending: '待验收', completed: '已完成', cancelled: '已取消',
} as const;
export const depths = Object.keys(depthLabels) as (keyof typeof depthLabels)[];
const statuses = Object.keys(statusLabels) as (keyof typeof statusLabels)[];
export const text = Type.String({ pattern: "\\S" });
export type AdoptionMode = (typeof adoptionModes)[number];
export const adoptionVerdicts = ["adopt", "iterate", "defer", "drop"] as const;
export type AdoptionVerdict = (typeof adoptionVerdicts)[number];
const charterSchema = Type.Object({
  mode: Type.Optional(Type.Enum(adoptionModes)),
  sources: Type.Optional(Type.Array(text)),
  successCriteria: Type.Optional(Type.Array(text)),
  killCriteria: Type.Optional(Type.Array(text)),
  verdict: Type.Optional(Type.Enum(adoptionVerdicts)),
  verdictNote: Type.Optional(text),
});
export type Charter = Static<typeof charterSchema>;
export function formatAdoptionMode(mode: AdoptionMode): string {
  switch (mode) {
    case "poc": return "PoC 预研验证";
    case "incremental": return "增量接入";
    case "full": return "正式研发";
    case "watch": return "持续观察";
  }
}
export function formatAdoptionVerdict(verdict: AdoptionVerdict): string {
  switch (verdict) {
    case "adopt": return "采纳推广";
    case "iterate": return "继续迭代";
    case "defer": return "暂缓观察";
    case "drop": return "终止止损";
  }
}
export const reviewStage = Type.Enum(["design", "plan", "acceptance"] as const);
export type ReviewStage = Static<typeof reviewStage>;
const reviewEntrySchema = Type.Object({
  stage: reviewStage,
  round: Type.Integer({ minimum: 1 }),
  verdict: Type.Enum(["approved", "rejected"] as const),
  reason: Type.Optional(text),
  at: Type.Number(),
});
export type ReviewEntry = Static<typeof reviewEntrySchema>;
const workstreamSchema = Type.Object({
  title: text,
  goal: text,
  planId: Type.Optional(Type.String({ pattern: "^[a-f0-9-]{36}$" })),
});
export type Workstream = Static<typeof workstreamSchema>;
const executionBaselineSchema = Type.Object({
  head: Type.Optional(Type.String()),
  tracked: Type.Record(
    Type.String(),
    Type.Object({
      added: Type.Integer({ minimum: 0 }),
      removed: Type.Integer({ minimum: 0 }),
      binary: Type.Optional(Type.Boolean()),
    }),
  ),
  untracked: Type.Array(Type.String()),
});
export type ExecutionBaseline = Static<typeof executionBaselineSchema>;

export const evidenceSource = {
  evidenceType: Type.Optional(Type.Enum(['tool_output', 'inspection', 'user_confirmed', 'self_report'] as const, {
    description: '验证来源：工具输出、人工检查、用户确认或模型自述。自述只能记为待补证，不算通过。',
  })),
  toolRef: Type.Optional(Type.String({ pattern: '\\S', description: '关联工具调用、验证命令或观测摘要' })),
};

export const docImpact = Type.Union([
  Type.Object({ docPath: text, unchangedReason: text }, { additionalProperties: false }),
  Type.Object({ docPath: text, sections: Type.Array(text, { minItems: 1, uniqueItems: true }), milestones: Type.Optional(Type.Array(text, { minItems: 1 })) }, { additionalProperties: false }),
]);
const schema = Type.Object({
  decisionRevision: Type.Optional(Type.Integer({ minimum: 0 })),
  dispatches: Type.Optional(Type.Array(Type.Object({
    taskId: text, member: text, dispatchedAtRevision: Type.Integer({ minimum: 0 }),
    targetMilestones: Type.Optional(Type.Array(text)),
    status: Type.Enum(['dispatched', 'reported', 'aborted', 'stale_report'] as const),
  }))),
  changes: Type.Optional(Type.Array(Type.Object({
    target: Type.Enum(["patch", "plan", "design"]), reason: text,
    affected: Type.Array(text), added: Type.Array(text), dropped: Type.Array(text),
    documents: Type.Array(docImpact), pending: Type.Array(Type.Object({ path: text, section: text, names: Type.Array(text) })),
    proposed: Type.Optional(Type.Boolean()),
  }))),
  pendingFeedback: Type.Optional(text),
  acceptedBaseline: Type.Optional(Type.Union([text, Type.Null()])),
  gapNotes: Type.Optional(Type.Record(Type.String(), text)),
  id: Type.String({ pattern: "^[a-f0-9-]{36}$" }),
  goal: text,
  originalGoal: Type.Optional(text),
  taskName: Type.Optional(text),
  parentId: Type.Optional(Type.String({ pattern: "^[a-f0-9-]{36}$" })),
  parentDocuments: Type.Optional(Type.Record(Type.String(), text)),
  workstreams: Type.Optional(Type.Array(workstreamSchema)),
  charter: Type.Optional(charterSchema),
  cwd: text,
  created: Type.Optional(Type.Number()),
  updated: Type.Number(),
  workflow: Type.Optional(Type.Enum(workflows)),
  depth: Type.Enum(depths),
  status: Type.Enum(statuses),
  decisions: Type.Array(text),
  explorationDecisions: Type.Optional(Type.Array(text)),
  supersededDecisions: Type.Optional(Type.Array(text)),
  questions: Type.Array(text),
  next: Type.String(),
  scope: Type.Optional(text),
  validation: Type.Optional(text),
  grantSpec: Type.Optional(capabilityGrantSchema),
  governance: Type.Optional(governanceMetricsSchema),
  collaboration: Type.Optional(Type.Boolean()),
  revised: Type.Optional(Type.Boolean()),
  replanFocus: Type.Optional(text),
  hasExecuted: Type.Optional(Type.Boolean()),
  pendingRevision: Type.Optional(reviewStage),
  reviews: Type.Optional(Type.Array(reviewEntrySchema)),
  autoReviewed: Type.Optional(
    Type.Object({
      design: Type.Optional(Type.Boolean()),
      plan: Type.Optional(Type.Boolean()),
      execution: Type.Optional(Type.Boolean()),
    }),
  ),
  autoReviewRounds: Type.Optional(
    Type.Object({
      design: Type.Optional(Type.Integer({ minimum: 0 })),
      plan: Type.Optional(Type.Integer({ minimum: 0 })),
    }),
  ),
  executionReviewFingerprint: Type.Optional(Type.String()),
  executionReviewRound: Type.Optional(Type.Integer({ minimum: 1 })),
  executionBaseline: Type.Optional(executionBaselineSchema),
  designSkippedConfirm: Type.Optional(Type.Boolean()),
  codeAccepted: Type.Optional(Type.Boolean()),
  designVersion: Type.Optional(Type.Integer({ minimum: 1 })),
  planDesignVersion: Type.Optional(Type.Integer({ minimum: 1 })),
  planStale: Type.Optional(Type.Boolean()),
  acceptedGaps: Type.Optional(Type.Array(text)),
  milestones: Type.Array(
    Type.Object({
      name: text,
      member: Type.Optional(text),
      integration: Type.Optional(Type.Literal(true)),
      evidence: Type.Optional(text),
      ...evidenceSource,
      observation: Type.Optional(text),
      outcome: Type.Optional(Type.Enum(["failed", "unverified"])),
      verifiedFingerprint: Type.Optional(Type.String()),
      outcomeSource: Type.Optional(Type.Literal("verify")),
      reuse: Type.Optional(Type.Object({ fingerprint: text, reason: text })),
    }),
  ),
  storage: Type.Enum(["local", "wiki"] as const),
  taskId: Type.Optional(text),
  documents: Type.Record(Type.String(), text),
  archivedTo: Type.Optional(text),
});
export type Plan = Static<typeof schema>;
export function isBugfix(p: Pick<Plan, "workflow">): boolean {
  return p.workflow === "bugfix";
}
export function create(
  goal: string,
  cwd: string,
  storage: Plan["storage"],
): Plan {
  const now = Date.now();
  return {
    id: randomUUID(),
    goal,
    cwd,
    storage,
    created: now,
    updated: now,
    depth: "auto",
    status: "planning",
    decisions: [],
    questions: [],
    next: "",
    milestones: [],
    documents: {},
  };
}
export function createChild(
  parent: Plan,
  input: { title?: string; goal: string; inheritDecisions?: boolean },
): Plan {
  const child = create(input.goal.trim(), parent.cwd, parent.storage);
  child.parentId = parent.id;
  const trimmedTitle = input.title?.trim();
  if (trimmedTitle) child.taskName = trimmedTitle.replace(/[`/\\\r\n]+/g, " ").trim().slice(0, 20);
  if (input.inheritDecisions !== false && parent.decisions.length) {
    child.decisions = [...parent.decisions];
  }
  const parentDocs = Object.entries(parent.documents).filter(([, v]) => Boolean(v?.trim()));
  if (parentDocs.length) {
    child.parentDocuments = Object.fromEntries(parentDocs);
  }
  child.next = parentDocs.length
    ? "先读取父规划参考文档，再按本块目标独立选择规划方式。"
    : "按本块目标独立判断所需的规划与验证方式。";
  return child;
}
export function findPlan(id: string): { plan: Plan; archived: boolean } | undefined {
  if (!/^[a-f0-9-]{36}$/.test(id)) return undefined;
  for (const archived of [false, true]) {
    try {
      const file = join(dir(id, archived), "plan.json");
      if (!existsSync(file)) continue;
      return { plan: load(id, archived), archived };
    } catch {
      return undefined;
    }
  }
  return undefined;
}
export function childrenOf(parentId: string): Array<{ plan: Plan; archived: boolean }> {
  const out: Array<{ plan: Plan; archived: boolean }> = [];
  for (const archived of [false, true]) {
    let names: string[];
    try {
      const base = join(root(), archived ? "archive" : "active");
      if (!existsSync(base)) continue;
      names = readdirSync(base, { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => e.name);
    } catch {
      continue;
    }
    for (const name of names) {
      try {
        const plan = load(name, archived);
        if (plan.parentId === parentId) out.push({ plan, archived });
      } catch {
        /* ignore malformed unrelated plan directories */
      }
    }
  }
  return out;
}
export function root() {
  return join(getAgentDir(), "pi-plan");
}
export function dir(id: string, archive = false) {
  if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error("规划 ID 无效");
  return join(root(), archive ? "archive" : "active", id);
}
export function load(id: string, archive = false) {
  const stored: unknown = JSON.parse(readFileSync(join(dir(id, archive), 'plan.json'), 'utf8'));
  if (!stored || typeof stored !== 'object' || !('status' in stored) || !('depth' in stored))
    throw new Error(`规划记录无效：${id}`);
  const data: unknown = {
    ...stored,
    status: statuses.find(key => statusLabels[key] === stored.status),
    depth: depths.find(key => depthLabels[key] === stored.depth),
  };
  if (!Value.Check(schema, data) || data.id !== id)
    throw new Error(`规划记录无效：${id}`);
  if (data.status === "ready" && data.next === "实施计划已确认，回复“开始执行”即可实施") data.next = "";
  if (archive && data.storage === "local") {
    for (const key of Object.keys(data.documents))
      data.documents[key] = join(dir(id, true), `${key}.md`);
  }
  return data;
}
export function list(archive = false) {
  const path = join(root(), archive ? "archive" : "active");
  if (!existsSync(path)) return [];
  return readdirSync(path, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => load(e.name, archive))
    .sort((a, b) => b.updated - a.updated);
}
export function atomic(path: string, content: string) {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temp, content, { mode: 0o600 });
  renameSync(temp, path);
}
export function save(p: Plan) {
  if (!Value.Check(schema, p)) throw new Error("规划记录字段不完整");
  p.updated = Date.now();
  const stored = { ...p, status: statusLabels[p.status], depth: depthLabels[p.depth] };
  atomic(join(dir(p.id), "plan.json"), JSON.stringify(stored, null, 2) + "\n");
}
export function archive(p: Plan) {
  mkdirSync(join(root(), "archive"), { recursive: true });
  renameSync(dir(p.id), dir(p.id, true));
}
export function writable(p: Plan) {
  return p.status !== "completed" && p.status !== "cancelled";
}
export function reopen(m: Plan["milestones"][number]): Plan["milestones"][number] {
  return { name: m.name, ...(m.member && { member: m.member }), ...(m.integration && { integration: m.integration }),
    observation: m.evidence ?? m.observation };
}
// dropped 是取消项的唯一来源，不将其放回参与进度和验收计算的 milestones。
export function changeLines(p: Plan) {
  const changes = p.changes ?? [];
  return changes.flatMap((change, i) => {
    const current = i === changes.length - 1 && (change.proposed || change.target === "patch");
    const kept = current ? p.milestones.filter(m => !change.added.includes(m.name) && !change.affected.includes(m.name)) : [];
    return [
      `变更 ${change.target}：${change.reason}`,
      ...change.dropped.map(name => `取消：${name}（已移除，不计完成）`),
      ...change.affected.map(name => `重开：${name}（需复验）`),
      ...kept.map(m => `保留：${m.name}${m.evidence ? "（保留原证据）" : ""}`),
      ...change.added.map(name => `新增：${name}`),
    ];
  });
}

export function pendingDocs(p: Plan) {
  return p.changes?.flatMap(c => c.pending) ?? [];
}

/**
 * Returns true if the plan was written against an older revision of design (or marked stale on import).
 */
export function isPlanStale(p: Plan): boolean {
  if (p.planStale || pendingDocs(p).length) return true;
  if (!p.documents.plan || p.designVersion === undefined) return false;
  return p.planDesignVersion === undefined || p.planDesignVersion < p.designVersion;
}

export function canApprove(p: Plan) {
  return p.status === "approval_pending" && !p.questions.length && p.milestones.length > 0 && !isPlanStale(p);
}
export function canStart(p: Plan) {
  return canApprove(p) || (
    writable(p) &&
    !p.questions.length &&
    p.milestones.some((m) => !m.evidence) &&
    ["ready", "executing"].includes(p.status)
  );
}
export function canResumeReviewFix(p: Plan) {
  return (
    writable(p) &&
    !p.questions.length &&
    p.milestones.length > 0 &&
    (p.status === "acceptance_pending" || p.status === "executing")
  );
}
export function awaitDesignApproval(p: Plan) {
  delete p.pendingRevision;
  p.status = "design_pending";
  p.next = "技术方案已保存，可选择在网页审核、确认、调整或暂缓";
}
export function recordReview(
  p: Plan,
  stage: ReviewStage,
  verdict: "approved" | "rejected",
  reason?: string,
): ReviewEntry {
  const list = p.reviews ?? [];
  const round = list.filter((r) => r.stage === stage).length + 1;
  const trimmed = reason?.trim();
  const entry: ReviewEntry = {
    stage,
    round,
    verdict,
    ...(trimmed ? { reason: trimmed } : {}),
    at: Date.now(),
  };
  p.reviews = [...list, entry];
  if (verdict === "approved") {
    if (p.pendingRevision === stage) delete p.pendingRevision;
  } else {
    const stageName = stage === "design" ? "技术方案" : stage === "plan" ? "实施计划" : "代码验收";
    if (stage === "design") {
      p.pendingRevision = stage;
      p.status = "planning";
      p.next = `第 ${round} 轮${stageName}审核未通过，请按审核意见修订并重新提交审核`;
    } else if (stage === "plan") {
      p.pendingRevision = stage;
      delete p.scope;
      delete p.collaboration;
      p.status = "plan_drafting";
      p.next = `第 ${round} 轮${stageName}审核未通过，请按审核意见修订并重新提交审核`;
    } else {
      delete p.codeAccepted;
      p.pendingFeedback = entry.reason || "验收反馈待判定";
      p.status = "executing";
      p.next = `第 ${round} 轮${stageName}提出修改意见，请按原执行范围原地补修并复验（无需重写实施计划）`;
    }
  }
  return entry;
}
export function latestReview(p: Plan, stage?: ReviewStage): ReviewEntry | undefined {
  const list = p.reviews;
  if (!list?.length) return undefined;
  if (!stage) return list[list.length - 1];
  for (let i = list.length - 1; i >= 0; i--) {
    if (list[i].stage === stage) return list[i];
  }
  return undefined;
}
export function formatReviewEntry(r: ReviewEntry): string {
  const stageName = r.stage === "design" ? "技术方案" : r.stage === "plan" ? "实施计划" : "代码验收";
  const verdictName = r.verdict === "approved" ? "通过" : "不通过";
  return `${stageName}第 ${r.round} 轮审核${verdictName}${r.reason ? `：${r.reason}` : ""}`;
}
export function phase(p: Plan) {
  if (p.status !== 'approval_pending') return statusLabels[p.status];
  return p.documents.plan ? '实施计划待确认' : '执行范围待确认';
}
export function canRequireFormalPlan(p: Plan) {
  return p.depth !== "deep" && !p.hasExecuted && !p.documents.plan &&
    (needsDesign(p) || p.status === "plan_drafting" || p.status === "approval_pending");
}
export function canSimplify(p: Plan) {
  return p.status === 'planning' && !p.questions.length && !p.documents.design && !p.documents.plan &&
    !p.pendingRevision && !p.hasExecuted && !p.milestones.length && !p.replanFocus &&
    (p.depth === 'auto' || p.depth === 'light');
}
export function needsDesign(p: Plan) {
  return p.status === "planning" || p.status === "design_pending";
}
export function hasCurrentProposal(p: Plan) {
  return !needsDesign(p) && p.status !== "plan_drafting" && p.status !== "plan_ready";
}
interface TaskSession {
  current?: Pick<Plan, "id">;
  cwd: string;
  executing: boolean;
  grant?: { cwd: string; collaboration: boolean; grantSpec?: Plan["grantSpec"] };
}

type ReadModel<T> = { readonly [K in keyof T]: ReadModel<T[K]> };
export type TaskReadModel = ReadModel<ReturnType<typeof taskFacts>>;

export function projectTaskReadModel(p: Plan, session?: TaskSession): TaskReadModel {
  return taskFacts(p, session);
}

// 只投影当前事实；不从历史执行状态恢复授权，也不把 next 文案当作动作依据。
function taskFacts(p: Plan, session?: TaskSession) {
  const focused = session?.current?.id === p.id;
  const executing = focused && session.executing;
  const grant = executing && session.grant?.cwd === session.cwd ? session.grant : undefined;
  const verified = p.milestones.filter(m => m.evidence);
  const gaps = p.milestones.filter(m => !m.evidence);
  const designPending = p.status === "design_pending";
  const awaitingAcceptance = p.status === "acceptance_pending";
  const implementing = p.status === "executing";
  const proposal = p.status === "approval_pending";
  const stale = isPlanStale(p);
  const implementationHistory = Boolean(p.hasExecuted || p.executionBaseline || p.codeAccepted ||
    p.reviews?.some(r => r.stage === 'plan' || r.stage === 'acceptance') || p.changes?.some(c => c.affected.length || c.dropped.length));
  const designOnly = Boolean(p.documents.design && !p.documents.plan && !p.milestones.length && !implementationHistory &&
    !p.workstreams?.length && !p.parentId && !p.pendingRevision && !p.pendingFeedback && !stale);
  const confirmedDesign = designOnly && (awaitingAcceptance || p.status === 'completed') && latestReview(p, 'design')?.verdict === 'approved';
  const ready = canStart(p) || canResumeReviewFix(p);
  const confirmOnly = canApprove(p) && !gaps.length;
  function deliverableKind(): "research" | "design" | "plan" | "implementation" {
    if (p.hasExecuted || implementing || p.status === "ready" || (p.milestones.length && !p.documents.plan)) return "implementation";
    if (designPending) return "design";
    if (p.documents.plan || p.status === "plan_drafting" || p.status === "plan_ready") return "plan";
    return p.documents.design ? "design" : "research";
  }
  function nextAction() {
    if (!writable(p)) return "none";
    if (p.questions.length) return "resolve_questions";
    if (designPending) return "confirm_design";
    if (stale || p.pendingFeedback || p.pendingRevision) return "revise";
    if (confirmOnly) return "confirm_plan";
    if (grant && (!awaitingAcceptance || p.codeAccepted)) return "execute";
    if (confirmedDesign) return "design_delivered";
    if (awaitingAcceptance) return "accept";
    if (proposal || ready) return "request_execution";
    if (p.status === "plan_ready") return "propose";
    if (p.status === "plan_drafting") return "draft_plan";
    return "plan";
  }
  return {
    id: p.id, deliverableKind: deliverableKind(), next: nextAction(), phase: phase(p), writable: writable(p),
    commitment: {
      goal: p.goal, originalGoal: p.originalGoal, decisions: p.decisions, questions: p.questions,
      decisionRevision: p.decisionRevision ?? 0, documents: p.documents, designPending, stale,
      pendingFeedback: p.pendingFeedback, pendingRevision: p.pendingRevision,
      depth: p.depth, workflow: p.workflow, mode: p.charter?.mode, scope: p.scope, grantSpec: p.grantSpec,
    },
    execution: {
      executing, grant, scope: grant ? p.scope : undefined,
      ready, confirmOnly,
    },
    delivery: {
      verified, gaps, acceptedGaps: p.acceptedGaps ?? [], gapNotes: p.gapNotes,
      confirmedDesign, designOnly, implementationHistory, awaitingAcceptance, implementing, canAggregate: p.status === "planning" || awaitingAcceptance,
      completed: p.status === "completed", hasMilestones: p.milestones.length > 0,
    },
  } as const;
}

function trimSummaryEvidence(value: string, max = 180): string {
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

function formatChildLine(
  prefix: string,
  title: string,
  found?: { plan: Plan; archived: boolean },
  fallbackGoal?: string,
): string {
  if (!found) return `○ ${prefix}${title} [待派生]${fallbackGoal ? ` — ${trimSummaryEvidence(fallbackGoal, 100)}` : ""}`;
  const c = found.plan;
  const icon = c.status === "completed" ? (c.acceptedGaps?.length ? '△' : '✓') : c.status === "cancelled" ? "×" : "●";
  const mTotal = c.milestones.length;
  const mDone = c.milestones.filter((m) => m.evidence).length;
  const mPart = mTotal ? ` · 里程碑 ${mDone}/${mTotal}` : "";
  const qPart = c.questions.length ? ` · 待决 ${c.questions.length}` : "";
  const vPart = c.charter?.verdict ? ` · ${formatAdoptionVerdict(c.charter.verdict)}` : "";
  return `${icon} ${prefix}${title} [${c.id.slice(0, 8)} · ${childPhase(c)}${mPart}${qPart}${vPart}]`;
}

function childPhase(c: Plan) {
  return c.status === 'completed' && c.acceptedGaps?.length ? '已接受遗留' : phase(c);
}

export function childResults(p: Plan) {
  const streams = p.workstreams ?? [];
  const linked = new Set(streams.map(w => w.planId));
  const rows: string[] = [];
  const pending: string[] = [];
  const gaps: { name: string; note: string }[] = [];
  let passed = 0, partial = 0;
  function add(title: string, found: ReturnType<typeof findPlan>, prefix = '', goal?: string) {
    rows.push(formatChildLine(prefix, title, found, goal));
    const child = found?.plan;
    if (!child || child.status !== 'completed') pending.push(title);
    else if (child.acceptedGaps?.length) {
      partial++;
      for (const gap of child.acceptedGaps) {
        const name = `${title} (${child.id.slice(0, 8)}) / ${gap}`;
        const note = child.gapNotes?.[gap] ?? '';
        gaps.push({name, note});
        rows.push(`  遗留：${name} ${note}`);
      }
    } else passed++;
  }
  for (const [i, ws] of streams.entries()) {
    const found = ws.planId ? findPlan(ws.planId) : undefined;
    add(ws.planId && !found ? `${ws.title}（记录缺失）` : ws.title, found, `${i + 1}. `, ws.goal);
  }
  for (const item of childrenOf(p.id)) {
    if (!linked.has(item.plan.id)) add(item.plan.taskName ?? trimSummaryEvidence(item.plan.goal, 28), item);
  }
  const total = passed + partial + pending.length;
  const lines = total ? [`子规划拆解（通过 ${passed}/${total}，接受遗留 ${partial}）：`, ...rows] : [];
  return { lines, pending, gaps };
}

export function syncChildCompletionToParent(child: Plan): boolean {
  if (child.status !== "completed" || !child.parentId) return false;
  const parentFound = findPlan(child.parentId);
  if (!parentFound || parentFound.archived || !writable(parentFound.plan)) return false;

  const parent = structuredClone(parentFound.plan);
  const parentDecisionKeys = new Set(parent.decisions.map((d) => d.replace(/\s+/g, " ").trim()));
  const newChildDecisions = child.decisions.filter((d) => !parentDecisionKeys.has(d.replace(/\s+/g, " ").trim()));
  const childLabel = child.taskName ?? trimSummaryEvidence(child.goal, 28);
  const parts: string[] = [];
  if (child.charter?.verdict) {
    parts.push(`结论：${formatAdoptionVerdict(child.charter.verdict)}${child.charter.verdictNote ? `（${trimSummaryEvidence(child.charter.verdictNote, 100)}）` : ""}`);
  }
  if (newChildDecisions.length) {
    parts.push(`关键决定：${newChildDecisions.slice(0, 3).map((d) => trimSummaryEvidence(d, 90)).join("；")}`);
  }
  const summaryEntry = `子规划「${childLabel}」(${child.id.slice(0, 8)}) ${childPhase(child)}${parts.length ? ` — ${parts.join("；")}` : ""}`;
  const summaryKey = summaryEntry.replace(/\s+/g, " ").trim();
  if (parentDecisionKeys.has(summaryKey)) return false;

  parent.decisions.push(summaryEntry);
  save(parent);
  return true;
}

const nextLabels = {
  none: '', resolve_questions: '解决待决问题', confirm_design: '审核技术方案', revise: '处理反馈与修订',
  confirm_plan: '确认计划后核对交付', execute: '在本次授权范围内实施并验证', accept: '核对证据和遗留后验收',
  design_delivered: '设计已确认，未实施。等待用户主动结项或明确继续写计划',
  request_execution: '核对范围并申请本会话执行授权', propose: '提交实施计划', draft_plan: '编写实施计划', plan: '核对目标和待决事项',
};

const evidenceLabels = {
  tool_output: '工具输出', inspection: '检查记录', user_confirmed: '用户确认', self_report: '模型自述 self_report，待补证或人工确认',
};

export function evidenceSourceLabel(m: Plan['milestones'][number]): string {
  const source = [m.evidenceType && evidenceLabels[m.evidenceType], m.toolRef && `关联：${trimSummaryEvidence(m.toolRef)}`].filter(Boolean);
  return source.length ? ` [${source.join('；')}]` : '';
}

export function deliveryLabel(m: Plan['milestones'][number]) {
  return m.integration ? `${m.name}（主控独立集成验证）` : m.member ? `${m.name}（成员交付：${m.member}）` : m.name;
}

export function dispatchLines(p: Plan) {
  return (p.dispatches ?? []).map(d => {
    const status = d.status === 'stale_report' ? 'stale_report · 过时参考，不计通过'
      : d.status === 'reported' ? '已回报，非验证证据' : d.status === 'dispatched' ? '已派工' : '未完成';
    return `${d.member} / ${d.taskId}（派工 v${d.dispatchedAtRevision} → 当前 v${p.decisionRevision ?? 0}）：${status}${d.targetMilestones ? ' · ' + d.targetMilestones.join('、') : ''}`;
  });
}

export function summary(p: Plan, task = projectTaskReadModel(p)) {
  const parentInfo = p.parentId ? findPlan(p.parentId) : undefined;
  const parentLine = p.parentId
    ? `父规划：${parentInfo ? `${parentInfo.plan.taskName ?? trimSummaryEvidence(parentInfo.plan.goal, 32)} (${p.parentId.slice(0, 8)} · ${phase(parentInfo.plan)})` : p.parentId.slice(0, 8)}`
    : undefined;
  const parentDocLine =
    p.parentDocuments && Object.keys(p.parentDocuments).length
      ? `父规划参考文档（只读）：${Object.entries(p.parentDocuments)
          .map(([k, v]) => `${k}=${v}`)
          .join("，")}`
      : undefined;

  const { lines: childLines } = childResults(p);
  const { commitment, execution, delivery } = task;
  const next = nextLabels[task.next];
  return [
    `目标：${commitment.goal}`,
    p.originalGoal && p.originalGoal !== p.goal && `原始探索：${p.originalGoal}`,
    parentLine,
    parentDocLine,
    p.charter?.mode && `立项模式：${formatAdoptionMode(p.charter.mode)}`,
    p.charter?.successCriteria?.length && `立项成功指标：${p.charter.successCriteria.join("；")}`,
    p.charter?.killCriteria?.length && `止损线：${p.charter.killCriteria.join("；")}`,
    p.charter?.verdict && `采纳结论：${formatAdoptionVerdict(p.charter.verdict)}${p.charter.verdictNote ? `（${p.charter.verdictNote}）` : ""}`,
    `${phase(p)} · ${p.depth === "deep" ? "要求正式计划 · " : ""}${classifyGrant(p).label} · ${p.taskId ?? p.storage} · ${p.cwd}`,
    ...commitment.decisions.map((x) => "已定：" + x),
    ...commitment.questions.map((x) => "待决定：" + x),
    execution.scope ? `本次可执行范围：${execution.scope}` : task.writable && (p.scope || delivery.implementing) && '当前只读：本会话无有效执行授权',
    delivery.confirmedDesign && '设计已确认，未实施',
    ...childLines,
    ...(!hasCurrentProposal(p) && p.milestones.length ? ["此前里程碑（非当前提案）："] : []),
    ...changeLines(p),
    ...dispatchLines(p),
    ...pendingDocs(p).map(d => `待同步 ${d.path} #${d.section} → ${d.names.join('、')}`),
    p.pendingFeedback ? `验收反馈待判定：${p.pendingFeedback}` : '',
    ...p.milestones.filter(m => !m.evidence && m.observation && m.outcome !== 'failed' && !m.outcomeSource).map(m => `待复验（历史观察不计为本轮结果）：${m.name}`),
    ...(p.validation ? [`验证要求：${p.validation}`] : []),
    delivery.hasMilestones && `已验证 ${delivery.verified.length}/${p.milestones.length}${delivery.gaps.length ? ` · 遗留或待验 ${delivery.gaps.length}` : ''}`,
    ...p.milestones.map(
      (m, i) =>
        `${m.evidence ? "✓" : "○"} ${p.validation && p.milestones.length === 1 ? '验证结果' : `${i + 1}. ${deliveryLabel(m)}`} — ${m.evidence ? "已证实：" + trimSummaryEvidence(m.evidence) : m.outcome === "failed" ? "失败" : "未验证"}${m.observation ? "（观察：" + trimSummaryEvidence(m.observation) + "）" : ""}${evidenceSourceLabel(m)}`,
    ),
    ...(p.acceptedGaps ?? []).map(name => `用户接受遗留：${name}${p.gapNotes?.[name] ? ` — ${p.gapNotes[name]}` : ''}`),
    ...(p.reviews?.length ? p.reviews.slice(-4).map((r) => `审核记录：${formatReviewEntry(r)}`) : []),
    isPlanStale(p) && "⚠️ 实施计划基于旧版技术方案，请先对照最新技术方案同步计划后再提审。",
    ...Object.values(p.documents),
    !execution.scope && p.scope && `计划范围与影响：${p.scope}`,
    p.grantSpec && `结构化权限边界：${formatCapabilityGrant(p.grantSpec)}`,
    next && `下一步：${next}`,
    p.next && p.next !== next && !delivery.confirmedDesign && `任务备注：${p.next}`,
  ]
    .filter(Boolean)
    .join("\n");
}
function normalizeSectionTitle(raw: string): string {
  return raw.trim().replace(/^#{2,3}\s+/, "").replace(/\s+/g, " ");
}

function stripSectionNumber(normalized: string): string {
  return normalized.replace(/^(?:(?:step|phase|part)\s*)?\d+(?:\.\d+)*[.)、:：\s-]+/i, "").trim();
}

function resolveSectionHeader(headers: RegExpExecArray[], rawSection: string): RegExpExecArray | undefined {
  const target = normalizeSectionTitle(rawSection);
  const exact = headers.filter((h) => normalizeSectionTitle(h[2]) === target);
  if (exact.length === 1) return exact[0];
  if (exact.length > 1) throw new Error("存在同名章节，无法定位");

  const targetCore = stripSectionNumber(target);
  if (targetCore) {
    const byCore = headers.filter((h) => stripSectionNumber(normalizeSectionTitle(h[2])) === targetCore);
    if (byCore.length === 1) return byCore[0];
    if (byCore.length > 1) {
      throw new Error(`存在多个匹配章节（${byCore.map((h) => h[2].trim()).join("、")}），请提供完整章节名`);
    }
  }

  const byPrefix = headers.filter((h) => {
    const norm = normalizeSectionTitle(h[2]);
    return (
      norm.startsWith(`${target} `) ||
      norm.startsWith(`${target}. `) ||
      norm.startsWith(`${target}、`) ||
      norm.startsWith(`${target})`) ||
      norm.startsWith(`${target}：`) ||
      norm.startsWith(`${target}:`)
    );
  });
  if (byPrefix.length === 1) return byPrefix[0];
  if (byPrefix.length > 1) {
    throw new Error(`存在多个匹配章节（${byPrefix.map((h) => h[2].trim()).join("、")}），请提供完整章节名`);
  }
  return undefined;
}

export function localDocument(
  p: Plan,
  kind: Kind,
  content?: string,
  section?: string,
  options?: { strictSection?: boolean },
) {
  const path = join(dir(p.id), `${kind}.md`);
  return withFileMutationQueue(path, async () => {
    if (content === undefined && !section) {
      if (!existsSync(path)) return `当前规划尚未创建 ${kind} 文档。`;
      return readFileSync(path, "utf8");
    }
    let body = (content ?? "").trim() + "\n";
    if (section) {
      if (section.includes("\n")) throw new Error("章节名应为单行");
      const original = existsSync(path) ? readFileSync(path, "utf8") : "";
      const headers = [...original.matchAll(/^(#{2,3}) (.+)$/gm)];
      const h = resolveSectionHeader(headers, section);
      if (!h && (content === undefined || options?.strictSection)) {
        const available = headers.map((item) => item[2].trim()).filter(Boolean);
        const hint = available.length
          ? `（现有章节：${available.slice(0, 12).join("、")}）`
          : "（当前文档尚无二级或三级标题）";
        throw new Error(`找不到章节：${section}${hint}`);
      }
      let end: number | undefined;
      if (h) {
        const level = h[1].length;
        const idx = headers.indexOf(h);
        for (let i = idx + 1; i < headers.length; i++) {
          if (headers[i][1].length <= level) {
            end = headers[i].index;
            break;
          }
        }
      }
      if (content === undefined) {
        return original.slice(h!.index, end);
      }
      const prefix = h ? h[1] : "##";
      const heading = h ? h[2].trim() : normalizeSectionTitle(section);
      const head = original.slice(0, h?.index).trimEnd();
      const tail = end === undefined ? "" : "\n" + original.slice(end);
      body = (head ? `${head}\n\n` : "") + `${prefix} ${heading}\n\n${body}` + tail;
    }
    atomic(path, body);
    p.documents[kind] = path;
    return path;
  });
}
