import type { ModelMessage, UserContent } from 'ai'
import { loadInlinePdfPages } from './inline-cache.ts'
import { PDF_INLINE_VISUAL_MAX_BYTES, PDF_INLINE_VISUAL_MAX_PAGES } from './limits.ts'
import { recentUserPdfIds } from '../context/user-turn.ts'
import { referencedPdfAttachmentIds } from './messages.ts'
import type { PdfProcessor } from './processor.ts'
import type { PdfAttachment } from './types.ts'

interface Selection {
  messageIndex: number
  documentNumber: number
  attachment: PdfAttachment
}

type UserParts = Exclude<UserContent, string>

/**
 * 只改写本次 provider 请求副本：小 PDF 在最近一次权威引用处自动附加逐页页面图，
 * 持久化历史继续只保存 PDF 引用，不保存 Base64。
 */
export async function inlineSmallPdfMessages(
  messages: readonly ModelMessage[],
  attachments: readonly PdfAttachment[],
  attachmentDirectory: string,
  processor: PdfProcessor,
  abortSignal: AbortSignal,
  recentIds: ReadonlySet<string> = recentUserPdfIds(messages),
): Promise<ModelMessage[]> {
  const selections = selectInlineAttachments(messages, attachments, recentIds)
  if (selections.length === 0) return [...messages]
  const appended = new Map<number, UserParts>()
  let remainingBytes = PDF_INLINE_VISUAL_MAX_BYTES
  // 优先给最近的引用分配预算，插回消息时恢复原文档顺序。
  for (const selection of selections) {
    const parts: UserParts = []
    try {
      const pages = await loadInlinePdfPages(
        attachmentDirectory,
        selection.attachment,
        processor,
        abortSignal,
      )
      const bytes = pages.reduce((total, page) => total + page.bytes.byteLength, 0)
      if (bytes > remainingBytes) throw new Error('PDF 自动展开超过本次请求的总字节预算')
      remainingBytes -= bytes
      parts.push({
        type: 'text',
        text: `[第 ${selection.documentNumber} 份 PDF，按页排列]`,
      })
      for (const page of pages) {
        parts.push({
          type: 'file',
          data: page.bytes.toString('base64'),
          filename: page.storageName,
          mediaType: 'image/jpeg',
        })
      }
    } catch (error) {
      if (abortSignal.aborted) throw error
      parts.push({
        type: 'text',
        text: `[第 ${selection.documentNumber} 份 PDF 未展开，请用 ReadFile 按页读取]`,
      })
    }
    appended.set(selection.messageIndex, [...parts, ...(appended.get(selection.messageIndex) ?? [])])
  }
  return messages.map((message, index) => {
    const extra = appended.get(index)
    if (!extra || message.role !== 'user') return message
    const original: UserParts = typeof message.content === 'string'
      ? [{ type: 'text', text: message.content }]
      : message.content
    return { ...message, content: [...original, ...extra] }
  })
}

function selectInlineAttachments(
  messages: readonly ModelMessage[],
  attachments: readonly PdfAttachment[],
  recentIds: ReadonlySet<string>,
): Selection[] {
  const byId = new Map(attachments.map((attachment) => [attachment.id, attachment]))
  const seen = new Set<string>()
  const selected: Selection[] = []
  let remainingPages = PDF_INLINE_VISUAL_MAX_PAGES
  for (let index = messages.length - 1; index >= 0 && remainingPages > 0; index--) {
    const message = messages[index]!
    if (message.role !== 'user') continue
    const ids = [...referencedPdfAttachmentIds([message])]
    for (let i = ids.length - 1; i >= 0; i--) {
      const id = ids[i]!
      if (seen.has(id)) continue
      seen.add(id)
      const attachment = byId.get(id)
      if (
        !attachment
        || !recentIds.has(id)
        || attachment.origin === 'web'
        || attachment.pageCount > PDF_INLINE_VISUAL_MAX_PAGES
        || attachment.pageCount > remainingPages
      ) continue
      selected.push({ messageIndex: index, documentNumber: i + 1, attachment })
      remainingPages -= attachment.pageCount
    }
  }
  return selected
}
