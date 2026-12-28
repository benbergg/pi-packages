---
name: wiki-write
description: 将日常开发中定稿的设计、决策 ADR、接口/表契约、操作指南、故障复盘、高价值调研反哺结论或上下游依赖项目名片写入或更新到 pi-wiki 结论态知识库。Use when saving, updating, merging, filing back investigation findings, or deprecating permanent engineering docs, project knowledge, or dependency repo cards.
---

# 维护 pi-wiki 结论态知识库（Karpathy 活知识编译原则）

## 核心心智：活认知编译器，不是文件归档柜

- **原料层（`raw/`，只增不改不可变原件）**：外部文章、网页、语雀/飞书文档、PRD、RFC、会议纪要、评测原件及本地附件（`raw/assets/`）放在全局库 `raw/` 下；**收集新线上资料/粘贴片段统一调用 `wiki_raw_save` 追加落盘（按 URL / SHA-256 自动去重）**，对**既有原件严禁修改或覆盖**（写护栏自动拦截），通过 `/wiki ingest` 只读编译吸收进正式 Wiki 并自动在 `sources` 保留 `raw/...` 溯源。
- **规约层（`_schema.md`）**：若库根存在 `_schema.md`，优先遵循其中团队共同演化的业务域划分、术语表与协作约定（可用 `/wiki init schema` 初始化）。
- **结论态（`wiki_save` / `wiki_update`）**：只放能通过「3 个月复利尺」且「非代码一眼可见」的**当前生效真相**——架构/跨仓链路（`design`）、关键取舍 ADR（`decision`）、可复用操作配方（`howto`）、库表/MQ/接口口径（`reference`）、隐性踩坑与排障根因（`incident`）、项目/域/依赖导航卡（`overview`）。
- **过程态（改走 `wiki_task_write`）**：尚未定稿的方案草稿、实施计划 Checklist、排查抓包与验证流水账、**评测/测试/审计报告、缺陷明细及带日期的时间点快照**，以及任何归属活跃任务的产出——统一用 `wiki_task_write`（如 `docType: "report"`）落 `workspace/active/`（或作为原件放 `raw/`），**绝不跳过 `/wiki finish` / `/wiki ingest` 确认直接 `wiki_save` 进结论态目录，也绝不新建散落在业务仓的 `.md`**（除非用户明确指定直接入正式库）。
- **Query File-Back（无任务调研反哺）**：即使没有建任务，只要本轮花较多成本查清了关键业务链路、隐藏约定或依赖仓机制，回答后主动询问用户是否用 `wiki_save` / `wiki_update`（可传 `logAction: "query-fileback"`）反哺进 Wiki，让调研成果复利留存。

## Bug 诊断与工单沉淀 3 条铁律（绝不把 Wiki 写成禅道归档柜）

1. **禁止以工单号 / Bug 号命名正式条目**：严禁建 `禅道85041-...`、`bug85034-...`、`JIRA-xxx-...` 这类标题（`wiki_save` 会写前拦截 `policy_rejected`）；标题必须按**可复用的系统机制或现象主题**命名，工单号一律放 frontmatter 的 `tickets: ["85041"]`。
2. **严禁把单次工单现场与隐私噪音写进正式 Wiki**：具体客户/租户名、真实订单/评价 ID、店铺、员工姓名、当天几点几分时间线、客服回复口径、禅道流转动作——这些只属于 `workspace/active/` 过程报告（`wiki_task_write(docType: "report")`）或直接回填禅道，**绝不写入正式库**；正式库只保留脱敏后的「现象模式 + 触发条件 + 根因 + 通用查询配方 + 预防/修复」。
3. **“非 Bug（设计如此）”只合并既有机制页，绝不单开一篇诊断文**：如果排查结论是“设计如此 / 业务口径误解”，只把那 1–2 句有长期复利价值的机制边界与常见误解，用 `wiki_update` **合并**进对应仓库 `_overview.md` 对应模块或已有业务机制 `reference`/`design` 页；只有可复用的真实系统缺陷根因才建按主题命名的 `incident`。

## 归属判断口诀（唯一真源，绝不复制多份）

