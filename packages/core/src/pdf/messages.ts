import type { ModelMessage } from 'ai'
import {
  RECENT_PDF_USER_TURNS, recentUserPdfIds, userTurn, type CompactPdfReferences, type ConversationMessage,
} from '../context/user-turn.ts'
import { COMPACT_CONTINUATION_PREFIX, createCompactApplicationContextMessage } from '../prompts/compact.ts'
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

/** 只补充已退出原始消息的 PDF。历史和本轮共用预算，但回滚到 U 之前时只能恢复历史部分。 */
export function carryCompactPdfReferences(
  target: ConversationMessage[], source: readonly ModelMessage[], attachments: readonly PdfAttachment[],
  sourceRoot: number, prefixIndex: number | null,
): void {
  const retained = referencedPdfAttachmentIds(target)
  const missing = attachments.filter(attachment => !retained.has(attachment.id))
  if (!missing.length) return
  const before = prefixIndex === null ? null : referencedPdfAttachmentIds(source.slice(0, sourceRoot))
  const { history, prefix } = selectPdfReferences(missing, recentUserPdfIds(source), before)
  if (history) target[0] = withCompactPdfs(target[0]!, history)
  if (prefix && prefixIndex !== null) target[prefixIndex] = withCompactPdfs(target[prefixIndex]!, prefix)
}

function withCompactPdfs(message: ConversationMessage, compactPdfs: CompactPdfReferences): ConversationMessage {
  return { ...message, whycode: { ...message.whycode, compactPdfs } }
}

function selectPdfReferences(
  attachments: readonly PdfAttachment[], recentIds: ReadonlySet<string>, before: ReadonlySet<string> | null,
) {
  const refs: { history?: CompactPdfReferences; prefix?: CompactPdfReferences } = {}
  let budget = PDF_REFERENCE_CONTEXT_MAX_CHARS
  for (let i = attachments.length - 1; i >= 0; i--) {
    const attachment = attachments[i]!
    const owner = before && !before.has(attachment.id) ? 'prefix' : 'history'
    const group = refs[owner] ??= { recent: [], other: [], omitted: 0 }
    if (budget >= 0) budget -= referenceLine(attachment).length
    if (budget < 0) group.omitted++
    else if (recentIds.has(attachment.id) && attachment.origin !== 'web') group.recent.push(attachment.id)
    else group.other.push(attachment.id)
  }
  return refs
}

/** 将 H 和 P 携带的附件合成一条请求消息，保持 U、P 和原始尾部相邻。 */
export function projectCompactPdfReferences(
  messages: ConversationMessage[], attachments: Iterable<PdfAttachment>,
): ModelMessage[] {
  const groups: CompactPdfReferences[] = []
  let insertAt = 0
  for (const [index, message] of messages.entries()) {
    const refs = message.whycode?.compactPdfs
    if (!refs) continue
    if (!groups.length) {
      // H 后直接插入。若只有 P 携带引用，P 的前一条就是它所属的 U。
      insertAt = index > 0 && userTurn(messages[index - 1]!) ? index - 1 : index + 1
    }
    groups.push(refs)
  }
  if (!groups.length) return messages
  const context = formatPdfContext(attachments, groups)
  return [...messages.slice(0, insertAt), createCompactApplicationContextMessage(context), ...messages.slice(insertAt)]
}

export function compactPdfAttachmentContext(
  attachments: readonly PdfAttachment[],
  recentIds: ReadonlySet<string> = new Set(),
): string | undefined {
  const { history } = selectPdfReferences(attachments, recentIds, null)
  return history ? formatPdfContext(attachments, [history]) : undefined
}

function formatPdfContext(attachments: Iterable<PdfAttachment>, groups: CompactPdfReferences[]): string {
  const recentIds = new Set(groups.flatMap(group => group.recent))
  const otherIds = new Set(groups.flatMap(group => group.other))
  const omitted = groups.reduce((sum, group) => sum + group.omitted, 0)
  const recent: string[] = []
  const other: string[] = []
  for (const attachment of attachments) {
    if (recentIds.has(attachment.id)) recent.push(referenceLine(attachment))
    else if (otherIds.has(attachment.id)) other.push(referenceLine(attachment))
  }
  const lines = [
    recent.length ? `[压缩前最近 ${RECENT_PDF_USER_TURNS} 轮用户上传的 PDF]` : '',
    ...recent,
    recent.length && other.length ? '[其他 PDF]' : '',
    ...other,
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
 * 回滚/重启后只信任宿主携带的附件 ID 和 user 消息中由应用生成的引用块；assistant 的文字或工具参数
 * 即使碰巧包含附件 UUID，也不能重新激活已退出活动分支的 PDF。
 */
export function referencedPdfAttachmentIds(messages: readonly ConversationMessage[]): Set<string> {
  const ids = new Set<string>()
  for (const message of messages) {
    if (message.role !== 'user') continue
    const refs = message.whycode?.compactPdfs
    if (refs) {
      for (const id of refs.recent) ids.add(id)
      for (const id of refs.other) ids.add(id)
    }
    const text = modelMessageText(message)
    // 压缩摘要由模型生成，可能逐字复述旧引用块。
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
