import type { ModelMessage } from 'ai'
import { RECENT_PDF_USER_TURNS } from '../context/user-turn.ts'
import { COMPACT_CONTINUATION_PREFIX } from '../prompts/compact.ts'
import { modelMessageText } from '../text.ts'
import type { PdfAttachment } from './types.ts'
import { attachmentReference, attachmentReferenceId } from '../file-read.ts'

const PDF_REFERENCE_CONTEXT_MAX_CHARS = 20_000
const PDF_REFERENCE_START = '<whycode-pdf-attachments>'
const PDF_REFERENCE_END = '</whycode-pdf-attachments>'

/** 只注入稳定引用和边界，不把 PDF 原文或字节直接塞进模型上下文。 */
export function withPdfAttachmentReferences(
  text: string,
  attachments: readonly PdfAttachment[],
): string {
  if (attachments.length === 0) return text
  return `${text}\n\n${referenceBlock(attachments.map(referenceLine))}`
}

/** 压缩可能移除原始消息。先按时间选取引用，再按压缩时的上传窗口分组。 */
export function compactPdfAttachmentContext(
  attachments: readonly PdfAttachment[],
  recentIds: ReadonlySet<string> = new Set(),
): string | undefined {
  if (attachments.length === 0) return undefined
  const recent: string[] = []
  const other: string[] = []
  let used = 0
  for (let i = attachments.length - 1; i >= 0; i--) {
    const attachment = attachments[i]!
    const line = referenceLine(attachment)
    if (used + line.length > PDF_REFERENCE_CONTEXT_MAX_CHARS) break
    const group = recentIds.has(attachment.id) && attachment.origin !== 'web' ? recent : other
    group.push(line)
    used += line.length
  }
  const omitted = attachments.length - recent.length - other.length
  const lines = [
    recent.length ? `[压缩前最近 ${RECENT_PDF_USER_TURNS} 轮用户上传的 PDF]` : '',
    ...recent.reverse(),
    recent.length && other.length ? '[其他 PDF]' : '',
    ...other.reverse(),
  ].filter(Boolean)
  return [
    '内容不足时，主动用 ReadFile 按页读取以下 PDF。',
    referenceBlock(lines),
    omitted > 0 ? `[已省略较早的 ${omitted} 个 PDF 引用。如需读取，请让用户重新附加。]` : '',
  ].filter(Boolean).join('\n')
}

function referenceBlock(lines: string[]): string {
  return [PDF_REFERENCE_START, ...lines, PDF_REFERENCE_END].join('\n')
}

/**
 * 回滚/重启后只信任 user 消息中由应用生成的引用块；assistant 的文字或工具参数
 * 即使碰巧包含附件 UUID，也不能重新激活已退出活动分支的 PDF。
 */
export function referencedPdfAttachmentIds(messages: readonly ModelMessage[]): Set<string> {
  const ids = new Set<string>()
  for (const message of messages) {
    if (message.role !== 'user') continue
    const text = modelMessageText(message)
    // 压缩摘要由模型生成，可能逐字复述旧引用块；权威重注入位于独立 system-reminder。
    if (text.startsWith(COMPACT_CONTINUATION_PREFIX)) continue
    let insideReferenceBlock = false
    for (const line of text.split('\n')) {
      if (line === PDF_REFERENCE_START) {
        insideReferenceBlock = true
        continue
      }
      if (line === PDF_REFERENCE_END) {
        insideReferenceBlock = false
        continue
      }
      if (!insideReferenceBlock || !line.startsWith('{')) continue
      const id = parseReferenceId(line)
      if (id) ids.add(id)
    }
  }
  return ids
}

function referenceLine(attachment: PdfAttachment): string {
  return JSON.stringify({
    path: attachmentReference(attachment.id),
    name: attachment.name,
    pageCount: attachment.pageCount,
    ...(attachment.origin ? { origin: attachment.origin } : {}),
  })
}

function parseReferenceId(line: string): string | null {
  try {
    const value: unknown = JSON.parse(line)
    return typeof value === 'object'
      && value !== null
      && 'path' in value
      && typeof value.path === 'string'
      ? attachmentReferenceId(value.path)
      : null
  } catch {
    return null
  }
}
