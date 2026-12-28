# pi-wiki 实施计划（v3）

- **日期**：2026-12-20
- **状态**：待批准
- **对应设计**：[design.md](design.md)（SHA256: `5a413de0a2487ad0434fcf9ea51b0391c487e1952467a327fbf88834499b07a7`）
- **目标仓库**：`/Users/lg/workspace/pi-wiki`
- **目标运行时**：Node.js v22.20.0（`/usr/local/bin/node`）、ESM、`node:test`、pi 1.10.0

---

## 全局约束（Global Constraints）

1. **零运行时第三方依赖**：`src/`、`scripts/`、`test/` 只允许使用 Node 内置模块（`node:fs`、`node:path`、`node:crypto`、`node:os`、`node:test`、`node:assert` 等）。
2. **宿主依赖声明**：`package.json` 中 `@earendil-works/pi-coding-agent` 与 `typebox` 只出现在 `peerDependencies` 且版本写 `"*"`，不得进入 `dependencies`。
3. **Node PATH**：非登录 shell 中先确认 `/usr/local/bin` 在 `PATH` 中（`/usr/local/bin/node -v` → `v22.20.0`）。
4. **单点逻辑**：全部业务规则集中在 `src/`，`scripts/` 与 `extensions/wiki/index.ts` 只做薄适配，保证 CLI 与 pi 工具行为完全一致。
5. **测试隔离红线**：所有单元测试与集成测试一律写入 `os.tmpdir()` 临时目录，**严禁写入真实全局库** `/Users/lg/workspace/Knowledge-Library/pi-wiki` 或任何业务代码仓库。
6. **里程碑门禁**：每一阶段（M1 → M2 → M3 → M4）的全部测试必须全绿通过后，才允许进入下一阶段。
7. **提交节奏**：每个 Task 完成后自检测试通过，按需以 `feat:` / `test:` / `docs:` / `chore:` 分步提交。

---

## M1：结论态核心引擎与纯 CLI（Tasks 1–10）

> **阶段目标**：交付完整、零依赖、可独立通过 `node --test` 与 CLI 验证的结论态知识库核心（多仓 `domains/` + `repos/` + `global/`、轻量依赖项目名片、索引 v2、BM25 + `codePath`/`entities`/`capabilities` 检索、防碎片查重与按章节更新、MOC 自动聚合、L001–L020 治理与双链同步重写）。

### Task 1：包骨架与 Obsidian 兼容 Frontmatter 解析器
- **文件**：
  - Create: `package.json`, `.gitignore`
  - Create: `src/frontmatter.mjs`
  - Create: `test/frontmatter.test.mjs`
- **导出接口**：
  - `parseFrontmatter(text): { data, body, raw, rawBlocks, keyOrder, parseError?, parseWarnings? }`
  - `stringifyFrontmatter(data, body, options?): string`
- **关键实现**：
  - 支持 Obsidian Properties 常见 YAML 写法：标量、单/双引号转义、含冒号标题（如 `title: "API: 鉴权"`）、布尔、数字、`null`/空值、行内数组 `[a, b]`、空数组 `[]`、块数组 `- item`、多行块标量 `|` / `>`、`#` 注释；
  - 保留键顺序与未知字段；遇到暂不支持的嵌套对象块时存入 `rawBlocks` 原样写回并记录 `parseWarnings`，绝不静默丢字段；边界破损时返回 `parseError`。
- **验证**：`node --test test/frontmatter.test.mjs`（覆盖引号转义、Obsidian 块数组、多行 `summary`、未知字段与复杂块无损往返、破损 YAML 报错）。

### Task 2：条目模型、作用域校验、文件名与章节编辑引擎
- **文件**：
  - Create: `src/entry.mjs`
  - Create: `test/entry.test.mjs`
- **导出接口**：
  - 常量：`ENTRY_TYPES`（7 类）、`ENTRY_STATUSES`、`OVERVIEW_ROLES`（`primary`/`dependency`/`reference`）
  - `parseScope(scope)` / `resolveEntryRelPath({ scope, type, title, created, libKind })`
  - `sanitizeFilename(title, created)`
  - `validateFrontmatter(data, context): Issue[]`
  - `extractHeadings(body): string[]`、`extractWikilinks(body, frontmatter): string[]`
  - `extractSection(body, sectionHeading): string | null`
  - `updateSection(body, sectionHeading, content, mode, createIfMissing): { body, matched, created }`
  - `renderEntry(frontmatter, body): string`
