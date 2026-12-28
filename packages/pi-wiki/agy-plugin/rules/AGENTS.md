# pi-wiki 知识库协作规则（Antigravity）

当使用 `pi-wiki` MCP 服务（共 15 个 `wiki_*` 工具，共享全局 Obsidian 知识库 `/Users/lg/workspace/Knowledge-Library/pi-wiki`）时，请遵循以下规则：

1. **所有 MCP 调用带上 `cwd`**：调用任意 `pi-wiki` MCP 工具时，传入当前活动工作区路径 `cwd`（以准确识别当前仓库与写入路由）。
2. **改代码 / 设计前先查 Wiki**：使用 `wiki_search`（支持关键词、`codePath`、`entity`、`module`、`includeActiveTasks`、`includeRaw`）和 `wiki_get`（支持正式条目、`workspace/active/...` 任务文档和 `raw/...` 原件）召回既有设计、契约、依赖项目名片与历史坑。
3. **三层写入严守边界（不要往业务仓乱建 `.md`）**：
   - **进行中任务的设计/计划/调研/验证/评测报告** → 调用 `wiki_task_write` 落 `workspace/active/`（不要用 `write_file` 在业务仓新建临时 `.md`，也不要跳过确认直接 `wiki_save` 进正式库）；
   - **收集线上资料（网页 URL、语雀/飞书正文、GitHub RFC、聊天粘贴）** → 先调 `wiki_raw_save` 追加落不可变 `raw/YYYY-MM/`（按 URL/SHA-256 自动去重，绝不修改既有 `raw/` 原件），再按用户意愿囤档或走 `wiki_task_close_preview` → 确认 → `wiki_task_close_apply` 编译进正式库；
   - **通过「3 个月复利尺 + 非代码尺」的结论态真相** → 经用户确认后用 `wiki_update`（优先按章节合并）或 `wiki_save` 写入 `domains/<具体域>/`（跨 ≥2 仓，禁用 `domain:shared`）、`repos/<仓名>/`（单仓/依赖名片）或 `global/`（通用技术与 SOP）。
4. **任务结项、取消与复活**：
   - 任务完成时先调 `wiki_task_close_preview` 给出四动作级联方案，待用户确认后再调 `wiki_task_close_apply` 原子沉淀并封存至 `workspace/archive/YYYY-MM/`；
   - 任务中途放弃/设计有问题时，调 `wiki_task_close_apply({ taskId, cancel: true, cancelReason, actions? })`（支持取消同时沉淀 1 条否决教训 ADR）；需要恢复归档/取消任务时调 `wiki_task_reopen`。
5. **复杂流程按需加载 Skill**：涉及项目建卡（onboard）、体检清理（clean）、资料吸收（ingest）、任务全流程或结论写入规范时，先阅读对应 `pi-wiki-*` Skill 再执行。
