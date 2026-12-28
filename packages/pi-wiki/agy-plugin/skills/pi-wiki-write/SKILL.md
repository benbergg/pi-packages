---
name: pi-wiki-write
description: 将定稿的设计、决策 ADR、接口/表契约、操作指南、故障复盘、高价值调研反哺结论或依赖项目名片写入或更新到 pi-wiki 结论态知识库（经由 pi-wiki MCP 工具）。
---

# 维护 pi-wiki 结论态知识库（Antigravity MCP）

## 核心边界

- **原料层（`raw/`，只增不改）**：线上文章、网页、语雀/飞书正文、粘贴片段先用 `wiki_raw_save` 追加落盘（按 URL/SHA-256 去重），严禁修改既有 `raw/` 原件；编译入库走 `wiki_task_close_preview` → 确认 → `wiki_task_close_apply`。
- **过程态（`workspace/active/`）**：设计草稿、实施计划、评测/测试/审计报告、单次工单现场统一用 `wiki_task_write` 落盘，不要跳过确认直塞正式库。
- **结论态（`wiki_save` / `wiki_update`）**：只存通过「3 个月复利尺 + 非代码一眼可见尺」的当前生效真相。

## 工单与 Bug 沉淀 3 条铁律

1. **禁止以工单号命名正式条目**（禁止 `禅道85041-...`、`bug85034-...`），必须按可复用机制/现象命名，单号放 `tickets`；
2. **禁止写入单次工单隐私现场**（具体租户/订单/评价 ID、人名、当天时间线、客服话术）；
3. **“设计如此 / 非 Bug”不单开诊断页**，只把有长期价值的机制边界用 `wiki_update` 合并进 `_overview.md` 或已有业务机制页。

## 归属与质量规范

- 单仓 → `scope: "repo:<仓名>"`；跨 ≥2 仓 → `scope: "domain:<具体业务域>"` + `repos`（**禁用 `domain:shared`**）；跨项目通用 → `scope: "global"`；
- 优先 `wiki_update(section, expectedMtimeMs)` 局部合并（`_overview.md` 新增章节会自动插在 `## 知识索引` 之前）；推翻旧方案时同步把旧条目更新为 `status: "deprecated"` + `supersededBy`；
- 必填精炼 `summary`（≤120 字），把前端按钮文案与业务俗称写进 `aliases`，`tags` 全小写且不重复类型/仓名，`entities` 只放物理库表名、MQ Topic/Tag、Milvus 集合与核心 Dubbo/OpenAPI Interface（去掉 `Impl`/`*DO`/`*DTO`）。
