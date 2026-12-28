# pi-wiki 详细设计（v3 · 日常开发全生命周期知识库定稿）

- **日期**：2026-12-20
- **状态**：已定稿（待产出实施计划并实施）
- **基线文档**：`Knowledge-Library/Atlas/tasks/20261220-02-pi-wiki知识库/pi-wiki知识库设计.md`（v1）
- **目标运行时**：Node.js v22+（纯 ESM 零第三方依赖核心）+ pi 1.10.0（TypeScript 薄扩展层）

---

## 0. 定位、核心闭环与架构演进

### 0.1 定位与要解决的核心问题

`pi-wiki` 是一个面向**日常多仓研发**的本地知识库 pi 包，在 **Obsidian（人类阅读/维护）** 与 **pi 会话（Agent 读写/协作）** 之间建立「**过程自动托管 → 结项收敛接管 → 长期活知识反哺**」的完整闭环。

它在现有研发体系中的清晰定位：

```text
[ 过程工作区：pi-wiki/workspace/ ]    → 自动接管日常任务的设计、计划、调研与证据（替代旧 Atlas/tasks）
                 ↓  结项四动作收敛（merge / create / supersede / skip）
[ 活知识真相：pi-wiki/{domains,repos,global}/ ] → 永远反映当前生效的业务设计、ADR、表/接口契约、SOP 与踩坑
                 ↕  通过 repos / paths / entities 双向锚定
[ 代码与导航：目标代码仓 + 14-Project-Graph ]    → 回答“代码入口和静态接线在哪”
```

- **本版要做**：
  1. **过程态任务工作区**：写设计/实施计划时自动建目录、自动取号、自动绑定当前会话，避免文档散落进业务代码仓或命名失控；
  2. **Wiki 结项接管**：任务完成后按 `merge` / `create` / `supersede` / `skip` 四动作将有效结论收敛进正式 Wiki，原任务封存至 `workspace/archive/YYYY-MM/` 并建立双向溯源；
  3. **多仓跨项目组织与轻量项目名片**：`domains/`（跨 ≥2 仓业务域）+ `repos/`（主力单仓与依赖项目名片，子目录延迟创建）+ `global/`（通用技术），配合 `repos` / `paths` / `entities` / `capabilities` 反向索引，写一份主设计多仓可见，同时为上下游依赖项目建立极简名片便于按功能找项目调研；
  4. **高信噪比检索与低摩擦维护**：增强型索引 v4（纯内存 BM25 + 代码路径特异性/实体/模块精准召回）、写前相似查重、按 `##` / `###` 章节局部更新、自动维护 `_overview.md` / `_index.md` / `_log.md`；
  5. **无缝接入 pi 会话**：`before_agent_start` 低成本缓存友好注入、开发活动里程碑提醒、带全库双链同步重写的 `wiki_lint --fix`、历史旧文档按需吸收（`/wiki-absorb`）。
- **本版不做**：不经确认全自动覆盖正式 Wiki、向量数据库/远程语义检索服务、复杂自定义 TUI 面板、历史 8,000+ 旧文档的一次性强制迁移。

### 0.2 v1 → v3 核心升级对照

| 维度 | v1 设计 | v3 定稿方案 |
|---|---|---|
| **与任务文档的关系** | 附录式平行 `tasks/`，强制“每篇 1 拆 2” | **一等公民生命周期**：`workspace/active/` 自动建档托管 → `/wiki-finish` 四动作收敛接管 → `workspace/archive/YYYY-MM/` 封存 |
| **目录组织与跨仓** | 按 6 个 `type` 扁平存放，仅单 `project` 字段 | 三区清晰分治：`domains/<域>/`（跨仓主设计）+ `repos/<仓>/`（单仓专属）+ `global/`（通用）；`repos` 数组反向绑定，写一份多仓自动可见 |
| **双库默认策略** | 匹配当前项目即默认写 `<project>/.wiki/` | **默认统一写全局库**（不脏业务仓）；随仓 `.wiki/` 仅经 `/wiki init-local` 显式启用，缓存置 `.wiki/.cache/` |
| **项目/域总览（MOC）** | 无入口页，靠盲搜或全量 `wiki_list` | 每域/每仓配 `_overview.md`（手写区 + 自动索引区；单仓页自动聚合“参与的跨仓业务”，并支持**轻量依赖项目名片**仅存单文件）+ 全局 `_index.md`（含项目通讯录）+ `_log.md` |
| **开发元数据与检索** | 索引无正文信息，全盘读文；全条目 180 天衰减 | 新增 `summary`、`aliases`、`repos`、`paths`（支持 `<repo>:<path>`）、`entities`（表/ONS/API）、`tickets`、`evergreen`、`supersedes`/`superseded_by` 及 `overview` 专属 `role`/`capabilities`/`local_path`/`depends_on`；内存 BM25 + 路径/实体/功能召回，常青不衰减 |
| **写入与更新流** | 仅精确重名检查；仅整篇覆盖或文末追加 | 写前**相似条目查重**；`wiki_update` 支持**按 `## 章节` 局部更新** + `expectedMtimeMs` 乐观锁 + 跨目录升格自动重写双链 |
| **会话开发闭环** | 仅结束时 `agent_settled` 提醒 | 新增 `before_agent_start` 轻量注入（本仓概览 + 跨仓关联条目 + 进行中任务，基于 pi 1.10.0 `systemPromptOptions.sections` 缓存友好）+ 会话任务持久化绑定 |
| **治理与历史过渡** | `fix` 改名不同步双链；未考虑旧文档吸收 | `wiki_lint --fix` 备份并**全库同步重写双链**；新增 L017–L020；提供 `/wiki-absorb` 按需只读吸收旧 `Atlas`/`07-Tech`/`11-SOP` 精华 |

---

## 1. 组成与边界

| 部分 | 位置 | 归属 | 说明 |
|---|---|---|---|
| 包资源 | `pi-wiki/`（本地路径安装或 npm/git 包） | 随包 git 版本化 | 核心模块、扩展、skill、prompt、模板、脚本 |
| 全局库（主库） | 默认 `/Users/lg/workspace/Knowledge-Library/pi-wiki/` | 独立 git 库 | 日常开发主知识库与任务工作区，Obsidian 直接打开 |
| 项目随仓库（可选） | `<repo>/.wiki/`（显式启用时） | 随项目仓库 | 团队/开源仓随仓共享知识，按需开启 |
| 运行期缓存 | 全局库 `<globalRoot>/.wiki/`；随仓库 `<repo>/.wiki/.cache/` | 不入版本库（gitignore） | `index.json` 缓存与最近一次自动修复/归档备份 `backup/` |

**硬边界**：
- 只读写授权知识库目录，**不修改业务仓库源码**，**不触碰 `.obsidian/`**，**不在未显式启用的业务仓库内创建 `.wiki/`**。
- 历史目录（如 `Knowledge-Library/Atlas/`、`Athena/`、`01-Requirements` ~ `12-Projects`）默认为**只读参考源**，仅在用户主动触发 `/wiki-absorb` 时读取提炼，绝不原地修改或删除历史目录文件。

---

## 2. 目录与文件约定

### 2.1 包结构

