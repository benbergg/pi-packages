---
name: pi-wiki-workflows
description: 在 Antigravity 中执行 pi-wiki 专项工作流：给项目建/刷新导航卡（onboard）、收集线上资料并编译入库（ingest）、定期体检与安全清理回收站（clean）。Use when user asks to onboard a repo/domain, collect online articles/URLs/PDFs into the wiki, or audit/clean stale wiki entries.
---

# pi-wiki 专项工作流（Onboard / Ingest / Clean）

## 1. 项目/依赖建卡与增量刷新（Onboard）

1. 并行调用 `wiki_list({ cwd, type: "overview" })`、`wiki_get({ cwd, path: "repos/<repo>/_overview.md" })` 与 `wiki_scan({ cwd, path: "<目标路径>" })`（强制全量传 `forceFull: true`）；
2. 根据 `wiki_scan` 返回的 `Incremental Update Status` 分流：
   - `noop` 且无聚焦要求 → 直接汇报已是最新并结束；
   - `incremental` → 仅核实变更/漂移文件，用 `wiki_update(section, logAction: "onboard")` 局部刷新；
   - `initial` / `full_review` → 精读 `Suggested Hub Files`（**严禁运行构建/测试/pytest/mvn**，严禁读取 `.env`/私钥），按 `multi-module-3level` 或 `single-app-2level` 规范写入 `_overview.md`，必传 `sourceCommit` 与 `groundedFiles`，保留 `<!-- pi-wiki:keep:start/end -->` 与 `<!-- pi-wiki:auto-index:start/end -->`；
3. 若返回 `Overview quality warnings`，当轮立即用 `wiki_update` 修复至零告警。

## 2. 收集线上资料与多格式吸收（Ingest）

1. **线上 URL / 语雀 / 飞书 / 粘贴片段**：
   - 先抓取/提取正文，调 `wiki_raw_save({ cwd, title, content, sourceUrl?, origin, author?, tags? })` 追加落盘至 `raw/YYYY-MM/`（按 URL / SHA-256 自动去重，绝不覆盖旧原件）；
   - 询问用户是先囤在 `raw/` 备用，还是立即编译入正式库（若用户已明确要求直接入库则继续第 2 步）。
2. **多格式本地原件（`raw/` 含 `.md/.txt/.html/.json/.yaml/.csv/.pdf`）或外部历史目录**：
   - 调用 `wiki_task_close_preview({ cwd, sourcePath })` 产出 `recommendedActions` 与 `impactMap`；
   - 若原件包含标记 `[binary]` 的 `.pdf` 或附图，使用原生 `read_file` 多模态读取原件正文后再提炼；
   - 展示简洁吸收确认表，**等用户确认后**调 `wiki_task_close_apply({ cwd, sourcePath, readonlySource: true, actions })` 原子落地并追踪 SHA-256 吸收状态（绝不修改原件）。

## 3. 健康体检与安全清理（Clean & Trash Restore）

1. 先调用 `wiki_gc({ cwd, mode: "scan", scope? })` 扫描代码漂移、僵尸任务、废弃/草稿垃圾、重复碎片与语义图谱线索（潜在矛盾、漏链、待合成跨仓域页、未吸收 `raw/`）；
2. 将建议整理为清晰清单（建议刷新 / 建议移入可恢复 `.wiki/trash/` / 僵尸任务处置 / 碎片合并 / 语义增强），**绝不静默删文件**；
3. 等用户确认后，按需调用 `wiki_update`/`wiki_save` 刷新或调 `wiki_gc({ cwd, mode: "apply", actions })` 安全执行（支持 `restore` 随时从 `.wiki/trash/` 恢复）。
