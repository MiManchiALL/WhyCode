# 当前开发交接便签

只保留未完成、待验证、受阻的事项与下一步。办结后移除条目，稳定结论归入[对应主题](README.md)，完成记录留在 Git。

## 当前任务

- 无。

## 待验证

- Linux SSH 命令转后台待在 Linux 或 WSL Ubuntu 上运行 `remote` 下的 `go test ./...`，并启用 `WHYCODE_SSH_INTEGRATION=1` 运行 [SSH 命令输出测试](../apps/desktop/src/main/ssh/command-output.test.ts)。确认交接时组件主动切换传输模式，后台日志完整，停止时未能传送的输出有明确提示。
- GLM-5.4 和 MiniMax-M4 待配置密钥后验证真实图片输入与流式工具续轮。
- GPT-6.2 Sol、Astra 和 GPT-6.1 Terra 待使用有额度和快速模式权限的账号，在 OpenAI 直连和 CLIProxyAPI 实例上验证流式工具续轮。对比开关前后的响应 `service_tier`、耗时和用量。
- Windows 远端主机待 PR CI 和双机验收，覆盖局域网、跨网络连接、交互桌面截图、多显示器与不同 DPI、休眠或锁屏恢复及真实模型调用。
- Windows 主机启动应用后按窗口 ID 截图曾有一次未恢复最小化，连续复测未复现，仍需留意。双机验收时用 `remote-host-screenshot-received` 区分首次返回和传输耗时。
- 内置浏览器弹出页待 PR CI 和联想服务器远程 KVM 实测。在已授权的管理界面重新点击“启动 KVM”，确认新标签能建立会话并显示远程画面。直接打开查看器网址不能恢复父子页关系。

## 阻塞

- 无。

## 下一步

- 无。
