import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Download, FolderOpen, RefreshCw, WrapText, MousePointer2 } from 'lucide-react'
import type { WorkspaceDocument } from '../../shared/workspace-files.ts'
import { MAX_TEXT_PREVIEW_BYTES, PREVIEW_SANDBOX } from '../../shared/workspace-files.ts'
import type { FileLocation, RightPanelPage } from './right-panel-state.ts'
import { FilePreviewActions, FilePreviewMessage, FilePreviewToolbar, type FilePreviewAction } from './file-preview-controls.tsx'
import { useWorkspaceFile } from './use-workspace-file.ts'
import { SyntaxCode } from './syntax-code.tsx'
import { contentLines } from './file-change-presentation.ts'
import { MarkdownContent, type MarkdownAnchorTarget } from './markdown-content.tsx'
import { useConversationFeedback } from './conversation-feedback.tsx'
import { useWorkspaceFileAction } from './use-workspace-file-action.ts'
import { useRefreshFeedback } from './use-refresh-feedback.ts'

const PdfPreview = lazy(() => import('./pdf-preview.tsx'))
type FilePage = Extract<RightPanelPage, { kind: 'file' }>
export interface DocumentPreviewProps {
  runtimeId: string
  server?: string
  page: FilePage
  onChange: (page: FilePage) => void
  onReferenceInBrowser?: (path: string) => void
}

export function DocumentPreview({ runtimeId, server, page, onChange, onReferenceInBrowser }: DocumentPreviewProps) {
  const file = useWorkspaceFile(runtimeId, page.path)
  const refresh = useRefreshFeedback(file.loading)
  const currentPage = useRef(page)
  currentPage.current = page
  const consumeLocation = useCallback(() => {
    const current = currentPage.current
    if (current.source.kind === 'current' && current.source.location) onChange({ ...current, source: { kind: 'current' } })
  }, [onChange])
  const document = file.view?.kind === 'file' ? file.view : null
  const save = useWorkspaceFileAction(runtimeId, page.path)
  const hasModes = document && document.size <= MAX_TEXT_PREVIEW_BYTES
    && (document.format === 'html' || document.format === 'markdown' || document.mediaType === 'image/svg+xml')
  const code = document?.format === 'code' || Boolean(hasModes && page.previewMode === 'code')
  const wrap = page.wrap ?? false
  const changeMode = async (previewMode: 'preview' | 'code') => {
    if (previewMode === (code ? 'code' : 'preview')) { await file.check(); return }
    if (await file.refreshForAction() && currentPage.current === page) onChange({ ...page, previewMode })
  }
  const actions: FilePreviewAction[] = [
    ...(onReferenceInBrowser && document && (document.format === 'html' || document.mediaType === 'image/svg+xml')
      ? [{ label: '在浏览器中引用', icon: MousePointer2, disabled: file.loading,
        run: () => { void file.check().then(ok => { if (ok && currentPage.current === page) onReferenceInBrowser(document.path) }) } }] : []),
    ...(code ? [{ label: '自动换行', title: wrap ? '关闭自动换行' : '开启自动换行', icon: WrapText,
      pressed: wrap, disabled: file.loading, run: () => { void file.check().then(ok => { if (ok && currentPage.current === page) onChange({ ...page, wrap: !wrap }) }) } }] : []),
    { label: '刷新文件', title: file.changed ? '文件已更新，点击刷新' : '刷新文件', icon: RefreshCw,
      disabled: refresh.busy, pending: refresh.busy, iconClassName: refresh.busy ? 'animate-spin' : undefined,
      marked: file.changed, run: () => { void refresh.run(() => file.refresh()) } },
    ...(!document?.remote ? [{ label: '在文件夹中显示', icon: FolderOpen, disabled: !document, run: file.reveal }] : []),
    ...(document?.remote ? [{ label: '保存到本机', icon: Download, disabled: save.pending, pending: save.pending,
      run: () => { void save.run('save') } }] : []),
  ]
  return <div className="flex min-h-0 flex-1 flex-col">
    <FilePreviewToolbar path={document?.path ?? page.path} server={server}>
      <FilePreviewActions actions={actions} mode={hasModes ? {
        value: code ? 'code' : 'preview', disabled: file.loading, change: value => { void changeMode(value) },
      } : undefined} />
    </FilePreviewToolbar>
    {document ? (
      <DocumentBody document={document} code={code} wrap={wrap} onOpenExternally={file.openExternally}
        location={page.source.kind === 'current' ? page.source.location : undefined} onLocated={consumeLocation} />
    ) : <FilePreviewMessage>{file.error ?? '正在读取文件…'}</FilePreviewMessage>}
  </div>
}

