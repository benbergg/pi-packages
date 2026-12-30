import { getSupportedThinkingLevels, type Api, type Model } from "@earendil-works/pi-ai";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { summary, type Plan } from "./state.ts";
import { REVIEW_THINKING_LEVELS, type DeepReviewModelConfig, type ReviewThinkingLevel } from "./review.ts";

export type AdvisoryMode = "advisory" | "research";
export const ADVISOR_DELIVERABLES = ["candidates", "contract-audit", "verification-eval", "redteam"] as const;
export type AdvisorDeliverable = (typeof ADVISOR_DELIVERABLES)[number];

export interface AdvisorSpec {
  name: string;
  role: string;
  focus: string;
  inputs?: string[];
  deliverable?: AdvisorDeliverable;
  exclude?: string[];
  model?: string;
  provider?: string;
  thinking?: ReviewThinkingLevel;
}

export const MAX_ADVISORS = 5;

function sanitizeAdvisorName(raw: string, index: number): string {
  const name = raw.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^[^a-z0-9]+/, "").replace(/-+$/, "").slice(0, 24);
  return !name || name === "all" || name === "reviewer" || name.startsWith("coordinator") ? `advisor-${index + 1}` : name;
}

export function normalizeAdvisors(rawList: AdvisorSpec[]): AdvisorSpec[] {
  const seen = new Set<string>();
  const out: AdvisorSpec[] = [];
  for (const [idx, item] of rawList.entries()) {
    if (out.length >= MAX_ADVISORS) break;
    const role = item.role?.trim();
    const focus = item.focus?.trim();
    if (!role || !focus) continue;
    const base = sanitizeAdvisorName(item.name || `advisor-${idx + 1}`, idx);
    let name = base;
    for (let n = idx + 1; seen.has(name); n++) name = `${base.slice(0, 20)}-${n}`;
    seen.add(name);
    const inputs = Array.isArray(item.inputs) ? item.inputs.filter(x => typeof x === "string").map(x => x.trim()).filter(Boolean) : [];
    const exclude = Array.isArray(item.exclude) ? item.exclude.filter(x => typeof x === "string").map(x => x.trim()).filter(Boolean) : [];
    out.push({
      name, role, focus,
      ...(inputs.length ? { inputs } : {}),
      ...(exclude.length ? { exclude } : {}),
      ...(item.deliverable && ADVISOR_DELIVERABLES.includes(item.deliverable) ? { deliverable: item.deliverable } : {}),
      ...(item.provider?.trim() ? { provider: item.provider.trim() } : {}),
      ...(item.model?.trim() ? { model: item.model.trim() } : {}),
      ...(item.thinking && REVIEW_THINKING_LEVELS.includes(item.thinking) ? { thinking: item.thinking } : {}),
    });
  }
  return out;
}

export function loadProjectAdvisors(cwd: string, mode: AdvisoryMode = "advisory") {
  const field = mode === "research" ? "researchers" : "advisors";
  const configPath = join(cwd, ".pi-plan", "advisors.json");
  const fail = (warning: string) => ({ advisors: [], warning });
  try {
    const parsed: unknown = JSON.parse(readFileSync(configPath, "utf8"));
    const list = mode === "advisory" && Array.isArray(parsed) ? parsed
      : parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>)[field] : undefined;
    if (!Array.isArray(list) || !list.length || list.length > MAX_ADVISORS) {
      return fail(`${configPath} 的 ${field} 需包含 1–${MAX_ADVISORS} 位成员`);
    }
    const advisors = normalizeAdvisors(list);
    if (advisors.length !== list.length) return fail(`${configPath} 的 ${field} 每项需包含 role 和 focus`);
    return { advisors, warning: undefined };
  } catch (err) {
    return fail(`读取或解析 ${configPath} 失败：${String(err)}`);
  }
}