- **关键实现**：
  - `scope` 校验与物理路径映射（`domain:<d>` → `domains/<d>/`、`repo:<r>` → `repos/<r>/`、`global` → `global/`；随仓库模式去掉 `repos/<r>/` 前缀）；
  - `overview` 固定映射到 `<scopeDir>/_overview.md`，允许 `tags` 为空、默认 `evergreen: true`；
  - 精确按 `## <章节名>` 切分章节边界（识别代码块内 `##` 不误切！）。
- **验证**：`node --test test/entry.test.mjs`（覆盖中文文件名/非法字符/80 字截断、3 种 scope 路径、`overview` 校验、代码块内 `##` 不误伤的章节替换/追加/前置/自动新增）。

### Task 3：配置加载、当前仓库识别与双库路由
- **文件**：
  - Create: `src/config.mjs`
  - Create: `src/library.mjs`
  - Create: `test/library.test.mjs`
- **导出接口**：
  - `loadConfig({ cwd, globalConfigPath? }): { config, warnings, localConfigPath? }`
  - `detectCurrentRepo(cwd, config): { repo, repoRoot, hasLocalWiki }`
  - `resolveLibraries({ cwd, config }): { global, local?, activeRepos }`
  - `resolveWriteTarget({ scope, lib, cwd, config }): { libKind, rootDir, cacheDir, relDir }`
  - `initLocalWiki(repoRoot, { repo?, configOverrides? }): { configPath, gitignorePath }`
- **关键实现**：
  - 三层配置合并（项目 `<repo>/.wiki/config.json` > `~/.pi/agent/pi-wiki.json` > 默认值），JSON 损坏回退默认值并返回警告；
  - 全局库缓存目录 `<globalRoot>/.wiki/`，随仓库缓存目录 `<repo>/.wiki/.cache/`；
  - 默认统一写入全局库；未初始化 `.wiki/config.json` 时传 `lib: "local"` 显式拒绝并提示运行 `/wiki init-local`，不静默建目录；
  - 支持 `repoAliases` 归一化与 `knownDomains` 提示。
- **验证**：`node --test test/library.test.mjs`（覆盖三层覆盖、损坏配置降级、git 仓检测、默认不污染业务仓、显式 `initLocalWiki` 后路由生效）。

### Task 4：增强型索引 v2 与增量重建
- **文件**：
  - Create: `src/index-store.mjs`
  - Create: `test/index-store.test.mjs`
- **导出接口**：
  - `tokenize(text): string[]`、`buildBodyTerms(body, maxTerms?): { bodyLen, bodyTerms }`
  - `loadOrRefreshIndex(libRoot, { libKind, exclude, cacheDir }): { index, stats }`
  - `saveIndexAtomic(indexPath, index): void`
- **关键实现**：
  - `index.json` v2 结构：`version: 2`、`docCount`、`avgBodyLen`、`entries`、`repoBackrefs`（按 `repo` 反向聚合所有关联的 `domains/` 条目）、`activeTasks`（扫描 `workspace/active/*/*-任务卡.md`）；
  - 缓存 `overview` 专属字段：`role`、`capabilities`、`localPath`、`dependsOn`；
  - 按 `(mtimeMs, size)` 复用未变记录；支持延迟建子目录的 `repos/<repo>/_overview.md` 单文件扫描；
  - 原子写回（临时文件 + `rename`）；损坏或 `version !== 2` 时自动全量重建。
- **验证**：`node --test test/index-store.test.mjs`（覆盖首次全量建索引、二次零重读增量复用、修改/删除更新、`repoBackrefs` 聚合、单文件依赖名片扫描、索引损坏自动恢复）。

### Task 5：多维检索（BM25 + 跨仓 `codePath` + `entities` + `capabilities`）
- **文件**：
  - Create: `src/search.mjs`
  - Create: `test/search.test.mjs`
- **导出接口**：
  - `matchCodePath(entryPaths, queryCodePaths, entryScope, currentRepo): { matched, kind, score }`
  - `searchEntries(indexes, params): { results, total, warnings }`
  - `findSimilarEntries(indexes, candidate, { threshold, limit }): SimilarHit[]`
