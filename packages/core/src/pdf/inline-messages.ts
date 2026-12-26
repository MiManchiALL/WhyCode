import type { ModelMessage, UserContent } from 'ai'
import { parseImageAttachmentReference } from '../attachments/references.ts'
import type { ImageAttachment } from '../attachments/types.ts'
import { READ_FILE_TOOL_NAME } from '../tools/read-file/prompt.ts'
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
  retainedPages?: Set<number>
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
  images?: ReadonlyMap<string, ImageAttachment>,
): Promise<ModelMessage[]> {
  const selections = selectInlineAttachments(messages, attachments, recentIds, images)
  if (selections.length === 0) return [...messages]
  const appended = new Map<number, UserParts[]>()
  let remainingBytes = PDF_INLINE_VISUAL_MAX_BYTES
  // 按近期输入分配预算，排队与插话会让输入顺序和引用编号不同。
  for (const selection of selections) {
    const parts: UserParts = []
    try {
      const rendered = await loadInlinePdfPages(
        attachmentDirectory,
        selection.attachment,
        processor,
        abortSignal,
      )
      const pages = rendered.filter(page => !selection.retainedPages?.has(page.pageNumber))
      const bytes = pages.reduce((total, page) => total + page.bytes.byteLength, 0)
      if (bytes > remainingBytes) throw new Error('PDF 自动展开超过本次请求的总字节预算')
      remainingBytes -= bytes
      parts.push({
        type: 'text',
        text: selection.retainedPages
          ? `[第 ${selection.documentNumber} 份 PDF，第 ${pages.map(page => page.pageNumber).join('、')} 页，其余页见 ReadFile 结果]`
          : `[第 ${selection.documentNumber} 份 PDF，按页排列]`,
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
    const documents = appended.get(selection.messageIndex) ?? []
    documents[selection.documentNumber - 1] = parts
    appended.set(selection.messageIndex, documents)
  }
  return messages.map((message, index) => {
    const documents = appended.get(index)
    if (!documents || message.role !== 'user') return message
    const original: UserParts = typeof message.content === 'string'
      ? [{ type: 'text', text: message.content }]
      : message.content
    // flat 按引用编号拼接每份文档的提示与页图，跳过未选中的位置。
    return { ...message, content: [...original, ...documents.flat()] }
  })
}

function selectInlineAttachments(
  messages: readonly ModelMessage[],
  attachments: readonly PdfAttachment[],
  recentIds: ReadonlySet<string>,
  images?: ReadonlyMap<string, ImageAttachment>,
): Selection[] {
  const byId = new Map(attachments.filter(attachment => recentIds.has(attachment.id)
    && attachment.origin !== 'web' && attachment.pageCount <= PDF_INLINE_VISUAL_MAX_PAGES)
    .map(attachment => [attachment.id, attachment]))
  if (!byId.size) return []
  const candidates = new Map<string, Selection>()
  for (let index = messages.length - 1; index >= 0 && byId.size; index--) {
    const message = messages[index]!
    if (message.role !== 'user') continue
    const ids = [...referencedPdfAttachmentIds([message])]
    for (let i = ids.length - 1; i >= 0; i--) {
      const id = ids[i]!
      const attachment = byId.get(id)
      if (!attachment) continue
      byId.delete(id)
      candidates.set(id, { messageIndex: index, documentNumber: i + 1, attachment })
    }
  }
  if (!candidates.size) return []
  if (images?.size) collectRetainedPdfPages(messages, candidates, images)
  // 压缩可能把较新的插话附件放到原始用户消息前，用正式 turn 中的上传顺序决定预算。
  const selected: Selection[] = []
  let remainingPages = PDF_INLINE_VISUAL_MAX_PAGES
  for (const id of [...recentIds].reverse()) {
    const candidate = candidates.get(id)
    if (!candidate) continue
    const missing = candidate.attachment.pageCount - (candidate.retainedPages?.size ?? 0)
    if (!missing || missing > remainingPages) continue
    selected.push(candidate)
    remainingPages -= missing
    if (!remainingPages) break
  }
  return selected
}

/** 只抵扣本次请求中仍有完整页图的 ReadFile 结果。缓存和已退出活动历史的图片不算。 */
function collectRetainedPdfPages(
  messages: readonly ModelMessage[], candidates: ReadonlyMap<string, Selection>, images: ReadonlyMap<string, ImageAttachment>,
): void {
  for (const message of messages) {
    if (message.role !== 'tool') continue
    for (const part of message.content) {
      if (part.type !== 'tool-result' || part.toolName !== READ_FILE_TOOL_NAME || part.output.type !== 'content') continue
      for (const item of part.output.value) {
        if (item.type !== 'file' || item.data.type !== 'data' || typeof item.data.data !== 'string') continue
        const reference = parseImageAttachmentReference(item.data.data)
        if (!reference || reference.transform.region) continue
        const source = images.get(reference.storageName)?.source
        if (source?.kind !== 'pdf-page') continue
        const candidate = candidates.get(source.pdfAttachmentId)
        if (!candidate || source.pdfSha256 !== candidate.attachment.sha256
          || source.pageNumber > candidate.attachment.pageCount) continue
        candidate.retainedPages ??= new Set()
        candidate.retainedPages.add(source.pageNumber)
      }
    }
  }
}
