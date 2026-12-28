---
name: wiki-task
description: 自动接管日常研发任务的设计文档、实施计划、调研与验证文档到 pi-wiki/workspace/active/，并在任务完成后按 Karpathy LLM Wiki 范式编译级联沉淀进正式 Wiki。Use whenever creating or updating a task design doc, implementation plan, debugging investigation, or closing/archiving a completed task.
---

# 任务工作区与 Karpathy 式 Wiki 沉淀规约

## 硬规则：过程文档统一落进 pi-wiki（绝不散落业务仓）

1. **禁止散落写入业务仓，也禁止过程报告直塞正式库**：编写任务设计文档、实施计划、排查调研、验证报告、**评测/测试/缺陷报告**或任意临时技术 Markdown 时，**不要用 `write` 在业务仓新建 `.md`**（`pi-wiki` 会在 `tool_call` 自动拦截非仓库固有 `.md`），**也不要跳过任务工作区直接用 `wiki_save` 塞进正式库**；统一调用 `wiki_task_write`（报告类用 `docType: "report"`）落盘到 `pi-wiki/workspace/active/<yyyyMMdd-NN-任务名>/`，待 `/wiki finish` 经用户确认后再决定是否提炼沉淀。
2. **先查 Wiki 再设计**：写设计文档前，先用 `wiki_search` / `wiki_get` 读取当前仓库、关联业务域（`domains/`）及上下游依赖项目（`repos/<dep>/_overview.md`）的既有真相，避免打破隐性约定。
3. **一键自动建档与会话复用**：
   - 新任务首次写设计/调研时，直接调 `wiki_task_write({ taskName, docType: "design" | "research", domain, repos, modules, entities, tickets, content })`；工具会自动取号建目录、生成任务卡、绑定到当前会话并在底部状态栏显示；
   - 后续写实施计划、修改设计或补充验证时，再次调 `wiki_task_write({ docType, section?, content })` 自动复用当前绑定任务并原地改稿；**整稿重写时请显式传 `overwrite: true`**（未传 `section` 且与旧稿重合 ≥2 个 `##` 标题时会自动拦截防误拼）；同一任务需要多份同类文档（如两份 `report` 或两份 `research`）时，传入不同的 `title` 即可自动分文件存放；
   - 多任务并行时可用 `wiki_get({ path: "workspace/active/..." })` 或 `wiki_get({ title: "<taskId>" })` 直接读取任务卡与任务文档；切换/解绑/复活任务可用 `/wiki tasks use|unbind|reopen`。

## 任务完成后：Karpathy 式级联编译沉淀（`/wiki finish` 或自然语言收尾）

当用户运行 `/wiki finish` **或在对话中表达“做完了 / 验收通过 / 合并了 / 收尾沉淀”** 时，主动执行收口流程——**核心原则是“编译级联更新，绝非搬运过程文件”**：

### 沉淀准入两把尺（严格过滤）
- **3 个月复利尺**：3 个月后再改这块代码，不知道这条信息会不会踩坑、改错或重花 1 小时读代码？
- **非代码尺**：打开代码文件一眼能看出的细节不写；Wiki 只存跨文件拓扑、设计意图（Why）、隐性约束/坑、跨仓契约与排障结论。

