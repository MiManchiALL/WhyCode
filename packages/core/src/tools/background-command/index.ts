import { localWorkspaceIO, type WorkspaceIO } from '../../workspace/io.ts'
import { buildTool, ToolResultError, type ToolDefinition } from '../tool.ts'
import {
  createRunCommandTool,
  RUN_COMMAND_TOOL_NAME,
} from '../run-command/index.ts'
import { CommandSessionManager } from './manager.ts'
import { isCommandTaskActive, type CommandOutputChunk, type CommandTaskSnapshot } from './types.ts'
import { MANAGE_COMMAND_TOOL_NAME } from './constants.ts'
import { manageCommandInputSchema } from './input.ts'
import { manageCommandPrompt } from './prompt.ts'
import { additionalFailureReason, formatCommandList } from './list.ts'

function taskSummary(task: CommandTaskSnapshot, context?: CommandOutputChunk | 'close'): string {
  const details = [
    `任务 ID：${task.id}`,
    `状态：${task.status}${task.tty ? '（tty）' : ''}`,
  ]
  if (task.outputBytes && (!context || context === 'close' || context.hasMore)) details.push(`输出字节：${task.outputBytes}`)
  if (task.status === 'running' && !task.canWrite && context !== 'close') details.push('当前不可写入')
  if (task.exitCode !== undefined) details.push(`退出码：${task.exitCode ?? '未知'}`)
  const reason = additionalFailureReason(task)
  if (reason) details.push(`说明：${reason}`)
  return details.join('\n')
}

function normalizeTerminalLines(text: string): string {
  if (text && !/\S/.test(text)) return '（仅有空白输出）'
  // 重绘可能反复跨越整屏。只在回执中折叠连续三行以上的空白，日志和游标保持原样。
  return text.replace(/\r+\n?/g, '\n').replace(/(^|\n)(?:[ \t]*\n){3,}/g, '$1')
}

function terminalPreview(chunk: CommandOutputChunk): string {
  const log = normalizeTerminalLines(chunk.output)
  if (!chunk.preview) return log
  const screen = normalizeTerminalLines(chunk.preview)
  return Buffer.byteLength(screen) < Buffer.byteLength(log) ? screen : log
}

function formatOutput(chunk: CommandOutputChunk, requestedOffset: number | 'tail'): string {
  const tail = requestedOffset === 'tail'
  const adjusted = chunk.offset !== (tail ? 0 : requestedOffset)
  const details = [taskSummary(chunk.task, chunk)]
  if (adjusted) details.push(`offset: ${chunk.offset}`)
  details.push(`nextOffset: ${chunk.nextOffset}`, `hasMore: ${chunk.hasMore}`)
  if (tail && adjusted) details.push('仅显示末尾输出，可用 read 从 offset=0 读取完整日志。')
  if (chunk.partialLine && (!chunk.task.tty || chunk.hasMore)) details.push('本次包含长行或续接行的片段。')
  const output = chunk.task.tty ? terminalPreview(chunk) : chunk.output
  return `${details.join('\n')}\n\n${output || (tail ? '（无输出）' : '（本次没有新输出）')}`
}

function completedTaskResult(completed: CommandOutputChunk) {
  return { data: formatOutput(completed, 'tail'), isError: completed.task.status !== 'completed' }
}

export interface CommandTools {
  runCommand: ToolDefinition
  manageCommand: ToolDefinition
}

