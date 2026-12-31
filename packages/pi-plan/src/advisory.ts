import { getSupportedThinkingLevels, type Api, type Model } from "@earendil-works/pi-ai";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { summary, type Plan } from "./state.ts";
import { MAX_ADVISORS, ADVISOR_DELIVERABLES, REVIEW_THINKING_LEVELS, type DeepReviewModelConfig, type ReviewThinkingLevel } from "./config.ts";

export type AdvisoryMode = "advisory" | "research";
export { ADVISOR_DELIVERABLES, MAX_ADVISORS };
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

function sanitizeAdvisorName(raw: string, index: number): string {
  const name = raw.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^[^a-z0-9]+/, "").replace(/-+$/, "").slice(0, 24);
  return !name || name === "all" || name === "reviewer" || name.startsWith("coordinator") ? `advisor-${index + 1}` : name;
}

export function normalizeAdvisors(rawList: (Omit<AdvisorSpec, "name"> & { name?: string })[]): AdvisorSpec[] {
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

function findings(a: AdvisorSpec): string {
  return a.deliverable ? `交付类型：${a.deliverable}` : "";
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
    findings(advisor),
    "## 核验清单（供主控收敛，不可省略）",
    "按实际发现逐行列出关键源码证据、风险与陷阱、一手来源和未核实项。",
  ].filter(Boolean).join("\n");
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
    return [...assignment(a), findings(a), `agent_spawn(${args.join(", ")})`].filter(Boolean).join("\n");
  });
  return [
    `已批准${mode === "research" ? "前沿技术只读调研团" : "规划期只读专家会诊"}：${scope}（${p.goal}）`,
    advisors.length > 1 ? "并发派发全部专家，软屏障汇合；异常提前唤醒不代表其余任务已结束。" : "仅派发下列一位成员。",
    "共享只读，不要传 base。权威上下文自动注入，按批准的模型和参数派工。",
    ...(allowedTools.length ? [`额外只读工具：${allowedTools.join("、")}，在途期间主控等待回报。`] : []),
    ...members,
    "派发后结束本轮，等待自动回报，勿轮询。在途时不写 research、不发起立项决策、不收尾或换团。失败和部分回报不算验证通过。agent_send 仅向存活成员澄清原任务。",
    '汇合后按需用 plan_document(kind: "research") 保存证据。仅用户拍板新目标后用 plan_record(request:{action: "set_goal"})，否则用 finish_advisory 撤权。',
  ].join("\n");
}

export function buildSingleSessionAdvisoryPrompt(p: Plan, advisors: AdvisorSpec[], scope: string): string {
  return [
    `当前只读会话自行研究：${scope}。未派工，不算独立验证；额外工具需另行授权。`,
    ...advisors.flatMap(a => [...assignment(a), findings(a)]),
    documents(p), summary(p),
  ].filter(Boolean).join("\n");
}

export function advisoryRequestPrompt(scope: string, mode: AdvisoryMode, canDispatch: boolean): string {
  const next = canDispatch
    ? `需要独立取证时调用 plan_record，request.action 为 request_advisory，mode 为 ${mode}，显式提供 scope、advisors（role、focus）和所需额外只读 tools。`
    : "未加载 pi-swarm 或无交互界面，仅在当前会话取证，不能视为独立验证。";
  return `只读研究：${scope}。尚未授权派工。${next}`;
}
