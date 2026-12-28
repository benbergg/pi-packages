import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { summary, type Plan } from "./state.ts";
import type { DeepReviewModelConfig, ReviewThinkingLevel } from "./review.ts";
import { REVIEW_THINKING_LEVELS } from "./review.ts";

export type AdvisoryMode = "advisory" | "research";

export const ADVISOR_DELIVERABLES = [
  "candidates",
  "contract-audit",
  "verification-eval",
  "redteam",
] as const;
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

export interface LoadedAdvisors {
  advisors: AdvisorSpec[];
  source: "project" | "default";
  mode: AdvisoryMode;
  configPath?: string;
  warning?: string;
}

export const MAX_ADVISORS = 5;

export const DEFAULT_ADVISORS: readonly AdvisorSpec[] = [
  {
    name: "architect",
    role: "架构与稳定性专家",
    focus: "核心链路可靠性、边界条件、并发与隔离机制、关键协议契约及高杠杆技术债",
  },
  {
    name: "product-dx",
    role: "产品与使用体验顾问",
    focus: "用户/调用方高频摩擦点、工具或接口面易用性、上手门槛与核心差异化价值",
  },
  {
    name: "quality-eval",
    role: "质量与评测效率顾问",
    focus: "测试与回归覆盖盲区、线上或自测高频故障模式、可观测性及交付验证效率",
  },
  {
    name: "security-ops",
    role: "安全与边界风险顾问",
    focus: "权限与数据隔离、失败降级与自愈能力、版本兼容契约及不可逆操作风险",
  },
];

export const DEFAULT_RESEARCH_TEAM: readonly AdvisorSpec[] = [
  {
    name: "frontier-scout",
    role: "前沿技术与论文调研员",
    focus: "追踪前沿论文、新兴架构范式、官方 RFC 与最新工程突破，核实发布时间、成熟度与核心机制",
  },
  {
    name: "oss-benchmark",
    role: "开源生态与标杆实现调研员",
    focus: "调研主流开源项目、行业标杆实现、协议许可、社区活跃度及真实基准/成本数据",
  },
  {
    name: "system-fit",
    role: "本仓架构适配与落地可行性研究员",
    focus: "对照当前仓库代码与约束，评估前沿方案的接入路径、兼容成本、预期收益与最小 PoC 切片",
  },
  {
    name: "risk-redteam",
    role: "风险边界与反方质询员",
    focus: "甄别技术炒作与真实收益差距、安全/合规/供应商锁定风险、失败模式及明确止损线",
  },
];

function sanitizeAdvisorName(raw: string, fallbackIndex: number): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .replace(/-+$/, "")
    .slice(0, 24);
  if (!cleaned || cleaned === "all" || cleaned === "reviewer" || cleaned.startsWith("coordinator")) {
    return `advisor-${fallbackIndex + 1}`;
  }
  return cleaned;
}

export function normalizeAdvisors(rawList: AdvisorSpec[]): AdvisorSpec[] {
  const seen = new Set<string>();
  const out: AdvisorSpec[] = [];
  for (const [idx, item] of rawList.entries()) {
    if (out.length >= MAX_ADVISORS) break;
    const role = item.role?.trim();
    const focus = item.focus?.trim();
    if (!role || !focus) continue;
    let name = sanitizeAdvisorName(item.name || `advisor-${idx + 1}`, idx);
    while (seen.has(name)) {
      name = `${name.slice(0, 20)}-${out.length + 1}`;
    }
    seen.add(name);
    const inputs = Array.isArray(item.inputs)
      ? item.inputs.map((x) => (typeof x === "string" ? x.trim() : "")).filter(Boolean)
      : undefined;
    const exclude = Array.isArray(item.exclude)
      ? item.exclude.map((x) => (typeof x === "string" ? x.trim() : "")).filter(Boolean)
      : undefined;
    const deliverable =
      item.deliverable && (ADVISOR_DELIVERABLES as readonly string[]).includes(item.deliverable)
        ? item.deliverable
        : undefined;
    const thinking =
      item.thinking && (REVIEW_THINKING_LEVELS as readonly string[]).includes(item.thinking)
        ? item.thinking
        : undefined;
    out.push({
      name,
      role,
      focus,
      ...(inputs?.length ? { inputs } : {}),
      ...(deliverable ? { deliverable } : {}),
      ...(exclude?.length ? { exclude } : {}),
      ...(item.provider?.trim() ? { provider: item.provider.trim() } : {}),
      ...(item.model?.trim() ? { model: item.model.trim() } : {}),
      ...(thinking ? { thinking } : {}),
    });
  }
  return out;
}