- **关键实现**：
  - 纯内存计算混合分：`entities`/`tickets`（+12）、`paths`（支持 `<repo>:<glob>` 精确 +12 / glob +8 / 同目录 +4）、`title`/`aliases`（精确 +10 / 包含 +6）、`capabilities`（每词 +5 封顶 10）、`tags`/`scope`/`repos`、`headings`、`summary`、正文 BM25（`k1=1.2, b=0.75`）；
  - 当前仓库亲和加权（×1.25）；常青条目（`evergreen: true` 或 `overview`/`decision`）不衰减，非常青温和衰减 `0.7 + 0.3 * exp(-Δ/365)`；`deprecated` ×0.25 并返回 `supersededBy` 提示；
  - 仅对最终 Top-K 命中条目读盘抽取上下文片段（最多 3 段，每段前后 80 字符并标注所属 `## 章节名`）；
  - 支持 `includeActiveTasks: true` 检索 `workspace/active/` 文档。
- **验证**：`node --test test/search.test.mjs`（覆盖 3 仓打标跨仓路径 `<repo>:<path>` 匹配、表名/ONS Tag `entities` 登顶、搜“多维表 变更事件”命中 `bytenew-biztable` `capabilities`、BM25 抑制高频泛词、常青不衰减、`deprecated` 降权与替代提示）。

### Task 6：查询、跨范围双链/反链与项目上下文组装
- **文件**：
  - Create: `src/query.mjs`
  - Create: `test/query.test.mjs`
- **导出接口**：
  - `resolveLinkTarget(ref, fromEntry, indexes): { status: "found" | "missing" | "ambiguous", target?, candidates? }`
  - `listEntries(indexes, filters): EntrySummary[]`
  - `getEntry(indexes, { path?, title?, scope?, lib?, section?, follow? }): EntryDetail`
  - `getStatus(indexes, { cwd, config }): StatusReport`
  - `buildSessionContext(indexes, { currentRepo, config }): { text, stats } | null`
- **关键实现**：
  - 联合视图双链解析优先级与反链计算（零额外扫盘，附带 `summary`）；
  - `listEntries` 支持 `role` 过滤（速查 `dependency` 依赖项目通讯录）；
  - `buildSessionContext` 为 `before_agent_start` 组装严格限长（≤300 tokens）文本：本仓 `_overview.md` 摘要 + 上下游依赖雷达（来自 `depends_on`）+ 本仓活跃任务 + 最相关本仓与跨仓 `domains/` 核心条目。
- **验证**：`node --test test/query.test.mjs`（覆盖跨范围双链解析与歧义提示、反链摘要、按章节读取、`buildSessionContext` 含依赖雷达与活跃任务且控制字符预算）。

### Task 7：MOC（`_overview.md` 双向聚合、`_index.md` 通讯录）与 `_log.md`
- **文件**：
  - Create: `src/moc.mjs`
  - Create: `test/moc.test.mjs`
- **导出接口**：
  - `refreshOverviewAutoIndex(libRoot, scope, index, { createIfMissing? }): { updated, path }`
  - `refreshGlobalIndexMd(globalRoot, index): { path }`
  - `appendLogEntry(globalRoot, { action, scope, targetPath, title, reason? }): void`
  - `syncAllAffectedMocs(libRoot, affectedScopes, index, config): string[]`
- **关键实现**：
  - 严格只替换 `<!-- pi-wiki:auto-index:start --> ... <!-- pi-wiki:auto-index:end -->` 区间，绝不破坏手写区；
  - `repos/<r>/_overview.md` 自动生成「关联的跨仓业务（domains）」聚合区块；
  - `_index.md` 按「当前活跃任务 → 业务域 → 项目通讯录（按 `role` 分主力项目 / 依赖与参考项目，含定位/能力/本地路径）→ 通用知识 → 最近 15 条变更」渲染。
- **验证**：`node --test test/moc.test.mjs`（验证手写区 100% 保留、单仓 `_overview.md` 跨仓业务聚合、`_index.md` 项目通讯录分组、`_log.md` 追加格式）。

### Task 8：结论态写入、防碎片查重、按章节更新与作用域升格
- **文件**：
  - Create: `src/save.mjs`
  - Create: `test/save.test.mjs`
- **导出接口**：
  - `saveEntry(params, env): SaveResult`
  - `updateEntry(params, env): UpdateResult`
  - `rewriteWikilinksAcrossLibrary(libRoot, renames, index): { modifiedFiles }`