| 必沉淀（编译进正式 Wiki） | 坚决不沉淀（默认 `skip`，仅封存在 `workspace/archive/`） |
|---|---|
| 1. **系统地图变化与顺手纠偏**：新增/变更/下线的 RPC Interface、HTTP 入口、MQ Topic/Tag、Job、新增跨仓依赖、模块新坑，或读源码顺手发现的既有文档小漂移 → **级联 `merge` 刷新 `repos/<repo>/_overview.md` 或既有条目对应章节** | 1. 一次性实施计划与编码步骤清单（Step 1..N、Checklist） |
| 2. **最终生效的业务/跨仓真相**：跨仓调用链、状态机流转、核心库表/缓存业务口径 → 优先 `merge` 既有 `domains/<具体域>/`（禁止 `domain:shared`）或 `repos/` 条目，并把 UI 文案/业务俗称写入 `aliases`；全新能力才 `create` | 2. 中间废弃草稿与会议扯皮（仅保留最终态 + 1 句为何否决旧方案） |
| 3. **关键取舍（Why / ADR）**：为什么选方案 A 放弃方案 B，防止未来“好心重构”踩回旧坑 → `decision` 或写入 `design` 决策节 | 3. 逐行代码复述、完整贴代码、POJO 全量字段清单 |
| 4. **隐性踩坑与排障根因**：事务/幂等/限流/脏数据等非显而易见的问题根因与防复发规则 → 按**主题/现象命名**（禁止 `禅道XXXXX-` / `bugXXXXX-` 前缀，脱敏去掉具体租户/订单号/人名/当天时间线/客服口径，单号放 `tickets`）写 `incident` 或合并进模块「关键约束与已知坑」 | 4. 一次性验证流水账、时间点评测明细与单次工单现场（租户/客户名、订单/评价 ID、员工名、当天 HH:MM 时间线、客服话术、禅道流转动作、用例通过率、旧代码行号、带日期的阶段性评测/巡检报告） |
| 5. **可复用操作与取证配方**：今后还会反复用的刷数、排障、联调、分库路由定位、通用日志查询配方 → 跨项目通用的分流写入 `global/howto/`，单仓专属写入 `repos/<repo>/howto/` | 5. 无复利价值的微小改动或放弃的需求 → 直接 `cancel: true` + `cancelReason`（或 0-Token `/wiki cancel`）封存；若“为何放弃该设计”有踩坑教训，可在 `cancel: true` 同时附带 `actions` 沉淀 1 条否决 ADR / 避坑约束 |

### 收口执行 3 步
1. 调用 `wiki_task_close_preview` 扫描本次任务文档，同时检查 **`impactMap` 多页影响图谱**（受影响仓 `_overview.md`、关联 `domains/` 域页、共享 `entities` 跨仓条目、上下游依赖仓概览、反链邻域页）与潜在冲突条目；
2. 向用户展示简洁的四动作确认清单（`merge` 优先含多页级联刷新 / `create` 精炼常青条目 / `supersede` 废弃被推翻的旧文 / `skip` 过程噪音）；
3. 独立结项有交互工具时用 `ask_user_question`（`kind=permission`，一道 `allowOther=false` 的固定单选，提供按预览归档、调整范围、暂缓），不要要求打字确认。由规划接管时仅走 `plan_record accept`，不重复提问。调整、取消或暂缓不写入；**等用户明确确认该范围后**再调用 `wiki_task_close_apply`，原子沉淀、更新双链与 `_log.md`、封存至 `workspace/archive/YYYY-MM/`。

## 线上资料采集与历史文档只读吸收（`/wiki ingest` + `wiki_raw_save`）

- **线上网页 / 语雀 / 飞书 / GitHub / 聊天粘贴**：先提取正文调用 **`wiki_raw_save({ title, content, sourceUrl?, origin })`** 追加写入全局库 `raw/YYYY-MM/`（只增不改、按 URL / SHA-256 自动去重），再按用户意愿囤在 `raw/` 或立即通过 `/wiki ingest raw/...` 编译进正式 Wiki；
- **日常本地原件（`raw/`）**：将 PRD、RFC、文章、会议纪要、评测原件、HTML、PDF 放入全局库 `raw/`（既有原件不可变，Agent 严禁修改），通过 `/wiki ingest <raw/...>`（调用 `wiki_task_close_preview({ sourcePath })` → 确认 → `wiki_task_close_apply({ sourcePath, actions })`）级联编译进正式 Wiki 并自动追踪 `ingested` 状态与 SHA-256 变更；
- **历史老库（如旧 `Atlas/tasks`、`07-Tech`、`11-SOP`）**：同样走 `/wiki ingest <历史路径>`，调用 `wiki_task_close_preview({ sourcePath })` → 用户确认 → `wiki_task_close_apply({ sourcePath, readonlySource: true, actions })`，严守只读不改原文件。
