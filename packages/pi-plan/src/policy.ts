import type { InputEvent, ToolCallEvent } from "@earendil-works/pi-coding-agent";
import { loadExtraReadOnlyMcp } from "./config.ts";
import { canSimplify, isBugfix, needsDesign, projectTaskReadModel, summary, writable, type Plan } from "./state.ts";

const reads = new Set([
  "agent_list",
  "agent_changes",
  "read",
  "find",
  "grep",
  "ls",
  "wiki_get",
  "wiki_search",
  "wiki_list",
  "wiki_status",
  "wiki_task_list",
  "mcp__clouddm",
  "mcp__bytenew_log",
  "mcp__vortex",
]);
const readOnlyMcpServers = new Set(["clouddm", "bytenew-log", "vortex"]);
const readOnlyMcpTools = new Set([
  "clouddm_describe_table",
  "clouddm_knowledge",
  "clouddm_list_datasources",
  "clouddm_list_schema",
  "clouddm_query",
  "count_logs",
  "get_log_context",
  "list_applications",
  "list_environments",
  "list_hosts",
  "log_stats",
  "query_logs",
  "vortex_act",
  "vortex_browser",
  "vortex_debug_read",
  "vortex_drag",
  "vortex_evaluate",
  "vortex_extract",
  "vortex_file_upload",
  "vortex_fill",
  "vortex_fill_form",
  "vortex_history",
  "vortex_mouse_click",
  "vortex_mouse_drag",
  "vortex_navigate",
  "vortex_observe",
  "vortex_press",
  "vortex_query",
  "vortex_resize",
  "vortex_screenshot",
  "vortex_sequence",
  "vortex_storage",
  "vortex_tab_close",
  "vortex_tab_create",
  "vortex_tab_list",
  "vortex_wait_for",
]);
const queries = new Set([
  "status",
  "explore",
  "node",
  "search",
  "files",
  "callers",
  "callees",
  "impact",
  "affected",
]);
const readOnlyMcpNamespaces = ["mcp__clouddm", "mcp__bytenew_log", "mcp__vortex"];
function isBuiltInReadOnlyMcpTool(name: string): boolean {
  return readOnlyMcpTools.has(name) || name.startsWith("vortex_");
}
export function readOnly(e: ToolCallEvent, cwd?: string) {
  if (reads.has(e.toolName)) return true;
  if (isBuiltInReadOnlyMcpTool(e.toolName)) return true;
  if (readOnlyMcpNamespaces.some((ns) => e.toolName.startsWith(`${ns}__`))) return true;
  if (e.toolName === "codegraph" && typeof e.input.action === "string" && queries.has(e.input.action)) return true;
  const extra = loadExtraReadOnlyMcp(cwd);
  if (extra.tools.has(e.toolName)) return true;
  if (extra.namespaces.some((ns) => e.toolName === ns || e.toolName.startsWith(`${ns}__`))) return true;
  if (e.toolName === "mcp") {
    if (e.input.action === "status") return true;
    if (!e.input.action) {
      if (typeof e.input.tool === "string" && (isBuiltInReadOnlyMcpTool(e.input.tool) || extra.tools.has(e.input.tool))) return true;
      if (!e.input.tool && typeof e.input.server === "string" && (readOnlyMcpServers.has(e.input.server) || extra.servers.has(e.input.server))) return true;
      if (!e.input.tool && typeof e.input.describe === "string" && (isBuiltInReadOnlyMcpTool(e.input.describe) || extra.tools.has(e.input.describe))) return true;
      if (!e.input.tool && typeof e.input.search === "string") return true;
    }
  }
  return false;
}
function interactiveText(e: InputEvent) {
  return e.source === "interactive" && !e.streamingBehavior && !e.images?.length;
}
export function confirmsDesign(e: InputEvent) {
  return interactiveText(e) &&
    /^(?:(?:确认|同意|通过)(?:当前|这个|这份)?(?:技术)?(?:方案|设计)|(?:技术)?(?:方案|设计)(?:通过|没问题|已确认))(?:[，,、\s]*(?:并|请|继续)?(?:编写|写|生成|制定|制订)实施计划)?[。！!]?$/.test(e.text.trim());
}
export function designConfirmationWithNote(e: InputEvent) {
  if (!interactiveText(e) || confirmsDesign(e)) return false;
  return /^(?:(?:确认|同意|通过)(?:当前|这个|这份)?(?:技术)?(?:方案|设计)|(?:技术)?(?:方案|设计)(?:通过|没问题|已确认))[，,、；;：\s]+\S/.test(e.text.trim());
}
export function explicit(e: InputEvent) {
  return (
    interactiveText(e) &&
    /^(?:确认实施计划并授权开始开发|开始吧|执行吧?|(?:请)?按(?:照)?(?:当前|这个|这份|已确认的)?(?:实施)?计划执行吧?|(?:请)?(?:按(?:照)?(?:当前|这个|这份|已确认的)?(?:实施)?(?:计划|方案))?(?:开始开发|开始实施|开始执行|执行当前计划))[。！!]?$/.test(
      e.text.trim(),
    )
  );
}
export function executionRequestWithNote(e: InputEvent) {
  if (!interactiveText(e) || explicit(e)) return false;
  return /^(?:确认实施计划并授权开始开发|开始吧|执行吧?|(?:请)?按(?:照)?(?:当前|这个|这份|已确认的)?(?:实施)?计划执行吧?|(?:请)?(?:按(?:照)?(?:当前|这个|这份|已确认的)?(?:实施)?(?:计划|方案))?(?:开始开发|开始实施|开始执行|执行当前计划))[，,、；;：\s]+\S/.test(
    e.text.trim(),
  );
}
export const designReview = [
  "按原始目标、已确认决定和以下五项逐条对抗核对，发现缺口直接修正后再保存：",
  "1. 目标与不变量：先逐项核对原始需求是否覆盖、是否无依据扩大范围。开放已有能力时，对照原调用方和真实请求、回包，核查字段名、嵌套、默认行为、返回语义和权限边界的差异是否必要；按业务操作逐接口试读，开发者能否据此实现并联调。指出具体影响，不以目录偏好阻断。若现有可达场景从能检测失败变成可能报成功，不能只写运行前提就视为等价，未获确认时保留原保障并另列取舍。",
  "2. 事实与契约：引用的模块、类、方法、字段、配置和返回值已核实；拟新增项和未核实外部依赖显式标明，不把推断写成事实。涉及新增表或复用既有表时，已核实真实表结构、约束、触发器与索引（有 DB/MCP 只读工具时不得跳过核查）。新增或变更 HTTP 接口遵循 RESTful 规范并写全 Method、完整路径、Header、请求参数表、响应字段表（核心字段 ≥3 时）、请求/响应样例及状态码/错误码对照表。",
  "3. 决策与取舍：说明关键选择、放弃代价和非目标。已确认行为在流程图、改造与验收中一致，不把已定项重新列为待决。",
  "4. 端到端与反例：从真实入口追到权威读写和可见结果。有同步或重算时，继续核对后续正常操作会否推翻结果，测试能否识别这种错误；跨组件交互、多分支链路、迁移/回滚或状态流转已配齐对应 Mermaid 图（时序图/流程图/状态图）；已用异常、重试、并发、存量兼容及发布顺序反转检验交接、保障与成本。",
  "5. 落地粒度与可扫读性：无“精准回写”“做好兼容”“保证幂等”“合理处理”等未展开空话，也不把多条独立规则、状态码或上线前置项压进大段电报体纯文本；没参加讨论的开发者能在 30 秒内扫出改动点、状态对照表、异常分支与上线清单并直接排实施计划。",
].join("\n");

