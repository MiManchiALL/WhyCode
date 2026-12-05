import { filePathKey, localFilePath } from './local-files.ts'
import { useCallback, useRef, useState } from 'react'
import type { PdfAttachment } from '@whycode/core'
import { FILE_ATTACHMENT_MAX_COUNT, type FileReference } from '@whycode/core/file-attachments'
import { PDF_ATTACHMENT_MAX_COUNT, PDF_ATTACHMENT_MAX_SOURCE_BYTES, PDF_ATTACHMENT_MAX_TOTAL_BYTES } from '@whycode/core/pdf-limits'
import { FileText, Folder, X } from 'lucide-react'
import type { DocumentDraft, DocumentKind } from './document-draft.ts'

export function useDocumentDrafts(kind: DocumentKind, onError: (message: string) => void) {
  const limit = kind === 'pdf' ? PDF_ATTACHMENT_MAX_COUNT : FILE_ATTACHMENT_MAX_COUNT
  const [drafts, setDrafts] = useState<DocumentDraft[]>([])
  const draftsRef = useRef<DocumentDraft[]>([])
  const replace = useCallback((next: DocumentDraft[]) => {
    draftsRef.current = next
    setDrafts(next)
  }, [])
  const remove = useCallback((id: string) => {
    replace(draftsRef.current.filter((draft) => draft.id !== id))
  }, [replace])
  const detach = useCallback(() => {
    const detached = draftsRef.current
    replace([])
    return detached
  }, [replace])
  const restore = useCallback((rejected: readonly DocumentDraft[]) => {
    const known = new Set(draftsRef.current.map((draft) => draft.id))
    const candidates = rejected.filter((draft) => !known.has(draft.id))
    replace([...candidates, ...draftsRef.current].slice(0, limit))
  }, [limit, replace])
  const addFiles = useCallback((files: readonly File[], directories?: ReadonlySet<File>) => {
    if (!files.length) return
    const result = appendDocumentDrafts(draftsRef.current, files, kind, limit, directories)
    replace(result.drafts)
    if (result.errors.length > 0) onError(`部分附件未添加（${result.errors.join('；')}）`)
  }, [kind, limit, onError, replace])
  return { drafts, addFiles, remove, replace, detach, restore }
}

export function DocumentDraftStrip({
  drafts,
  pdf = false,
  progress,
  onRemove,
  variant = 'composer',
}: {
  drafts: readonly DocumentDraft[]
  pdf?: boolean
  progress?: ReadonlyMap<string, number>
  onRemove?: (id: string) => void
  variant?: 'composer' | 'message'
}) {
  if (drafts.length === 0) return null
  return (
    <div className={variant === 'composer' ? 'contents' : 'flex max-w-full flex-wrap justify-end gap-2'}>
      {drafts.map((draft) => (
        <DocumentChip pdf={pdf} percent={draft.kind === 'path' ? progress?.get(draft.path) : undefined} key={draft.id} name={draft.name} byteLength={draft.byteLength}
          onRemove={onRemove ? () => onRemove(draft.id) : undefined} />
      ))}
    </div>
  )
}

export function UserDocumentGallery({
  runtimeId,
  attachments,
  files,
}: {
  runtimeId: string
  attachments?: readonly PdfAttachment[]
  files?: readonly FileReference[]
}) {
  const [error, setError] = useState<string | null>(null)
  if (!attachments?.length && !files?.length) return null
  return (
    <div className="max-w-full">
      <div className="flex flex-wrap justify-end gap-2">
        {attachments?.map((attachment) => (
          <DocumentChip pdf key={attachment.id} name={attachment.name} byteLength={attachment.byteLength} pageCount={attachment.pageCount}
            onOpen={() => {
              setError(null)
              void window.whycode.openPdfAttachment(runtimeId, attachment.id).then((result) => {
                if (!result.ok) setError(result.error ?? '无法打开 PDF')
              }).catch(() => setError('无法打开 PDF'))
            }}
          />
        ))}
        {files?.map(file => <DocumentChip key={file.id} name={file.name} byteLength={file.byteLength} />)}
      </div>
      {error && <div className="mt-1 text-xs text-red-600">{error}</div>}
    </div>
  )
}

