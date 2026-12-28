---
name: wiki-query
description: 在日常开发、架构调研、改代码或排查线上问题前检索 pi-wiki 知识库（查设计、决策 ADR、表/接口契约、踩坑复盘及上下游依赖项目名片），并在高价值调研后主动反哺知识库。Use when needing project context, existing design decisions, table/event contracts, dependency repo lookup, or prior incident notes.
---

# 检索 pi-wiki 知识库（含 Query File-Back 反哺）

## 什么时候必须先查

1. **修改核心模块代码前**：先按 `codePath`、`module`（逻辑子模块名，如 `basic-engine-traderate`）或表名/ONS Tag/接口名（`entity`）查既有设计、约束与历史踩坑，避免打破隐性约定。
2. **做新方案设计前**：先查对应 `domain` / `repo` 的 `_overview.md` 与已有 `design` / `decision`。
3. **不知道某个功能在哪个依赖项目里时**：直接用功能关键词调用 `wiki_search` 或 `wiki_list(type: "overview", role: "dependency")` 命中依赖项目名片（含 `local_path` 与调研触发场景）。

## 怎么查更省上下文

1. 优先看系统已注入的项目概览、模块索引提示与依赖雷达；
2. 改具体文件前优先调用 `wiki_search({ codePath: "..." })`，在多模块聚合仓内加 `module: "<子模块>"` 精准聚焦，查库表/MQ/接口优先调用 `wiki_search({ entity: "..." })`，再按需关键词搜索；
3. `wiki_search` 只返回摘要和匹配章节片段（正式库无命中时可传 `includeRaw: true` 或 `includeActiveTasks: true` 二级兜底查 `raw/` 与活跃任务正文）；命中后再用 `wiki_get({ path, section })` 精准读取正式条目、任务文档（`workspace/active/...`）或 `raw/` 原件；
4. 引用知识库结论时，明确给出条目相对路径（如 `domains/voc-tagging/design/评论打标端到端设计.md`）。

## 查不到、发现过时或高价值调研（Query File-Back）

- **复杂问答优先走 `/wiki ask`**：先查 `_index.md` / `wiki_search` + `wiki_get(follow: true)` 给出带 `[[wikilink]]` 溯源引用的综合回答，有缺口再补读源码；
- **检索无果**：明确告知“知识库未命中相关记录”，再继续阅读代码，绝不编造既有决策；
- **命中废弃条目**：若命中 `[已废弃]` 条目，顺着 `supersededBy` 读替代条目；
- **发现过时/漂移**：核对源码后若发现既有 Wiki 条目与最新代码不一致，主动指出差异并建议用 `wiki_update(section: ..., logAction: "query-fileback")` 局部刷新；
- **调研结论反哺（Karpathy Query File-Back）**：如果本轮虽未建任务，但经过多轮代码阅读总结出了高复利结论（跨模块/跨仓链路、对比表、隐性约束、接口/表口径、排查根因），在回答末尾顺带问一句是否用 `wiki_update` / `wiki_save(logAction: "query-fileback")` 沉淀进 Wiki，避免下次重复查代码。
