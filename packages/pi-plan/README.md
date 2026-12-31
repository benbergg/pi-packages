# pi-plan

pi-plan 让 Pi 跨会话接续同一项任务。它分别记录**承诺了什么、这次获准做什么、哪些结果已有证据**。换会话后可以沿用目标、决定和验证结果，不能沿用写权限。确认设计、批准执行和验收交付是三个不同的决定。

## 开始与接续

从仓库根目录临时加载：

```sh
pi -e ./packages/pi-plan
```

需要 Wiki 或成员协作时，可追加 `-e ./packages/pi-wiki` 或 `-e ./packages/pi-swarm`。已安装的扩展不必重复加载。长期使用可执行 `pi install /绝对路径/packages/pi-plan`。建议只启用一个注册 `/plan` 的扩展。

```text
/plan new 订单查询变慢，先定位原因，不改代码
/plan show
/plan pause
/plan resume <ID 前 8 位或完整 ID>
```

`/plan` 打开菜单，`/plan <目标>` 也能新建。继续当前任务直接对话即可。恢复不会切换项目目录；先核对 `/plan show` 中的有效决定、待验证项和当前授权。不要在两个会话中同时修改一个任务。

| 需求 | 最短路径 |
| --- | --- |
| 只调研 | 查证并给出结论，不必虚构实施里程碑。要结项时用 `/plan done`。 |
| 局部修复 | 说明改动范围和验证方法，批准一次即可实施，不强制写正文。完成后记录实际结果，再验收。 |
| 只交付设计 | 保存 `design` 后选择「确认本次设计」。没有实施或子项责任时进入「设计已确认，未实施」，保持只读，不自动归档。要结项用 `/plan done`，要继续写计划用 `/plan approve`。 |
| 需要交接或正式审核 | 路径明确可用 `plan_document(kind:"plan", standalone:true)` 直接写计划。涉及关键取舍则先确认设计，再写计划。计划写清里程碑、代码或配置落点、验证方法和边界。 |
| 多项独立成果 | 用 `/plan split` 列出分块、依赖和验收边界。子项可继承决定和参考文档，不继承父项授权。父项汇总子项验收与遗留，仍需核对自身集成责任。 |

## 常用操作

| 命令 | 效果 |
| --- | --- |
| `/plan list`、`/plan resume [ID]` | 选择或恢复活跃任务，默认无执行权。 |
| `/plan show`、`/plan progress` | 查看摘要与正文，或收起、展开进度。 |
| `/plan formal` | 在写实施计划前要求正式计划（L3）。撤回待确认的无正文简案，不发执行权。高风险授权也可能触发 L3，不能通过简案、恢复或换范围绕过。 |
| `/plan approve` | 待确认设计转入计划编写；待审实施计划按已展示范围批准执行。没有剩余实施项时只进入待验收。 |
| `/plan execute` | 对当前有效提案授权；未解决待决问题、缺少范围或有效里程碑时不能启动。 |
| `/plan review` | 按阶段选择网页人工审核、独立文档评审（新上下文，额外一次模型调用）或 Warp 只读源码评审。评审意见不替代批准。 |
| `/plan consult [--project] [范围]`、`/plan scout [--project] [主题]` | 申请只读会诊或前沿调研。仅 `--project` 读取项目名单。 |
| `/plan split [子块目标]` | 规划分块或派生单块，在独立会话推进。 |
| `/plan pause` | 解除聚焦，回到普通 Pi；不是冻结全部工具。运行中先按 Esc 停止。 |
| `/plan done` | 按交付责任进入确认或验收。涉及 Wiki 时核对归档预览。 |
| `/plan cancel`、`/plan archive` | 取消并本地归档，或浏览归档记录。取消不会删除或关闭关联 Wiki 任务。 |
| `/plan wiki`、`/plan settings`、`/plan doctor` | 接续 Wiki 任务、设置默认存储与评审模型，或诊断会话错误、权限拦截及 Wiki 关联。 |