function DocumentBody({ document, code, wrap, location, onLocated, onOpenExternally }: {
  document: WorkspaceDocument; code: boolean; wrap: boolean; location?: FileLocation; onLocated: () => void; onOpenExternally: () => void
}) {
  if (!document.url) return <FilePreviewMessage>
    <div>
      <p>此文件暂不支持内嵌预览</p>
      {!document.remote && <button type="button" className="wc-focus-ring mt-3 rounded-lg border border-[var(--wc-line)] px-3 py-1.5 text-[var(--wc-ink)]"
        onClick={onOpenExternally}>用默认应用打开</button>}
    </div>
  </FilePreviewMessage>
  if (code || document.format === 'markdown') return <TextDocument key={document.url} url={document.url}
    path={document.path} markdown={!code} wrap={wrap} location={location} onLocated={onLocated} />
  // credentialless 让原生存储仅存于临时上下文，不为每个预览源留下持久数据。
  if (document.format === 'html') return (
    <iframe key={document.url} {...{ credentialless: true }} src={document.url} sandbox={PREVIEW_SANDBOX} title={document.name}
      className="min-h-0 w-full flex-1 border-0 bg-white" data-html-preview />
  )
  if (document.format === 'image') return <ImageDocument key={document.url} url={document.url} name={document.name} />
  if (document.format === 'pdf') return (
    <Suspense fallback={<FilePreviewMessage>正在准备 PDF 阅读器…</FilePreviewMessage>}>
      <PdfPreview url={document.url} size={document.size} />
    </Suspense>
  )
  return null
}

function TextDocument({ url, path, markdown, wrap, location, onLocated }: {
  url: string; path: string; markdown: boolean; wrap: boolean; location?: FileLocation; onLocated: () => void
}) {
  const [text, setText] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    const abort = new AbortController()
    setError(null)
    void fetch(url, { signal: abort.signal }).then(async response => {
      if (!response.ok) throw new Error('文件已移动或无法读取，请刷新后重试')
      if (Number(response.headers.get('Content-Length')) > MAX_TEXT_PREVIEW_BYTES) {
        await response.body?.cancel()
        throw new Error('文件超过 2 MiB，无法显示代码')
      }
      const content = await response.text()
      if (!abort.signal.aborted) setText(content)
    }).catch(error => {
      if (!abort.signal.aborted) setError(error instanceof Error ? error.message : String(error))
    })
    return () => abort.abort()
  }, [url])
  const lines = useMemo(() => markdown || text === null ? [] : contentLines(text), [markdown, text])
  if (error) return <FilePreviewMessage>{error}</FilePreviewMessage>
  if (text === null) return <FilePreviewMessage>正在读取正文…</FilePreviewMessage>
  if (markdown) return <MarkdownDocument text={text} url={url}
    anchor={location && 'anchor' in location ? location.anchor : undefined} onLocated={onLocated} />
  return <SyntaxCode path={path} lines={lines} wrap={wrap} location={location && 'line' in location ? location : undefined}
    onLocated={onLocated} className="flex-1" />
}

function MarkdownDocument({ text, url, anchor, onLocated }: {
  text: string; url: string; anchor?: string; onLocated: () => void
}) {
  const viewport = useRef<HTMLDivElement>(null)
  const feedback = useConversationFeedback()
  const reveal = useCallback(async ({ kind, fragment }: MarkdownAnchorTarget, behavior: ScrollBehavior = 'smooth') => {
    const root = viewport.current!
    // 脚注往返只认清洗后的 ID，避免同名标题截走跳转。
    const heading = kind === 'heading'
      ? root.querySelector<HTMLElement>(`[data-heading-anchor="${CSS.escape(fragment.toLowerCase().replaceAll(' ', '-'))}"]`)
      : null
    const target = heading ?? root.querySelector<HTMLElement>(`#user-content-${CSS.escape(fragment)}`)
    if (!target) {
      feedback('info', kind === 'footnote' ? '未找到对应的脚注' : '未找到对应的标题')
      return
    }
    // 只滚动当前文件，保留正文顶部的内边距，不移动侧栏外壳或会话。
    const top = target.getBoundingClientRect().top - root.firstElementChild!.getBoundingClientRect().top
    const previousFocus = document.activeElement
    // Electron 43 的 scrollTo 在滚动结束或中断时返回结果，当前 TypeScript 的 DOM 声明仍为 void。
    const scrolling: unknown = root.scrollTo({
      top, behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : behavior,
    })
    const result = await scrolling
    if (result && typeof result === 'object' && 'interrupted' in result && result.interrupted) return
    if (!target.isConnected || document.activeElement !== previousFocus) return
    if (target.tabIndex < 0) target.tabIndex = -1
    target.focus({ preventScroll: true })
  }, [feedback])

  useLayoutEffect(() => {
    if (!anchor) return
    void reveal({ kind: 'heading', fragment: anchor }, 'instant')
    onLocated()
  }, [anchor, onLocated, reveal])

  return <div ref={viewport} className="wc-scrollbar min-h-0 flex-1 overflow-auto p-4">
    <MarkdownContent text={text} documentUrl={url} onAnchor={reveal} />
  </div>
}

function ImageDocument({ url, name }: { url: string; name: string }) {
  const [failed, setFailed] = useState(false)
  if (failed) return <FilePreviewMessage>图片无法解码，请刷新文件后重试</FilePreviewMessage>
  return (
    <div className="wc-image-preview wc-scrollbar flex min-h-0 flex-1 overflow-auto p-3">
      <img src={url} alt={name} onError={() => setFailed(true)} className="m-auto h-auto max-w-full shrink-0 object-contain" />
    </div>
  )
}
