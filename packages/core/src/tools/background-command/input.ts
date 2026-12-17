import { z } from 'zod'
import { MAX_COMMAND_STOP_REASON_CHARS } from './constants.ts'

export const manageCommandInputSchema = z.strictObject({
  action: z.enum(['list', 'read', 'write', 'close', 'stop']).describe('列出任务、读取日志、写入输入、关闭输入或停止任务。'),
  taskId: z.string().pipe(z.uuid()).optional().describe('RunCommand 返回的后台任务 ID，除 list 外必填。'),
  input: z.string().max(100_000).optional()
    .describe('写入标准输入的内容，按原样发送，不自动追加换行。write 必填，close 可选，最多 100000 个字符。'),
  offset: z.number().int().nonnegative().optional()
    .describe('日志读取的起始字节位置。read 默认从 0 开始，write 默认从写入前的日志末尾开始。传入上次的 nextOffset 可连续读取。'),
  waitMs: z.number().int().min(0).max(30_000).optional()
    .describe('read 等待新输出的毫秒数，默认 0。write 回读时收集响应的毫秒数，默认 250。范围 0–30000。'),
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
  const allowed = {
    taskId: input.action !== 'list',
    input: input.action === 'write' || input.action === 'close',
    offset: input.action === 'read' || input.action === 'write',
    waitMs: input.action === 'read' || input.action === 'write',
    reason: input.action === 'stop',
  }
  for (const key of Object.keys(allowed) as (keyof typeof allowed)[]) {
    if (!allowed[key] && input[key] !== undefined) {
      ctx.addIssue({ code: 'custom', path: [key], message: `${input.action} 不接受 ${key}` })
    }
  }
})