空闲时按 `F6` 可按当前阶段进入确认、继续执行或验收。设计阶段单独回复“确认方案”表示继续写计划，**不是**只交付设计。明确的“按计划执行”可授权当前提案；带修改意见时需重新核对。普通的“好的”、引用、转发和排队消息不授予执行权。

网页审核通过本机 `127.0.0.1` 随机端口和令牌打开，支持阅读正文、按章节批注、提交决定。拒绝时填写原因并退回修订。等待审批期间若任务、正文或授权范围已变化，旧决定不能生效。

## 提案与权限边界

`plan_record` 每次在 `request` 中提交一个动作，只传该动作的字段。旧会话的平铺参数仍按相同契约校验。以下是一个不需要正文的局部修复提案：

```json
{
  "request": {
    "action": "propose",
    "lightweight": true,
    "scope": "仅修改订单页按钮文案，不外发、不提交",
    "validation": "核对文案和按钮布局",
    "grantSpec": {
      "writeGlobs": ["src/orders/**"],
      "forbiddenPaths": ["src/orders/generated/**"],
      "allowBash": false
    }
  }
}
```

多个检查点用 `milestones` 代替 `validation`。正式计划提交全部里程碑和 `scope`，写明批准后的操作、验证范围、停止点、费用、外发和不可逆影响。`scope` 是给人核对的承诺，不是操作系统隔离规则。

- **普通问答不能审批。** 聚焦任务时只允许 `ask_user_question` 普通提问（省略 `kind` 或设为 `question`）。`kind="permission"` 在只读和执行中都会被硬拦截。问答不改变授权或审批记录。设计、执行与验收分别走 `request_design`、`propose` / `request_execution`、`accept`。
- **文件工具与命令分开控制。** 执行授权只属于当前会话、任务和工作目录。`writeGlobs` 限制 `write` / `edit` 的允许路径，`forbiddenPaths` 优先禁止；配置任一种路径规则后也会拒绝工作目录外的目标。不配置路径规则时，不会从 `scope` 自动推导路径限制。
- **执行时 `allowBash` 默认开放。** 路径规则不检查 Shell 内的写入。配置路径规则但未禁用 Bash 时，面板提示「路径拦截仅覆盖文件工具，Bash 仍开放」。可选择「禁用 Bash 并确认执行」或预设 `allowBash:false`；这也会拦截通过 Bash 运行测试。
- **执行授权的 `externalPolicy` 限制 MCP 调用。** `none` 禁止调用，`readonly` 仅放行内置和显式配置的只读调用，`budgeted` 允许调用。Vortex 按子工具判定，浏览与提取可用，上传、填表、执行脚本不属于只读。调研和会诊可按名称申请额外 MCP、`web_search`、`web_fetch`；第三方只读能力由授权人核实。此策略不检查 Shell 内的网络访问。
- **预算不是硬限额。** `maxCostUsd` 用于正式重议时的治理预警，不逐次拦截费用；`maxExternalCalls` 记录调用次数约定，不自动计数。
- **无执行权不等于沙箱。** 规划和设计待确认阶段（`planning` / `design_pending`）主控仍可调用 Bash 取证，扩展不解析命令是否只读。文件写入、规划正文和授权研究工具各有自己的入口。用户手动 `!` 命令、其他受信任扩展、网络和费用不受路径规则隔离。未授权的外发、额外费用或不可逆操作仍须先确认。
- **只换范围**用 `request_execution` 传 `replaceScope:true`、新 `scope` 和所需边界。旧执行与协作授权先撤销，取消不会复活旧权。仅需补充待决事项、结论或环境缺口时用 `checkpoint`，无需重复请求执行。

## 验证与验收

单目标简案使用 `index:1`。批量验证用 `results` 数组，每项分别填写序号、实际结果和来源。例如：

```json
{"request":{"action":"verify","index":1,"evidence":"订单详情与列表页均显示新文案，窄屏布局未变化","evidenceType":"inspection","toolRef":"订单页窄屏截图"}}
```