export const planReview = [
  "从接手开发者视角对照原目标、已确认决定和已确认设计逐条核对，发现缺口直接修正后再保存：",
  "1. 设计与约束对齐：逐项承接设计中的目标、已拍板决策、非目标红线、`[待核实]` 前置条件及发布/回滚要求，不得把设计已拍板的结论回退为模糊选项，也不得擅自改变约定。",
  "2. 代码落点与可编译顺序：禁止用设计摘要复述替代改造清单，也不把复杂实现逻辑塞进超长表格单格或大段散文；按顺序能直接定位具体文件/类/配置改动、编译并验证，无提前依赖后续代码、无遗漏调用方或测试替身。",
  "3. 里程碑与客观证据：`plan_record propose` 的 `milestones` 与正文可验收成果同名同序；每项里程碑写清可复核的通过证据，不以编译通过或弱替身冒充真实联调。",
  "4. 验证命令真实性：必须给出具体运行目录、构建开关、测试过滤器与验证命令，禁止“补齐单测/集成测试”等无命令口号；环境缺失时显式标明缺口与验收条件，不虚构命令。",
  "5. 范围与风险一致：`propose.scope` 可只申请部分里程碑，写入、外发、费用、不可逆影响及协作分工不能超出正文边界。",
].join("\n");