```text
pi-wiki/
├── package.json
├── README.md
├── docs/
│   └── design.md                    # 本设计文档
├── src/                             # 核心逻辑，纯 Node ESM，零第三方依赖
│   ├── frontmatter.mjs              # YAML 子集解析与无损序列化（兼容 Obsidian Properties）
│   ├── entry.mjs                    # 条目模型、scope/repos/paths/entities 校验、文件名与章节编辑
│   ├── config.mjs                   # 全局/项目配置加载、knownDomains 与 repoAliases 解析
│   ├── library.mjs                  # 双库定位、作用域路径映射与当前仓库识别
│   ├── index-store.mjs              # 增强索引（v6）：entries + repoBackrefs + activeTasks + rawSources 增量重建
│   ├── raw.mjs                      # Layer 1 不可变 raw/ 扫描与吸收状态追踪 + Layer 3 库级可共演化 _schema.md
│   ├── insights.mjs                 # Karpathy 语义图谱线索（潜在矛盾候选、缺失双链、待合成跨仓域页、知识缺口）
│   ├── search.mjs                   # 分词、BM25、跨仓 codePath glob 特异性、entity/module 匹配与片段抽取
│   ├── query.mjs                    # list / get / status / context（含预算裁剪、全库双链与反链解析、健康预警）
│   ├── save.mjs                     # 写入、相似查重、按章节更新、乐观锁、scope 升格与双链重写
│   ├── moc.mjs                      # domains/repos _overview.md、_index.md 与 _log.md 自动维护
│   ├── lint.mjs                     # L001–L028 检查、自动修复、双链同步重写与备份
│   ├── gc.mjs                       # 健康巡检与可恢复回收站（.wiki/trash/YYYY-MM/）治理
│   ├── scan.mjs                     # 零依赖只读代码仓静态扫描（Python/Java/Node-TS/Go + Git 增量/no-op）
│   ├── grounding.mjs                # 概览枢纽文件 SHA-256 防漂移边车记录与校验
│   ├── task.mjs                     # workspace/active 任务自动建档、取号、续写、状态流转与清单
│   ├── close.mjs                    # 任务结项收敛（merge/create/supersede/skip）、封存、raw/与历史只读吸收及事务回滚
│   ├── commands.mjs                 # 单入口 /wiki <子命令> 解析、智能目标归一、Tab 自动补全与 6 大 AI 工作流模板派发
│   ├── usage.mjs                    # 纯本地使用日志（.wiki/usage.jsonl 自动滚动）与 /wiki stats 效果评估统计
│   └── runtime.mjs                  # 工具调度、会话任务绑定、上下文注入、Markdown/raw 写护栏与统一 /wiki 命令
├── extensions/wiki/index.ts         # 14 个工具 + 统一 /wiki 命令（含自动补全）+ 上下文注入 + 会话任务绑定 + 护栏与提醒
├── skills/
│   ├── wiki-task/SKILL.md           # 任务设计/计划自动落库、过程托管与结项接管规约
│   ├── wiki-write/SKILL.md          # 结论态写入、跨仓归属判断、更新优先与元数据规约
│   └── wiki-query/SKILL.md          # 检索、代码路径/实体召回与引用规约
├── templates/
│   ├── prompts/                     # 6 个内部 AI 工作流模板（由 /wiki <ask|save|finish|ingest|onboard|clean> 派发，不污染顶层 /）
│   │   ├── ask.md
│   │   ├── save.md
│   │   ├── finish.md
│   │   ├── ingest.md
│   │   ├── onboard.md
│   │   └── clean.md
│   ├── overview.md
│   ├── repo-card.md                 # 依赖/上下游项目的轻量名片模板（约 30 行）
│   ├── task-card.md
│   ├── design.md
│   ├── decision.md
│   ├── howto.md
│   ├── reference.md
│   ├── incident.md
│   └── note.md
├── scripts/                         # 纯 CLI 薄壳，复用 src/
│   ├── wiki-index.mjs
│   ├── wiki-search.mjs
│   ├── wiki-lint.mjs
│   ├── wiki-task.mjs
│   └── wiki-scan.mjs
└── test/                            # node:test 单元测试与端到端夹具
```

`package.json` 显式声明 pi 资源，运行时零第三方依赖（`@earendil-works/pi-coding-agent` 与 `typebox` 仅列在 `peerDependencies` 且版本为 `"*"`）：

```json
{
  "name": "pi-wiki",
  "version": "0.1.0",
  "type": "module",
  "keywords": ["pi-package"],
  "pi": {
    "extensions": ["./extensions"],
    "skills": ["./skills"]
  },
  "peerDependencies": {
    "@earendil-works/pi-coding-agent": "*",
    "typebox": "*"
  }
}
```

### 2.2 全局库布局（默认主库）

```text
<全局库根>/                                    # 默认 /Users/lg/workspace/Knowledge-Library/pi-wiki/
├── _index.md                                  # 自动维护：待吸收 raw + 活跃任务 + 业务域 + 仓库 + 通用知识 + 全量条目目录 + 最近更新
├── _log.md                                    # 追加写入：正式知识变更流水（Karpathy 可 grep 标题格式 + 同日微调折叠）
├── _schema.md                                 # 可选（/wiki init-schema）：库级可共演化 Schema（业务域词典、术语与协作规约）
├── raw/                                       # 【不可变原料层】外部文章、PRD、RFC、会议纪要、评测原件与附件（Agent 只读，/wiki-ingest 吸收）
├── workspace/                                 # 【过程态】Wiki 统一接管的任务工作区（默认不进主检索）
│   ├── active/                                # 当前进行中任务（Obsidian 一眼看清手头工作）
│   │   └── 20261220-01-中差评跟踪投诉人字段变更/
│   │       ├── 中差评跟踪投诉人字段变更-任务卡.md
│   │       ├── 中差评跟踪投诉人字段变更-设计.md
│   │       ├── 中差评跟踪投诉人字段变更-计划.md
│   │       └── evidence/                      # 日志、截图、验收数据（按需）
│   └── archive/                               # 已结项/已取消任务快照（按年月自动归档）
│       └── 2026-12/
│           └── 20261217-04-中差评跟踪投诉人字段变更/
├── domains/                                   # 【结论态】跨 ≥2 仓的粗粒度业务域知识
│   └── voc-tagging/
│       ├── _overview.md                       # 域总览（手写区 + 域内自动索引区）
│       ├── design/
│       ├── decision/
│       ├── howto/
│       ├── reference/
│       ├── incident/
│       ├── note/
│       └── assets/
├── repos/                                     # 【结论态】主力单仓文档 & 依赖项目轻量名片（子目录按需延迟创建）
│   ├── bytenew-biztable/                      # 依赖/上下游项目：仅需 1 个 _overview.md，不建空子目录
│   │   └── _overview.md                       # 轻量项目名片（定位 / 核心能力 / 调研触发场景 / 本地路径）
│   └── bytenew-smartscene/                    # 主力开发项目：按需拥有子目录，自动聚合跨仓业务
│       ├── _overview.md                       # 仓总览（手写区 + 本仓索引 + 参与的跨仓业务自动聚合区）
│       ├── design/
│       ├── decision/
│       ├── howto/
│       ├── reference/
│       ├── incident/
│       ├── note/
│       └── assets/
├── global/                                    # 【结论态】跨项目通用技术知识与 SOP
│   ├── design/
│   ├── decision/
│   ├── howto/
│   ├── reference/
│   ├── incident/
│   ├── note/
│   └── assets/
├── .gitignore                                 # 忽略 .wiki/
└── .wiki/                                     # 运行期缓存与备份（gitignore）
    ├── index.json
    └── backup/
```

### 2.3 项目随仓库布局（可选，按需开启）

仅当项目根目录下显式存在 `<repo>/.wiki/config.json`（通过 `/wiki init-local` 创建）时启用随仓模式：

```text
<repo>/.wiki/
├── config.json                                # 显式启用标记与项目级配置
├── _overview.md
├── design/
├── decision/
├── howto/
├── reference/
├── incident/
├── note/
├── assets/
├── .gitignore                                 # 忽略 .cache/
└── .cache/                                    # 运行期缓存与备份（gitignore）
    ├── index.json
    └── backup/
```

> 随仓库默认只承载本仓需随 Git 共享的结论态文档；跨仓任务工作区仍统一收口在全局库 `workspace/`（也支持通过配置在随仓库启用独立工作区）。

### 2.4 文件命名、归属判断与唯一键

- **归属判断口诀（唯一真源，绝不复制多份）**：
  1. 只涉及单个代码仓 → `scope: "repo:<repo>"`，落盘 `repos/<repo>/<type>/`；
  2. 涉及 ≥2 个代码仓的端到端业务设计/契约/规则 → `scope: "domain:<domain>"`，落盘 `domains/<domain>/<type>/`，通过 `repos: [A, B, C]` 绑定全部关联仓库；仅当单仓内部实现极其复杂时，才按需在 `repos/<repo>/design/` 拆出单仓子文档并双向链接；
  3. 跨项目通用规范/工具 SOP → `scope: "global"`，落盘 `global/<type>/`。
- **普通条目命名**：`<标题>.md`，保留中文，日期只存 frontmatter；去除 `/ \ : * ? " < > |` 与控制字符，连续空白转 `-`，首尾空白/点号去除；上限 80 字符，超长截断加 `-<created>`。
- **任务文档命名**：`<任务名>-任务卡.md`、`<任务名>-设计.md`、`<任务名>-计划.md`、`<任务名>-调研.md`、`<任务名>-验证.md`（带任务名前缀，避免 Obsidian 快速切换出现大量同名 `design.md`）。
- **逻辑唯一键**：`(lib, scope, type, title)`。不同业务域、不同仓库可自由拥有同名文档（如 `鉴权设计.md`、`本地启动指南.md`），互不冲突。

---

## 3. 条目模型与跨仓元数据

### 3.1 结论态条目类型（6 常规类 + 1 入口类）