export function resolveAdvisorModels(
  advisors: AdvisorSpec[], defaults: DeepReviewModelConfig, available: Model<Api>[],
  current: Model<Api> | undefined, dynamic: boolean,
) {
  function resolve(config: DeepReviewModelConfig) {
    if (!config.model && !config.provider) return undefined;
    const matches = available.filter(m => (!config.provider || m.provider === config.provider) && (!config.model || m.id === config.model));
    if (matches.length !== 1) throw new Error(`${config.provider ?? "*"}/${config.model ?? "*"} ${matches.length ? "匹配多个模型" : "不可用"}，请指定可用的 provider 和 model`);
    return matches[0];
  }
  const primary = current && available.find(m => m.provider === current.provider && m.id === current.id);
  let usedCurrent = false;
  return advisors.map((a, index) => {
    const explicit = resolve(a);
    const fallback = explicit ? undefined : resolve(defaults);
    let chosen = explicit ?? fallback;
    let source = explicit ? "成员指定" : fallback ? "深评默认" : "Warp 环境默认";
    if (dynamic && index > 0 && !usedCurrent && fallback && primary && primary !== fallback) {
      chosen = primary;
      source = "当前主控";
      usedCurrent = true;
    }
    const thinking = a.thinking ?? (chosen === fallback ? defaults.thinking : undefined);
    if (chosen && thinking && !getSupportedThinkingLevels(chosen).includes(thinking)) {
      throw new Error(`${a.name} 的 ${chosen.provider}/${chosen.id} 不支持 thinking=${thinking}`);
    }
    const spec = { ...a, ...(chosen && { provider: chosen.provider, model: chosen.id }), ...(thinking && { thinking }) };
    return { spec, source };
  });
}

function evidence(mode: AdvisoryMode): string {
  return mode === "research"
    ? "核实外部一手来源（原文 URL、版本或日期），对照本仓文件:行号、适用前提和代价。"
    : "核查实际调用路径、文件:行号、日志或契约原文。无证据不提案。";
}

function documents(p: Plan): string {
  const refs = [p.documents.research, p.documents.design, p.documents.report].filter(Boolean);
  return refs.length ? `按需读取已有文档：${refs.join("、")}` : "";
}

function assignment(a: AdvisorSpec): string[] {
  return [
    `${a.role}（${a.name}）：${a.focus}`,
    ...(a.inputs?.length ? [`优先核查：${a.inputs.join("、")}`] : []),
    ...(a.exclude?.length ? [`明确不负责（避免重复）：${a.exclude.join("、")}`] : []),
  ];
}

const deliverables: Record<AdvisorDeliverable, string> = {
  "contract-audit": "强制输出格式（契约与偏差审计）：一手条款、实际调用链、偏差的触发与后果、最小验证用例。",
  "verification-eval": "强制输出格式（校验、评测与成本模型）：已有断言、误判反例、分项成本、同条件对照与止损线。",
  redteam: "核实可达失败路径、收益反转条件、必要保障与止损线；没有反证时如实说明。",
  candidates: "仅对成立的候选说明收益、代价、适用条件、最小验证及止损线，允许无候选。",
};

function findings(a: AdvisorSpec): string {
  return a.deliverable ? deliverables[a.deliverable] : "直接回答研究问题：区分事实、推断、反证和未知，说明对决策的影响。允许证据不足或无需改变。";
}

export function buildAdvisorBrief(
  p: Plan, advisor: AdvisorSpec, scope: string, mode: AdvisoryMode = "advisory",
  allowedTools: string[] = [], peerRoster: AdvisorSpec[] = [],
): string {
  const peers = peerRoster.filter(a => a.name !== advisor.name);
  return [
    `你是${mode === "research" ? "纯只读前沿调研员" : "纯只读顾问"}。仅用 read、grep、find、ls、codegraph 独立取证，不写文件、不运行 Shell、不派工。`,
    ...(allowedTools.length ? [`额外批准的只读工具：${allowedTools.join("、")}`] : []),
    summary(p), documents(p), `本轮范围：${scope}`, ...assignment(advisor),
    ...(peers.length ? ["同组其他成员分工（避免重复展开）：", ...peers.map(a => `${a.role}：${a.focus}`)] : []),
    evidence(mode), "选择能区分不同解释的方法；主控猜测不是事实。相关新发现可回报，不自行扩大范围。",
    "建议软预算：工具调用 ≤ 25 次、思考回合 ≤ 12 轮；足以回答即停。", findings(advisor),
    "已定位的文件或符号直接定点读取；仅对陌生区域聚焦探索，不重复全库检索。",
    "## 核验清单（供主控收敛，不可省略）",
    "仅列相关项：- 关键源码证据：文件:行号与事实；- 风险与陷阱：触发与后果；- 一手来源：URL；- 未核实项：具体缺口。每项独占一行。",
  ].filter(Boolean).join("\n");
}