export function loadProjectAdvisors(cwd: string, mode: AdvisoryMode = "advisory"): LoadedAdvisors {
  const defaults = mode === "research" ? DEFAULT_RESEARCH_TEAM : DEFAULT_ADVISORS;
  const label = mode === "research" ? "内置默认调研团" : "内置默认专家团";
  const field = mode === "research" ? "researchers" : "advisors";
  const configPath = join(cwd, ".pi-plan", "advisors.json");
  if (!existsSync(configPath)) {
    return { advisors: [...defaults], source: "default", mode };
  }
  try {
    const parsed: unknown = JSON.parse(readFileSync(configPath, "utf8"));
    let rawList: unknown[] | undefined;
    if (mode === "advisory" && Array.isArray(parsed)) {
      rawList = parsed;
    } else if (parsed && typeof parsed === "object" && field in parsed && Array.isArray((parsed as Record<string, unknown>)[field])) {
      rawList = (parsed as Record<string, unknown[]>)[field];
    }
    if (!rawList) {
      // 项目只配了 advisors 但未配 researchers 时，静默回退到内置调研团，不误报警告
      const hasOtherKey =
        mode === "research" &&
        (Array.isArray(parsed) || (parsed && typeof parsed === "object" && "advisors" in parsed));
      return {
        advisors: [...defaults],
        source: "default",
        mode,
        configPath,
        ...(hasOtherKey ? {} : { warning: `${configPath} 缺少 ${field} 数组，已回退到${label}` }),
      };
    }
    const normalized = normalizeAdvisors(rawList as AdvisorSpec[]);
    if (!normalized.length) {
      return {
        advisors: [...defaults],
        source: "default",
        mode,
        configPath,
        warning: `${configPath} 未定义有效${mode === "research" ? "调研成员" : "专家"}（每项需包含 role 与 focus），已回退到${label}`,
      };
    }
    return { advisors: normalized, source: "project", mode, configPath };
  } catch (err) {
    return {
      advisors: [...defaults],
      source: "default",
      mode,
      configPath,
      warning: `解析 ${configPath} 失败（${err instanceof Error ? err.message : String(err)}），已回退到${label}`,
    };
  }
}

function deliverableOutputSection(deliverable?: AdvisorDeliverable): string[] {
  switch (deliverable) {
    case "contract-audit":
      return [
        "## 强制输出格式（契约与偏差审计）",
        "1. **协议/官方契约条款**：一手来源（URL / 规范章节）中对坐标系、状态语义或边界条件的明确定义",
        "2. **本仓调用链对照**：按 `文件:行号` 核对当前实现与契约的逐项对应关系",
        "3. **不一致、偏移与静默失败点**：明确触发路径、具体后果，区分已证实缺陷与待实测假设",
        "4. **最小验证夹具与容差门槛**：给出可复现的最小验证用例、可量化误差上限与明确非目标",
      ];
    case "verification-eval":
      return [
        "## 强制输出格式（校验、评测与成本模型）",
        "1. **现有校验与评测资产盘点**：按 `文件:行号` 核对已有断言、bench 夹具与真值缺陷",
        "2. **假阳/假阴反例矩阵**：覆盖遮挡、漂移、误判与延迟生效等反例，标明不可替代业务成功的信号",
        "3. **分项成本构成**：区分模型/图像、调用次数、浏览器延迟等独立成本维度，未实测项标 `[待核实]`",
        "4. **最小对照实验设计与止损线**：同条件基线对照分组、独立真值判定方式与明确放弃阈值",
      ];
    case "redteam":
      return [
        "## 强制输出格式（反方挑刺与止损边界）",
        "1. **高概率失败模式**：按 `文件:行号` 或一手证据指出最可能击穿方案的真实场景",
        "2. **收益反转前提**：在哪些真实输入下额外机制收益为负或仅转移复杂度",
        "3. **必须保留的既有保障**：禁止被弱化或绕过的权限、身份、失败检测等不变量",
        "4. **止损线与明确非目标**：触发即暂停/放弃的客观条件，以及本轮绝不扩展的范围",
      ];
    default:
      return [
        "## 强制输出格式",
        "对每个调研候选按以下 5 项输出：",
        "1. **技术/方案名称 & 成熟度**（实验 / 早期可用 / 生产成熟；建议路径：PoC 预研 / 增量接入 / 正式研发 / 持续观察）",
        "2. **一手来源与硬证据**（URL / 仓库 / 论文 / 版本 / 日期，以及本仓 `文件:行号` 现状对照）",
        "3. **核心机制与差异化价值**（解决什么关键瓶颈、对比现有做法的本质提升）",
        "4. **本仓适配路径与最小 PoC 轮廓**（最小可验证切片、粗估研发/运行代价、可量化成功指标）",
        "5. **主要风险、失败模式与止损线**（何时应果断放弃或降级，以及明确非目标）",
      ];
  }
}