| type | 存放位置 | 用途 | 典型内容 | 默认常青 | 推荐章节（可选） |
|---|---|---|---|---|---|
| `overview` | `<scopeDir>/_overview.md` | 域/仓总览与知识地图 | 定位、技术栈、模块边界、常用入口、自动索引区 | 是 | 定位 / 架构与模块 / 常用入口 / 知识索引（自动） |
| `design` | `<scopeDir>/design/` | 方案与架构设计 | 端到端链路、模块设计、方案对比、核心流程 | 否 | 背景 / 整体链路 / 各仓职责 / 权衡与取舍 |
| `decision` | `<scopeDir>/decision/` | 架构与技术决策（ADR） | 上下文、最终决定、备选方案、后果与约束 | 是 | 上下文 / 决定 / 备选方案 / 后果 |
| `howto` | `<scopeDir>/howto/` | 操作指南与 SOP | 本地搭建、联调、构建测试、发布回滚、排查步骤 | 否 | 前置条件 / 操作步骤 / 验证方式 / 常见坑 |
| `reference` | `<scopeDir>/reference/` | 契约、表结构与业务口径 | 数据库表、ONS/MQ 事件、Dubbo/OpenAPI、配置项、术语 | 否 | 概述 / 详细定义 / 约束与口径 / 示例 |
| `incident` | `<scopeDir>/incident/` | 故障复盘与踩坑结论 | 现象、定位链路、根因、止血、长期预防 | 否 | 现象 / 排查过程 / 根因 / 处置与预防 |
| `note` | `<scopeDir>/note/` | 轻量随记与未定型调研 | 调研片段、灵感、待整理结论 | 否 | 无 |

### 3.2 结论态 Frontmatter 字段规范

| 字段 | 必填 | 类型 | 说明与校验 |
|---|---|---|---|
| `title` | 是 | string | 非空；普通条目与文件名一致 |
| `type` | 是 | enum | 上表 7 类之一，与所在目录一致 |
| `scope` | 是 | string | 唯一决定物理位置：`"global"` / `"repo:<name>"` / `"domain:<name>"`，与所在目录一致 |
| `repos` | 跨仓必填 | string[] | 仅跨仓条目或额外涉及其他仓库时持久化（单仓条目引擎自动从 `scope` 推导，落盘省略以去噪） |
| `modules` | 推荐（多模块仓） | string[] | 逻辑子模块名列表（将 `*-interfaces`/`*-service`/`*-sdk` 归并，如 `["smartscene-voc-rate", "basic-engine-traderate"]`），一等参与检索过滤与聚合标注 |
| `summary` | 推荐 | string | 1–2 句高密度摘要（建议 ≤120 字），进入索引与 MOC；缺失触发 L017 info |
| `tags` | 推荐 | string[] | 全小写连字符（非 `overview` 至少 1 个，不重复 `type`/`role`/仓库名） |
| `aliases` | 否 | string[] | 别名/缩写/英文名（对齐 Obsidian 原生 `aliases` 属性） |
| `paths` | 否 | string[] | 关联代码路径或 glob；单仓写相对路径 `src/order/**`，跨仓写 `<repo>:<path>` 如 `bytenew-smartscene:smartscene-voc-rate/src/**` |
| `entities` | 否 | string[] | 严格收紧为高辨识度跨仓契约：库表名、MQ/ONS Tag、核心 Dubbo Service / OpenAPI 名称（常规仓 ≤10 个；多模块聚合仓 `modules.length >= 4` 放宽至 15–20 个，确保每个业务子模块至少 1–2 个核心契约进索引） |
| `tickets` | 否 | string[] | 关联禅道单号/Issue 编号（如 `["69123"]`） |
| `evergreen` | 否 | boolean | 常青标记；省略时 `overview`/`decision` 默认 `true`，其余默认 `false`（仅覆盖默认值时落盘） |
| `status` | 是 | enum | `draft` / `active` / `deprecated` |
| `supersedes` | 否 | string | 本条目取代的旧条目路径或标题 |
| `superseded_by` | 否 | string | `status: deprecated` 时指向替代条目 |
| `created` | 是 | date | `YYYY-MM-DD` |
| `updated` | 是 | date | `YYYY-MM-DD`，不早于 `created` |
| `sources` | 否 | string[] | 溯源列表（如 `workspace/archive/2026-12/20261220-01-...`、`Atlas/tasks/...`、`session:...`、语雀 URL） |
| `links` | 否 | string[] | 显式关联条目（与正文 `[[wikilink]]` 合并建图） |
| `role` | 否（`overview` 专属） | enum | `primary`（主力开发）/ `dependency`（上下游依赖项目）/ `reference`（外部参考）；默认 `primary` |
| `capabilities` | 否（`overview` 专属） | string[] | 项目提供的纯业务/平台能力短语（不放框架名），高权重参与检索 |
| `stack` | 否（`overview` 专属） | string[] | 技术栈标签（如 `["java8", "dubbo", "mysql", "drds"]`），与 `capabilities` 干净剥离 |
| `local_path` | 否（`overview` 专属） | string | 本机源码绝对路径（如 `/Users/lg/workspace/bytenew-biztable`），便于 Agent 定位调研 |
| `depends_on` | 否（`overview` 专属） | string[] | 上下游依赖列表：单模块仓支持 `repo` 或精准到 `repo/module`（如 `["bytenew-biztable", "bytenew-basic-engine/basic-engine-traderate"]`）；多模块聚合仓顶层仅保留仓级关键跨仓雷达（≤5 个，优先已建档仓），精确的“谁依赖谁”下沉到各子模块正文 |

**无损保留**：所有未知字段（如自定义 Obsidian 属性 `owner`、`cssclasses`）在读取、更新与 lint 修复中一律保留。**子目录延迟创建**：依赖项目可仅包含 `repos/<repo>/_overview.md` 单文件，后续新增设计/故障条目时自动建子目录，原地平滑升级。

### 3.3 跨仓主设计示例（`domains/voc-tagging/design/评论打标端到端设计.md`）

```markdown
---
title: 评论打标端到端设计
type: design
scope: domain:voc-tagging
repos: [bytenew-smartscene, tagging-algo-service, wjb-base-rate]
summary: 评价入库后经 ONS 触发算法服务打标，结果通过 Dubbo 写回评价表并驱动中差评跟踪规则。
tags: [tagging, voc, cross-repo]
aliases: [评价打标链路, comment-tagging]
paths:
  - bytenew-smartscene:smartscene-voc-rate/src/main/java/**/TaggingConsumer.java
  - tagging-algo-service:app/pipeline/tagger.py
  - wjb-base-rate:wjb-data-rate/src/main/java/**/RateTagMapper.java
entities: [voc_order_rate, ORDER_RATE_TAG_EVENT, TaggingRpcService]
tickets: ["44505"]
status: active
created: 2026-12-20
updated: 2026-12-20
sources: [workspace/archive/2026-12/20261220-01-评论打标链路升级]
---

## 整体链路与共享契约

评价入库后发送 ONS `ORDER_RATE_TAG_EVENT` → `bytenew-smartscene` 编排调用 `tagging-algo-service` → 通过 `wjb-base-rate` 持久化标签结果。

## bytenew-smartscene（规则编排）

负责消费事件、过滤店铺白名单与幂等控制；与中差评同步约束见 [[domains/voc-rate/reference/中差评跟踪表结构与同步规则]]。

## tagging-algo-service（算法推理）

重细节见 [[repos/tagging-algo-service/design/打标模型Prompt与阈值策略]]。

## wjb-base-rate（结果落库）

...
```

### 3.4 面向大模型的项目概览 / 依赖名片示例（`repos/bytenew-biztable/_overview.md`）

无论主力项目还是依赖项目，正文均采用面向大模型消费的 **「顶部全仓共用 + 4 列模块总览 + `## 逻辑模块` → `### 物理子模块` → 结构化项目列表」** 三层结构（绝不复述 `summary`、不堆砌冗长 Java 文件路径串、严禁“待核实/未确认”占位废话、契约包与服务实现清晰分离、RPC 接口逐条列表并区分活跃与废弃，方便 `wiki_get(section)` 按逻辑模块 `##` 或物理子模块 `###` 精准读取）；依赖项目仅保留单文件，不建空子目录：