function convergence(dispatched: boolean): string {
  return [
    "亲查能改变决策的证据，按来源去重，说明独有发现、跨领域联系及驳回理由。事实冲突查原文，因果冲突找区分性验证，价值取舍交用户，不投票。",
    '专项直接给结论，不凑候选、不强制立项。需留存时在收尾前用 plan_document(kind: "research") 记录证据、未知和下一步。',
    '仅有真实方向取舍时 ask；仅用户拍板新目标后 plan_record(action: "set_goal", goal: ...)；前沿预研再用 frontier-rd。',
    ...(dispatched ? ['否则 plan_record(action: "finish_advisory") 撤权并保留原目标。仅当新证据能改变决定时才重新申请下一轮。'] : []),
  ].join("\n");
}

export function buildAdvisoryDispatchPrompt(
  p: Plan, advisors: AdvisorSpec[], scope: string,
  mode: AdvisoryMode = "advisory", allowedTools: string[] = [],
): string {
  const members = advisors.map(a => {
    const { model, provider, thinking } = a;
    const task = a.inputs?.length ? `从 ${a.inputs[0]} 切入：${a.focus}` : a.focus;
    const args = [`name: ${JSON.stringify(a.name)}`, `task: ${JSON.stringify(task)}`, "split: true", "autoClose: true"];
    if (provider) args.push(`provider: ${JSON.stringify(provider)}`);
    if (model) args.push(`model: ${JSON.stringify(model)}`);
    if (thinking) args.push(`thinking: ${JSON.stringify(thinking)}`);
    return [...assignment(a), findings(a), `agent_spawn(${args.join(", ")})`].join("\n");
  });
  return [
    `已批准${mode === "research" ? "前沿技术只读调研团" : "规划期只读专家会诊"}：${scope}（${p.goal}）`,
    advisors.length > 1 ? "并发派发全部专家，软屏障汇合；异常提前唤醒不代表其余任务已结束。" : "仅派发下列一位成员。",
    "共享只读，不要传 base。权威上下文自动注入，按下列参数派工，不增删模型或推理参数，无需抄写长任务包。Warp Pi 默认加载全局规则，除非明确禁用或缺失，不要求重读 AGENTS.md。需追问时改用 autoClose: false。",
    ...(allowedTools.length ? [`额外只读工具：${allowedTools.join("、")}，在途期间主控等待回报。`] : []),
    ...members,
    "派发后结束本轮，等待自动回报，勿轮询。在途时不写 research、不 ask、不收尾或换团。失败和部分回报不算验证通过。agent_send 仅向存活成员澄清原任务。",
    evidence(mode), convergence(true),
  ].join("\n");
}

export function buildSingleSessionAdvisoryPrompt(p: Plan, advisors: AdvisorSpec[], scope: string, mode: AdvisoryMode = "advisory"): string {
  return [
    `当前只读会话自行研究：${scope}。未派工，不算独立验证；额外工具需另行授权。`,
    ...advisors.flatMap(a => [...assignment(a), findings(a)]),
    evidence(mode), convergence(false), documents(p), summary(p),
  ].filter(Boolean).join("\n");
}

export function buildDynamicCompositionPrompt(
  p: Plan, scope: string, mode: AdvisoryMode, availableExternalTools: string[] = [], canDispatch = true,
): string {
  return [
    `动态研判：${scope}。先读 plan_guide(discovery)，仅研究，尚未授权派工。`,
    "对照项目目标、真实链路、历史取舍和结果，找出会改变决策的未知。简单事实自行查证，缺偏好问用户，缺数据说明取证方法。",
    evidence(mode), documents(p),
    canDispatch ? [
      "仅在隔离材料、独立验证或互补调查有增量价值时派工。先写研究问题再命名，不设必选角色。单个问题可委托一人；同轮只并行独立任务，有依赖则等前轮结束再研判。",
      "主控先定位公共入口，用 inputs 给出各自首个文件、符号或来源。问题与方法相同则合并，独立复核须说明不同验证手段，不并发重复宽搜。",
      `申请时调用 plan_record(action: "request_advisory", mode: "${mode}", scope: "决定及派工价值", advisors: [...])。每人 focus 写问题、方法及可能改变判断的证据，role 描述能力，按需给 inputs、exclude 和 deliverable。`,
      `需额外只读工具必须在申请中显式声明 tools${availableExternalTools.length ? `（候选：${availableExternalTools.join("、")}）` : ""}。不重复提交无名单请求。获批后按返回的派工指引收尾。`,
    ].join("\n") : "未加载 pi-warp 或无交互界面，仅在当前会话取证，说明不能独立验证之处。",
    "自行完成时：", convergence(false), summary(p),
  ].filter(Boolean).join("\n");
}
