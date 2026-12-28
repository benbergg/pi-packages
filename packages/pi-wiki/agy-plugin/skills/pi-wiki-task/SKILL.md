---
name: pi-wiki-task
description: 通过 pi-wiki MCP 工具管理研发任务全生命周期：自动建档托管设计/计划/调研/报告到 workspace/active/，结项级联收敛入正式 Wiki，中途取消记录原因与否决教训 ADR，或从 archive 复活任务。
---

# pi-wiki 任务工作区与结项/取消/复活流程（Antigravity MCP）

## 1. 开工与过程托管（`wiki_task_write`）

- 写设计文档、实施计划、调研、验证或阶段报告时，调用 `wiki_task_write({ cwd, taskName?, taskId?, title?, docType, content, section?, overwrite?, domain?, repos?, modules?, entities?, tickets? })`，不要在业务仓散落新建 `.md`；
- **整稿重写务必显式传 `overwrite: true`**（未传 `section` 且与旧稿重合 ≥2 个 `##` 标题时会被智能拦截防误拼）；
- 同一任务需存放多份同类文档（如两份 `report` 或两份 `research`），传入不同的 `title` 即可自动分文件保存并互链；
- 需要阅读活跃或归档任务文档时，直接调 `wiki_get({ cwd, path: "workspace/active/..." })` 或 `wiki_get({ cwd, title: "<taskId>" })`。

## 2. 任务结项级联沉淀（`wiki_task_close_preview` → 确认 → `wiki_task_close_apply`）

1. 调用 `wiki_task_close_preview({ cwd, taskId })` 扫描任务文档并获取多页 `impactMap` 与目标 `targetMtimeMs`；
2. 按「3 个月复利尺 + 非代码尺」向用户展示简洁四动作确认表（`merge` 优先含 `_overview.md` 同步 / `create` / `supersede` / `skip` 一次性计划与流水账）；
3. **等待用户确认后**调用 `wiki_task_close_apply({ cwd, taskId, actions })` 原子落地（`merge` 透传 `expectedMtimeMs` 防覆盖 Obsidian 修改；正文引用的 `![[evidence/...]]` 图片自动复制到目标 `<scopeDir>/assets/` 并重写路径），并将任务封存至 `workspace/archive/YYYY-MM/`。

## 3. 中途取消任务与复活

- **纯作废取消**：调用 `wiki_task_close_apply({ cwd, taskId, cancel: true, cancelReason: "<取消原因>" })`；
- **设计有问题取消但需留存“否决教训”**：先向用户确认，再一次原子调用 `wiki_task_close_apply({ cwd, taskId, cancel: true, cancelReason, actions: [{ action: "create"|"merge", ... }] })`，在将任务标为 `cancelled` 归档的同时沉淀 1 条 Rejected ADR 或避坑约束；
- **误取消 / 需求复活**：调用 `wiki_task_reopen({ cwd, taskId })` 将任务从 `workspace/archive/YYYY-MM/` 迁回 `workspace/active/`。
