# 当前开发交接便签

只保留未完成、待验证、受阻的事项与下一步。办结后移除条目，稳定结论归入[对应主题](README.md)，完成记录留在 Git。

## 当前任务

- 无。

## 待验证

- Linux SSH 命令转后台待在 Linux 或 WSL Ubuntu 上运行 `remote` 下的 `go test ./...`，并启用 `WHYCODE_SSH_INTEGRATION=1` 运行 [SSH 命令输出测试](../apps/desktop/src/main/ssh/command-output.test.ts)。确认交接时组件主动切换传输模式，后台日志完整，停止时未能传送的输出有明确提示。
- GLM-5.4 和 MiniMax-M4 待配置密钥后验证真实图片输入与流式工具续轮。GPT-6.2 Sol 和 Astra 的直连验证待 OpenAI 额度可用，代理验证待 CLIProxyAPI 实例公布对应路由。
- Windows 远端主机待 PR CI 和双机验收，覆盖局域网、跨网络连接、交互桌面截图、多显示器与不同 DPI、休眠或锁屏恢复及真实模型调用。
- Windows 主机启动应用后按窗口 ID 截图曾有一次未恢复最小化，连续复测未复现，仍需留意。双机验收时用 `remote-host-screenshot-received` 区分首次返回和传输耗时。

## 阻塞

- 完整原生 `window.open` 语义尚未实现，当前仍使用 webview 及受管弹窗。Windows 原型中关闭 `CalculateNativeWinOcclusion` 后，普通 `WebContentsView` 可以后台绘制；原生弹窗的 WindowProxy、opener 和消息通信也可用，但从创建起即隐藏的子页截图仍超时，Electron 43.0.0 与 43.8.6 均复现。未在应用中保留原生视图迁移或全局绘制开关。

## 下一步

- 原生弹窗迁移前，先验证真实 `window.open` 创建的子页从未显示时也能稳定绘制和截图，并覆盖显示/隐藏、侧栏切换及引用弹层，不以普通新建视图的截图成功替代验证。
