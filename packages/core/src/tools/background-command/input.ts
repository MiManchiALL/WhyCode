import { z } from 'zod'
import { MAX_COMMAND_STOP_REASON_CHARS } from './constants.ts'

export const manageCommandInputSchema = z.strictObject({
  action: z.enum(['list', 'read', 'write', 'close', 'stop']).describe('列出、读取、写入、关闭输入或停止后台命令'),
  taskId: z.string().uuid().optional().describe('后台任务 ID；除 list 外必填'),
  input: z.string().max(100_000).optional().describe('write 必填，close 可选；按原样写入，不自动追加换行'),
  offset: z.number().int().nonnegative().optional().describe('read 从字节 0 开始，write 从写入前的日志末尾开始。传上次的 nextOffset 可连续读取'),
  waitMs: z.number().int().min(0).max(30_000).optional().describe('read 等待新输出的毫秒数，默认 0。write 收集响应的毫秒数，默认 250'),
  reason: z.string().trim().min(1).max(MAX_COMMAND_STOP_REASON_CHARS)
    .regex(/^[^\r\n]*$/, '停止原因请使用单行文字').optional().describe('仅 stop：简短的停止原因'),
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