```markdown
---
title: bytenew-biztable
type: overview
scope: repo:bytenew-biztable
modules: [biztable-meta, biztable-content, biztable-route]
role: dependency
summary: 班牛元数据驱动业务工单系统，提供动态表建模、实例权限与工单内容流转能力。
tags: [biztable, ticket, metadata]
aliases: [BizTable, 简易工单, 班牛业务工单]
capabilities:
  - 动态表与字段元数据建模（应用/工作表/字段规则）
  - 租户实例生命周期与权限控制
  - 工单内容 CRUD、批量操作、提交校验与公式计算
stack: [java8, spring-boot, dubbo, mybatis-plus, mysql]
entities: [MetaAppRpcService, MetaTableRpcService, BizTableInstanceRpcService, BizTableContentAppRpcService]
local_path: /Users/lg/workspace/bytenew-biztable
status: active
created: 2026-12-20
updated: 2026-12-20
---

## 职责与边界

- **负责**：业务工单（BizTable）的动态表元数据建模、租户实例化授权、工单内容读写与批量操作、提交校验与公式计算。
- **不负责 / 相邻仓分工**：工作表通用标签与字段规则外围服务见 [[repos/bytenew-basic-engine/_overview|bytenew-basic-engine]] 的 `basic-engine-worktable`；VOC 评价业务编排见 [[repos/bytenew-smartscene/_overview|bytenew-smartscene]]。

## 公共技术与调研指南

- **统一技术栈**：Java 8、Spring Boot、Dubbo、MyBatis-Plus、MySQL；契约集中在 `biztable-interfaces`，核心实现在 `biztable-core-service`。
- **公共支撑模块**：`biztable-infrastructure`（数据库与通用设施）、`biztable-support-service`（支撑服务）。
- **代码导航与构建**：定向编译用 `mvn -pl biztable-core-service -am test-compile`（避免跑全仓）。

## 模块总览

| 逻辑模块 | 服务名 / 形态 | 一句话职责（含分流边界） | 物理子模块 |
|---|---|---|---|
| [[#biztable-meta]] | `biztable-core-service` | 应用/工作表/字段元数据与租户实例权限 | `biztable-interfaces`, `biztable-core-service` |
| [[#biztable-content]] | `biztable-core-service` | 工单内容 CRUD、批量操作、校验与公式 | `biztable-core-service` |
| [[#biztable-route]] | `biztable-bff-web` | HTTP BFF 接入与多租户路由转发 | `biztable-bff-web`, `biztable-route-service` |

## biztable-meta

> 定位与边界：维护应用/工作表/字段模型定义、租户实例化生命周期与权限控制（不含传统工作表外围标签规则）。

### biztable-interfaces（对外契约包）
- **Dubbo RPC 接口**：
  - `MetaAppRpcService`：应用元数据管理
  - `MetaTableRpcService`：工作表与字段模型定义
  - `BizTableInstanceRpcService`：租户实例授权与生命周期

### biztable-core-service（独立部署服务）
- **服务名**：`biztable-core-service`
- **数据、依赖与避坑**：
  - 上游：`bytenew-smartscene`、前端 BFF
  - 存储：MySQL 元数据表

## biztable-content

> 定位与边界：承接工单记录 CRUD、复杂查询、批量写入、提交校验与公式计算。

### biztable-interfaces（对外契约包）
- **Dubbo RPC 接口**：
  - `BizTableContentAppRpcService`：单条工单读写与提交校验
  - `BizTableContentBatchAppRpcService`：批量导入写入与公式计算

### biztable-core-service（独立部署服务）
- **服务名**：`biztable-core-service`
- **数据、依赖与避坑**：
  - 上游：`bytenew-smartscene`（中差评/评价写入工单）
  - 存储：MySQL 工单表

## biztable-route

> 定位与边界：对外提供 BFF HTTP 接入、参数与租户权限校验以及多租户路由分发。

### biztable-bff-web（HTTP BFF 网关）
- **服务名**：`biztable-bff-web`
- **HTTP 入口**：`/api/biztable/*`，经 `biztable-route-service` 路由至核心服务。

## 知识索引
<!-- pi-wiki:auto-index:start -->
_暂无活跃条目_
<!-- pi-wiki:auto-index:end -->
```

---

## 4. 配置、域治理与双库路由

### 4.1 配置文件与优先级

三层合并：**项目随仓配置**（`<repo>/.wiki/config.json`）> **全局用户配置**（`~/.pi/agent/pi-wiki.json`）> **内置默认值**。

| 键 | 默认值 | 说明 |
|---|---|---|
| `globalRoot` | `/Users/lg/workspace/Knowledge-Library/pi-wiki` | 全局库根 |
| `projectDir` | `.wiki` | 随仓库目录名 |
| `defaultWriteTarget` | `"global"` | 默认写全局库；仅当项目显式启用随仓库或路由为 `"local"` 时写随仓库 |
| `knownDomains` | `{}` | 常用粗粒度业务域词典及简介，如 `{ "voc-rate": "评价拉取与中差评跟踪", "voc-tagging": "评价与客诉打标" }`；约束 Agent 优先复用已有域 |
| `repoAliases` | `{}` | 仓库目录名/远程名到标准 repo 名的映射 |
| `repoRoutes` | `{}` | 按仓库覆盖写入目标（`"global"` / `"local"`） |
| `readonlyLegacyRoots` | `[]` | 可选只读兜底目录（如 `["/Users/lg/workspace/Knowledge-Library/07-Tech"]`），不写入、不 lint |
| `guardRepoDocsWrite` | `true` | 是否启用业务仓 Markdown 写护栏 |
| `mdGuardMode` | `"block"` | 护栏模式：`block`（拦截业务仓新建非固有 `.md`） / `warn` / `off` |
| `mdGuardAllowRepos` | `[]` | 豁免 Markdown 写护栏的仓库名白名单 |
| `mdGuardAllowPaths` | `[]` | 豁免 Markdown 写护栏的仓库相对路径 glob 白名单（如 `["docs/guide/**"]`） |
| `staleDays` | `90` | 非常青条目 L011 超期提示天数 |
| `staleTaskDays` | `14` | 活跃任务 L021 僵尸任务判定天数 |
| `staleDraftDays` | `14` | 草稿条目 L024 超期判定天数 |
| `trashDeprecatedDays` | `90` | 废弃条目 L023 建议进回收站天数 |
| `codeDriftDays` | `7` | 字面 `paths` 代码修改晚于条目 `updated` 的 L022 漂移阈值天数 |
| `maxResults` | `10` | `wiki_search` 默认返回条数 |
| `similarityThreshold` | `0.65` | `wiki_save` 写前相似条目查重阈值（设为 `1` 关闭） |
| `autoUpdateMoc` | `true` | 变更后自动刷新 `_overview.md` 与 `_index.md` |
| `autoAppendLog` | `true` | 正式条目变更后自动追加 `_log.md` |
| `autoInjectProjectContext` | `true` | `before_agent_start` 注入当前仓库关联知识与活跃任务 |
| `contextMaxEntries` | `8` | 自动注入的核心条目上限 |
| `contextMaxChars` | `900` | 自动注入区块的字符预算上限（约 ≤ 300 tokens，按优先级分层裁剪） |
| `remindEnabled` | `true` | 是否开启 `agent_settled` 里程碑/收口提醒 |
| `remindMinDevToolCalls` | `6` | 触发提醒的最小开发修改类工具调用数 |
| `remindMinTotalToolCalls` | `12` | 触发提醒的最小总工具调用数 |
| `remindMaxPerSession` | `2` | 单会话最多提醒次数 |
| `remindMinGap` | `5` | 两次提醒之间最小工具调用间隔 |
| `exclude` | `[".wiki", ".cache", ".obsidian", "node_modules", ".git", "workspace"]` | 结论态索引排除目录 |

### 4.2 当前仓库识别与写入路由

- **当前仓库识别**：`<repo>/.wiki/config.json` 中 `repo` 字段 > 向上定位 `.git` 根取目录名（经 `repoAliases` 归一化）> `path.basename(cwd)`。
- **写入路由**：
  1. 显式 `lib: "local"` → 写入 `<repo>/.wiki/`（若未初始化 `.wiki/config.json`，报错并提示运行 `/wiki init-local`，绝不静默污染业务仓）；
  2. `scope` 为 `"global"` 或 `"domain:*"` → 固定写入全局库 `global/` 或 `domains/<domain>/`；
  3. `scope` 为 `"repo:<r>"` 且该仓已配置 `"local"` 或存在 `.wiki/config.json` → 写入 `<repo>/.wiki/`；
  4. **默认情况** → 写入全局库 `repos/<r>/`。
- **读取路由**：默认联合检索「当前仓随仓库（如存在）」+「全局库全量结论态（`domains/` + `repos/` + `global/`）」，并按当前仓库亲和度加权。

---

## 5. 任务工作区与 Wiki 接管全流程（核心生命周期）

本节定义日常研发任务从「开工设计 → 编写实施计划 → 跨会话开发 → 结项收敛进 Wiki → 历史封存」的完整状态机与自动化边界。

### 5.1 任务目录与任务卡模型

所有活跃任务集中在 `workspace/active/<yyyyMMdd-NN-任务名>/`，结项或取消后整目录移至 `workspace/archive/<YYYY-MM>/<yyyyMMdd-NN-任务名>/`：

```text
workspace/active/20261220-01-中差评跟踪投诉人字段变更/
├── 中差评跟踪投诉人字段变更-任务卡.md   # 唯一状态入口（自动创建与维护）
├── 中差评跟踪投诉人字段变更-设计.md     # docType: design
├── 中差评跟踪投诉人字段变更-计划.md     # docType: plan
├── 中差评跟踪投诉人字段变更-调研.md     # docType: research（按需）
└── evidence/                            # 验收输出、截图、日志（按需）
```

- **取号规则**：扫描当日 `workspace/active/` 与 `workspace/archive/<YYYY-MM>/` 下所有 `yyyyMMdd-NN-*` 目录，取最大序号 +1（两位补零 `01`–`99`），用 `mkdir`（不加 `-p`）防并发撞名，撞名递增，满 99 报错停止。任务名 ≤20 字短语，不含空格/标点/斜线/日期前缀。
- **任务卡 Frontmatter**（由工具自动维护，人无需手填）：
  ```yaml
  ---
  task_id: 20261220-01-中差评跟踪投诉人字段变更
  title: 中差评跟踪投诉人字段变更
  kind: task                  # task | bug | spike
  status: in_progress         # designing | planned | in_progress | verifying | archived | cancelled
  domain: voc-rate            # 可选：关联业务域
  repos: [bytenew-smartscene] # 自动从 cwd 识别，可追加多个关联仓
  entities: [voc_neg_rate_track, ORDER_RATE_CHANGED]
  tickets: ["69123"]
  created: 2026-12-20
  updated: 2026-12-20
  docs:
    design: 中差评跟踪投诉人字段变更-设计.md
    plan: 中差评跟踪投诉人字段变更-计划.md
  promoted_to: []             # 结项接管后自动回填正式 Wiki 条目路径，实现双向溯源
  ---
  ```

### 5.2 四阶段自动化流程

#### 阶段 1：自动建档与会话绑定（全自动，零确认）
当用户在 pi 中要求写设计文档、出实施计划或做排查调研时，Agent 通过单一幂等工具 **`wiki_task_write`** 完成落盘：
1. **自动解析目标任务**：
   - 若入参指定 `taskId` → 使用该任务；
   - 否则若当前会话已绑定活跃任务（存在扩展内存并经 `pi.appendEntry("pi-wiki-task", ...)` 持久化，`/resume` 自动恢复）→ 直接复用；
   - 否则自动取号、在 `workspace/active/` 建目录、生成 `<任务名>-任务卡.md` 并绑定到当前会话！
2. **自动写入与互链**：
   - 按 `docType`（`design` / `plan` / `research` / `verify` / `report`）写入对应文件（支持整篇写入或按 `section` 局部更新，原地迭代不产生 `v2`/`最终版`）；
   - 自动更新任务卡的 `docs`、`repos`、`entities`、`updated` 和状态（写入 `design` → `designing`，写入 `plan` → `planned`），并在 `设计.md` 与 `计划.md` 顶部自动维护双向 `[[wikilink]]`；
   - 增量刷新索引中的 `activeTasks` 与全局 `_index.md` 的「当前活跃任务」区块。

#### 阶段 2：过程托管与跨会话续接（全自动）
- **检索隔离**：`wiki_search` 默认不检索 `workspace/`，确保未定稿的草稿和一次性计划不污染正式知识库；显式传 `includeActiveTasks: true` 可检索活跃任务文档。
- **跨会话感知**：当你打开该任务关联的**任意一个仓库**新开会话时，`before_agent_start` 会在注入区块中用 1–2 行列出与当前仓库相关的 `workspace/active/` 活跃任务（含任务 ID、状态和设计/计划路径），Agent 开局即可无缝续做。

#### 阶段 3：结项收敛与 Wiki 接管（自动出方案 → 人 1 步确认 → 原子执行）
任务完成后，用户执行 `/wiki-finish`（或口头告知“任务做完了，交给 wiki 接管”）：
1. **智能生成收敛方案（`wiki_task_close_preview`）**：
   - 读取任务目录下全部正文文档，结合目标 `domain` / `repos` 现有的正式 Wiki 条目，输出每项知识的**四动作接管方案**：
     - **`merge`（优先推荐）**：把本次变更的新字段、新接口、新约束按 `## 章节` 合并更新到既有 Wiki 条目（如更新《中差评跟踪表结构与同步规则》）；
     - **`create`**：将全新的架构设计、重要取舍（ADR）或典型排查根因提炼为新的常青条目（写入 `domains/` 或 `repos/` 或 `global/`）；
     - **`supersede`**：若本次方案推翻了旧文档，标记旧文档 `status: deprecated` 并互链 `superseded_by` / `supersedes`；
     - **`skip`**：一次性实施计划步骤（Task 1..N）、临时编译日志、验证命令——**不进入正式 Wiki**，仅保留在归档快照中。
2. **人工 10 秒确认**：展示简洁的接管确认表（要改哪几篇既有文档、新建哪几篇、废弃哪篇），用户确认或调整后继续。
3. **原子接管与封存（`wiki_task_close_apply`）**：
   - 备份受影响的既有 Wiki 条目；
   - 依次执行 `merge` / `create` / `supersede`，自动给每条产出追加 `sources: [workspace/archive/<YYYY-MM>/<taskId>]` 与 `tickets`；
   - 将任务目录原子移动到 `workspace/archive/<YYYY-MM>/<taskId>`，更新任务卡 `status: archived` 并回填 `promoted_to` 列表；
   - 刷新 `index.json`、所有受影响的 `_overview.md`（含关联仓的跨仓聚合区）、`_index.md` 与 `_log.md`；
   - **事务回滚**：任意一步失败，自动删除新建条目、恢复被修改的既有条目并将任务目录移回 `workspace/active/`。
4. **取消任务与复活**：若任务中途放弃，可用 0-Token `/wiki cancel [taskId] [原因]` 或调用 `wiki_task_close_apply(cancel: true, cancelReason, actions?)` 标 `status: cancelled` 并移入 `workspace/archive/<YYYY-MM>/`（支持在取消时同时沉淀 1 条“否决教训/ADR”，亦可通过 `/wiki tasks reopen <taskId>` 随时重新激活）。

#### 阶段 4：历史文档按需吸收（`/wiki-absorb`）
针对现有 `Knowledge-Library` 中的历史资产（`Atlas/tasks/`、`04-Designs/`、`07-Tech/`、`11-SOP/`、`Athena/`）：
- 复用同一套 `wiki_task_close_preview(sourcePath=...)` → 人工确认 → `wiki_task_close_apply(readonlySource=true)` 链路；
- 严格**只读**原历史文件（不移动、不删改），将其中仍有效的精华以 `merge` / `create` 方式吸进 `pi-wiki` 正式目录，并在 `sources` 中记录原历史路径，实现零痛苦渐进迁移。

---

## 6. 索引 v6 与多维检索

### 6.1 索引结构（`index.json` v6）

```json
{
  "version": 6,
  "generatedAt": "2026-12-20T18:00:00+08:00",
  "docCount": 142,
  "avgBodyLen": 186,
  "entries": {
    "domains/voc-tagging/design/评论打标端到端设计.md": {
      "title": "评论打标端到端设计",
      "type": "design",
      "scope": "domain:voc-tagging",
      "repos": ["bytenew-smartscene", "tagging-algo-service", "wjb-base-rate"],
      "summary": "评价入库后经 ONS 触发算法服务打标，结果通过 Dubbo 写回评价表并驱动中差评跟踪规则。",
      "tags": ["tagging", "voc", "cross-repo"],
      "aliases": ["评价打标链路", "comment-tagging"],
      "paths": [
        "bytenew-smartscene:smartscene-voc-rate/src/main/java/**/TaggingConsumer.java",
        "tagging-algo-service:app/pipeline/tagger.py"
      ],
      "entities": ["voc_order_rate", "ORDER_RATE_TAG_EVENT", "TaggingRpcService"],
      "tickets": ["44505"],
      "role": null,
      "capabilities": [],
      "localPath": null,
      "dependsOn": [],
      "evergreen": false,
      "status": "active",
      "supersedes": null,
      "supersededBy": null,
      "created": "2026-12-20",
      "updated": "2026-12-20",
      "mtimeMs": 1797755400000,
      "size": 1240,
      "headings": ["整体链路与共享契约", "bytenew-smartscene（规则编排）", "tagging-algo-service（算法推理）"],
      "links": ["domains/voc-rate/reference/中差评跟踪表结构与同步规则", "repos/tagging-algo-service/design/打标模型Prompt与阈值策略"],
      "bodyLen": 168,
      "bodyTerms": { "打标": 5, "ons": 2, "dubbo": 2, "幂等": 1, "白名单": 1 }
    }
  },
  "repoBackrefs": {
    "bytenew-smartscene": [
      "domains/voc-tagging/design/评论打标端到端设计.md"
    ]
  },
  "activeTasks": {
    "20261220-01-中差评跟踪投诉人字段变更": {
      "title": "中差评跟踪投诉人字段变更",
      "status": "in_progress",
      "domain": "voc-rate",
      "repos": ["bytenew-smartscene"],
      "docs": {
        "design": "中差评跟踪投诉人字段变更-设计.md",
        "plan": "中差评跟踪投诉人字段变更-计划.md"
      },
      "updated": "2026-12-20"
    }
  }
}
```

- **增量重建**：按 `(mtimeMs, size)` 复用未变记录，只重读变动文件；`bodyTerms` 保留每篇去停用词后的 Top 150 词项；写回采用同目录临时文件 + `rename` 原子替换。
- **YAML 解析兼容 Obsidian Properties**：手写零依赖解析器，完整支持单/双引号转义、含冒号标量、空数组 `[]`、行内与块数组、布尔值、数字、多行折叠 `|`/`>` 与 `#` 注释；遇暂不支持的嵌套块以原始文本块无损保留并标 `parseWarning`，不静默丢字段。

