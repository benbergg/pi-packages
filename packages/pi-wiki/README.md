# pi-wiki

面向**日常多仓研发**的本地知识库 pi 包，在 **Obsidian（人类阅读/维护）** 与 **pi 会话（Agent 读写/协作）** 之间建立完整闭环：

```text
过程托管（workspace/active/） → 结项四动作收敛（/wiki finish） → 活知识真相（domains/ + repos/ + global/）
```

- **零第三方运行时依赖**：核心逻辑全部在 `src/`（纯 Node ESM）；扩展层 `extensions/wiki/index.ts` 为薄适配层，符合 pi 1.10.0 包规范。
- **不脏业务仓**：默认统一写入全局 Obsidian 知识库；需要随仓共享的项目再通过 `/wiki init local` 显式启用 `<repo>/.wiki/`。
- **多仓跨项目原生支持**：跨 ≥2 仓的业务设计写唯一真源到 `domains/<域>/`，通过 `repos` / `paths`（支持 `<repo>:<glob>`）/ `entities` 反向索引，进入任意关联仓库均可自动召回并聚合到各仓 `_overview.md`。
- **轻量依赖项目名片**：上下游依赖项目（如 `bytenew-biztable`）只需单文件 `repos/<repo>/_overview.md`（不建空子目录），通过 `capabilities` + `depends_on` 实现“按功能找项目调研”和会话级依赖雷达。

---

## 安装与初始化

### 1. 准备全局知识库目录

```bash
mkdir -p /Users/lg/workspace/Knowledge-Library/pi-wiki
```

（可选）在全局库根目录添加 `.gitignore` 忽略运行期缓存：

```gitignore
.wiki/
```

### 2. 在 pi 中安装或试跑

```bash
# 本地路径安装
pi install /Users/lg/workspace/pi-packages/packages/pi-wiki

# 或单次试跑（不修改配置）
pi -e /Users/lg/workspace/pi-packages/packages/pi-wiki
```

---

## 目录结构

```text
<全局库根>/                          # 默认 /Users/lg/workspace/Knowledge-Library/pi-wiki
├── _index.md                        # 自动维护：待吸收 raw + 活跃任务 + 业务域 + 项目通讯录 + 通用知识 + 全量条目目录 + 最近更新
├── _log.md                          # 追加式知识变更日志（Karpathy 可 grep 标题格式 + 同日微调折叠）
├── _schema.md                       # 可选（/wiki init schema）：库级可共演化 Schema（业务域词典、术语与协作约定）
├── raw/                             # 【不可变原料层】外部文章、PRD、RFC、会议纪要、评测原件与附件（Agent 只读，/wiki ingest 吸收）
├── workspace/                       # 【过程态】任务设计/计划托管（默认不污染正式检索）
│   ├── active/<yyyyMMdd-NN-任务名>/ # 进行中的任务（任务卡 + 设计 + 计划 + evidence/）
│   └── archive/<YYYY-MM>/           # 结项或取消后的任务快照
├── domains/<业务域>/                # 【结论态】跨 ≥2 仓的业务主设计、契约、ADR、故障复盘
├── repos/<仓库名>/                  # 【结论态】主力单仓文档 & 依赖项目单文件轻量名片（_overview.md）
├── global/                          # 【结论态】跨项目通用技术规范与 SOP
└── .wiki/                           # 运行期索引缓存 index.json、使用日志 usage.jsonl 与备份 backup/（gitignore）
```

---

## 统一命令速查（单入口 `/wiki <子命令>`，支持 Tab 补全）

### AI 工作流（6 个动词，触发 Agent 编译 / 问答 / 整理）

| 场景 | 命令 | 行为 |
|---|---|---|
| **先查 Wiki 综合问答与反哺** | `/wiki ask <问题>` | 先读活 Wiki（含出链/反链与 `depends_on`）输出带 `[[wikilink]]` 引用的综合回答，按需补读源码并提议 File-Back 回写 |
| **日常沉淀 / 会话复盘** | `/wiki save [主题]` | 带主题直接沉淀；**留空自动复盘本轮会话/调研**，写前自动查重并优先按 `##`/`###` 局部合并 |
| **任务结项由 Wiki 接管** | `/wiki finish [taskId\|路径]` | Karpathy 式多页级联编译：`wiki_task_close_preview` 给出 `merge`（含 `impactMap` 联动刷新 `_overview.md` / 关联 `domains/` / 上下游仓）/ `create` / `supersede` / `skip` 方案 → 确认后原子沉淀并封存至 `workspace/archive/YYYY-MM/` |
| **收集线上资料或吸收历史文档** | `/wiki ingest [URL\|路径\|粘贴]` | 线上 URL/粘贴片段先用 `wiki_raw_save` 追加落 `raw/`（URL/SHA-256 去重），再与 `raw/` 多格式原件（含文本/HTML/PDF）及外部旧文档统一只读级联编译入库；**留空先列 `raw/` 待吸收清单** |
| **给项目或子模块建导航卡** | `/wiki onboard [路径\|项目\|域] [聚焦] [--force]` | 先调 `wiki_scan` 静态秒扫骨架（Git 增量/Clean No-Op 短路、SHA-256 防漂移），生成或增量刷新高信噪比 `_overview.md` |
| **过时诊断、语义体检与清理** | `/wiki clean [仓库\|域\|scope]` | 体检 L001–L028 + Karpathy 语义图谱线索（潜在矛盾、漏链、待合成跨仓 `domains/` 主题、知识缺口）；确认后刷新或移入可恢复 `.wiki/trash/` |

