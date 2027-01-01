---
name: pi-control
description: 从 agy、Pi 或脚本启动并控制本机独立 Pi 会话，查看 UI、代答弹窗、验证 pi-factory 流程、运行声明式回归套件与比较会话报告。
---

在主控 Pi 用 `pi_control`，在 agy 或脚本用 `pi-ctl`（未链接 bin 时，用 Node 22.18+ 运行相对此 Skill 的 `../../bin/pi-ctl.ts`）。每次 start 使用新会话名。默认在 Warp 新 Tab 中运行，可用 `--mode split --tab ID` 或 `--mode headless`。项目首次信任提示在控制面启动之前，由人类处理。

```sh
pi-ctl start --name review01 --cwd /path/to/repo --profile factory --json
pi-ctl send review01 '/factory 研究现有实现' --wait --json
pi-ctl screen review01 --json
pi-ctl respond review01 PROMPT_ID --select '暂缓' --json
pi-ctl wait review01 --until settled --json
pi-ctl eval review01 --save --json
pi-ctl stop review01 --close-surface --json
```

普通开发可省略 profile，`send` 发送用户任务；进行中的回合用 `--steer` 或 `--follow-up`。扩展命令默认展开，不要用 `--raw` 发送 `/factory`。`settled` 遇弹窗立即返回，`idle` 则包括后台 Factory 与成员均空闲；也可等待 `prompt`、`factory-phase:已交付`、`factory-done` 或 `workers-done`。`pi_control` 使用相同的 action 名；`start` 的 `name` 是新会话名，后续用 `sessionId`。`config` 可指定 `--model`、`--provider`、`--thinking`。

先读完整标题、选项、授权范围和费用，再按真实用户的授权决定。不要把研究授权当成发送源码、执行脚本或提交的授权。无人明确授权时选择暂缓或留给人类。`--index` 从 1 开始；`--text` 原样提交（包括多行 editor）；`--cancel` 取消。人类已在 Tab 中回答时重新读取 screen，不将原答案投递给下一个弹窗。editor 默认仅远程提交；显式设置 `policy --local-editor` 后由人类在 TUI 中提交。`policy --auto-read-pages` 只翻阅分页，不批准后续授权。`screen.uiSnapshot.lastPagedContent` 含分页正文。`policy` 替换策略，`--clear` 恢复默认。

使用 `messages` 查看对话与 `factory-milestone`；`events --since SEQ --limit N` 增量读取。会话数据在 `~/.pi/agent/pi-control/`，可用 `PI_CONTROL_ROOT` 或 `--control-dir` 隔离。报告可能包含任务、提示和本地路径，只在获准的范围内分享。

### 固定剧本

`pi-ctl run-suite suite.json --json`。路径相对剧本目录。每个 case 新启会话，默认 headless + factory。规则依次按弹窗标题正则匹配，未匹配即失败，不猜测授权。可比较报告字段与字面量或另一个数值字段，不执行 JS。即使断言失败仍保留 `eval.json`，命令退出码非零。

```json
{"cases":[{"name":"review-only","fixture":"./fixtures/repo","command":"/factory 研究测试仓","timeoutMs":60000,"rules":[{"match":"^Factory ·","select":"暂缓"}],"assertions":["finalPhase === '待选仓'","prompts.bySource.remote >= 1","anomalies.length === 0"]}]}
```

`pi-ctl compare RUN_A RUN_B` 输出 Markdown，`--json` 输出同一批指标。区分真实模型请求与 fixture；未执行验证不等于通过。旧 `pi-warp-ctl` 已退役，请使用 `pi-ctl start` 新建会话。可重复传 `--tag`，通过 `wait --until plan-status:review` 等待规划阶段。