### 6.2 检索与打分模型

支持四种检索维度任意组合：`query`（关键词）、`codePath`（代码文件路径）、`entity`（表名/ONS Tag/接口名）、`repo`/`domain`/`type`/`tags`（结构过滤）。

- **分词**：英文按空白、标点及驼峰/蛇形边界切分并转小写，保留错误码与表名原样；中文按连续词与二元切分结合，剔除停用词。
- **分项打分（纯内存计算，仅对 Top-K 读盘抽片段）**：

| 信号 | 分值 | 说明 |
|---|---|---|
| 实体精确命中（`entities` / `tickets`） | `+12` | 搜表名、ONS Tag、Dubbo 名、禅道号直接登顶 |
| 代码路径命中（`paths`） | 精确路径 `+12`；具名文件 glob `+10.5`；多段/单段 glob `+6`–`9`；宽目录前缀 glob `+4.5`；同目录前缀 `+4` | 自动剥离或匹配 `<repo>:` 前缀，按 glob 特异性排序 |
| 标题 / 别名精确命中 | `+10` | 匹配 `title` 或 `aliases` |
| 标题 / 别名 / 功能能力命中 | 标题/别名包含 `+6`；`capabilities` 每词 `+5`（封顶 `10`） | 支撑“按功能反查该去哪个依赖项目调研” |
| 标签 / 作用域 / 仓库命中 | `tags` 每词 `+3.5`；`scope`/`repos` `+2.5` | 结构相关性 |
| 小节标题（`headings`）命中 | 每词 `+2.5`（封顶 `6`） | 精准定位长文档章节 |
| 摘要（`summary`）命中 | 每词 `+2`（封顶 `5`） | 高密度摘要命中 |
| 正文 BM25 | `BM25(query, bodyTerms, bodyLen, avgBodyLen) × 3.0` | `k1=1.2, b=0.75`，自然抑制高频泛词 |
| 当前仓库亲和加权 | `repos` 包含当前仓库 × `1.25` | 优先召回与当前工作仓库直接相关的本仓及跨仓知识 |