function depthGuidance(depth: Plan["depth"], stage: "design" | "plan") {
  if (stage === "plan") {
    switch (depth) {
      case "light":
        return "当前深度为轻量：聚焦最小必要改动与直接验证，避免过度拆分子任务。";
      case "standard":
        return "当前深度为标准：按依赖组织改动步骤与里程碑，覆盖核心验证命令、前置基线与关键回归。";
      case "deep":
        return "当前深度为深度：补齐前置基线与 `[待核实]` 核对项、跨组交接、发布顺序与回滚预案，提交评审时建议引导用户在面板选择“独立评审计划”。";
      default:
        return "当前深度为自动：依据改动影响和依赖复杂度决定拆解与验证粒度，不机械按文件拆分里程碑。";
    }
  }
  switch (depth) {
    case "light":
      return "当前深度为轻量：聚焦最小必要改动，直接说明改动与验证，不加载设计指南；确需轻量里程碑且无正文才用 lightweight:true 提交。";
    case "standard":
      return "当前深度为标准：核实关键入口、调用方和既有约束，技术方案覆盖现状核验、核心改动、关键异常与验收边界。";
    case "deep":
      return "当前深度为深度：全面核验上下游契约、并发/重试/存量与发布回滚影响；技术方案必须包含关键分歧的多方案对比取舍、失败模式与回滚边界，提交确认前建议引导用户在确认面板选择“独立评审方案”。";
    default:
      return "当前深度为自动：依据影响范围和不确定性决定投入；简单任务直接说明改动和验证，复杂研发（含权限、升级、重构、业务规则变更）按标准或深度推进。";
  }
}