| `evidenceType` | 含义 |
| --- | --- |
| `tool_output` | 命令、测试或工具实际输出。 |
| `inspection` | 实际检查代码、页面、数据等得到的观察。 |
| `user_confirmed` | 用户明确确认的事实，不代表批准执行。 |
| `self_report` | 模型自述，不计通过；明确失败仍记失败。 |

`toolRef` 可关联工具调用、命令或观测摘要。来源字段兼容旧记录，未标注来源不代表扩展独立验证过内容。失败或缺环境时分别写 `outcome:"failed"` 或 `"unverified"`，不要把预期结果写成通过。工作区基线变化后，相关项补验；可复用的结果用 `verify` 的 `reuse` 逐项提供序号和理由。

`accept` 核对证据、变更、子项和 Git 差异风险。普通遗留需用 `gapNotes` 逐项说明影响和后续处理，由用户明确接受，仍不计为通过。未验收的子项和未通过的主控集成项不能这样跳过。验收与归档是不同动作；仅通过代码验收、暂不归档时，可稍后用 `/plan done` 继续。

## 改需求时逐项核销

讨论替代方案不等于改变决定。确认变更后，原授权内的局部调整用 `replan` 的 `target:"patch"`；改变实施计划用 `"plan"`，改变架构或接口契约用 `"design"`。后两者撤销执行权并退回相应阶段。用 `docImpact` 逐文件登记需同步的章节或不变理由，正文用 `plan_document` 更新。

新版 `propose` 必须说明每个原里程碑的去向，漏项会被阻断。以订单查询改用原表为例：

| 处置 | 提案字段与证据变化 |
| --- | --- |
| 取消 | `dropMilestones` 列出新建索引表、历史回填，说明移除理由。不计完成，也不自动回滚已有代码或数据。 |
| 重开 | `affected` 列出后端查询，旧查询证据不再算通过。 |
| 保留 | `milestones` 保留前端展示；样例证据只证明展示行为。无受影响项时显式传 `affected:[]` 并用 `impactReason` 说明依据。 |
| 新增 | `milestones` 增列旧接口兼容、前后端联调，主任务仍须验证。 |

`decisionsAppend` 追加决定，`supersedeDecisions` 归档被推翻的旧决定，`decisions` 全量替换有效决定。重规划、实际废弃或替换关键决定时，`decisionRevision` 单调递增；历史记录缺省为 0。

## 成员协作与只读研究

实施协作在 `propose` 或 `request_execution` 传 `collaboration:true`，在 `scope` 写明分工、集成和费用边界。未预先授权时，首次协作另行确认。共享目录成员只分析沟通，独立工作树成员可修改和验证，成员不能二次派工。主控暂停不会终止已派出的任务。

在 `propose` 中显式区分成员交付与主控集成，不依赖扩展从任务名称推断接口关系：

```json
{
  "request": {
    "action": "propose",
    "scope": "前后端分别实现，主控合并后核对时间格式与旧接口",
    "collaboration": true,
    "milestones": ["前端展示", "后端查询", "时间字段联调"],
    "memberTargets": [
      {"member": "web", "targetMilestones": ["前端展示"]},
      {"member": "api", "targetMilestones": ["后端查询"]}
    ],
    "integrationMilestones": ["时间字段联调"]
  }
}
```

pi-plan 按 Warp 任务号记录派工时的 `dispatchedAtRevision` 和可选 `targetMilestones`，不改变 Warp 传输协议。回报到达时，若派工版本低于当前 `decisionRevision`，标为 `stale_report`，只作过时参考。回报不会自动完成里程碑或推进验收；不能把派工任务号或 `warp:<任务号>` 当作通过证据。

即使两个成员各自通过，后端返回 Unix 秒、前端要求 ISO 8601 时，主任务仍有集成缺口。`integrationMilestones` 必须由主控独立 `verify`，提供实际结果和 `tool_output` 或 `inspection`，否则 `accept` 阻断。