- **时效与状态调节**：
  - 常青条目（`evergreen: true`，含默认常青的 `overview`/`decision`）：时效系数恒为 `1.0`；
  - 非常青 `active` 条目：`0.7 + 0.3 × exp(-Δ天数 / 365)`；
  - 状态系数：`active` = `1.0`、`draft` = `0.8`、`deprecated` = `0.25`（结果中标注 `[已废弃]` 并附 `superseded_by`）。
- **跨范围双链解析优先级**：显式路径（`domains/...`、`repos/...`、`global/...`）> 同库同 `scope` > 另一库同 `repo` > `global/` > 全局唯一标题（多处重名返回消歧提示）。反链直接由联合索引计算，零额外扫盘。

---

## 7. 结论态写入、更新与自动维护的 MOC

### 7.1 `wiki_save`（防碎片新建）
1. 校验参数（`type`、`scope`、`title`、`tags`），确定目标库与路径；
2. **精确冲突检查**：`(lib, scope, type, title)` 已存在且未 `force: true` 时拒绝并返回已有路径；
3. **相似条目查重**：未传 `ignoreSimilar: true` 时，在同 `scope` + 关联 `repos` + `global/` 中检查相似度；高于 `similarityThreshold` 则返回 `status: "similar_found"` 与 Top-3 相似条目（含摘要与 `headings`），引导优先用 `wiki_update` 合并；
4. 原子写入 → 刷新索引 → 刷新受影响 `_overview.md`（含关联仓聚合区）与 `_index.md` → 追加 `_log.md`。

### 7.2 `wiki_update`（按章节精准迭代 + 升格搬迁）
- **定位**：支持 `path` 或 `title`（配合 `scope`/`repo`/`lib`）；
- **乐观锁**：传入 `expectedMtimeMs` 时若磁盘已被外部（如 Obsidian）修改，拒绝覆盖并提示重读；
- **正文模式**：
  - **按章节更新（推荐）**：`section`（匹配 `## <章节名>`）+ `sectionMode`（`replace` / `append` / `prepend`），章节不存在时默认自动在文末新增；
  - **文末追加**：`append: true`；
  - **全文替换**：直接传 `body`。
- **作用域升格/搬迁**：当 `frontmatter` 修改了 `scope`（例如从 `repo:A` 升格为 `domain:voc-tagging`）、`type` 或 `title` 时，自动安全移动文件并**同步重写全库指向它的 `[[wikilink]]` 与关联字段**。

### 7.3 自动维护的视图文件
- **`domains/<d>/_overview.md`**：只更新 `<!-- pi-wiki:auto-index:start --> ... <!-- pi-wiki:auto-index:end -->` 区间，列出本域各类型 `active` 条目与关联仓库；
- **`repos/<r>/_overview.md`**：除本仓各类型条目外，基于 `repoBackrefs` 自动生成 **「关联的跨仓业务（domains）」** 区块，让从单仓入口打开 Obsidian 也能一跳直达所有跨仓设计；
- **`_index.md`（全局库根）**：全量自动生成，按顺序列出「当前活跃任务（`workspace/active/`）→ 业务域（`domains/`）→ 项目通讯录（按 `role` 分「主力项目」与「依赖/参考项目」，含定位、核心能力与本地路径）→ 通用知识（`global/`）→ 最近 15 条变更」；
- **`_log.md`（全局库根）**：只追加，记录日期、动作、作用域、双链与简要变更说明。

---

## 8. 工具、命令、Skill 与会话 Hook

### 8.1 注册工具（14 个正交工具）