const verificationChecklistBlock = [
  "",
  "## 核验清单（供主控收敛，不可省略）",
  "- 关键源码证据：`path/to/file.ts:10-30` — 一句话事实（无则写“无”）",
  "- 风险与陷阱：触发条件与具体后果（无则写“无”）",
  "- 一手来源：https://...（无则写“无”）",
  "- 未核实项：具体缺口（无则写“无”）",
];

export function buildAdvisorBrief(
  p: Plan,
  advisor: AdvisorSpec,
  scope: string,
  mode: AdvisoryMode = "advisory",
  allowedTools?: string[],
  peerRoster?: AdvisorSpec[],
): string {
  const docRefs = [
    p.documents.research ? `- 已有调研记录：${p.documents.research}` : undefined,
    p.documents.design ? `- 已有设计草稿：${p.documents.design}` : undefined,
    p.documents.report ? `- 已有交付/实验报告：${p.documents.report}` : undefined,
  ].filter(Boolean);

  const extraToolsLine = allowedTools?.length
    ? `本次额外批准的外部只读调研工具：${allowedTools.join("、")}（仅限只读信息采集与查证）。`
    : undefined;

  const peers = (peerRoster ?? []).filter((peer) => peer.name !== advisor.name);
  const peerBlock = peers.length
    ? [
        "",
        "## 同组其他成员分工（避免重复展开）",
        ...peers.map((peer) => `- **${peer.role}**（\`${peer.name}\`）：${peer.focus}`),
      ]
    : [];

  if (mode === "research") {
    return [
      `你是「${advisor.role}」（纯只读前沿调研员），正在参与当前项目的**前沿技术收集与可行性调研**。`,
      `请仅使用本地只读工具（read / grep / find / ls / codegraph）${allowedTools?.length ? `及已批准的外部只读调研工具（${allowedTools.join("、")}）` : ""}开展独立取证，严禁修改任何文件或运行 Shell。`,
      ...(extraToolsLine ? [extraToolsLine] : []),
      "",
      "## 调研命题与上下文",
      summary(p),
      `调研聚焦范围：${scope}`,
      ...(docRefs.length ? ["", "## 已有规划文档", ...docRefs] : []),
      "",
      "## 你的专属调研分工",
      `- 角色：${advisor.role}`,
      `- 核心关注点：${advisor.focus}`,
      ...(advisor.inputs?.length ? [`- 优先核查材料：${advisor.inputs.join("、")}`] : []),
      ...(advisor.exclude?.length ? [`- 明确不负责（避免重复）：${advisor.exclude.join("、")}`] : []),
      ...peerBlock,
      "",
      "## 溯源与证据铁律（防臆造、防炒作）",
      "1. **紧扣专属分工与原始命题全维度**，宁缺毋滥；拒绝泛泛而谈或重复展开其他成员负责的领域。",
      "2. **来源必须可复核**：每条前沿技术/方案必须附一手出处（URL / 论文标题与年份 / 开源仓库与版本 / 官方文档，以及对照本仓的 `文件:行号`）；未核实的基准或传闻须显式标注 `[待核实]`，严禁编造数据或链接。",
      "3. **区分成熟度与真实收益**：标明成熟度（实验 / 早期可用 / 生产成熟）、真实收益前提与隐藏代价（成本、延迟、维护复杂度、依赖锁定）。",
      "4. **明确不适用与反例**：若某方向不适合当前项目或投入产出比为负，直接给出证伪结论。",
      "",
      "## 效率与收敛纪律（防长尾）",
      "- 建议软预算：**工具调用 ≤ 25 次、思考回合 ≤ 12 轮**；优先用 `codegraph` / 精准 `read` 与 2–4 个最权威的一手页面完成举证，避免发散翻阅。",
      "- 关键源码行号与一手来源核验完毕后立即收敛成文并关闭临时标签，不要为了凑更多链接拖慢全团汇合。",
      "",
      ...deliverableOutputSection(advisor.deliverable),
      ...verificationChecklistBlock,
    ].join("\n");
  }

  return [
    `你是「${advisor.role}」（纯只读顾问），正在参与当前项目的**迭代方向会诊与立项评议**。`,
    `请仅使用只读工具（read / grep / find / ls / codegraph，以及可读的文档/日志${allowedTools?.length ? `和已批准的外部只读工具：${allowedTools.join("、")}` : ""}）基于真实证据独立分析，严禁修改任何文件或运行 Shell。`,
    "",
    "## 会诊命题与上下文",
    summary(p),
    `会诊聚焦范围：${scope}`,
    ...(docRefs.length ? ["", "## 已有规划文档", ...docRefs] : []),
    "",
    "## 你的专属视角",
    `- 角色：${advisor.role}`,
    `- 核心关注点：${advisor.focus}`,
    ...(advisor.inputs?.length ? [`- 优先核查材料：${advisor.inputs.join("、")}`] : []),
    ...(advisor.exclude?.length ? [`- 明确不负责（避免重复）：${advisor.exclude.join("、")}`] : []),
    ...peerBlock,
    "",
    "## 证据铁律（防空谈）",
    "1. **最多提出 2–3 个高 ROI 候选迭代方向或立项评议意见**，宁缺毋滥；不要堆砌琐碎清单。",
    "2. **无证据不提案**：每条候选必须附真实依据（`文件:行号`、前沿调研来源、配置/契约原文、日志统计或测试缺口），严禁“重构架构”“提升体验”“完善文档”等空泛口号。",
    "3. **诚实标出代价、成功指标与止损线**：说清最小可行改动轮廓（自研 vs 引入、PoC vs 正式研发）、可量化成功指标、主要风险、止损条件以及明确不做什么。",
    "4. **发现无高价值缺口或方案不值得立项时如实汇报**，不要为了凑数制造需求。",
    "",
    "## 效率与收敛纪律（防长尾）",
    "- 建议软预算：**工具调用 ≤ 25 次、思考回合 ≤ 12 轮**；优先用 `codegraph` / 精准 `read` 定位核心证据，拿到足以支撑或证伪提案的硬证据后立即收敛输出，避免拖慢全团汇合。",
    "",
    "## 强制输出格式",
    "对每个候选方向按以下 5 项输出：",
    "1. **提案标题 & 分类**（前沿预研 / 高杠杆新能力 / 体验降摩擦 / 稳定性与协议债 / 工程与评测效率）",
    "2. **硬证据**（`文件:行号`、前沿调研一手出处或具体日志/文档事实）",
    "3. **解决的核心问题 & 受益面**",
    "4. **最小可行方案轮廓、建议立项模式（PoC / 增量接入 / 正式研发 / 观察）、成功指标与粗估代价**",
    "5. **紧迫度（不做的后果）、止损线与明确非目标**",
    ...verificationChecklistBlock,
  ].join("\n");
}

