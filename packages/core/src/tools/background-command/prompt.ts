export function manageCommandPrompt(tty: boolean): string {
  const terminal = tty
    ? 'tty 任务通过 write 交互，回车通常使用 \\r。查看全屏程序时省略 offset 和 endOffset，read 和写后回读会返回读取时的画面。指定字节位置可回看历史日志。退出时发送程序的退出命令或使用 stop，不支持 close。\n\n'
    : ''
  return `管理当前会话中由 RunCommand 启动的后台命令。

根据 action 选择操作，只提供该操作需要的参数。

- list：列出保留的后台命令、任务 ID、状态和活动任务的已运行时长。cwd 表示任务启动目录，省略时为项目根目录。
- read：读取指定任务的输出和最新状态。普通日志默认从头读取，将上次返回的 nextOffset 作为 offset 续读。可用 offset 和 endOffset 指定日志范围。
- write：原样写入 input，管道按行输入时末尾加 \\n。省略 waitMs 时只写入，可用返回的 nextOffset 继续 read。指定 waitMs 时一并读取响应。
- close：关闭标准输入并发送 EOF。若提供 input，先写入该内容再关闭。关闭输入不会主动停止进程。
- stop：停止任务及其进程树，可用 reason 简要说明原因。对已结束任务调用只返回现有终态。

${terminal}启用 wakeOnCompletion 的任务会在自然完成或失败后通知你并自动继续。等待期间可继续独立工作，或简要说明进度后结束本次响应，避免高频轮询。`
}
