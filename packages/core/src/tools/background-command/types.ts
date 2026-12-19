import { z } from 'zod'

export const commandTaskStatusSchema = z.enum([
  'running',
  'stopping',
  'completed',
  'failed',
  'stopped',
  'interrupted',
])

export const persistedCommandTaskSchema = z.object({
  schemaVersion: z.literal(1),
  id: z.string().uuid(),
  sessionId: z.string().min(1),
  command: z.string(),
  cwd: z.string(),
  tty: z.literal(true).optional(),
  status: commandTaskStatusSchema,
  startedAt: z.string().datetime(),
  endedAt: z.string().datetime().optional(),
  exitCode: z.number().int().nullable().optional(),
  failureReason: z.string().optional(),
  outputBytes: z.number().int().nonnegative(),
})

export type CommandTaskStatus = z.infer<typeof commandTaskStatusSchema>
export type PersistedCommandTask = z.infer<typeof persistedCommandTaskSchema>

export function isCommandTaskActive(status: CommandTaskStatus): boolean {
  return status === 'running' || status === 'stopping'
}

export interface CommandTaskSnapshot extends PersistedCommandTask {
  canWrite: boolean
}

export interface CommandOutputChunk {
  task: CommandTaskSnapshot
  output: string
  /** 读取时的终端画面或日志预览，不参与字节偏移计算。 */
  preview?: string
  offset: number
  nextOffset: number
  hasMore: boolean
  /** 为保持有界读取而分段的长行，或从行中间接续的输出。 */
  partialLine: boolean
}

export interface CommandTaskTerminalNotification {
  task: CommandTaskSnapshot
}

export interface CommandTaskNotificationHandoff {
  task: CommandTaskSnapshot
  armed: boolean
}

/** Renderer 使用的只读摘要；不携带日志、stdin 能力或计划内部状态。 */
export interface BackgroundTaskSummary {
  id: string
  sessionId: string
  kind: 'command'
  label: string
  status: CommandTaskStatus
  startedAt: string
  endedAt?: string
  detail?: string
  /** 自然完成或失败时是否通知；用户手动停止独立通知所属模型会话。 */
  wakeOnCompletion: boolean
}

/** 整表快照使用单调修订号，避免 Renderer 恢复与实时推送交错后回退。 */
export interface BackgroundTaskState {
  sessionId: string
  revision: number
  tasks: BackgroundTaskSummary[]
}