export function buildAdvisoryDispatchPrompt(
  p: Plan,
  advisors: AdvisorSpec[],
  scope: string,
  defaultModelConfig?: DeepReviewModelConfig,
  mode: AdvisoryMode = "advisory",
  allowedTools?: string[],
): string {
  const isResearch = mode === "research";
  const teamNoun = isResearch ? "调研成员" : "专家";
  const sessionTitle = isResearch ? "前沿技术只读调研团" : "规划期只读专家会诊";

  const memberBlocks = advisors.map((advisor, i) => {
    const provider = advisor.provider ?? defaultModelConfig?.provider;
    const model = advisor.model ?? defaultModelConfig?.model;
    const thinking = advisor.thinking ?? defaultModelConfig?.thinking;
    const spawnArgs: string[] = [
      `name: ${JSON.stringify(advisor.name)}`,
      "split: true",
      "autoClose: true",
      "不要传 base（共享目录纯只读）",
    ];
    if (provider) spawnArgs.push(`provider: ${JSON.stringify(provider)}`);
    if (model) spawnArgs.push(`model: ${JSON.stringify(model)}`);
    if (thinking) spawnArgs.push(`thinking: ${JSON.stringify(thinking)}`);

    const details = [
      `- 分工：${advisor.focus}`,
      ...(advisor.deliverable ? [`- 交付形态：${advisor.deliverable}`] : []),
      ...(advisor.inputs?.length ? [`- 优先核查：${advisor.inputs.join("、")}`] : []),
      ...(advisor.exclude?.length ? [`- 明确排除：${advisor.exclude.join("、")}`] : []),
    ];

    return [
      `### ${teamNoun} ${i + 1}：${advisor.role}（\`${advisor.name}\`）`,
      `- 调用参数：\`agent_spawn(${spawnArgs.join("，")})\`（若 split 不可用，改传 \`headless: true\` 降级；若预期需 \`agent_send\` 交叉质询，可改传 \`autoClose: false\`，\`set_goal\` 时系统会兜底关闭遗留共享成员）`,
      ...details,
    ].join("\n");
  });

  const extraToolsNote = allowedTools?.length
    ? `\n- **已透传外部只读工具**：${allowedTools.join("、")}（仅限只读采集与查证；成员并行运行期间系统将暂停主控重复调用，待全员回报后解锁供抽查复核）。`
    : "";
  const autoInjectNote =
    "\n- **权威上下文自动注入**：原始目标、已定决策、专属分工、队友边界、证据铁律与输出契约已由 `pi-plan` 缓存，调用 `agent_spawn` 时将按 `name` 自动注入成员上下文；`task` 仅需填写 1–2 句补充切入点或具体排查指示，**无需抄写长任务包**。";
  const barrierNote =
    advisors.length > 1
      ? "\n- **软屏障汇合**：多成员并行时，正常完成将静默入队并更新进度条，全员回报后一次性唤醒主控归并（任一成员异常/阻塞会立即唤醒）；成员未全员回报前，请勿抢跑调研、提前写 `research` 文档或发起 `ask`/`set_goal`。"
      : "";

  if (isResearch) {
    return [
      `用户已授权发起**${sessionTitle}**（共 ${advisors.length} 位调研成员：${advisors.map((a) => `${a.role}(${a.name})`).join("、")}）。请按以下前沿收集闭环执行，本轮禁止修改仓库代码或直接写技术方案：${extraToolsNote}${autoInjectNote}${barrierNote}`,
      "",
      "1. **并发派发全部调研成员**：在同一轮中并发调用 `agent_spawn` 派发下方全部成员（严格使用已批准的 `name` 且不传 `base`）；发出后立即结束本轮等待自动汇合回报，勿轮询或抢跑重做相同调研。",
      "2. **按需追问核实（可选）**：若成员回报出现来源不明或关键冲突，可对未关闭的已批准成员调用 `agent_send` 追问核实（传 `autoClose: false` 时有效）。",
      "3. **主控复核与情报归并（严禁做传声筒）**：",
      "   - **核实来源与现状**：全员回报后抽查关键外部出处与本仓 `文件:行号`，剔除过时/炒作/无法复核的结论，并逐项核对成员上报的风险与陷阱；",
      "   - **横向对比建雷达**：把候选前沿技术按成熟度、本仓收益、接入代价、风险与建议路径（PoC / 增量接入 / 正式研发 / 持续观察）整理成对比矩阵；",
      "   - **一次性沉淀调研情报**：调用 `plan_document(kind: \"research\", ...)` 保存结构化的《前沿技术情报与候选雷达》（含来源清单、对比表、适配分析、淘汰项与 Backlog）。",
      "4. **衔接动态专家团立项评审或用户拍板**：",
      "   - 若候选路线存在显著技术/架构争议，可接着调用 `plan_record(action: \"request_advisory\", mode: \"advisory\", scope: ..., advisors: [...])` 动态组建针对性专家团做立项评议与红蓝对抗；",
      "   - 若结论已足够清晰，调用 `plan_record(action: \"ask\", ...)` 请用户拍板唯一立项方向，再用 `plan_record(action: \"set_goal\", goal: ..., adoptionMode: ..., sources: [...], successCriteria: [...], killCriteria: [...])` 锁定目标与立项指标/止损线，转入标准 `design`（前沿预研可选 `frontier-rd` 模板）流程。",
      "",
      "--- 已批准调研成员派发清单 ---",
      ...memberBlocks,
    ].join("\n");
  }

  return [
    `用户已授权发起**${sessionTitle}**（共 ${advisors.length} 位顾问：${advisors.map((a) => `${a.role}(${a.name})`).join("、")}）。请按以下收敛闭环执行，本轮禁止修改仓库代码或直接写技术方案：${extraToolsNote}${autoInjectNote}${barrierNote}`,
    "",
    "1. **并发派发全部专家**：在同一轮中并发调用 `agent_spawn` 派发下方全部专家（严格使用已批准的 `name` 且不传 `base`）；发出后立即结束本轮等待自动汇合回报，勿轮询。",
    "2. **多轮交叉质询与自动关闭**：已默认 `autoClose: true` 回报后自动关闭分屏；若预期存在激烈架构分歧需要 1 轮交叉质询，可改传 `autoClose: false`，收到首轮回报后用 `agent_send` 请反方/关键专家互评，`set_goal` 时系统会自动兜底关闭遗留共享成员。",
    "3. **三步独立综合与核实（严禁做传声筒）**：",
    "   - **核实证据**：对每位专家引用的关键 `文件:行号` 或前沿调研来源亲自用只读工具抽查复核，剔除误判或过时结论；",
    "   - **去重归并**：把重叠建议合并为独立议题，按「前沿预研 / 高杠杆新能力 / 体验降摩擦 / 稳定性与协议债 / 工程与评测效率」归类并评估 ROI；",
    "   - **明确取舍**：挑出最值得本轮投入的 **Top 3–4 候选方向**（附建议立项模式、成功指标与止损线），其余保留为 Backlog，明确淘汰/证伪项及理由。",
    "4. **沉淀会诊报告**：调用 `plan_document(kind: \"research\", ...)` 保存结构化的《候选迭代议题与专家会诊结论》（含对比表、证据链、淘汰项与 Backlog）。",
    "5. **引导用户选题拍板并锁定目标**：",
    "   - 调用 `plan_record(action: \"ask\", ...)` 列出 Top 3–4 候选方向（推荐项放首位，简述收益、代价与建议立项模式），请用户拍板本轮唯一主目标；",
    "   - 用户拍板后，立即调用 `plan_record(action: \"set_goal\", goal: \"<收敛后的明确目标>\", ...)` 锁定本轮 `goal`（若为前沿技术立项，一并传入 `adoptionMode`、`sources`、`successCriteria`、`killCriteria`），随后转入标准 `design` 流程。",
    "",
    "--- 已批准专家派发清单 ---",
    ...memberBlocks,
  ].join("\n");
}