export function instructions(p: Plan, executing: boolean, task = projectTaskReadModel(p)) {
  const context = `当前仅聚焦以下规划，历史消息、文档和 Wiki 会话绑定不是执行授权。\n${summary(p, task)}`;
  if (task.delivery.confirmedDesign && task.delivery.awaitingAcceptance)
    return `${context}\n本次只交付设计，保持只读。不申请实施或自动归档。仅用户主动结项时调用 plan_record accept；若明确要求继续写计划，提示使用 /plan approve。`;
  if (!writable(p)) {
    return [
      context,
      p.status === "completed"
        ? "当前规划已进入完成/结项态（只读）。不要编写或修订实施计划，也不要调用 plan_record request_execution 或 replan；仅处理尚未完成的结项预览/归档，或向用户汇报最终结果（如需退回补修，请提示用户使用 /plan reopen）。达到目标即停。"
        : "当前规划已取消（只读），不再继续规划、实施或归档。",
    ].join("\n");
  }

  const header = [
    context,
    "始终以原目标和最新明确决定为准，把实施建议与必须达到的结果分开。阶段职责用于判断，不在正文扮演角色或输出检查过程。",
    executing
      ? "作为研发工程师，按已批准的实施计划和授权范围持续推进全部获准里程碑，不按单个 Task 机械停下重复索要授权（仅当计划或用户明确约定停止点时才停）。仅在已有正文时读取对应文档；简案按目标和验证要求执行，用 verify(index:1,evidence:实际结果) 记录。若已配置结构化权限边界（grantSpec），在 writeGlobs 白名单与外发红线内的排障、诊断日志、单测修复均由框架自动放行，严禁为此重复调用 request_execution(replaceScope:true) 或 replan。正式重议时用 docImpact 逐份登记设计、开发计划和独立测试计划的受影响章节或 unchangedReason；影响未定可先撤权，改稿前用 checkpoint(docImpact) 补齐缺项。失败和未验证观察也须核对交付差异，沿用不改变原结果。执行期遇变动严格按影响分级处理：1）**原地排障**：在已授权目录与风险红线内新增脱敏诊断日志、修复测试/环境初始化 bug、定位失败根因并复验属于正常实施，直接连续推进直到里程碑通过或命中明确止损/越界条件，无需调用 request_execution(replaceScope:true) 或 replan，也不逐文件/逐命令询问；2）**局部微调变更**：用户明确的展示、文案或局部规则微调（不改变业务准入、数据可见范围、核心验收保障、架构、数据契约、表结构或外发边界，且在既有授权目录内）严禁走重型 replan(target:\"design\")，直接调用 replan(target:\"patch\", patchMilestone:\"...\", decisionsAppend:[...], supersedeDecisions:[...])，通过 next 说明新旧差异，affected 列出受影响原项，docImpact 逐文件列出 docPath 和 sections 或 unchangedReason。用 plan_document(intent:'sync',docPath,section,content) 先设计后计划逐项同步再 verify，免双审批；3）**轻量换范围**：原计划和验收条件不变、仅需切换本次执行子集或增补同包只读探针时，用 request_execution(replaceScope:true, scope:新范围)，不重写计划；4）**仅改计划**：执行遇阻需调整步骤/依赖但不改技术方案时，用 replan(target:\"plan\") 直接修订实施计划并重新提交审核（废弃或改名旧里程碑时用 propose 的 dropMilestones 清理，避免残留僵尸项）；5）**架构/契约重设计**：偏离关键架构、数据模型、表/接口契约或安全/外发取舍时，先用 ask 对齐取舍并用 supersedeDecisions 清理被推翻的旧决策，再用 replan(target:\"design\") 退回技术方案修订再审。未授权的外发、额外费用、不可逆操作须事先确认。按原验收条件逐项核对，满足后才记录通过；部分验证用 checkpoint.next 说明缺口，需明确记录未通过项时用 verify 指定 outcome=failed 或 unverified，待复验不可当遗留；逐项有结果后用 accept 的 gapNotes 按名称列明影响与后续处理，请用户明确接受遗留。反馈补修用 verify 的 affected 标出全部补修项；工作区差异无关时用 verify(reuse:[{index,reason}]) 核对，不替代受影响项复验，不能以替身冒充真实验证。"
      : needsDesign(p)
        ? "只读规划，禁止实施。用 read、grep、find、ls 及可用的 Wiki、CodeGraph、CloudDM（mcp__clouddm）、日志查询（mcp__bytenew_log）、Vortex（mcp__vortex）等内置白名单工具直接核实源码、真实库表结构/约束、日志与外部资料，不要仅凭实体类或测试脚本猜测。当前处于调研/方案规划阶段，允许使用 Bash 执行只读调研或调用相关 Skill（如禅道等查询脚本），但禁止修改业务代码或执行业务写入。若调研阶段确需访问其他未内置放行的外部/交互式 MCP 工具，可用 plan_record request_research(scope, tools) 申请临时只读放行。仅用户明确指令或扩展确认可授权。plan_record propose 或 request_execution 返回已切换到执行模式后，本轮即解除规划只读限制，按用户确认范围执行。"
        : "只读规划，禁止实施。用 read、grep、find、ls 及可用的 Wiki、CodeGraph、CloudDM（mcp__clouddm）、日志查询（mcp__bytenew_log）、Vortex（mcp__vortex）等内置白名单工具直接核实源码、真实库表结构/约束与日志，不要仅凭实体类或测试脚本猜测。不要调用 Bash、业务写入或未知外部操作。仅用户明确指令或扩展确认可授权。plan_record propose 或 request_execution 返回已切换到执行模式后，本轮即解除规划只读限制，按用户确认范围执行。",
  ];

  const delivery = "计划保留原验收条件，不用实测结果倒改承诺。实际交付、使用方法、验证结果及未验证项写入完成说明（report）。若发布后还需补订、迁移或配置才能生效，单列可交接的上线运维说明：适用对象、操作顺序、成功信号与回退边界。区分待执行和已执行。达到目标即停。";
  const commonPersistence =
    "仅当本轮产生尚未落盘的新决定、新待决问题或阶段阻塞需要跨轮保存时，才用 plan_record checkpoint 持久化完整有效集合（将“同意1B”还原为含义，保留未答项）；正常连续推进中不要为更新 next 单独调用 checkpoint，若本轮已通过 ask、propose、verify、replan 或 plan_document 推进状态，无需再额外调用 checkpoint。多个互相独立的只读查询（read、grep、codegraph）应在同一回合并行批量发起，避免逐文件串行单发和重复读取已有上下文。规划正文只用 plan_document，首次保存传 taskName（提炼 20 字以内业务短名，如“工单批量更新与状态回写”，不复制目标前缀、路径或 Markdown），不直接写 Wiki 或仓库。恢复后按需读取缺失文档章节，不重复调研。" +
    (p.parentId
      ? "当前为子规划：优先复用父规划参考文档与已继承的共享决策，只围绕本块目标展开设计与实施，不修改父规划正文。"
      : "若当前任务体量过大、包含多个可独立设计与验收的大块，可用 plan_record(action:\"split\", chunks:[{title, goal}, ...]) 将其拆分为子规划，并在新会话中逐块独立推进。");

  if (p.status === "acceptance_pending") {
    return [
      ...header,
      p.codeAccepted ? "代码已通过验收，暂未归档。仅按已有授权完成约定收尾，不主动重复验收；用户要求结项时再调用 plan_record accept。" :
      "作为交付负责人，对照原验收条件、立项成功指标/止损线（如有）和每项证据，区分实际通过、部分验证与未验证。缺证据不宣称完成，不代用户验收。先处理已触发的评审及其意见，再核对证据差异：相关项补验，无关项用 verify(reuse) 逐项说明依据。证据齐全且无待处理项时用 plan_record accept 发起验收（仅在选择归档后处理目标冲突，并由用户确认最终动作；前沿/预研任务一并传入 verdict=adopt|iterate|defer|drop 与 verdictNote 沉淀最终采纳结论），不要要求用户输入 /plan done；验收前 Code Review（自动或手动 /plan review）发现问题时，若当前仍保留执行授权，直接按原执行范围补修并复验，无需重写实施计划；若当前已无执行授权，直接调用 plan_record(action: \"request_execution\", scope: ...) 请用户核对范围并恢复执行模式（或在 accept 弹窗中选择回到执行模式补充验证）。",
      commonPersistence,
      delivery,
    ].join("\n");
  }

  if (executing) {
    return [
      ...header,
      "交付前从调用方核对可见行为和原承诺，未验证部分明确保留。",
      "执行中等待凭据、环境就绪等不改变范围的条件时，只用 checkpoint.next 记录阻塞原因，告知用户并等待；不要写入 questions 或重新 propose。条件满足后先核验再继续。超出原计划的新增写入、收费、外发等先 replan，重新明确边界并请求确认。",
      "排障过程中的瞬时失败直接原地修复并复测，不要每跑失败一次就调用 verify(outcome=\"failed\") 并停下询问“是否继续下一轮”；仅在里程碑通过、明确受外部阻塞或需留存阶段性失败证据时调用 verify。verify 只记录原答或直接观察，证据不足用 outcome=unverified，失败用 failed，不推断其他项；报告及归档保留缺口。",
      commonPersistence,
      delivery,
    ].join("\n");
  }

  if (p.status === "executing") {
    return [
      ...header,
      "当前实施计划已批准但本会话尚未恢复执行授权（只读暂停态）。不要重写实施计划或重新 propose；如需继续实施或按 Code Review 结论补修并复验，直接调用 plan_record(action: \"request_execution\", scope: ...) 请用户核对范围并恢复执行模式（也可提示用户按 F6 或 /plan execute）。若遇不改架构与契约的局部需求微调，用 replan(target: \"patch\", patchMilestone: ...) 记录变更并按需局部同步 design 后，直接调用 request_execution 确认执行；仅当确实需要变更架构/契约或大改步骤时才用 replan(target: \"design\" | \"plan\")。",
      commonPersistence,
      delivery,
    ].join("\n");
  }

  const askRules =
    "需要用户确认时，先完成主链路（入口、权威读写、RPC/库表边界）调研收口，再优先聚焦关键取舍：单一决策点每轮只问一个问题，若有 2-4 个互相独立的澄清点或架构选型可用 plan_record ask 的 prompts 一次收集。涉及会改写整篇方案骨架的架构级路线分歧（如走既有 RPC/Dubbo 接口 vs 直连读写底层表、复用重约束旧表 vs 新建轻量表、同步直返 vs 异步任务）时，必须在动笔写 design 正文前先用 plan_record ask 给出 2-3 个可行方案的优缺点、代价与推荐项请用户拍板（推荐项放首位），不要先按单一路线写完长文再等方案审核时确认。有明确选项用 plan_record ask，简述影响和建议理由，保留自由输入，不要求手输确认或编号；仅开放澄清或无界面时用对话提问。专用审批只走对应入口，不叠加问卷。不要罗列待决清单、把多个取舍塞进一题，或在澄清时顺带要求批准方案。plan_record ask 收到回答后会自动写入已定决策，无需再用 checkpoint(decisionsAppend) 重复记录同一决定；简短说明会怎么处理即可。若后续调研或方案驳回后暴露出新的架构分歧，可再次用 plan_record ask 对齐后再改稿。用户一次说清多件事就全部采纳，不重复确认。用户取消或暂缓后本轮不再追加弹窗或文字追问。";

  const pocVerticalSliceRule =
    p.charter?.mode === "poc"
      ? "当前为 PoC 预研验证：必须采用**最小垂直切片优先（MVP-First）**拆解——首里程碑先用最小样本（1–3 个代表用例）端到端跑通最核心假设（含真实目标模型或核心能力），验证方向成立后再补批量评测、统计报表或周边护栏，严禁按水平层次先堆砌重型基础设施而迟迟不测核心假设。"
      : undefined;

  if (isBugfix(p) && (p.status === "planning" || p.status === "plan_drafting" || p.status === "plan_ready")) {
    return [
      ...header,
      "当前为 **Bugfix 轻量修复模式（单文档闭环）**：以轻量实用为主，**不需要单独编写技术方案（`design`）**，也不要把简单 Bug 扩写成重型双文档。调研先从报错日志、工单或生产调用链核实**真实触发入口**和首次出错位置，默认采用**最小根因修法**，不主动引入跨服务/跨语言重构。",
      "若调研后发现必须跨服务改契约、改表结构（DDL）或大范围重构，用 `plan_record ask` 提示用户是否升级为标准研发流程（通过 `/plan depth` 切为标准或深度，先出独立技术方案）。",
      askRules,
      commonPersistence,
      "单一局部修复可直接 plan_record(action:'propose',lightweight:true,scope:范围与影响,validation:验证方法)，无需正文，批准后执行。需要修复单时，先调用 `plan_guide(topics:[\"bugfix\"])` 获取轻量《Bug 修复单》模板，再直接调用 `plan_document(kind:\"plan\", taskName:...)` 保存**单份《Bug 修复单》**（建议 30–60 行，一屏扫完，包含：① 故障现象、已核实真实链路与根因；② 涉及项目/文件改动清单（显式区分改/不改）；③ 开发分支约定如 `hotfix_YYYYMMDD_<bugId>`；④ 本地验证命令与必要测试环境验收；⑤ 前置核对与回滚方式）。保存后立即调用 `plan_record propose(milestones:[...], scope:...)` 提交单次确认，审核通过即直接进入执行模式。",
      "保存修复单前快速自检三项：1）已核实真实生产入口与最小修法（非猜测或绕远路）；2）已写清涉及仓库/文件（改/不改）与开发分支名；3）已给出可执行本地验证命令与明确回滚边界。达到目标即停。",
    ].join("\n");
  }

  if (canSimplify(p) && !p.charter) {
    return [
      ...header,
      '先明确目标、必要现状和验证方法，再按影响和不确定性选择最少的动作，不按行数分级，不要求用户选档。显式要求的文档优先。仅调研时给结论即可；探索或专家评议先读 plan_guide(discovery)，先查事实，仅独立取证有增量时用 request_advisory 显式申请成员。会诊后用 finish_advisory 保留目标，用户拍板新目标才用 set_goal。',
      '单一局部结果直接 plan_record(action:"propose",lightweight:true,scope:改动范围与影响,validation:验证方法)；多个明确检查点用 milestones 清单替代 validation。无需正文，确认后才能实施。',
      p.depth === 'auto' ? '路径明确但需交接步骤：读 plan_guide(plan)，用 plan_document(kind:"plan",standalone:true,taskName,content) 写独立计划，再 propose。' : '轻量模式若需正式计划请调整深度。',
      '关键设计分歧、权限语义或契约变化先用 plan_guide 调研 research、选 design 模板，先问清取舍再写 design 并 request_design；确认后才写 plan。L3 不走无正文简案。新事实改变判断时重新选择。',
      p.parentId ? '按本块独立判断，遵循父规划已确认的共享契约。' : '多个可独立交付的大目标先 split，写清依赖与验收边界。父项核对子项结果后用 accept，集成验证另计。',
      '有明确选项用 plan_record ask，单一决策点每轮只问一个问题；架构级路线分歧在写方案前说明代价和推荐项，请用户拍板。暂缓后本轮不再追问。规划正文只用 plan_document。',
    ].join('\n');
  }
  if (p.status === 'approval_pending' && !p.documents.plan) {
    return [...header, '已提交简案，保持只读。恢复需核对范围并用 request_execution，不补写文档。'].join('\n');
  }
  if (p.status === "planning" || p.status === "design_pending") {
    return [
      ...header,
      `作为需求与技术方案负责人，先判断用户要的结果和本轮终点。能查的先查，只问影响结果的取舍。已定事项无新冲突不重开。${depthGuidance(p.depth, "design")}`,
      ...(pocVerticalSliceRule ? [pocVerticalSliceRule] : []),
      "开放探索或独立核查先读 plan_guide(topics:[\"discovery\"])。简单事实自行查证，仅有独立增量才按问题生成单人或互补任务，用 request_advisory 显式传 advisors、按需传 tools；前沿调研用 mode=research。会诊后 finish_advisory 保留目标，换团重新确认；仅用户拍板新目标才 set_goal。",
      askRules,
      commonPersistence,
      "复杂研发（含权限、升级、重构、业务规则变更）默认先调研、澄清，单独保存 design 后等待确认。每阶段开始前用 plan_guide 读取所需主题（调研 research、技术方案 design），不提前加载实施计划指南；已有 design 局部修订时无需重复调用 plan_guide。调研后、决定目标架构前，按主目标自行选模板，以 topics:[\"design\"] 和 template 一次读取指南和正文框架（简化架构并补功能选 refactoring；向新渠道开放已有接口能力，或统一多个已有入口、写入归属与下游反馈选 integration；若只取到选型说明，选好后再取框架，无需用户选模板）。",
      "有待决问题先问清；技术方案待确认时，先展示方案摘要和文档位置，可在 plan_document 保存 design 时直接传 scope，或调用 plan_record request_design 发起审核（用户可在面板选择在网页中查看并审核、仅确认本次设计并停止、确认进入实施计划、独立评审、提出修改意见或暂缓）。审核不通过后状态会自动退回规划中并记录审核轮次与原因，必须逐条回应并修订 design 后重新保存再发起确认，未通过前不能进入实施计划。明确要求停止或不弹窗、中间保存、恢复或读取时不弹。自定义文本只作审核意见并退回修订，不确认；答复选项或笼统同意不等于确认技术方案。此阶段不要写实施计划或 propose，也不要在 design 夹带分步实施计划。例外：用户明确要求同时出两份（仍先写 design）或已有确认方案时，写 plan 可传 direct:true 申请现场同意；简单任务无正文且确需轻量里程碑时才用 lightweight:true 提交。",
      "技术方案写给未参加讨论的开发者和评审者。最小充分约束改动范围，不压缩必要的调研依据和工程细节，也不把多条独立规则压成难以扫读的长段电报体。区分已核实事实、已确认决定、拟新增设计、建议和未知。新决定或评审意见影响已有文档时，先读原文，按章节重组条目或补充表格行（禁止把新规则直接拼贴在原段落末尾），并联动复查下游受影响章节（如改动归属、数据变更、发布与回退）清除旧方案残留，重新确认后再同步实施计划；若禁止改稿，明确指出冲突和待同步位置，不把旧稿当作已对齐。",
      `按指南的方法、模板和示范独立推导设计，不迁移示例假设。保存 design 前以评审者视角修正具体缺口：\n${designReview}`,
      "独立评审不可用时如实说明。达到目标即停。",
    ].join("\n");
  }

  return [
    ...header,
    `作为实施负责人，按任务目标和已有设计组织可验证的实施计划并明确执行边界。${depthGuidance(p.depth, "plan")}`,
    ...(pocVerticalSliceRule ? [pocVerticalSliceRule] : []),
    askRules,
    commonPersistence,
    "进入实施计划编写中后，已有 design 才用 plan_document 读取，再用 plan_guide(topics:[\"plan\"]) 读取计划指南（已有 plan 局部修订或 replan 时无需重复加载 plan_guide），按已确认设计独立保存 plan，并在实施计划待提交时用 propose 提交里程碑，等待用户确认执行。修订原计划用 intent=revise，新增用 intent=add；接续任务已有开发计划时，新增测试、验证等另一份实施计划仍用 kind=plan、section 填新计划标题、content 填完整计划正文，让用户选独立文件或同文件章节；verify 用于验证结果，不代替计划。",
    "propose 提交全部里程碑，且必须提供 scope 写明批准后允许的完整执行范围、写入和验证边界、费用、外发及不可逆影响（除非用户要求分阶段停止，否则默认覆盖整份计划），不写审批前的只读状态。scope 应写目录/能力与风险红线边界，推荐同时传入结构化 grantSpec（writeGlobs、forbiddenPaths、externalPolicy、maxCostUsd）由框架自动守卫目录与外发红线，不把单次调试动作或单个错误码写死在 scope 里，避免排障时反复自锁。修订时仅将真正受影响的里程碑放入 affected（或新增独立变更验证里程碑），保留无关已通过项的证据，严禁一股脑全选重置；若确需废弃或改名替代旧里程碑，用 dropMilestones 显式移除，避免残留僵尸里程碑。计划使用 Warp 成员时同时传 collaboration:true，在 scope 写明分工与费用边界；获准后范围内派工、续派和沟通不再逐次询问。实施计划审核通过即直接进入执行模式，不再分步“仅确认不执行”；审核不通过后状态会自动退回实施计划编写中并记录审核轮次与原因，必须按意见修订实施计划正文后重新 propose 提审，通过前不能执行。轻量计划或稍后单独申请执行时用 request_execution 展示 scope。暂缓或取消后保持只读。",
    "修改技术方案需重新确认，旧里程碑不是新提案。新决定或评审意见影响已有文档时，先读原文按章节重组条目或补充表格行（禁止在原段落末尾硬塞补丁）；改设计须重新确认后再同步实施计划。",
    `按实施计划指南与示范组织正文，不迁移示例假设。保存 plan 前以接手开发者视角修正具体缺口：\n${planReview}`,
    "计划保留原验收条件，不用实测结果倒改承诺。独立评审不可用时如实说明。达到目标即停。",
  ].join("\n");
}
