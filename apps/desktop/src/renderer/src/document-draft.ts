import type { FileMessageAttachmentInput, QueuedUserMessage } from '@whycode/core'

export type DocumentKind = 'pdf' | 'file'

interface DocumentDraftBase {
  id: string
  name: string
  byteLength: number | null
  pageCount?: number
}

export type DocumentDraft =
  | (DocumentDraftBase & { kind: 'path'; path: string })
  | (DocumentDraftBase & { kind: 'stored'; attachmentId: string })

export function prepareDocumentDrafts(drafts: readonly DocumentDraft[]): FileMessageAttachmentInput[] {
  return drafts.map(draft => draft.kind === 'path'
    ? { kind: 'path', path: draft.path, ...(draft.byteLength === null ? { directory: true as const } : {}) }
    : { kind: 'stored', attachmentId: draft.attachmentId })
}

export function restoredDocumentDrafts(message: QueuedUserMessage, kind: DocumentKind): DocumentDraft[] {
  const attachments: readonly DocumentDraftBase[] | undefined = kind === 'pdf' ? message.pdfAttachments : message.fileAttachments
  return (attachments ?? []).map(attachment => ({
    kind: 'stored',
    id: attachment.id,
    name: attachment.name,
    byteLength: attachment.byteLength,
    pageCount: attachment.pageCount,
    attachmentId: attachment.id,
  }))
}
