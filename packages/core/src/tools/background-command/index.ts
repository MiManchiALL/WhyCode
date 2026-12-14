import { localWorkspaceIO, type WorkspaceIO } from '../../workspace/io.ts'
import { unicodeSafePrefix } from '../../text.ts'
import { buildTool, ToolResultError, type ToolDefinition } from '../tool.ts'
import {
  createRunCommandTool,
  RUN_COMMAND_TOOL_NAME,
} from '../run-command/index.ts'
import { CommandSessionManager } from './manager.ts'
import { isCommandTaskActive, type CommandOutputChunk, type CommandTaskSnapshot } from './types.ts'
import { MANAGE_COMMAND_TOOL_NAME } from './constants.ts'
import { manageCommandInputSchema } from './input.ts'
import { MANAGE_COMMAND_PROMPT, TERMINAL_INPUT_PROMPT } from './prompt.ts'
import { formatCommandList } from './list.ts'

function taskSummary(task: CommandTaskSnapshot): string {
  const command = task.command.length > 1_000
    ? `${unicodeSafePrefix(task.command, 1_000)}…（命令已截断）`
    : task.command
  const details = [
    `任务 ID：${task.id}`,
    `状态：${task.status}`,
    ...(task.tty ? ['交互终端：tty'] : []),
    `命令：${command}`,
    `工作目录：${task.cwd}`,
    `输出字节：${task.outputBytes}`,
    `可写入输入：${task.canWrite ? '是' : '否'}`,
  ]
  if (task.exitCode !== undefined) details.push(`退出码：${task.exitCode ?? '未知'}`)
  if (task.failureReason) details.push(`说明：${task.failureReason}`)
  return details.join('\n')
}

function outputSummary(chunk: CommandOutputChunk): string {
  return [
    `offset: ${chunk.offset}; nextOffset: ${chunk.nextOffset}; hasMore: ${chunk.hasMore}`,
    ...(chunk.partialLine && (!chunk.task.tty || chunk.hasMore) ? ['本次包含长行或续接行的片段；完整日志仍保留，使用 nextOffset 可继续读取。'] : []),
  ].join('\n')
}

function formatOutput(chunk: CommandOutputChunk): string {
  return `${taskSummary(chunk.task)}\n${outputSummary(chunk)}\n\n${chunk.output || '（本次没有新输出）'}`
}

function completedTaskResult(completed: CommandOutputChunk) {
  return {
    data:
      `${taskSummary(completed.task)}\n\n` +
      `命令输出（末尾窗口；完整日志可用 ${MANAGE_COMMAND_TOOL_NAME} 读取）：\n${outputSummary(completed)}\n${completed.output || '（无输出）'}`,
    isError: completed.task.status !== 'completed',
  }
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
  const ttyPlatform = workspaceIO.spawnPty ? workspaceIO.platform : undefined
  const runCommand = createRunCommandTool({
    ttyPlatform,
    async startInBackground(input, ctx) {
      const io = ctx.workspaceIO ?? workspaceIO
      let task = await manager.start({
        sessionId,
        command: input.command,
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
        ? `该命令已由 ${RUN_COMMAND_TOOL_NAME} 转入后台。自然进入 completed/failed 终态后，应用会通知你并自动继续；需要中间进度或交互时再使用 ${MANAGE_COMMAND_TOOL_NAME}。`
        : `该命令已转入后台，自然完成或失败时不会自动通知你；用户手动停止时会通知。需要查看进度或交互时使用 ${MANAGE_COMMAND_TOOL_NAME}。`
      return {
        data: `${initial ? formatOutput(initial) : taskSummary(task)}\n\n${notice}`,
        isError: false,
      }
    },
  })
  const manageCommand = buildTool({
    name: MANAGE_COMMAND_TOOL_NAME,
    description: '查看和管理当前会话的后台命令',
    prompt: MANAGE_COMMAND_PROMPT + (ttyPlatform ? TERMINAL_INPUT_PROMPT : ''),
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
        return { data: formatOutput(chunk), isError: false }
      }
      if (input.action === 'stop') {
        return { data: taskSummary(await manager.stop(sessionId, taskId, { source: 'model', detail: input.reason })), isError: false }
      }
      const closing = input.action === 'close'
      const { task, offset } = await manager.writeInput(sessionId, taskId, input.input ?? '', closing, ctx.abortSignal)
      if (closing) return { data: `标准输入已关闭（EOF）。\n${taskSummary(task)}`, isError: false }
      if (!task.tty && input.offset === undefined && input.waitMs === undefined) {
        return { data: `输入已写入。\n${taskSummary(task)}`, isError: false }
      }
      const response = await manager.readOutput(sessionId, taskId, input.offset ?? offset, undefined,
        { collectMs: input.waitMs ?? 250 }, ctx.abortSignal).catch(error => {
          throw new ToolResultError(`输入已写入，读取响应失败。请先 read，不要重发。\n${error instanceof Error ? error.message : String(error)}`, { cause: error })
        })
      return { data: `输入已写入。\n${formatOutput(response)}`, isError: false }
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
