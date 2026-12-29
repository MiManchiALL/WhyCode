import { z } from 'zod'
import { commandTaskIdSchema } from './types.ts'
import { MAX_COMMAND_STOP_REASON_CHARS } from './constants.ts'

export const manageCommandInputSchema = z.strictObject({
  action: z.enum(['list', 'read', 'write', 'close', 'stop']).describe('列出任务、读取日志、写入输入、关闭输入或停止任务。'),
  taskId: commandTaskIdSchema.optional().describe('RunCommand 返回的后台任务 ID，除 list 外必填。'),
  input: z.string().max(100_000).optional()
    .describe('写入标准输入的内容，按原样发送，不自动追加换行。write 必填，close 可选，最多 100000 个字符。'),
  offset: z.number().int().nonnegative().optional()
    .describe('日志起始字节位置。传入上次的 nextOffset 续读，传 0 从头读取。write 默认从写入前的日志末尾回读。'),
  endOffset: z.number().int().nonnegative().optional()
    .describe('仅读取此字节位置之前的日志，不包含该位置。可传入之前返回的 nextOffset，仅用于 read。'),
  waitMs: z.number().int().min(0).max(30_000).optional()
    .describe('等待毫秒数，范围 0–30000。read 默认立即读取，write 省略时只写入。传 0 立即读取，传正数等待指定时长后读取，任务结束、日志读满一页或到达 endOffset 时提前返回。'),
  reason: z.string().trim().min(1).max(MAX_COMMAND_STOP_REASON_CHARS)
    .regex(/^[^\r\n]*$/, '停止原因请使用单行文字').optional()
    .describe(`仅用于 stop，简要说明停止原因，限单行 1–${MAX_COMMAND_STOP_REASON_CHARS} 个字符。`),
}).superRefine((input, ctx) => {
  if (input.action !== 'list' && !input.taskId) {
    ctx.addIssue({ code: 'custom', path: ['taskId'], message: `${input.action} 必须提供 taskId` })
  }
  if (input.action === 'write' && input.input === undefined) {
    ctx.addIssue({ code: 'custom', path: ['input'], message: 'write 必须提供 input' })
  }
  if (input.action === 'read' && input.endOffset !== undefined && input.endOffset < (input.offset ?? 0)) {
    ctx.addIssue({ code: 'custom', path: ['endOffset'], message: 'endOffset 不能小于 offset' })
  }
  const allowed = {
    taskId: input.action !== 'list',
    input: input.action === 'write' || input.action === 'close',
    offset: input.action === 'read' || input.action === 'write',
    endOffset: input.action === 'read',
    waitMs: input.action === 'read' || input.action === 'write',
    reason: input.action === 'stop',
  }
  for (const key of Object.keys(allowed) as (keyof typeof allowed)[]) {
    if (!allowed[key] && input[key] !== undefined) {
      ctx.addIssue({ code: 'custom', path: [key], message: `${input.action} 不接受 ${key}` })
    }
  }
})
