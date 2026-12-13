export const MANAGE_COMMAND_PROMPT = `管理由 RunCommand 后台模式启动的当前会话命令。本工具不启动新命令。

根据 action 选择操作，只提供该操作需要的参数：
- list：列出保留的后台命令、任务 ID 和状态。忘记任务 ID，或准备启动可能重复的任务时使用。
- read：读取指定任务的日志和最新状态。首次可省略 offset，后续使用结果中的 nextOffset 继续读取；单次输出有长度限制，完整日志保存在会话中。没有新输出且任务仍在运行时，可用 waitMs 等待；等待超时不会停止任务。
- write：原样写入 input，管道按行输入时末尾加 \\n。指定 offset 或 waitMs 时一并读取响应，使用上次的 nextOffset 可避免遗漏中间输出。没有响应时先 read，不要重复发送。
- close：关闭标准输入并发送 EOF；若提供 input，先写入该内容再关闭。关闭输入不等于停止进程。
- stop：停止任务及其进程树，可用 reason 简要说明原因。对已结束任务调用只返回现有终态。

除 list 外均须提供 taskId。以返回状态判断任务是否结束，不要把暂时没有输出视为完成。
启用 wakeOnCompletion 的任务会在自然完成或失败后通知你；等待期间可继续独立工作，避免高频轮询。
用户主动停止的任务不要自行重启；停止单个任务不代表取消整个对话或计划。`

export const TERMINAL_INPUT_PROMPT = `
tty 任务用 write 交互，回车通常用 \\r。默认收集 250 毫秒的回显和响应，可用 waitMs 调整。终端输入可能回显到日志，勿发送密钥。退出请发送程序的退出命令或用 stop，不能用 close。`