export function buildSingleSessionAdvisoryPrompt(
  p: Plan,
  advisors: AdvisorSpec[],
  scope: string,
  mode: AdvisoryMode = "advisory",
): string {
  const isResearch = mode === "research";
  const perspectives = advisors
    .map((a, i) => `${i + 1}. **${a.role}**：${a.focus}${a.inputs?.length ? `（优先核查：${a.inputs.join("、")}）` : ""}`)
    .join("\n");

  if (isResearch) {
    return [
      `请在当前只读会话中，依次从以下 ${advisors.length} 个调研视角对主题执行**前沿技术收集与可行性调研**（调研范围：${scope}）：`,
      "",
      perspectives,
      "",
      "## 执行与收敛要求",
      "1. **溯源与证据铁律**：结合本地源码/文档与可用只读调研工具（若需外部搜索/浏览器等未放行工具，先调用 `plan_record(action: \"request_research\", scope, tools)` 申请放行），每条前沿候选必须附一手来源（URL/仓库/论文/版本）及本仓 `文件:行号` 适配依据，未核实数据标明 `[待核实]`。",
      "2. **横向对比与去重**：提炼 Top 3–4 前沿候选（标注成熟度、核心机制、本仓适配路径、最小 PoC 轮廓、成功指标与止损线）。",
      "3. **沉淀并衔接立项**：用 `plan_document(kind: \"research\", ...)` 保存《前沿技术情报与候选雷达》，再调用 `plan_record(action: \"ask\", ...)` 请用户拍板立项方向；选定后调用 `plan_record(action: \"set_goal\", goal: ..., adoptionMode: ..., successCriteria: [...], killCriteria: [...])` 锁定目标，再进入技术方案阶段。",
      "",
      "## 当前规划摘要",
      summary(p),
    ].join("\n");
  }

  return [
    `请在当前只读会话中，依次从以下 ${advisors.length} 个专家视角对项目执行**基于源码与文档证据的迭代方向会诊**（会诊范围：${scope}）：`,
    "",
    perspectives,
    "",
    "## 执行与收敛要求",
    "1. **证据铁律**：用 read / grep / find / ls / codegraph 核实仓库真实代码、配置、日志与文档，每条候选方向必须附 `文件:行号` 或具体数据依据，禁止空泛口号。",
    "2. **去重归并与排序**：每个视角提炼 1–2 个高价值候选，归并去重后形成 Top 3–4 候选方向（标注分类、收益、代价、风险、不做的后果与明确非目标）。",
    "3. **沉淀并拍板**：用 `plan_document(kind: \"research\", ...)` 保存《候选迭代议题与会诊结论》，再调用 `plan_record(action: \"ask\", ...)` 请用户拍板本轮主目标；用户选定后调用 `plan_record(action: \"set_goal\", goal: ...)` 锁定目标，再进入技术方案阶段。",
    "",
    "## 当前规划摘要",
    summary(p),
  ].join("\n");
}

