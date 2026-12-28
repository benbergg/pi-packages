---
name: pi-wiki-query
description: 在日常开发、架构调研、改代码或排查线上问题前，通过 pi-wiki MCP 工具检索本地知识库（设计、ADR、库表/MQ/接口契约、踩坑复盘、依赖项目名片、活跃任务与 raw 原件），并在高价值调研后主动提议 File-Back 反哺。
---

# 检索 pi-wiki 知识库（Antigravity MCP）

## 检索顺序（省上下文且高召回）

1. 先查看 `SessionStart` 注入的项目概览、依赖雷达、活跃任务与 `Domains` 提示；
2. 修改核心代码前，优先调 `wiki_search({ cwd, codePath, module })` 或 `wiki_search({ cwd, entity })` 召回既有约束与历史踩坑；
3. 查找依赖能力所在项目时，调 `wiki_search({ cwd, query })` 或 `wiki_list({ cwd, type: "overview", role: "dependency" })`；
4. 若正式库未命中，可补传 `includeRaw: true` 或 `includeActiveTasks: true` 二级兜底检索尚未吸收的 `raw/` 原件或活跃任务正文；
5. 命中后调 `wiki_get({ cwd, path, section?, follow: true })` 精准读取对应 `##`/`###` 章节及出链/反链/`depends_on` 邻域（`wiki_get` 同样可直接读取 `workspace/active/...` 任务文档和 `raw/...` 原件）。

## 回答与 Query File-Back 反哺

- 引用知识库结论时附带库内相对路径（如 `domains/voc-tagging/design/评论打标端到端设计.md`）；
- 命中 `[已废弃]` 条目时，顺着 `supersededBy` 读取替代条目；
- 核对源码发现既有条目漂移，或本轮多轮代码调研总结出了高复利结论（跨仓链路、隐性约束、接口/表口径、排查根因），在回答末尾简短提议用 `wiki_update` / `wiki_save(logAction: "query-fileback")` 回写，等用户确认后再落盘。
