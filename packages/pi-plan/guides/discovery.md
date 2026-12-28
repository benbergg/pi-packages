# 前沿探索、动态调研团与专家团立项｜收集 → 立项 → 研发 → 验收

当用户希望追踪前沿技术、探索下一轮高 ROI 方向或对复杂议题引入多视角评议时，**不要急着写 `design`**。按「调研团收集 → 动态专家团立项 → 研发与实验验证 → 验收与结论沉淀」四段式闭环推进，每一步都有硬证据、可量化门槛和止损线。

## 适用场景

- **前沿技术收集与预研**：调研最新论文、开源项目、新架构范式或行业标杆，评估是否值得在本仓做 PoC 预研或增量接入。
- **开放式迭代探索**：尚未确定下一轮目标，需要从架构稳定性、产品/DX、质量评测、安全边界等正交视角找出最高 ROI 靶子。
- **关键节点专家评议**：方案存在激烈架构分歧，或验收阶段需要多视角复核实验指标与采纳结论。

## 全链路四阶段闭环

### 阶段 1：收集（前沿技术调研团 · `mode: "research"`）

1. **动态组建调研团**：
   - 先快速浏览仓库关键结构与既有文档，按议题特点现场定制 3–5 位正交调研角色（如前沿论文/协议追踪、开源标杆与基准评测、本仓架构适配分析、风险与反方质询），或使用 `/plan scout [主题]` / 项目 `.pi-plan/advisors.json` 中的 `researchers` / 内置默认调研团。
   - 调用 `plan_record(action: "request_advisory", mode: "research", scope: ..., advisors: [...], tools?: [...])` 申请授权。若调研成员需要联网搜索、浏览器（如 `mcp__vortex`）或外部文档只读 MCP，在 `tools` 中显式声明，用户批准后将自动透传给共享只读成员（仍严禁写入与运行 Shell）。
2. **溯源与证据铁律**：
   - 每条前沿候选必须附一手来源（URL / 论文标题与年份 / 开源仓库与版本 / 官方文档）以及本仓 `文件:行号` 现状对照；未核实的数据标明 `[待核实]`，严禁臆造。
   - 主控收到回报后必须抽查复核、去重归并，按成熟度、本仓收益、接入代价与风险整理成《前沿技术情报与候选雷达》，保存到 `plan_document(kind: "research")`。

### 阶段 2：立项（动态专家团评议与拍板 · `mode: "advisory"`）

1. **动态组建专家团**：
   - 围绕 `research` 中的候选技术或项目短板，动态设计 2–5 位领域专家（务必包含至少一位负责挑刺、算总账与划止损线的红队/反方视角），调用 `plan_record(action: "request_advisory", mode: "advisory", scope: ..., advisors: [...])` 或由用户触发 `/plan consult`。
   - **多轮交叉质询**：若首轮回报存在重大路线分歧，可在派发时传 `autoClose: false`，用 `agent_send` 向已批准专家发起 1 轮交叉质询，收敛后调用 `agent_close`。
2. **选题拍板与立项锁定**：
   - 主控核实证据、去重归并后更新 `research` 文档（含 Top 3–4 推荐、淘汰项与 Backlog）。
   - 调用 `plan_record(action: "ask", ...)` 列出候选方向、建议立项模式（`poc` / `incremental` / `full` / `watch`）、核心收益与代价，请用户拍板本轮唯一主目标。
   - 用户拍板后，立即调用 `plan_record(action: "set_goal", goal: ..., adoptionMode: ..., sources: [...], successCriteria: [...], killCriteria: [...])` 锁定本轮目标、成功指标与止损线（原始探索命题保留在 `originalGoal`，同时自动收回会诊派工权限）。

### 阶段 3：研发（设计 → 计划 → 执行）

- 进入标准 `design → plan → execute` 流程。
- 前沿技术预研/PoC 落地任务调用 `plan_guide(topics: ["design"], template: "frontier-rd")` 读取专用设计模板，明确基线对照、开关隔离、降级回滚与实验评测方案。
- 实施里程碑应与立项 `successCriteria` 直接对应，用真实评测数据或回归结果通过 `plan_record verify` 记录证据。

### 阶段 4：验收与知识沉淀（`accept` + `verdict`）

- 交付前将基线 vs 实测对比写入 `report`，如遇关键取舍也可在 `待验收` 阶段再次召集动态专家团复议。
- 调用 `plan_record(action: "accept", verdict: "adopt" | "iterate" | "defer" | "drop", verdictNote: ...)` 发起验收：验收卡自动并列展示立项预期指标、止损线、风险分级与采纳结论。
- 即使实验触发止损线选择 `drop`，也应完整归档实测数据与证伪结论（写入 Wiki 或本地 `report`），避免后续重复踩坑。

## 项目定制专家团与调研团（可选）

项目可在仓库根目录创建 `.pi-plan/advisors.json` 固化专属专家团（`advisors`）与调研团（`researchers`），各最多 5 位：

```json
{
  "advisors": [
    {
      "name": "agent-dx",
      "role": "Agent DX 与协议顾问",
      "focus": "工具面易用性、schema 摩擦、token 成本与错误自愈引导",
      "inputs": ["packages/mcp/", "docs/usage-log.md"]
    }
  ],
  "researchers": [
    {
      "name": "mcp-scout",
      "role": "MCP 协议与前沿生态调研员",
      "focus": "追踪 MCP 规范演进、主流 Agent 框架最佳实践与性能基准",
      "inputs": ["packages/mcp/", "README.md"]
    }
  ]
}
```