只读研究用 `request_advisory` 明确 `scope` 和 1–5 位成员。未传 `advisors` 只返回指引；`--project` 从 `.pi-plan/advisors.json` 读取 `advisors` 或 `researchers`，名单无效不会自动换人。批准后由 Warp 共享只读派工，禁止写入、Shell 和独立工作树。额外只读工具需明确申请。没有 Warp 或交互界面时由当前会话研究。全员终态后用 `finish_advisory` 撤权，保留原目标；用户决定更换目标后才用 `set_goal`。

## 存储、Wiki 与诊断

- 数据跟随 Pi 的 `getAgentDir()`，默认在 `~/.pi/agent/pi-plan/`。`active/<id>/plan.json` 保存任务状态和文档引用，本地正文位于同目录，归档后移至 `archive/`。不保存完整聊天副本。
- 新任务可使用支持 `bindSession:false` 的 pi-wiki。Wiki 正文保存在任务工作区，不在本地重复保存。目标中给出 `workspace/active/<任务ID>` 可接续唯一匹配项。临时缺少 Wiki 时保留原关联。归档前核对预览中的任务和动作，不能用其他任务的审批代替。
- `/plan doctor` 可在本机查看当前分支、最近 7 天的诊断和高频错误与拦截。Wiki 关联检查会使用当前模型，只读比较任务和文档清单。匿名诊断日志位于 `pi-plan/logs/YYYY-MM-DD.jsonl`，含阶段、会话和规划 ID、授权来源及错误类别，不复制标题、正文、对话、参数或错误原文。可手工删除旧日志，不影响任务。

## 升级与回退

### 破坏性变更迁移表

| 已移除的入口 | 新用法 |
| --- | --- |
| `plan_guide` | 按当前任务和工具字段直接用 `plan_document` 写正文、`plan_record` 提交决定和证据。正式计划按实质内容审核。 |
| `plan_record ask` | 普通澄清用 `ask_user_question`，需要保存的结论用 `checkpoint`；授权走专用审批。 |
| `/plan fix` | 用 `/plan new <目标>` 新建。局部修复提交 `lightweight:true`、`scope` 和 `validation` 或 `milestones`。 |
| `/plan depth` | 默认按任务选择步骤。明确要求正式实施计划时使用 `/plan formal`。 |

旧命令会提示已移除，不会把参数当作新任务。更新外部脚本和工具调用时，把仍受支持的动作放在 `request` 内，不要重放已删除的动作。

### 单向升级，不保证旧包安全回读

新版可读取旧 `plan.json`，保留历史工作流和深度字段的读取与校验，不批量改写历史任务。**能读取文件不代表旧版理解新版交付状态。**

实测：新版选择「确认本次设计」生成本地待验收样本，只有设计正文和通过记录，无实施计划、里程碑或执行授权。M0 `d0d18f4` 可直接加载并用 `/plan resume` 恢复，未报错；`write`、`bash`、`request_execution` 和 `/plan execute` 均被拒绝，未获得写权限。但旧版 `accept` 将它显示为「纯调研结项（无实施里程碑）」，不是纯设计交付。暂缓退出后原 `plan.json` 未变，未写业务文件，也未归档。此结果仅覆盖该样本和操作路径。

回退前先在新版完成或妥善保留纯设计、集成验证等新版任务，停止相关会话，备份整个 `pi-plan/` 数据目录及关联 Wiki 工作区。必须降级时优先恢复升级前的配套备份，或隔离新版任务后使用旧版；不要用旧版继续审批或归档新版活跃任务。不要手改状态来取得执行权。

## 开发验证

在仓库根目录运行：

```sh
npm run check && npm test --workspace=pi-plan && npm test
```

会话用例使用临时目录、真实 Pi 工具与本地模拟模型输出。跨包验收需同时保留相邻的 `pi-wiki`、`pi-swarm`，核对实际执行和跳过数量。
