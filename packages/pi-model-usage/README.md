# Pi Model Usage

显示 Pi 当前 `openai-codex` 或 `minimax-code` 账号的订阅额度；`/usage` 查看两者的额度窗口。数字为**剩余百分比**，`↻` 表示距离服务端返回的重置时间。其他 Provider 不显示状态。

```bash
pi install /Users/lg/workspace/pi-packages/packages/pi-model-usage
```

重启 Pi 或执行 `/reload`。需要分别通过 Pi 的 `/login` 登录 OpenAI Codex 和 MiniMax Code (China)。扩展不使用 MCode 或 Codex CLI 的登录，不要求输入、复制或保存凭据。仅查询当前用户个人工作区的 MiniMax Token Plan，不适用于 MiniMax API Key 计费或团队工作区。

当前 Provider 的状态每两分钟更新，切换模型时立即查询；查询失败时显示简短原因并在 30 秒后重试。状态栏遵循 pi-usage 默认格式，例如 `codex 8% ↻ 2d19h`、`minimax-code 15% ↻ 2h30m · 80% ↻ 6d`；缺少重置时间时显示 `5h:15%` 或 `wk:80%`。只显示服务端实际返回的窗口，不假设所有 Codex 账号都有相同额度窗口。运行 `/usage` 可手动刷新并查看两个 Provider 的详情：Codex 和 MiniMax Code 均使用剩余额度进度条；MiniMax Code 标注 Rolling 和 Weekly 窗口及本地重置时间。不可用时不会把未知额度显示为 0；接口可能延迟或变更，列表出现不保证模型调用权限。Codex 多模型独立窗口列于详情中，状态栏显示基础 Codex 窗口。

请求只发送至服务商官方地址：`chatgpt.com`、`agent.minimax.cn` 和 MiniMax 官方开放平台 `www.minimaxi.com`。扩展通过 Pi 解析并刷新当前凭据，不读取或单独保存认证文件；拒绝向自定义或代理地址关联的 Provider 发送凭据，拒绝 HTTP 重定向。只读查询使用服务商客户端内部接口，未来可能变更或停止提供。

测试：`npm test`。