/** 为普通会话装配统一命令入口与会话隔离的后台任务控制工具。 */
export function createCommandTools(
  manager: CommandSessionManager,
  sessionId: string,
  workspaceIO: WorkspaceIO = localWorkspaceIO,
): CommandTools {
  const runCommand = createRunCommandTool({
    workspaceIO,
    async startInBackground(input, ctx) {
      const io = ctx.workspaceIO ?? workspaceIO
      let task = await manager.start({
        sessionId,
        command: input.command,
        shell: input.shell,
        cwd: io.path.resolve(ctx.projectDir, input.cwd ?? '.'),
        workspaceIO: io,
        timeoutMs: input.timeoutMs,
        tty: input.tty,
      })
      const initial = task.tty && isCommandTaskActive(task.status)
        ? await manager.readOutput(sessionId, task.id, 0, undefined, { collectMs: 750 }, ctx.abortSignal)
          .catch(error => {
            // 进程已经启动。取消只结束预览等待，仍需交付任务 ID 并按请求登记通知。
            if (ctx.abortSignal.aborted && error === ctx.abortSignal.reason) return undefined
            throw error
          })
        : undefined
      if (initial) {
        task = initial.task
        if (!isCommandTaskActive(task.status) && !initial.hasMore) return completedTaskResult(initial)
      }
      const handoff = input.wakeOnCompletion && isCommandTaskActive(task.status)
        ? await manager.armTerminalNotification(sessionId, task.id, ctx.turnId)
        : undefined
      if (handoff) task = handoff.task
      if (!isCommandTaskActive(task.status) || handoff?.armed === false) {
        const offset = Math.max(0, task.outputBytes - 64 * 1024)
        return completedTaskResult(await manager.readOutput(sessionId, task.id, offset, 64 * 1024))
      }
      const notice = handoff?.armed
        ? `该命令已由 ${RUN_COMMAND_TOOL_NAME} 转入后台。自然完成或失败后会通知你并自动继续。`
        : `该命令已转入后台。自然完成或失败时不会自动通知你，请用 ${MANAGE_COMMAND_TOOL_NAME} 查看进度或交互。`
      return {
        data: `${initial ? formatOutput(initial, 0) : taskSummary(task)}\n\n${notice}`,
        isError: false,
      }
    },
  })
  const manageCommand = buildTool({
    name: MANAGE_COMMAND_TOOL_NAME,
    description: '查看和管理当前会话的后台命令',
    prompt: manageCommandPrompt(!!workspaceIO.spawnPty),
    inputSchema: manageCommandInputSchema,
    behavior: ({ action }) => action === 'list' || action === 'read'
      ? { kind: 'read', isReadOnly: true }
      : { kind: action === 'stop' ? 'control' : 'execute', isReadOnly: false },
    async execute(input, ctx) {
      if (input.action === 'list') {
        const tasks = await manager.list(sessionId)
        return {
          data: formatCommandList(tasks, await manager.hasPrunedHistory(sessionId), ctx),
          isError: false,
        }
      }
      const taskId = input.taskId!
      if (input.action === 'read') {
        const chunk = await manager.readOutput(sessionId, taskId, input.offset, undefined, input.waitMs, ctx.abortSignal)
        return { data: formatOutput(chunk, input.offset ?? 0), isError: false }
      }
      if (input.action === 'stop') {
        return { data: taskSummary(await manager.stop(sessionId, taskId, { source: 'model', detail: input.reason })), isError: false }
      }
      const closing = input.action === 'close'
      const { task, offset } = await manager.writeInput(sessionId, taskId, input.input ?? '', closing, ctx.abortSignal)
      if (closing) return { data: `标准输入已关闭（EOF）。\n${taskSummary(task, 'close')}`, isError: false }
      if (!task.tty && input.offset === undefined && input.waitMs === undefined) {
        return { data: `输入已写入。\n${taskSummary(task)}`, isError: false }
      }
      const response = await manager.readOutput(sessionId, taskId, input.offset ?? offset, undefined,
        { collectMs: input.waitMs ?? 250 }, ctx.abortSignal).catch(error => {
          throw new ToolResultError(`输入已写入，读取响应失败。请先 read，不要重发。\n${error instanceof Error ? error.message : String(error)}`, { cause: error })
        })
      return { data: `输入已写入。\n${formatOutput(response, input.offset ?? offset)}`, isError: false }
    },
  })
  return { runCommand, manageCommand }
}

export { CommandSessionManager } from './manager.ts'
export { isCommandTaskActive } from './types.ts'
export { MANAGE_COMMAND_TOOL_NAME } from './constants.ts'
export type {
  BackgroundTaskState,
  BackgroundTaskSummary,
  CommandOutputChunk,
  CommandTaskSnapshot,
  CommandTaskStatus,
  CommandTaskTerminalNotification,
} from './types.ts'
