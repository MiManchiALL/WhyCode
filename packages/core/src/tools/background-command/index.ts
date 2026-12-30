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

type OutputAction = 'start' | 'read' | 'write'

function taskSummary(
  task: CommandTaskSnapshot,
  action: OutputAction | 'close' | 'stop',
  cursor?: Pick<CommandOutputChunk, 'nextOffset' | 'hasMore'>,
  adjustedOffset?: number,
): string {
  const details: string[] = []
  if (task.server) details.push(`服务器：${task.server.label}`)
  if (action === 'start') details.push(`任务 ID：${task.id}`)
  details.push(`状态：${task.status}${task.tty ? '（tty）' : ''}`)
  if (task.outputBytes && (!cursor || cursor.hasMore)) details.push(`输出字节：${task.outputBytes}`)
  if (task.status === 'running' && !task.canWrite && action !== 'close') details.push('当前不可写入')
  if (task.exitCode !== undefined) details.push(`退出码：${task.exitCode ?? '未知'}`)
  const reason = additionalFailureReason(task)
  if (reason) details.push(`说明：${reason}`)
  if (adjustedOffset !== undefined) details.push(`offset: ${adjustedOffset}`)
  if (cursor) {
    details.push(`nextOffset: ${cursor.nextOffset}`)
    if (action !== 'write' || cursor.hasMore) details.push(`hasMore: ${cursor.hasMore}`)
  }
  return details.join('\n')
}

function formatOutput(action: OutputAction, chunk: CommandOutputChunk, requestedOffset: number | 'tail'): string {
  const tail = requestedOffset === 'tail'
  const adjusted = chunk.offset !== (tail ? 0 : requestedOffset)
  const details = [taskSummary(chunk.task, action, chunk, adjusted ? chunk.offset : undefined)]
  if (tail && adjusted) details.push('仅显示末尾输出，可用 read 从 offset=0 读取完整日志。')
  if (chunk.partialLine && (!chunk.task.tty || chunk.hasMore)) details.push('本次包含长行或续接行的片段。')
  const output = chunk.preview ?? chunk.output
  return `${details.join('\n')}\n\n${output || (tail ? '（无输出）' : '（本次没有新输出）')}`
}

function completedTaskResult(completed: CommandOutputChunk) {
  return { data: formatOutput('start', completed, 'tail'), isError: completed.task.status !== 'completed' }
}

function backgroundResult(task: CommandTaskSnapshot, notice: string, initial?: CommandOutputChunk) {
  const summary = initial ? formatOutput('start', initial, 0) : taskSummary(task, 'start')
  return { data: `${summary}\n\n${notice}自然完成或失败后会通知你并自动继续。`, isError: false }
}

export interface CommandTools {
  runCommand: ToolDefinition
  manageCommand: ToolDefinition
  owner: (taskId: string) => Promise<CommandTaskSnapshot['server']>
}

/** 为普通会话装配统一命令入口与会话隔离的后台任务控制工具。 */
export function createCommandTools(
  manager: CommandSessionManager,
  sessionId: string,
  workspaceIO: WorkspaceIO = localWorkspaceIO,
  ssh = false,
): CommandTools {
  const runCommand = createRunCommandTool({
    workspaceIO, ssh,
    background: {
      async start(input, ctx) {
        const io = ctx.workspaceIO ?? workspaceIO
        let task = await manager.start({
          sessionId,
          command: input.command,
          server: ctx.sshOwner,
          shell: input.shell,
          cwd: io.path.resolve(ctx.projectDir, input.cwd ?? '.'),
          workspaceIO: io,
          timeoutMs: input.timeoutMs,
          tty: input.tty,
        })
        // 任务已经启动，预览失败不能丢失任务 ID 或跳过完成通知。
        let previewError = ''
        const previewFailed = (error: unknown) => {
          if (!ctx.abortSignal.aborted || error !== ctx.abortSignal.reason) {
            previewError = `输出预览失败：${error instanceof Error ? error.message : String(error)}。可用 read 重试。`
          }
          return undefined
        }
        const initial = task.tty && isCommandTaskActive(task.status)
          ? await manager.readOutput(sessionId, task.id, { latestFrom: 0 }, undefined, { collectMs: 750 }, ctx.abortSignal)
            .catch(previewFailed)
          : undefined
        if (initial) {
          task = initial.task
          if (!isCommandTaskActive(task.status) && !initial.hasMore) return completedTaskResult(initial)
        }
        if (isCommandTaskActive(task.status)) task = await manager.armTerminalNotification(sessionId, task.id)
        if (!isCommandTaskActive(task.status)) {
          const offset = Math.max(0, task.outputBytes - 64 * 1024)
          const tail = previewError ? undefined : await manager.readOutput(sessionId, task.id, { latestFrom: offset }, 64 * 1024)
            .catch(previewFailed)
          if (tail) return completedTaskResult(tail)
          return { data: `${taskSummary(task, 'start')}\n${previewError}`, isError: task.status !== 'completed' }
        }
        const result = backgroundResult(task, `该命令已由 ${RUN_COMMAND_TOOL_NAME} 转入后台。`, initial)
        if (previewError) result.data += `\n${previewError}`
        return result
      },
      async adopt(command, reason) {
        const task = await manager.adopt({ ...command, sessionId })
        if (!task) return
        if (!isCommandTaskActive(task.status)) return { data: taskSummary(task, 'start'), isError: task.status !== 'completed' }
        return backgroundResult(task, reason === 'steer' ? '因用户插话，命令已转入后台。' : '前台已等待 2 分钟，命令已转入后台。')
      },
    },
  })
  const manageCommand = buildTool({
    name: MANAGE_COMMAND_TOOL_NAME,
    description: '查看和管理当前会话的后台命令',
    prompt: manageCommandPrompt(ssh || !!workspaceIO.spawnPty),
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
        const chunk = await manager.readOutput(sessionId, taskId, input.offset ?? { latestFrom: 0 }, undefined,
          { collectMs: input.waitMs ?? 0, endOffset: input.endOffset }, ctx.abortSignal)
        return { data: formatOutput('read', chunk, input.offset ?? 0), isError: false }
      }
      if (input.action === 'stop') {
        const task = await manager.stop(sessionId, taskId, { source: 'model', detail: input.reason })
        return { data: taskSummary(task, 'stop'), isError: false }
      }
      const closing = input.action === 'close'
      const { task, offset: beforeWrite, revision } = await manager.writeInput(sessionId, taskId, input.input ?? '', closing, ctx.abortSignal)
      if (closing) return { data: `标准输入已关闭（EOF）。\n${taskSummary(task, 'close')}`, isError: false }
      const offset = Math.min(input.offset ?? beforeWrite, beforeWrite)
      if (input.waitMs === undefined) {
        const cursor = { nextOffset: offset, hasMore: offset < task.outputBytes }
        return { data: `输入已写入。\n${taskSummary(task, 'write', cursor)}`, isError: false }
      }
      const position = input.offset === undefined ? { latestFrom: offset, sinceRevision: revision } : offset
      const response = await manager.readOutput(sessionId, taskId, position, undefined,
        { collectMs: input.waitMs }, ctx.abortSignal).catch(error => {
          throw new ToolResultError(`输入已写入，读取响应失败。请先 read，不要重发。\n${error instanceof Error ? error.message : String(error)}`, { cause: error })
        })
      return { data: `输入已写入。\n${formatOutput('write', response, offset)}`, isError: false }
    },
  })
  return { runCommand, manageCommand, owner: id => manager.taskOwner(sessionId, id) }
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