| 分组 | 工具 | 核心入参 | 行为与返回 |
|---|---|---|---|
| **检索与阅读** | `wiki_search` | `query?`、`codePath?`、`entity?`、`repo?`、`module?`、`domain?`、`scope?`、`type?`、`role?`、`tags?`、`lib?`、`includeDeprecated?`、`includeActiveTasks?`、`includeRaw?`、`limit?` | 刷新索引并按 §6.2 排序，返回命中标题、摘要、作用域、关联仓、匹配章节与片段（可选检索活跃任务正文与 `raw/` 原件） |
| | `wiki_get` | `path?` / `title?`、`scope?`、`lib?`、`section?`、`follow?` | 读取正式条目、活跃/归档任务文档或 `raw/` 原件（整篇或指定 `##`/`###` 章节），返回 frontmatter、正文、`mtimeMs`、出链与反链（含摘要） |
| | `wiki_list` | `scope?`、`repo?`、`module?`、`domain?`、`role?`、`type?`、`tag?`、`status?`、`hasPath?`、`since?`、`lib?`、`limit?` | 纯索引零读盘列表查询（可用 `type: "overview", role: "dependency"` 速查依赖项目通讯录） |
| **结论态与原料维护** | `wiki_save` | `title`、`type`、`scope?`、`repos?`、`modules?`、`summary?`、`tags?`、`body`、`aliases?`、`paths?`、`entities?`、`tickets?`、`role?`、`capabilities?`、`stack?`、`localPath?`、`sourceCommit?`、`groundedFiles?`、`dependsOn?`、`evergreen?`、`status?`、`supersedes?`、`sources?`、`links?`、`lib?`、`force?`、`ignoreSimilar?`、`reason?` | 两级查重写入 + 小写标签归一 + 刷新索引/MOC/日志/grounding 边车 |
| | `wiki_update` | `path?` / `title?`、`scope?`、`lib?`、`frontmatter?`、`body?`、`section?`、`sectionMode?`、`createSectionIfMissing?`、`append?`、`expectedMtimeMs?`、`groundedFiles?`、`reason?` | 局部/按章节更新（`_overview.md` 自动插在 `## 知识索引` 之前）+ 乐观锁 + 迁移自动重写双链 + keep 块保护 |
| | `wiki_raw_save` | `title?`、`content`、`sourceUrl?`、`origin?`（`web`/`yuque`/`feishu`/`github`/`paste`/`file`）、`author?`、`tags?`、`subDir?`、`fileName?`、`updateIfChanged?` | 只增不改地采集线上网页/语雀/飞书/粘贴资料至不可变 `raw/YYYY-MM/`，按 `sourceUrl`/SHA-256 自动去重并刷新索引与 `_index.md` |
| **治理、扫描与状态** | `wiki_lint` | `lib?`、`scope?`、`type?`、`fix?`、`fixFilenames?`、`limit?` | 执行 L001–L028 检查；`fix: true` 带备份与全库双链同步重写（默认保护 Obsidian 外部改名） |
| | `wiki_gc` | `mode?`（`scan` / `apply`）、`lib?`、`scope?`、`type?`、`actions?` | 只读健康巡检（过时漂移/僵尸任务/待清理/重复碎片）或安全移入/恢复 `.wiki/trash/YYYY-MM/` |
| | `wiki_scan` | `path?`、`maxFiles?`、`sinceCommit?`、`forceFull?` | 零依赖只读代码仓静态扫描（Python/Java/Node-TS/Go、Git 增量/no-op、grounding 漂移、MQ/RPC/数据模型信号） |
| | `wiki_status` | `repo?` / `domain?` | 返回双库路径、当前仓库路由、活跃任务数、各域/仓统计与健康预警汇总 |
| **任务托管与接管** | `wiki_task_write` | `taskId?`、`taskName?`、`title?`、`docType`（`design`/`plan`/`research`/`verify`/`report`）、`content`、`section?`、`sectionMode?`、`overwrite?`、`forceNew?`、`domain?`、`repos?`、`modules?`、`entities?`、`tickets?`、`kind?`、`status?` | 幂等建档/取号/互链/绑定当前会话，支持同 `docType` 多文档及重复全稿防误拼拦截 |
| | `wiki_task_list` | `status?`（`active` / `archived` / `all`）、`repo?`、`domain?` | 列出活跃或归档任务及包含文档 |
| | `wiki_task_close_preview` | `taskId?`（默认当前绑定任务）或 `sourcePath?`（用于 `/wiki ingest` 只读吸收 `raw/` 多格式原件或旧文档） | 扫描文档并对照现有 Wiki，生成 `merge`（含 `targetMtimeMs`）/`create`/`supersede`/`skip` 候选方案（含 `_overview.md` 级联同步与 supersede 候选） |
| | `wiki_task_close_apply` | `taskId?` / `sourcePath?`、`actions`（确认后的动作列表，支持 `expectedMtimeMs`）、`cancel?`、`cancelReason?`、`readonlySource?` | 事务化执行收敛（支持 `cancel` 同步沉淀否决教训、自动迁移 `evidence/` 图片至 `<scopeDir>/assets/`）、封存至 `workspace/archive/YYYY-MM/`、刷新 MOC，失败全回滚 |

### 8.2 统一单入口命令 `/wiki <子命令>`（配 Tab 自动补全）

所有用户侧能力统一收口到单一入口 `/wiki`（通过 `pi.registerCommand("wiki", { getArgumentCompletions, handler })` 提供分组自动补全，不再在顶层 `/` 菜单注册平铺的 `/wiki-*` Prompt）：

- **AI 工作流（6 个动词，通过 `pi.sendUserMessage` 派发 `templates/prompts/*.md` 模板）**：
  - `/wiki ask <问题>`：先查活 Wiki 输出带 `[[wikilink]]` 溯源引用的综合回答，按需补读源码并提议 File-Back 回写；
  - `/wiki save [主题]`：带参数直接沉淀指定主题，留空自动复盘整轮会话与调研结论；
  - `/wiki finish [taskId|路径]`：结项审阅 → 展示四动作多页级联收敛方案 → 确认后执行接管与封存；
  - `/wiki ingest [URL|路径|粘贴]`：采集线上 URL/粘贴片段经 `wiki_raw_save` 落 `raw/`，并统一只读吸收不可变 `raw/` 多格式原件（追踪 SHA-256）或外部历史旧文档，留空先列 `raw/` 待吸收清单；
  - `/wiki onboard [路径|项目|域] [聚焦] [--force]`：先调 `wiki_scan` 静态秒扫与增量判重，生成或增量刷新高信噪比导航卡；
  - `/wiki clean [仓库|域|scope]`：运行 L001–L028、`wiki_gc` 与语义图谱体检，确认后刷新、补链、合成或移入可恢复回收站。
- **本地秒查与运维（14 个动词，0 Token 瞬间返回）**：
  - `/wiki` / `/wiki status`、`/wiki search <词>`、`/wiki show [目标]`、`/wiki open [目标]`、`/wiki tasks [active|archived|all|use|unbind|reopen]`、`/wiki cancel [taskId] [原因]`、`/wiki raw`、`/wiki guard [status|off|warn|block]`、`/wiki trash [list|restore <trashPath>]`、`/wiki check [目标] [--fix]`（合并静态 `lint` + 语义 `insights`）、`/wiki scan [路径] [--force]`、`/wiki init [schema|local] [--force]`、`/wiki stats [7d|30d|90d|all]`（纯本地 `.wiki/usage.jsonl` 效果评估统计）、`/wiki help`。
  - 旧子命令名 `lint`、`insights`、`overview`、`absorb`、`init-schema`、`init-local` 保留静默兼容别名。

### 8.3 会话级 Hook（已核对本机 pi 1.10.0 API）

已对照 `/Users/lg/.pi/agent/install/releases/1.10.0/node_modules/@earendil-works/pi-coding-agent/docs/extensions.md` 核验所有接口：

1. **会话任务绑定持久化**：`wiki_task_write` / `/wiki-task` 绑定活跃任务时调用 `pi.appendEntry("pi-wiki-task", { taskId })`，在 `session_start` 时从 `ctx.sessionManager` 恢复绑定，`/resume` 或重启不丢失当前任务上下文。
2. **轻量上下文注入（`before_agent_start`）**：
   - 基于 `ctx.cwd` 识别当前仓库，通过 `event.systemPromptOptions.sections["pi-wiki"]` 注入严格限长（≤ 300 tokens，默认 `contextMaxChars: 900`，按优先级分层裁剪）的上下文（利用 pi 原生 section diff，不破坏 Prompt Cache）：
     - 当前仓库路由与 `_overview.md` 摘要；
     - **上下游依赖雷达**（约 40 tokens）：若本仓 `_overview.md` 声明了 `depends_on`，自动附带一行上下游依赖项目名及其一句话定位，优先展示已建档项目，便于调研直达；
     - 当前仓库相关的活跃任务（`workspace/active/` 中 `repos` 含本仓的任务）；
     - 剩余预算内填充最相关的本仓及跨仓 `domains/` 核心条目（最多 `contextMaxEntries` 条）。
3. **防散落写护栏与计数（`tool_call`）**：
   - 统计 `totalToolCalls`、`devToolCalls`（`write`/`edit`/`bash`）、`taskDocWritten`、`permanentWikiWritten`；
   - 默认 `mdGuardMode: "block"`，拦截向业务代码仓新建非固有 `.md` 文档（放行 README/CHANGELOG/AGENTS/SKILL/已存在文档及测试/模板目录），引导改用 `wiki_task_write` 或 `wiki_save`。
