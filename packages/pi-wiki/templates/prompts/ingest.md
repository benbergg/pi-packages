请按 Karpathy LLM Wiki 的 **Ingest（原料采集与只读编译）** 范式吸收外部资料（目标：{{SOURCE_DESC}}）：

{{INTERACTION}}

### 1. 铁律：原件只增不改（Append-Only Raw + 只读吸收）
- **既有 `raw/` 文件与外部历史目录（如旧 `Atlas/tasks`、`07-Tech`、`11-SOP`）一律只读**，绝不修改、覆盖、移动或删除既有原件（`raw/` 已有文件受写护栏保护）；
- **若目标是线上链接（URL）、语雀/飞书正文、或用户粘贴的片段**：
  1. 先抓取/提取正文，调用 **`wiki_raw_save({ title, content, sourceUrl?, origin, author?, tags? })`** 以不可变原件追加落盘至 `raw/YYYY-MM/`（自动按 URL / SHA-256 去重，绝不覆盖旧文件）；
  2. 落盘后询问我：**先囤在 `raw/` 留作资料**，还是**立即继续编译进正式 Wiki**（若我已在指令里明确要求“直接整理入库”，可直接继续第 2 步）。
- **若参数留空**：先调用 `wiki_gc({ mode: "scan" })` 或读取 `_index.md` 中的「待吸收原始资料（raw）」清单，向我列出所有 `unprocessed` / `updated_since_ingest` 的原件供单选，仅将选中的完整路径用于预览与吸收。已指定路径则直接预览。

### 2. 只读扫描与生成多页影响图谱（Impact Map）
1. 调用 `wiki_task_close_preview({ sourcePath: {{SOURCE_JSON}} })`（路径在 `raw/` 下会自动进入 `mode: "ingest"`，外部历史路径自动进入 `mode: "absorb"`，均只读扫描并产出 `recommendedActions` 与 `impactMap`；支持 `.md/.txt/.html/.json/.yaml/.csv/.xml` 与 `.pdf`）；
2. **若原件包含二进制 PDF（标有 `[binary]`）或本地图片附件**：请直接用原生多模态文件读取工具读取原件正文/图表补充上下文（切勿猜内容），再构造提炼后的 `actions`；
3. 按「**多页级联编译，而非原样搬运**」原则过滤与组织：
   - **优先 `merge`**：把原件中的新事实、新契约、新口径按 `##` 章节合并进既有条目（透传 `targetMtimeMs` 作 `expectedMtimeMs` 乐观锁），并检查 `impactMap` 中受影响的 `repos/*/_overview.md`、`domains/*` 主题页、共享 `entities` 条目与上下游依赖仓概览；
   - **显式标记矛盾 / `supersede`**：若新原件推翻或修正了既有 Wiki 页面的旧结论，必须显式标出冲突并给出 `supersede` 或 `merge` 修订方案；
   - **按需 `create`**：仅对确属新主题/新概念的精华提炼独立常青页面（`domains/`、`repos/` 或 `global/`），并自动保留 `sources` 溯源；
   - **坚决 `skip`**：过程流水账、一次性快照与已过时内容不进正式库。

### 3. 人工确认后原子落地
1. 向我展示简洁的吸收确认表（`merge` / `create` / `supersede` / `skip` + 涉及的级联页面 + 发现的矛盾点）；
2. **等待我明确确认最终清单后**，调用 `wiki_task_close_apply({ sourcePath: {{SOURCE_JSON}}, readonlySource: true, actions })` 原子落地（`raw/` 原件会自动记录 `.wiki/raw-state.json` 的 SHA-256 吸收状态并记 `[ingest]` 日志，正文中引用的 `raw/assets/` 图片会自动规范为稳定库根路径，绝不改原文件）。