### 本地秒查与运维（0 Token 瞬间返回）

| 命令 | 说明 |
|---|---|
| `/wiki` 或 `/wiki status` | 当前仓路由、活跃任务、待吸收 `raw` 与健康预警（不带参数默认执行） |
| `/wiki search <关键词>` | 本地 BM25 / 实体 / 能力秒搜 |
| `/wiki show [仓库\|域\|任务\|raw\|路径]` | 终端直接阅读条目、`_overview.md`、活跃/归档任务或 `raw/` 正文（留空读当前仓） |
| `/wiki open [仓库\|域\|任务\|raw\|路径]` | 输出本地绝对路径与 `obsidian://` 跳转链接（留空默认当前仓） |
| `/wiki tasks [active\|archived\|all\|use\|unbind\|reopen]` | 查看任务、切换/解绑当前会话任务、或从 `archive` 复活任务（默认 `active`） |
| `/wiki cancel [taskId] [取消原因]` | 0-Token 快捷取消当前绑定或指定活跃任务并归档（支持随时 `reopen` 恢复） |
| `/wiki raw` | 列出 `raw/` 原始资料及吸收状态 |
| `/wiki guard [status\|off\|warn\|block]` | 查看或临时调整当前会话的业务仓 Markdown 写护栏模式（`raw/` 不可变保护始终启用） |
| `/wiki trash [list\|restore <trashPath>]` | 0-Token 查看或恢复 `.wiki/trash/` 回收站中的条目或任务 |
| `/wiki check [仓库\|域\|scope] [--fix]` | 一站式本地体检（静态 L001–L028 + 语义图谱线索，加 `--fix` 安全快修） |
| `/wiki scan [路径] [--force]` | 本地静态秒扫代码仓骨架 |
| `/wiki init [schema\|local] [--force]` | 初始化库级 `_schema.md` + `raw/`（默认 `schema`）或启用随仓 `.wiki/`（`local`） |
| `/wiki stats [7d\|30d\|90d\|all]` | 查看本地使用效果统计（检索命中率、Top 零命中缺口、阅读覆盖率、No-Op 省流率与护栏拦截，数据存 `.wiki/usage.jsonl`） |
| `/wiki help` | 显示完整分组速查卡（旧别名 `lint`/`insights`/`overview`/`absorb`/`init-schema`/`init-local` 静默兼容） |

> 开工写设计/实施计划无需命令：直接自然语言让 Agent 设计或规划，`tool_call` 自动拦截业务仓新建非固有 `.md`，统一由 `wiki_task_write` 落 `workspace/active/` 并默认绑定会话。协作扩展可传 `bindSession: false` 保留原绑定，此时必须指定 `taskId` 或使用 `taskName` + `forceNew: true` 明确新建，不会隐式续接同名或推断任务。

---

## 配置

配置文件合并优先级：**项目随仓** `<repo>/.wiki/config.json` > **全局** `~/.pi/agent/pi-wiki.json` > **内置默认值**。

常用全局配置示例（`~/.pi/agent/pi-wiki.json`）：

```json
{
  "globalRoot": "/Users/lg/workspace/Knowledge-Library/pi-wiki",
  "knownDomains": {
    "voc-rate": "评价拉取与中差评跟踪",
    "voc-tagging": "评价与客诉打标"
  },
  "repoAliases": {},
  "staleDays": 90,
  "staleTaskDays": 14,
  "staleDraftDays": 14,
  "trashDeprecatedDays": 90,
  "codeDriftDays": 7,
  "autoInjectProjectContext": true,
  "mdGuardMode": "block",
  "mdGuardAllowRepos": [],
  "mdGuardAllowPaths": [],
  "remindEnabled": true
}
```

也支持环境变量覆盖测试或临时路径：`PI_WIKI_GLOBAL_ROOT`、`PI_WIKI_CONFIG`。

---

## CLI 脚本与测试

```bash
# 运行全部单元测试与端到端回归（全在 os.tmpdir() 隔离，绝不触碰真实全局库）
/usr/local/bin/node --test test/*.test.mjs

# 独立 CLI 入口
/usr/local/bin/node scripts/wiki-index.mjs --moc
/usr/local/bin/node scripts/wiki-search.mjs "多维表 变更事件"
/usr/local/bin/node scripts/wiki-lint.mjs --fix
/usr/local/bin/node scripts/wiki-task.mjs list
/usr/local/bin/node scripts/wiki-scan.mjs /path/to/repo
```

详细架构与接口设计见 [docs/design.md](docs/design.md)，实施计划见 [docs/plan.md](docs/plan.md)。
