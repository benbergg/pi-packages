# Pi MiniMax Code Provider（中国区）

通过 MiniMax Code 账号设备授权接入 Pi；不是 MiniMax API Key。需要 Pi 1.10.0 或兼容版本和 Node.js 20.3+。

## 安装

```bash
pi install /Users/lg/workspace/pi-packages/packages/pi-minimax-code
```

Pi 直接读取本目录，不会复制源码。升级或重装 Pi 时保留本目录和 Pi 配置即可继续使用；若 Pi 配置被删除，重新执行安装命令。建议通过 Git 备份本目录，不要提交 `~/.pi/agent/auth.json`。

## 使用

重启 Pi 或执行 `/reload`，用 `/login` 选择 `MiniMax Code (China)`，按提示在浏览器完成授权。然后在 `/model` 搜索 `minimax-code`；通过 Provider 名称与 Pi 内置的 `minimax-cn` 区分。登录信息由 Pi 保存和刷新，与 MCode 的认证文件独立。

模型列表来自 MiniMax 官方目录，不写死模型 ID；仅展示提供有效上下文和输出限制的条目。启动时尝试获取目录，打开模型选择器时会再次刷新并保存快照。网络不可用时使用最后保存的快照；从未成功获取且离线时无法列出模型。目录出现不保证账号有权限，实际调用以服务端鉴权为准。

模型费用字段为零仅表示未知单价，不代表免费；调用可能消耗账号套餐。

## 验证状态

本项目为初始适配，真实账号登录、流式响应及工具调用仍需端到端验证。若出现异常，请勿分享令牌、完整授权地址或对话内容。

```bash
npm test
pi --list-models minimax-code
```