1. **只涉及 1 个仓库**（或独立工具项目、依赖项目名片）→ `scope: "repo:<仓库名>"`；
2. **涉及 ≥2 个仓库的端到端业务能力**（如跨 3 仓打标链路、体验罗盘回评状态流转）→ `scope: "domain:<具体粗粒度业务域>"`（**禁止使用 `domain:shared` 垃圾桶域**），并在 `repos: [A, B, C]` 挂上全部关联仓库，`paths` 用 `<repo>:<path>` 前缀；
3. **跨项目通用技术经验 / 基础设施与排障 SOP**（如多租户分库路由查无记录时的定位方法、通用日志取证模板）→ `scope: "global"`（如 `global/howto/`）。

## 级联更新优先于新建（防碎片化与矛盾）

1. **更新优先**：写入前先查既有条目；若 `wiki_save` 返回 `similar_found`，优先改用 `wiki_update` 按 `##` / `###` 章节局部合并，不要制造《XX设计v2》式碎片；
2. **级联刷新地图**：若新增或修改了核心 RPC Interface、MQ Topic/Tag、关键库表或跨仓依赖，同步用 `wiki_update(section: "<模块名>")` 刷新对应 `repos/<repo>/_overview.md`；
3. **乐观锁防覆盖**：`wiki_update` 修改已有文件前先用 `wiki_get` 获取 `mtimeMs` 并传入 `expectedMtimeMs`，防止覆盖用户在 Obsidian 中的修改；
4. **消除矛盾**：新结论推翻旧方案时，立刻把旧条目 `status` 更新为 `deprecated` 并填写 `supersededBy`；超期废弃/漂移/碎片条目定期通过 `/wiki clean`（`wiki_gc`）安全移入 `.wiki/trash/`。

## 质量要求（精简去噪、高信噪比）

- 必填简洁的 `summary`（1–2 句，≤120 字），让列表、检索和 `_overview.md` 不开全文即可读懂；
- **业务词与 UI 文案必进 `aliases`**：写业务机制页（`design`/`reference`）或故障排查页（`incident`）时，把前端按钮文案、业务俗称与常见排障问法（如 `生成回评`、`回评至平台`、`卡在生成中`）写入 `aliases`，直接提升按业务词的检索命中率；
- **顺手纠偏（Boy Scout Rule）**：排障或调研读源码时，如顺手发现既有 `_overview.md` 或条目存在小漂移（如派发点数量、过时字段说明），直接用 `wiki_update` 顺手修正；
- **多模块项目必填 `modules`**：填逻辑子模块名（如 `basic-engine-traderate`、`basic-engine-worktable`，把 `*-interfaces`/`*-service` 归并为一个逻辑名）；
- **属性去噪**：单仓条目不重复写 `repos: [自己]`；`overview`/`decision` 默认常青不重复写 `evergreen: true`；`tags` 全小写且不重复 `type`/`role`/仓名；
- **`entities` 严格收紧**：只放**物理库表名**、MQ/ONS Topic·Tag、Milvus 集合、核心 Dubbo **Interface** / OpenAPI 名称（坚决去掉 `Impl` 后缀、`*Do`/`*DO`/`*DTO`/`*Entity` 代码类名与泛字段名）；
- **数据模型统一口径**：`_overview.md` 中所有持久化模块必填 `- **数据模型**：`，统一以**物理存储对象（`[schema.]物理表名` / 集合名 / 有状态 Redis Key 模板）为主语、代码 DO/Model 作括号映射**，按 Owner 归口不重复抄表；超大模块列 3–6 核心主表 + 分表/归档规则，复杂字段级口径下沉到 `reference/`。
- **项目概览 `_overview.md`**：遵循纯折叠树 `## 模块总览` + 双层 `depends_on`（顶层 ≤5 个仓级依赖，模块内拆分跨仓/仓内依赖），末尾保留 `## 知识索引` 自动区；**多模块聚合仓**用 3 层结构（`## <逻辑模块>` → `### <物理子模块>（角色）`），**单应用 / Python 服务仓**用 2 层按业务域高内聚拆分（3–6 个 `## <业务模块>`，基础设施统一收口至 `## 公共技术与调研指南`，禁止同名空壳 `###` 与瞬时测试通过数）；依赖项目保持单文件 `repos/<repo>/_overview.md` 不建空子目录。
