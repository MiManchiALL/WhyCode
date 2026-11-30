import type { z } from 'zod'
import type { FileAttachment } from '../attachments/files.ts'
import type { ImageAttachment } from '../attachments/types.ts'

export function validateUserMessageBody(
  message: { text: string; attachments?: readonly ImageAttachment[]; fileAttachments?: readonly FileAttachment[] },
  ctx: z.RefinementCtx,
): void {
  if (!message.text && !message.attachments?.length && !message.fileAttachments?.length) {
    ctx.addIssue({ code: 'custom', path: ['text'], message: '空正文输入必须包含附件' })
  }
}
