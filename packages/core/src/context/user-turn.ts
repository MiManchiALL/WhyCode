import type { ModelMessage } from 'ai'
import { z } from 'zod'
import { fileReferenceSchema } from '../attachments/files.ts'
import { findPendingTurnAbortedIndex, turnInterruptionReasonSchema } from '../session/interruption.ts'
import { pendingQuestionSchema, userQuestionSchema, questionReplySchema } from '../user-questions.ts'

export const RECENT_PDF_USER_TURNS = 3
const pdfTurnSchema = z.object({ id: z.string().min(1), pdfIds: z.array(z.string().uuid()) }).strict()
export const conversationMetadataSchema = z.object({
  providerUsage: z.strictObject({
    modelId: z.string().min(1),
    instructionsVersion: z.string().regex(/^sha256:[a-f0-9]{64}$/).nullable(),
    inputTokens: z.number().int().positive(),
    outputTokens: z.number().int().nonnegative().optional(),
    overheadTokens: z.number().int().nonnegative(),
    projectionDelta: z.number().int(),
    requestProjectionDelta: z.number().int(),
  }).optional(),
  files: z.array(fileReferenceSchema).optional(),
  userTurn: pdfTurnSchema.extend({ startsTurn: z.boolean() }).optional(),
  pdfIds: pdfTurnSchema.shape.pdfIds.optional(),
  auxiliaryImageIds: z.array(z.string().uuid()).optional(),
  turnInterruption: turnInterruptionReasonSchema.optional(),
  pendingQuestions: z.array(pendingQuestionSchema).optional(),
  questionBatch: userQuestionSchema.optional(),
  skippedQuestionIds: z.array(z.string().min(1)).optional(),
  questionReply: questionReplySchema.optional(),
  recentUserTurns: z.array(pdfTurnSchema).max(RECENT_PDF_USER_TURNS).optional(),
  compactPdfs: z.strictObject({
    recent: z.array(z.string().uuid()),
    other: z.array(z.string().uuid()),
    omitted: z.number().int().nonnegative(),
  }).optional(),
}).strict()
type ConversationMetadata = z.infer<typeof conversationMetadataSchema>
export type ProviderContextUsage = NonNullable<ConversationMetadata['providerUsage']>
export type PdfUserTurn = z.infer<typeof pdfTurnSchema>
export type CompactPdfReferences = NonNullable<ConversationMetadata['compactPdfs']>
export type ConversationMessage = ModelMessage & { whycode?: ConversationMetadata }

/** 宿主输入入口提供身份；不从 role、提示词标签或自然语言猜测正式 turn。 */
export function withUserTurn(
  message: ConversationMessage, id: string, startsTurn: boolean,
): ModelMessage {
  const { pdfIds = [], ...metadata } = message.whycode ?? {}
  return { ...message, whycode: { ...metadata, userTurn: { id, pdfIds, startsTurn } } } as ConversationMessage
}

export function userTurn(message: ModelMessage): ConversationMetadata['userTurn'] {
  return (message as ConversationMessage).whycode?.userTurn
}

/** 正式输入的附件归入对应 turn，待交付输入与宿主补充消息直接携带附件。 */
export function messagePdfIds(message: ConversationMessage): readonly string[] {
  const metadata = message.whycode
  return (metadata?.userTurn ?? metadata)?.pdfIds ?? []
}

export function latestUserTurnIndex(messages: readonly ModelMessage[]): number {
  return messages.findLastIndex(message => userTurn(message)?.startsTurn === true)
}

/** 压缩只携带最近三个 turn 的附件身份，不复制用户正文或回滚锚点。 */
export function recentPdfUserTurns(messages: readonly ModelMessage[]): PdfUserTurn[] {
  const turns = new Map<string, Set<string>>()
  for (const message of messages) {
    const metadata = (message as ConversationMessage).whycode
    if (metadata?.recentUserTurns) {
      turns.clear()
      for (const turn of metadata.recentUserTurns) turns.set(turn.id, new Set(turn.pdfIds))
    }
    const turn = metadata?.userTurn
    if (turn) {
      if (turn.startsTurn && !turns.has(turn.id)) turns.set(turn.id, new Set())
      const pdfs = turns.get(turn.id)
      for (const id of turn.pdfIds) pdfs?.add(id)
    }
    while (turns.size > RECENT_PDF_USER_TURNS) turns.delete(turns.keys().next().value!)
  }
  return [...turns].map(([id, pdfIds]) => ({ id, pdfIds: [...pdfIds] }))
}

export function recentUserPdfIds(messages: readonly ModelMessage[]): Set<string> {
  return new Set(recentPdfUserTurns(messages).flatMap(turn => turn.pdfIds))
}

export function carryRecentPdfTurns(message: ConversationMessage, source: readonly ModelMessage[]) {
  return {
    ...message,
    whycode: { ...message.whycode, recentUserTurns: recentPdfUserTurns(source) },
  }
}

export type ConversationPurpose = 'ordinary' | 'notification'

/** 元数据随 canonical messages 持久化，但绝不作为 Provider 参数或提示词发送。 */
export function withoutConversationMetadata(
  messages: readonly ConversationMessage[], purpose: ConversationPurpose = 'ordinary',
): ModelMessage[] {
  return stripConversationMetadata(projectTurnInterruptions(messages, purpose))
}

export function stripConversationMetadata(messages: readonly ConversationMessage[]): ModelMessage[] {
  return messages.map(({ whycode: _, ...message }) => message)
}

export function projectTurnInterruptions(
  messages: readonly ConversationMessage[], purpose: ConversationPurpose,
): ModelMessage[] {
  const pending = purpose === 'notification' ? findPendingTurnAbortedIndex(messages) : null
  const result: ModelMessage[] = []
  for (const [index, message] of messages.entries()) {
    const { whycode } = message
    if (index === pending && whycode?.turnInterruption === 'user-cancel') {
      result.push({ role: 'user', content: '<system-reminder>用户已停止此前的回合，未完成的请求不再作为待办。</system-reminder>' })
    }
    if (whycode?.turnInterruption && message.content === '') continue
    result.push(message)
  }
  return result
}
