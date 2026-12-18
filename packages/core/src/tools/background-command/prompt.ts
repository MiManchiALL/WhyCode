export function manageCommandPrompt(tty: boolean): string {
  const terminal = tty
    ? 'tty 任务通过 write 交互，回车通常使用 \\r，默认收集 250 毫秒的回显和响应。退出时发送程序的退出命令或使用 stop，不支持 close。\n\n'
    : ''
  return `管理当前会话中由 RunCommand 启动的后台命令。

根据 action 选择操作，只提供该操作需要的参数。

- list：列出保留的后台命令、任务 ID 和状态。cwd 表示任务启动目录，省略时为项目根目录。
- read：读取指定任务的日志和最新状态。首次可省略 offset，后续使用结果中的 nextOffset 继续读取。没有新输出且任务仍在运行时，可用 waitMs 等待。
- write：原样写入 input，管道按行输入时末尾加 \\n。指定 offset 或 waitMs 时一并读取响应，传入上次的 nextOffset 可避免遗漏中间输出。
- close：关闭标准输入并发送 EOF。若提供 input，先写入该内容再关闭。关闭输入不会主动停止进程。
- stop：停止任务及其进程树，可用 reason 简要说明原因。对已结束任务调用只返回现有终态。

${terminal}启用 wakeOnCompletion 的任务会在自然完成或失败后通知你并自动继续。等待期间可继续独立工作，或简要说明进度后结束本次响应，避免高频轮询。`
}