export function QueuedDocumentStrip({ attachments, pdf = false }: {
  attachments?: readonly Pick<DocumentDraft, 'id' | 'name' | 'byteLength'>[]
  pdf?: boolean
}) {
  if (!attachments?.length) return null
  return (
    <div className="mt-1 flex max-w-full flex-wrap gap-2">
      {attachments.map(attachment => (
        <DocumentChip key={attachment.id} name={attachment.name} byteLength={attachment.byteLength} pdf={pdf} />
      ))}
    </div>
  )
}

function DocumentChip({ name, byteLength, pageCount, pdf, percent, onOpen, onRemove }: {
  name: string
  byteLength: number | null
  pageCount?: number
  pdf?: boolean
  percent?: number
  onOpen?: () => void
  onRemove?: () => void
}) {
  const Tag = onOpen ? 'button' : 'div'
  const title = [name, pageCount ? `${pageCount} 页` : '', byteLength === null ? '文件夹' : formatBytes(byteLength), onOpen ? '点击打开' : ''].filter(Boolean).join(' · ')
  return <Tag
    type={onOpen ? 'button' : undefined}
    onClick={onOpen}
    title={title}
    className={`wc-type-control wc-focus-ring flex min-h-8.5 min-w-0 max-w-[min(100%,24rem)] items-center gap-1.5 rounded-full border border-[var(--wc-line)] bg-white px-2.5 py-1.5 text-left shadow-[1px_2px_0_rgb(43_46_41_/_4%)] ${onOpen ? 'transition-colors hover:border-[var(--wc-line-strong)]' : ''}`}
  >
    <span className={`flex size-4.5 shrink-0 items-center justify-center rounded-full ${pdf ? 'bg-[#d85858] text-white' : 'bg-[var(--wc-sage)] text-[var(--wc-sage-ink)]'}`} aria-hidden="true">
      {byteLength === null ? <Folder size={12} /> : <FileText size={11} />}
    </span>
    <span className="min-w-0 flex-1 truncate font-medium">{name}</span>
    {percent !== undefined && <span className="wc-type-tiny tabular-nums text-[var(--wc-muted)]">{percent}%</span>}
    {onRemove && <button type="button" className="wc-focus-ring flex size-5 shrink-0 items-center justify-center rounded-full text-[var(--wc-muted)] transition-colors hover:bg-black/5 hover:text-[var(--wc-ink)]"
      onClick={onRemove} title={`移除 ${name}`} aria-label={`移除 ${name}`}><X size={12} /></button>}
  </Tag>
}

function appendDocumentDrafts(current: readonly DocumentDraft[], files: readonly File[], kind: DocumentKind, limit: number, directories?: ReadonlySet<File>) {
  const drafts = [...current]
  const errors: string[] = []
  const knownPaths = new Set(current.flatMap((draft) =>
    draft.kind === 'path' ? [filePathKey(draft.path)] : []))
  let totalBytes = current.reduce((total, draft) => total + (draft.byteLength ?? 0), 0)

  for (const file of files) {
    const path = localFilePath(file)
    const normalizedPath = filePathKey(path)
    if (!path) {
      errors.push(`${file.name || '文件'} 没有可读取的本地路径`)
      continue
    }
    if (drafts.length >= limit || knownPaths.has(normalizedPath)) {
      errors.push(`${file.name} 重复或超过 ${limit} 个`)
      continue
    }
    if (kind === 'pdf' && (file.size <= 0 || file.size > PDF_ATTACHMENT_MAX_SOURCE_BYTES)) {
      errors.push(`${file.name} 为空或超过 50 MB`)
      continue
    }
    if (kind === 'pdf' && totalBytes + file.size > PDF_ATTACHMENT_MAX_TOTAL_BYTES) {
      errors.push(`${file.name} 会使总大小超过 100 MB`)
      continue
    }
    knownPaths.add(normalizedPath)
    totalBytes += file.size
    drafts.push({
      kind: 'path',
      id: normalizedPath,
      name: file.name,
      byteLength: directories?.has(file) ? null : file.size,
      path,
    })
  }
  return { drafts, errors }
}

function formatBytes(bytes: number): string {
  if (bytes >= 1_000_000_000) return `${(bytes / 1_000_000_000).toFixed(2)} GB`
  if (bytes < 1_000) return `${bytes} B`
  return bytes < 1_000_000
    ? `${(bytes / 1_000).toFixed(1)} KB`
    : `${(bytes / 1_000_000).toFixed(2)} MB`
}
