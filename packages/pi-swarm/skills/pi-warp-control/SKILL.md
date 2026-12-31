---
name: pi-warp-control
description: Control, monitor, schedule, and evaluate interactive Warp Pi sessions (especially pi-plan workflows such as 专家团 /plan consult and 调研团 /plan scout) from agy using pi-warp-ctl.
---

# pi-warp-control

用于在 `agy` 中启动可视化 Warp Pi 会话，驱动 `pi-plan` 任务（如 `/plan consult` 专家团、`/plan scout` 调研团、方案设计/评审/执行），实时监控运行状态、响应审批弹窗、管理团队成员，并在任务结束后产出结构化评估与多会话对比报告。

## CLI 入口

```sh
CTL="node /Users/lg/workspace/pi-packages/packages/pi-swarm/bin/pi-warp-ctl.ts"
```

> 所有命令均支持 `--json` 输出结构化 JSON，便于脚本或 Agent 精确解析。
> 若在 sandbox 中连接本机 Unix Socket 报 `EPERM`，对该条 `pi-warp-ctl` 命令启用 `BypassSandbox: true`。

## 标准工作流（调试与优化 `pi-plan` 专家团示例）

### 1. 在 Warp 中启动可视化主控 Pi 会话

```sh
# 在 Warp 新建 Tab（默认），加载本地开发中的 pi-swarm 与 pi-plan 扩展
$CTL start --name consult-exp1 --cwd /path/to/target-repo --mode tab \
  -e /Users/lg/workspace/pi-packages/packages/pi-swarm \
  -e /Users/lg/workspace/pi-packages/packages/pi-plan \
  -e /Users/lg/workspace/pi-packages/packages/pi-ask

# 若希望自动批准权限类弹窗（如专家团并发派工审批）：
$CTL start --name consult-exp1 --cwd /path/to/target-repo --mode tab --auto-approve

# 若希望在当前 Warp Tab 右侧分屏启动：
$CTL start --name consult-exp1 --cwd /path/to/target-repo --mode split --direction right
```

> 也可以在已打开的 Warp Pi 会话中直接输入 `/warp-ctl start [sessionId]` 临时开启外部控制面。

### 2. 发送 `/plan` 指令并等待阶段或弹窗

```sh
# 发送专家团会诊指令并等待（遇到 UI 弹窗或回合结束时返回；在团队成员运行期间不会误判空闲）
$CTL send consult-exp1 "/plan consult 评估当前模块的架构演进方向" --wait --timeout 180000 --json

# 也可以显式等待所有团队成员回报完毕：
$CTL wait consult-exp1 --until workers-done --timeout 300000 --json
```

### 3. 实时监控与响应交互弹窗

```sh
# 查看完整状态（主控空闲/运行、pi-plan 阶段、专家团各成员状态、待响应弹窗、Token 用量）
$CTL status consult-exp1 --json

# 若有 pendingPrompts，按选项序号（1-based）或文本远程响应（Warp TUI 弹窗会自动同步关闭）
$CTL respond consult-exp1 --index 1
$CTL respond consult-exp1 <promptId> --select "并发专家会诊（Warp 只读成员...）"
$CTL respond consult-exp1 <promptId> --confirm
$CTL respond consult-exp1 <promptId> --text "补充自由输入"
$CTL respond consult-exp1 <promptId> --cancel

# 运行中动态调整自动审批策略
$CTL policy consult-exp1 --auto-approve --prefer "并发专家会诊" --prefer "批准"
$CTL policy consult-exp1 --clear
```

### 4. 查看事件流、消息与成员控制

```sh
# 增量拉取结构化事件（tool_call / tool_result / warp_dispatched / warp_reported / plan_stage_change / ui_prompt_*）
$CTL events consult-exp1 --since 0 --limit 100
$CTL events consult-exp1 --types warp_dispatched,warp_reported,plan_stage_change

# 查看最近对话消息
$CTL messages consult-exp1 --limit 20

# 中止主控或指定专家团成员
$CTL abort consult-exp1
$CTL abort consult-exp1 --member architect

# 关闭指定成员
$CTL close-member consult-exp1 architect
```

### 5. 评估与多轮优化对比

```sh
# 生成评估报告（含耗时、主控+成员团 Token/费用、工具错误、专家完成率、产出文档、异常信号）
$CTL eval consult-exp1 --save

# 对比优化前后的多组实验会话
$CTL compare consult-baseline consult-opt-v1 consult-opt-v2

# 优雅关闭会话（加 --close-surface 同步关闭 Warp Tab/分屏）
$CTL stop consult-exp1 --close-surface
```

## 数据落盘位置

控制会话数据默认保存在 `~/.pi/agent/pi-warp/control/<sessionId>/`（可通过 `PI_WARP_CONTROL_DIR` 覆盖）：
- `meta.json`：会话元数据、Socket 路径、Warp 界面句柄、自动策略
- `events.jsonl`：全量结构化事件流（离线也可随时 `eval` / `compare`）
- `eval.json`：使用 `eval --save` 落盘的评估报告
