## 职责与边界

- **负责**：（核心职责与能力边界，不复述 `summary`）
- **不负责 / 相邻仓分工**：（哪些能力归属其他相邻项目，避免调研跑错仓）

## 公共技术与调研指南

- **工程形态与公共支撑**：（多模块聚合结构 / 单应用包分层；公共支撑模块如 `*-common`、`common/`、`utils/`、`trace/`、`database/`、`llm_providers/` 统一收口于此）
- **统一骨架与配置真相**：（语言、框架、注册/配置中心、源码主包前缀、多环境配置合并与密钥/开关约定）
- **数据源与隔离规则**：（默认库引擎、`@DS` 多数据源、多租户/分库分表路由键如 `companyId`/`sellerId→dbId` 全仓写一遍，模块内不重复）
- **代码定位与静态命令**：（如 `.codegraph/` 符号检索提示、静态推导的启动/编译/定向单测命令；禁止写瞬时实测通过数）
- **全仓注意**：（过期文档、死目录、import 副作用等全局约束）

## 模块总览

- [[#example-module]] — 改/查哪类问题来这里（示例模块核心职责与分流关键词）
  - `example-interfaces`（契约：1 Dubbo） / 或列出该业务模块的核心入口与流程族
  - `example-service`（服务：HTTP + ONS + XXL-Job）
- 公共与未聚合模块（有则写，无则省）
  - `example-common`（跨模块共享枚举与 DTO）

<!--
  形态 A（多模块聚合仓 / Java Maven / Monorepo）：三层结构 `## <逻辑模块>` → `### <物理子模块>（角色）`
  形态 B（单应用 / Python / AI 服务仓）：两层按业务域高内聚拆分 `## <业务模块>`（3-6 个，禁止按技术分层拆碎片，禁止同名空壳 ###）
-->

## example-module

> 定位与边界：1 句说明核心职责及与易混模块的分流边界。

<!-- 形态 A 示例（多模块仓保留 ###；形态 B 单应用仓直接把下方列表放在 ## 下，去掉重复 ###） -->

### example-interfaces（对外契约包）
- **Dubbo RPC 接口**：
  - `ExampleRpcService`：核心方法及用途简述
  - ⚠️ `ExampleInternalService`：若为进程内 `@Service` 或已注释下线，显式注明
- **共享 MQ/ONS 契约**：`TOPIC_EXAMPLE`（关键 Tag，无则省）

### example-service（独立部署服务）
- **服务名**：`example-service`（若嵌套注明 `parent/example-service`）
- **入口与路由**（HTTP / MQ / Job / 路由键）：
  - HTTP：`POST /api/example`（关键端点用途）
  - MQ/ONS：`ExampleConsumer` 订阅 `TOPIC_EXAMPLE`（关键 Tag / `businessType` → 处理器 → 回执 Tag）
  - 定时任务：`exampleSyncJob`（频率与职责）
- **核心机制**：1–2 句说清核心闭环、状态/持久化生命周期、关键不变量及失败/重试/幂等语义（简单模块可略）
- **数据模型**（持久化 Owner 模块必填；纯转发/契约模块写“无直连库表，归属 `<模块>`”；超大模块列 3–6 主表 + 分表/归档规则）：
  - 核心库表：`` `[schema.]t_example`（`ExampleDO` — 1句语义；分表/路由规则） ``（物理表为主语，绝不以 DO 替代物理表）
  - 归档/向量/关键缓存（有则写）：Lindorm/Mongo/Milvus（含维度与分区）/ 跨模块有状态 Redis Key 模板
- **依赖与避坑**：
  - 跨仓依赖：`other-repo/other-module`（精确到接口/网关/Topic）
  - 仓内依赖：`example-common`（无则省）
  - ⚠️ 真实代码级隐性坑、配置开关或安全边界（无则省）

<!-- 可选：如需为本仓固化持久关注重点或人工备注，可用一对 pi-wiki:keep:start / pi-wiki:keep:end 注释包裹，/wiki onboard 会读取且永不覆盖 -->

## 知识索引

<!-- pi-wiki:auto-index:start -->
_暂无活跃条目_
<!-- pi-wiki:auto-index:end -->
