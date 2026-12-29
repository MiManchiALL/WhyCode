import { randomUUID } from 'node:crypto'
import type { FileAttachment } from '../attachments/files.ts'
import type { ImageAttachment, ImageDeliveryMode } from '../attachments/types.ts'
import type { QueuedUserMessage } from '../events.ts'
import type { QuestionReply } from '../user-questions.ts'
import type { PdfAttachment } from '../pdf/types.ts'
import { activatedSkillSchema, skillSummary, type ActivatedSkill } from '../skills/types.ts'

export interface QueuedMessage {
  id: string
  text: string
  attachments: ImageAttachment[]
  imageDelivery: ImageDeliveryMode
  fileAttachments: FileAttachment[]
  pdfAttachments: PdfAttachment[]
  skills: ActivatedSkill[]
  persisted: boolean
  urgent?: boolean
  questionReply?: QuestionReply
}

/** Main 与协调器移交同一条输入，内存会话也保留最初的队列 ID。 */
export function createUserInput(
  text: string,
  attachments: readonly ImageAttachment[],
  persistedInputId: string | undefined,
  pdfAttachments: readonly PdfAttachment[],
  skills: readonly ActivatedSkill[],
  imageDelivery: ImageDeliveryMode = 'native',
  fileAttachments: readonly FileAttachment[] = [],
): QueuedMessage {
  return {
    id: persistedInputId ?? randomUUID(),
    text,
    persisted: persistedInputId !== undefined,
    attachments: [...attachments],
    imageDelivery,
    pdfAttachments: [...pdfAttachments],
    fileAttachments: [...fileAttachments],
    skills: skills.map(skill => activatedSkillSchema.parse(skill)),
  }
}

export function queuedUserMessage(message: QueuedMessage): QueuedUserMessage {
  return {
    id: message.id,
    text: message.text,
    ...(message.questionReply ? { questionIds: message.questionReply.map(item => item.id) } : {}),
    ...(message.attachments.length ? { attachments: message.attachments } : {}),
    ...(message.fileAttachments.length ? { fileAttachments: message.fileAttachments } : {}),
    ...(message.pdfAttachments.length ? { pdfAttachments: message.pdfAttachments } : {}),
    ...(message.skills.length ? { skills: message.skills.map(skillSummary) } : {}),
  }
}
