# 动态研究：从问题到决定

## 先判断值得查什么

从用户希望达成的结果出发，核实项目真实入口、历史取舍、已有效果和限制。没有方向时，对照实际使用与测试指标、历史限制与当前条件、外部进展与本地需求。由差异提出可查证的问题，不把缺少证据当作缺陷。

- 简单事实自行核查，不派工。缺用户偏好就询问；没有必要数据时说明最小取证方法。证据已足以决定下一步就停止。
- 独立判断或隔离大量材料能改变决策时，委托一人。多条证据能独立获取、互补或检验竞争解释时才并行。后续问题依赖前一结论时，等前轮结束再判断。
- 例如 Vortex 已有多步脚本不代表 Agent 能自主选目标。先查已有用例和历史成本，再看是否有失败轨迹值得专项分析；没有记录不能推断失败率。

## 按问题生成研究委托

先说明这项调查能改变哪个决定，再命名角色。`focus` 写清可检验的问题、方法和反证条件。按需给 `inputs`、`exclude`、`deliverable`（candidates / contract-audit / verification-eval / redteam）。不预设人数和岗位，不强制反方。共享事实与限制，不暗示期望答案。

`/plan consult [范围]` 和 `/plan scout [主题]` 默认直接研判。只有命令的首参数 `--project` 才使用 `.pi-plan/advisors.json` 中对应的 `advisors` 或 `researchers`。未指定主题沿用目标。

需要独立成员时调用 `plan_record(action:"request_advisory", mode:"advisory", scope:"决定及独立研究价值", advisors:[{name:"coverage",role:"任务覆盖分析",focus:"对照真实失败轨迹与测试断言，判断哪些错误会被遗漏"}])`。前沿调研用 `mode:"research"`，核查一手来源、版本与本仓适配。省略 `advisors` 只返回指引，不会授权，不能重复空请求。

## 只读执行与综合判断

- 每轮 1–5 人，额外只读工具在 `tools` 明示。确认阵容、费用和工具后按批准名单共享目录派工，禁止写入、Shell、工作树和二次派工。无 Warp、无界面或选单会话时自行研究，不冒充独立回报。取消即停止。
- 独立取证后等自动回报，不轮询；异常唤醒不代表全部结束。需要追问才保留存活成员，`agent_send` 仅澄清原任务。核查关键来源，重视独有证据而非票数。事实冲突核原文，因果争议找区分性验证，商业取舍交用户。
- 专项直接回答。允许不立项，区分已知、反证和未知。需留存时在收尾前用 `plan_document(kind:"research")` 记录依据与后续行动。
- 全部已派发任务终结后，无新目标用 `plan_record(action:"finish_advisory")` 撤权。申请中止不等于任务结束。仅新证据可能改变决策时再组织下一轮，重新确认。
- 仅用户拍板新目标后使用 `plan_record(action:"set_goal", goal:...)`，按需附 adoptionMode、sources、successCriteria、killCriteria。前沿预研选 `frontier-rd` 模板；验收可记录 adopt / iterate / defer / drop 及实际依据。