4. **克制提醒（`agent_settled`）**：
   - 满足去抖阈值（`!event.aborted && !permanentWikiWritten && totalToolCalls >= 12 && devToolCalls >= 6 && remindCount < 2 && gap >= 5`）时，用 `ctx.ui.notify(..., "info")` 提示可用 `/wiki-save` 或 `/wiki-finish` 收口，**只提醒、绝不静默改正式 Wiki**。

---

## 9. 治理规则（`wiki_lint`）与安全自动修复

| id | 严重级 | 判定 | 自动修（`fix: true`） |
|---|---|---|---|
| L001 | error | 缺必填字段（`title`/`type`/`scope`/`tags`/`created`/`updated`/`status`）或字段类型非法 | 否 |
| L002 | error | `(scope, type)` 与所在物理目录（`domains/` / `repos/` / `global/`）不一致 | 是（移动并同步重写全库双链） |
| L003 | error | `status` 不在枚举内 | 否 |
| L004 | error | `updated` 早于 `created` 或日期格式非 `YYYY-MM-DD` | 否 |
| L005 | error | frontmatter 无法解析（`parseError`） | 否 |
| L006 | warning | 文件名含非法字符或不符合命名规范 | 是（重命名并同步重写全库双链） |
| L007 | warning | 普通条目 `title` 与文件名不一致 | 是（以 `title` 改名并同步重写全库双链） |
| L008 | warning | 双链或 `links` 在联合视图中指向不存在的条目，或无前缀重名歧义 | 否 |
| L009 | warning | 同一 `(lib, scope, type)` 下标题重复 | 否 |
| L010 | warning | 正文为空（除 `_overview.md` 骨架外） | 否 |
| L011 | info | 非常青条目 `updated` 距今超过 `staleDays` | 否 |
| L012 | info | 孤儿条目：无入链且 `tags` 仅 1 个（排除 `overview`） | 否 |
| L013 | error | `workspace/active/` 或 `workspace/archive/YYYY-MM/` 目录名不符 `yyyyMMdd-NN-任务名` 或同日重号 | 否 |
| L014 | error | 任务卡缺必填字段或状态越界 | 否 |
| L015 | warning | `workspace/archive/` 中 `archived` 任务 `promoted_to` 指向的正式条目已不存在 | 否 |
| L016 | warning | `workspace/active/` 中存在状态已是 `archived`/`cancelled` 但尚未移入归档目录的任务 | 是（移入 `workspace/archive/YYYY-MM/`） |
| L017 | info | 正式条目缺少 `summary` 字段 | 否 |
| L018 | warning | `status: deprecated` 但未填写 `superseded_by` | 否 |
| L019 | warning | `paths` 中的字面代码路径在对应本地仓库根下已不存在，或 `overview` 的 `local_path` 指向不存在的目录（仅在本地可检时报告） | 否 |
| L020 | info | 某域或某仓下已有 ≥3 篇 `active` 条目但缺少 `_overview.md`（仅有 `_overview.md` 无子目录的轻量项目名片完全合法，不报告警） | 是（自动生成含索引区的 `_overview.md` 骨架） |
| L021 | warning | 僵尸活跃任务：`workspace/active/` 下任务超过 `staleTaskDays`（默认 14 天）未更新 | 否（通过 `/wiki-finish` 或 `wiki_gc` 处理） |
| L022 | warning | 代码/模块/枢纽文件漂移：grounding SHA-256 变更、字面 `paths` 晚于条目 `updated` 超过 `codeDriftDays`、或物理约定型 `overview.modules` 对应目录缺失（纯逻辑分组且 `paths` 有效时自动豁免） | 否（刷新文档） |
| L023 | info | 超期废弃条目：`status: deprecated` 且超过 `trashDeprecatedDays`（默认 90 天）未更新，建议移入 `.wiki/trash/` | 否（通过 `wiki_gc` 处理） |
| L024 | warning | 超期草稿（`status: draft` 超过 `staleDraftDays`）或未纳入正式结构的野 `.md` 文件 | 否（转正或通过 `wiki_gc` 进回收站） |
| L025 | info | 同域/同仓内高相似度碎片条目（相似度 ≥ `similarityThreshold`），建议合并去碎片 | 否 |
| L026 | warning/info | `overview` 确定性质量门禁：正文 H1、`modules` 与 `##` 不一致、断掉的页内 `[[#anchor]]`、`Impl`/DO/DTO 类名实体、待核实占位/一次性测试计数、单层同名空壳 `###`、无名片 `depends_on` | 否 |
| L027 | warning | 活跃条目通过双链引用了已 `deprecated` 条目（附 `superseded_by` 替代建议） | 否 |
| L028 | warning/info | 非常青工单号/时间点报告命名（`TICKET_PREFIX_TITLE`/`PROCESS_REPORT_TITLE`，warning，同步进 `wiki_gc` 待提炼重构清单）、单次工单现场泄露提示（`CASE_DUMP_BODY`，info）或纯代码复述启发式提示 | 否 |

**安全修复协议**：执行 `fix: true` 前将全部待改动与受双链影响的文件备份至 `<cacheDir>/backup/<timestamp>/`；移动或重命名同步更新全库正文 `[[...]]` 与 frontmatter `links`/`supersedes`/`superseded_by`/`promoted_to`；最后重建索引与 MOC。

---

## 10. 错误处理与边界矩阵

| 场景 | 行为 |
|---|---|
| 全局库根不存在 | 返回明确错误与初始化指引，不自动在未知路径建目录 |
| 项目未启用随仓库但显式传 `lib: "local"` | 拒绝写入并提示运行 `/wiki init-local`，防止污染业务仓 |
| 条目不存在 | 返回未找到，并附带标题/别名最相近的 Top-3 候选 |
| 无前缀 `title` 跨域/跨仓重名 | 返回歧义列表（含 `scope` 与路径），要求消歧 |
| 写前命中相似条目 | 返回 `similar_found` 与候选摘要/章节，建议合并；`ignoreSimilar: true` 可放行新建 |
| 并发修改（`expectedMtimeMs` 不匹配） | 拒绝覆盖并返回最新 `mtimeMs`，提示重读合并 |
| 任务结项收敛中途 IO 失败 | 事务回滚：删新建条目、恢复已改条目、原任务留回 `workspace/active/` |
| 索引损坏或版本不匹配 | 静默全量重建 |

---

## 11. 分阶段交付与验证

| 阶段 | 交付内容 | 核心验收标准 |
|---|---|---|
| **M1（结论态核心引擎）** | `frontmatter`、`entry`、`config`、`library`、`index-store`（现已演进至 v5）、`search`（BM25+同义词+codePath+entity）、`query`、`save`（查重+按章节更新+并发锁+升格）、`moc`（含单仓跨仓聚合）、`lint`（现已扩展至 L001–L028+双链重写）、模板、CLI 脚本与 Skill | 构造多仓跨项目（如 3 仓打标场景）+ Obsidian 属性 + 断链 + 重名夹具库，`node --test` 全通过；纯 CLI 完成写入、按路径/实体/关键词检索、按章节更新、MOC 聚合与安全自动修 |
| **M2（任务工作区与接管核心）** | `src/task.mjs`、`src/close.mjs`、`scripts/wiki-task.mjs`、`skills/wiki-task/SKILL.md` | 自动建档/取号/互链、过程改稿隔离、四动作结项收敛（`merge`/`create`/`supersede`/`skip`）、封存到 `workspace/archive/YYYY-MM/`、`/wiki-absorb` 只读吸收与失败全回滚全部单测/集成测试通过 |
| **M3（pi 1.10.0 扩展与闭环）** | `extensions/wiki/index.ts`（13 个工具、`/wiki` 命令、`pi.appendEntry` 会话任务绑定、`before_agent_start` 上下文注入、`tool_call` 写护栏、`agent_settled` 提醒）、5 个 Prompt 模板 | 本地 `pi -e ./pi-wiki` 实机验证：多仓项目下自动感知知识与活跃任务，设计/计划自动落库并绑定会话，`/wiki-finish`、`/wiki-absorb`、`/wiki-onboard` 与 `/wiki-clean` 全链路跑通 |
| **M4（Obsidian 与回归收口）** | Obsidian 实机打开验证（文件树、Properties、`domains/`/`repos/` `_overview.md` 双向聚合、双链与 Graph View）、全量 lint 归零、README 使用文档 | Obsidian 渲染无异常，全套测试与 lint 零错误零警告，验证过程绝不污染真实全局库 |

**验证红线**：所有自动化测试一律运行在 `os.tmpdir()` 临时目录，绝不向真实 `/Users/lg/workspace/Knowledge-Library/pi-wiki` 写入测试垃圾；上一阶段测试未全绿不进入下一阶段。