- **关键实现**：
  - `saveEntry`：参数校验 → 精确冲突检查 → 相似度查重（命中返回 `similar_found` 与候选摘要/章节，`ignoreSimilar: true` 放行）→ 原子写盘（延迟创建所需目录，依赖项目只建 `repos/<r>/` 不建多余空目录）→ 刷新索引/MOC/日志；
  - `updateEntry`：`expectedMtimeMs` 乐观锁 → frontmatter 局部合并（保留未知字段、刷新 `updated`）→ 正文按 `section`/`sectionMode` 或 `append` 或全量更新 → 若 `scope`/`type`/`title` 变化则安全移动并调用 `rewriteWikilinksAcrossLibrary` 同步重写全库双链与关联字段 → 若 `status` 改为 `deprecated` 且传 `supersededBy` 则校验目标并补齐双向关联。
- **验证**：`node --test test/save.test.mjs`（覆盖相似查重拦截与放行、按章节局部更新、乐观锁冲突拒绝、单仓条目升格到 `domain:voc-tagging` 后全库双链自动更新、废弃替代链）。

### Task 9：治理引擎（L001–L020）、安全备份与双链同步修复
- **文件**：
  - Create: `src/lint.mjs`
  - Create: `test/lint.test.mjs`
- **导出接口**：
  - `lintLibraries(env, { lib?, scope?, type?, fix? }): { issues, fixed, backupDir?, summary }`
- **关键实现**：
  - 完整实现设计 §9 的全部规则 L001–L020：
    - L001–L012：结论态字段/目录/状态/日期/YAML/文件名/双链/重名/空正文/过期/孤儿；
    - L013–L016：`workspace/active/` 与 `workspace/archive/YYYY-MM/` 目录命名、任务卡校验、已归档悬空引用、滞留 active 的已结项任务；
    - L017–L020：缺 `summary`、废弃无 `superseded_by`、字面 `paths` 或 `local_path` 失效、缺 `_overview.md`（单文件依赖项目名片完全合法不告警）；
  - `fix: true` 执行前先将全部待修改与受双链影响文件备份至 `<cacheDir>/backup/<timestamp>/`，复用 `rewriteWikilinksAcrossLibrary` 同步重写双链，最后重建索引与 MOC。
- **验证**：`node --test test/lint.test.mjs`（逐条构造 L001–L020 触发用例 + 验证 `fix: true` 后备份完整、双链不断裂、重跑 lint 问题清零）。

### Task 10：模板、Skill、CLI 薄壳与 M1 端到端验收（M1 收口）
- **文件**：
  - Create: `templates/{overview,repo-card,task-card,design,decision,howto,reference,incident,note}.md`
  - Create: `skills/{wiki-query,wiki-write}/SKILL.md`
  - Create: `scripts/wiki-{index,search,lint}.mjs`
  - Create: `test/m1-e2e.test.mjs`
- **验收标准（M1 Gate）**：
  - 运行 `node --test test/*.test.mjs` 全绿；
  - `m1-e2e.test.mjs` 在临时目录完整跑通：建立 `bytenew-biztable` 单文件依赖名片 + 3 仓跨项目打标主设计（`domains/voc-tagging/`）+ 单仓文档（`repos/bytenew-smartscene/`）→ 检验 CLI 索引/检索/代码路径召回/依赖功能反查/按章节更新/MOC 聚合/lint 修复归零。

---

## M2：任务工作区与 Wiki 接管核心（Tasks 11–12）

> **阶段目标**：完整实现「自动建档与过程托管 → 结项四动作收敛与封存 → 历史只读吸收」的核心引擎与事务回滚保障。

### Task 11：任务工作区托管（`workspace/active/` 自动建档、续写与互链）
- **文件**：
  - Create: `src/task.mjs`
  - Create: `scripts/wiki-task.mjs`
  - Create: `skills/wiki-task/SKILL.md`
  - Create: `test/task.test.mjs`
- **导出接口**：
  - `allocateTaskId(globalRoot, taskName, dateStr?): { taskId, dirPath }`（扫 `active/` + `archive/<YYYY-MM>/`，`mkdir` 无 `-p` 原子防撞名，满 99 报错）
  - `writeTaskDoc(params, env): { taskId, taskDir, cardPath, docPath, created, status }`
  - `listTasks(globalRoot, { status?, repo?, domain? }): TaskSummary[]`
  - `getTask(globalRoot, taskId): TaskDetail`