export function buildDynamicCompositionPrompt(
  p: Plan,
  scope: string,
  mode: AdvisoryMode,
  availableExternalTools?: string[],
): string {
  const isResearch = mode === "research";
  const teamLabel = isResearch ? "前沿技术调研团" : "动态专家团";
  const toolsHint = availableExternalTools?.length
    ? `当前会话可申请透传的外部工具候选：${availableExternalTools.join("、")}（仅挑选真正需要的只读信息采集工具，严禁包含写入或命令工具）。`
    : "若当前会话注册了联网搜索、浏览器（如 mcp__vortex）或外部文档只读 MCP，可在 `tools` 中按需声明透传；无需外部工具时省略 `tools`。";

  const existingDocs = [
    p.documents.research ? `research（${p.documents.research}）` : undefined,
    p.documents.design ? `design（${p.documents.design}）` : undefined,
  ].filter(Boolean);
  const docsInstruction = existingDocs.length
    ? `请先用只读工具快速浏览仓库关键结构，并用 \`plan_document\` 读取已有文档（${existingDocs.join("、")}），然后按议题特点现场设计 **3–5 位正交且高度契合本题**的成员阵容，并调用 \`plan_record\` 发起授权确认：`
    : "请先用只读工具快速浏览仓库关键结构（当前尚未保存 `research`/`design` 文档，无需调用 `plan_document` 读取），然后按议题特点现场设计 **3–5 位正交且高度契合本题**的成员阵容，并调用 `plan_record` 发起授权确认：";

  return [
    `用户希望针对当前命题**动态组建${teamLabel}**（聚焦范围：${scope}）。`,
    docsInstruction,
    "",
    "## 动态组团原则",
    isResearch
      ? "1. **覆盖「外部前沿 + 本仓适配 + 反方纠偏」**：例如学术/协议前沿追踪、开源标杆与基准评测、本仓架构适配分析、成本/风险红队质询，按具体技术领域命名具体岗位（避免空泛头衔）。"
      : "1. **覆盖「领域核心 + 落地工程 + 反方红队」**：针对具体技术/业务议题定制正交角色（如领域架构师、性能/成本评测专家、DX/调用方代表、安全/红队质询官），确保至少有一位专门负责挑刺与止损判断。",
    "2. **每位成员必须指定精确 `inputs`、`deliverable` 与 `exclude`**：列出该角色优先核查的仓库目录/文件、交付形态（`candidates` / `contract-audit` / `verification-eval` / `redteam`）及明确不负责的排除项，避免多人重复扫描同一批文件或同题作答。",
    "3. **严守成员上限与命名规范**：2–5 位成员，`name` 使用简短英文/数字/连字符标识（如 `memory-scout`、`eval-redteam`）。",
    `4. **工具白名单声明**：${toolsHint}`,
    "",
    "## 下一步动作",
    `完成快速摸底后，立即调用 \`plan_record(action: "request_advisory", mode: "${mode}", scope: ${JSON.stringify(scope)}, advisors: [...]${isResearch ? ", tools?: [...]" : ""})\` 提交你设计的动态阵容，等待用户确认后并发派发。`,
    "",
    "## 当前规划摘要",
    summary(p),
  ].join("\n");
}