- **关键实现**：
  - `writeTaskDoc` 幂等一键完成：无 `taskId` 时自动取号建目录、生成 `<任务名>-任务卡.md`；已有 `taskId` 时原地写入或按 `section` 更新 `<任务名>-设计.md` / `<任务名>-计划.md` / `<任务名>-调研.md` / `<任务名>-验证.md`；
  - 自动维护任务卡 `docs`/`repos`/`entities`/`tickets`/`status`（`design`→`designing`，`plan`→`planned`）以及设计与计划之间的双向 `[[wikilink]]`；
  - 刷新索引 `activeTasks` 与 `_index.md` 活跃任务区。
- **验证**：`node --test test/task.test.mjs`（覆盖同日递增取号与撞名重试、满 99 报错、先写 design 再续写 plan 自动复用目录与互链、按章节原地改稿不留 v2、检索默认隔离 `workspace/`）。

### Task 12：结项四动作收敛、封存、`/wiki-absorb` 与事务回滚（M2 收口）
- **文件**：
  - Create: `src/close.mjs`
  - Create: `test/close.test.mjs`
- **导出接口**：
  - `previewTaskClose({ taskId?, sourcePath? }, env): ClosePreview`
  - `applyTaskClose({ taskId?, sourcePath?, actions, cancel?, readonlySource? }, env): CloseResult`
- **关键实现**：
  - `previewTaskClose`：读取任务目录正文（或外部历史 `sourcePath`，如旧 `Atlas/tasks/...` / `07-Tech/...`），结合目标 `domain`/`repos` 现有 Wiki 条目，输出推荐的 `merge`（附相似既有条目与章节）/ `create` / `supersede` / `skip` 候选清单；
  - `applyTaskClose`：
    - 先备份全部受影响的既有条目；
    - 依次执行 `merge`（走 `updateEntry`）、`create`（走 `saveEntry`）、`supersede`（标记旧条目 `deprecated` 并建立互链）、`skip`（仅记录不写 Wiki），自动追加 `sources` 与 `tickets`；
    - 非 `readonlySource` 时将任务目录原子移至 `workspace/archive/<YYYY-MM>/<taskId>`，更新任务卡 `status: archived` 并回填 `promoted_to`（取消模式 `cancel: true` 标 `cancelled` 移入归档）；
    - `readonlySource: true`（`/wiki-absorb`）严守只读边界，绝不修改/移动原历史文件；
    - **全回滚**：任意一步抛错时，自动删除本次新建文件、还原被修改的既有文件、将已移动任务目录移回 `workspace/active/`。
- **验收标准（M2 Gate）**：`node --test test/task.test.mjs test/close.test.mjs` 全绿，覆盖全部四动作、取消任务、`/wiki-absorb` 只读保证以及注入 IO 异常触发全回滚验证。

---

## M3：pi 1.10.0 扩展适配与日常闭环（Tasks 13–14）

> **阶段目标**：将全部核心能力以薄适配层接入 pi 1.10.0，实现工具调用、`/wiki` 命令、会话任务绑定、缓存友好上下文注入与克制提醒，并完成实机联调。

### Task 13：pi 1.10.0 扩展实现（`extensions/wiki/index.ts`）
- **文件**：
  - Create: `extensions/wiki/index.ts`
  - Create: `test/extension-smoke.test.mjs`
- **实现清单**（严格对齐已核验的 pi 1.10.0 API）：
  - 导出默认工厂 `export default function (pi: ExtensionAPI)`，工厂内不启动后台资源；
  - 注册 11 个工具（TypeBox schema）：`wiki_search`、`wiki_get`、`wiki_list`、`wiki_save`、`wiki_update`、`wiki_lint`、`wiki_status`、`wiki_task_write`、`wiki_task_list`、`wiki_task_close_preview`、`wiki_task_close_apply`；
  - 注册 `/wiki` 命令支持 7 个子命令：`search`、`overview`、`tasks`、`lint [--fix]`、`status`、`open`、`init-local`；
  - `session_start` / `session_shutdown`：初始化/清理会话计数，并从 `ctx.sessionManager` 读取 `pi-wiki-task` 条目恢复当前绑定的活跃 `taskId`；`wiki_task_write` 建档时调用 `pi.appendEntry("pi-wiki-task", { taskId })` 持久化绑定；
  - `before_agent_start`：调用 `buildSessionContext`，写入 `event.systemPromptOptions.sections["pi-wiki"]`（仅在索引变化或首次运行时更新，利用 pi section diff 保护 Prompt Cache）；
  - `tool_call`：统计 `totalToolCalls`、`devToolCalls`、`wikiWritten`；开启 `guardRepoDocsWrite` 时对向业务仓 `docs/plans/`、`docs/specs/` 写入发出一次性软提示；
  - `agent_settled`：满足全部去抖条件后通过 `ctx.ui.notify(..., "info")` 发温和提醒。
- **验证**：`test/extension-smoke.test.mjs` 使用 mock `ExtensionAPI` 验证全部 11 工具注册、命令分发、会话绑定恢复、`before_agent_start` section 注入与 `agent_settled` 去抖触发逻辑。

### Task 14：6 个 Prompt 模板与 pi 1.10.0 实机验证（M3 收口）
- **文件**：
  - Create: `prompts/wiki-task.md`
  - Create: `prompts/wiki-finish.md`
  - Create: `prompts/wiki-absorb.md`
  - Create: `prompts/wiki-save.md`
  - Create: `prompts/wiki-review.md`
  - Create: `prompts/wiki-onboard.md`（支持 `--lite <本地仓库路径>` 极速建依赖项目名片）
- **验收标准（M3 Gate）**：
  - 使用独立临时全局库路径，通过 `pi -e /Users/lg/workspace/pi-wiki` 实机加载验证：无 TS/jiti 加载错误，`/wiki status`、`/wiki tasks`、工具注册、skills 与 prompts 均正常发现并可调用。

---

## M4：全链路回归、Obsidian 验收与交付收口（Tasks 15–16）

> **阶段目标**：模拟真实多仓研发场景端到端回归，核验 Obsidian 渲染与双链体验，补齐文档，达到可投入日常使用的发布标准。

### Task 15：多仓全生命周期端到端回归测试
- **文件**：
  - Create: `test/full-lifecycle.test.mjs`
- **回归剧本**（纯 `os.tmpdir()` 隔离）：
  1. 建依赖项目名片 `bytenew-biztable` + 主力仓 `bytenew-smartscene`（声明 `depends_on: [bytenew-biztable]`）；
  2. 在 `bytenew-smartscene` 开工：调用 `wiki_task_write` 依次写「打标链路升级」设计与实施计划 → 验证 `workspace/active/` 自动建档、任务卡互链、`before_agent_start` 上下文含依赖雷达与活跃任务；
  3. 结项调用 `previewTaskClose` + `applyTaskClose`：`create` 跨 3 仓主设计到 `domains/voc-tagging/design/` + `merge` 规则更新到已有文档 + `skip` 计划步骤 → 验证原任务移入 `workspace/archive/YYYY-MM/`、`promoted_to` 与 `sources` 双向可查、3 个仓的 `_overview.md` 均自动聚合该跨仓设计；
  4. 模拟 `/wiki-absorb` 只读吸收一份旧 `Atlas` 样式文档 → 验证原文件字节未变；
  5. 运行 `wiki_lint` 确认全库 0 error / 0 warning。

### Task 16：README 与 Obsidian 实机验收（M4 收口）
- **文件**：
  - Create: `README.md`（安装方式 `pi install /Users/lg/workspace/pi-wiki`、全局库初始化、日常工作流速查、配置说明、与 Obsidian 及历史知识库共存指南）
- **验收标准（M4 Gate）**：
  - 全套 `node --test test/*.test.mjs` 100% 通过；
  - 用 Obsidian 打开测试样例库核验：文件树清晰（`workspace/active`、`domains/`、`repos/`、`global/`）、YAML Properties 无告警、双链与 `_overview.md` 聚合区、`_index.md` 项目通讯录渲染正常；
  - 确认真实 `/Users/lg/workspace/Knowledge-Library/pi-wiki` 未被测试污染。

---

## 里程碑交付总览

| 里程碑 | 包含任务 | 核心产出 | 门禁验收 |
|---|---|---|---|
| **M1** | Task 1–10 | 结论态核心引擎 + CLI + 模板 + 2 个 Skill | `node --test` 全绿 + M1 多仓端到端夹具验收通过 |
| **M2** | Task 11–12 | 任务工作区托管 + 四动作收敛 + 只读吸收 + 回滚 | 任务/归档/回滚全套单测通过 |
| **M3** | Task 13–14 | pi 1.10.0 扩展 + 11 工具 + `/wiki` + 6 Prompt | mock 冒烟 + `pi -e` 实机加载验证通过 |
| **M4** | Task 15–16 | 全生命周期回归 + README + Obsidian 核验 | 全量回归 + lint 归零 + Obsidian 渲染正常 |
