import {
  createContext,
  memo,
  startTransition,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type MouseEvent,
  type ReactNode,
} from 'react'
import { ErrorBoundary } from 'react-error-boundary'
import { SourceIcon } from './source-capsules.tsx'
import { SiteIcon } from './site-icon.tsx'
import { Streamdown, type Components } from 'streamdown'
import { MarkdownAnchor, MarkdownFileLink, MarkdownUnorderedList, type FileLinkNavigation } from './markdown-elements.ts'
import { decodeMarkdownTarget } from './markdown-file-links.ts'
import { MarkdownTable } from './markdown-table.tsx'
import { MarkdownCodeBlock } from './markdown-code-block.tsx'
import { documentImageComponents, documentImageLink } from './markdown-document-images.ts'
import { ResponseSourcesContext } from './response-presentation.ts'
import { normalizeSourceUrl, WEB_SOURCE_CITATION_MARKER } from '@whycode/core/web-source'
import {
  markdownPluginsFor,
  markdownRemarkPlugins,
  markdownRehypePlugins,
  MARKDOWN_REMEND_OPTIONS,
  normalizeMathDelimiters,
} from './markdown-rendering.ts'
import {
  findSourceCapsule,
  sourceKindForUrl,
} from './markdown-sources.ts'

const MARKDOWN_CONTROLS = { table: false } as const
const LINK_SAFETY = { enabled: false } as const

const FileLinkContext = createContext<FileLinkNavigation | null>(null)

export type MarkdownAnchorTarget = { kind: 'heading' | 'footnote'; fragment: string }

export function MarkdownNavigation({ baseDir, workspaceDir, onNavigate, children }: Omit<FileLinkNavigation, 'baseDir'> & {
  baseDir: string | null; children: ReactNode
}) {
  const value = useMemo(() => baseDir ? { baseDir, workspaceDir, onNavigate } : null, [baseDir, workspaceDir, onNavigate])
  return <FileLinkContext value={value}>{children}</FileLinkContext>
}

interface MarkdownContentProps {
  text: string
  streaming?: boolean
  renderMath?: boolean
  documentUrl?: string
  onAnchor?: (target: MarkdownAnchorTarget) => void
}

export const MarkdownContent = memo(function MarkdownContent(props: MarkdownContentProps) {
  // 流式解析失败后继续显示新增原文，等到定稿再试，避免每个增量都触发相同异常。
  return <ErrorBoundary
    resetKeys={[props.documentUrl, props.streaming ? null : props.text, props.renderMath]}
    fallbackRender={() => <div className="wc-markdown">
      <div className="wc-type-caption mb-2 text-[var(--wc-muted)]" role="status">Markdown 渲染失败，已显示原文</div>
      <div className="whitespace-pre-wrap [overflow-wrap:anywhere]">{props.text}</div>
    </div>}
  >
    <MarkdownBody {...props} />
  </ErrorBoundary>
})

function MarkdownBody({ text, streaming = false, renderMath, documentUrl, onAnchor }: MarkdownContentProps) {
  const response = useContext(ResponseSourcesContext)
  const rootRef = useRef<HTMLDivElement>(null)
  const highlightedRef = useRef<HTMLElement | null>(null)
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const staticReady = useDeferredStaticMarkdown(streaming)
  const effectiveStreaming = streaming || !staticReady
  const mathEnabled = !effectiveStreaming && (renderMath ?? true)
  const renderedText = useMemo(
    () => mathEnabled ? normalizeMathDelimiters(text) : text,
    [mathEnabled, text],
  )
  const rehypePlugins = useMemo(() => markdownRehypePlugins(documentUrl), [documentUrl])

  const clearHighlight = useCallback(() => {
    if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current)
    highlightTimerRef.current = null
    highlightedRef.current?.classList.remove('wc-source-highlight')
    highlightedRef.current = null
  }, [])

  useEffect(() => clearHighlight, [clearHighlight, response])

  const revealSource = useCallback((url: string): boolean => {
    const target = rootRef.current ? findSourceCapsule(rootRef.current, url) : null
    if (!target) return false
    clearHighlight()
    target.classList.add('wc-source-highlight')
    highlightedRef.current = target
    highlightTimerRef.current = setTimeout(clearHighlight, 3_000)
    target.scrollIntoView({
      behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth',
      block: 'end',
    })
    return true
  }, [clearHighlight])

  const components = useMemo<Components>(() => ({
    table: MarkdownTable,
    pre: MarkdownCodeBlock,
    ...(documentUrl && documentImageComponents),
    ul: ({ node, className, children, ...props }) => {
      return <MarkdownUnorderedList {...props} node={node} className={className}>{children}</MarkdownUnorderedList>
    },
    a: (props) => <MarkdownLink {...props} imageLink={!!documentUrl && documentImageLink(props.node)}
      onSourceClick={revealSource} onAnchor={onAnchor} />,
  }), [documentUrl, revealSource, onAnchor])

  return (
    <div ref={rootRef} className="wc-markdown">
      <Streamdown
        className="wc-markdown-content"
        mode={effectiveStreaming ? 'streaming' : 'static'}
        isAnimating={effectiveStreaming}
        controls={MARKDOWN_CONTROLS}
        components={components}
        linkSafety={LINK_SAFETY}
        plugins={markdownPluginsFor(mathEnabled)}
        remend={MARKDOWN_REMEND_OPTIONS}
        remarkPlugins={markdownRemarkPlugins(effectiveStreaming)}
        rehypePlugins={rehypePlugins}
      >
        {renderedText}
      </Streamdown>
    </div>
  )
}

/** 链接直接订阅回答投影，流式块缓存也能在正常完成时切换到引用展示。 */
function MarkdownLink({ children, href, onClick, onSourceClick, onAnchor, imageLink, 'data-source-citation-url': citationUrl,
  'data-file-path': filePath, 'data-file-line': line, 'data-file-end-line': endLine, 'data-file-anchor': anchor,
  ...props }: ComponentProps<typeof MarkdownAnchor> & {
    imageLink: boolean
    onSourceClick: (url: string) => void
    onAnchor?: (target: MarkdownAnchorTarget) => void
    'data-source-citation-url'?: string
    'data-file-path'?: string
    'data-file-line'?: number
    'data-file-end-line'?: number
    'data-file-anchor'?: string
  }) {
  const response = useContext(ResponseSourcesContext)
  const navigation = useContext(FileLinkContext)
  if (filePath) {
    return navigation
      ? <MarkdownFileLink {...navigation} path={filePath} line={line} endLine={endLine} anchor={anchor}>{children}</MarkdownFileLink>
      : children
  }
  if (onAnchor && href?.startsWith('#')) {
    // GFM 脚注的 ID 使用编码后的标识，往返链接保留上标和原有辅助说明。
    if ('data-footnote-ref' in props || 'data-footnote-backref' in props) {
      return <button type="button" className="wc-focus-ring underline" id={props.id}
        aria-label={props['aria-label']} aria-describedby={props['aria-describedby']}
        onClick={() => onAnchor({ kind: 'footnote', fragment: href.slice(1) })}>{children}</button>
    }
    const fragment = decodeMarkdownTarget(href.slice(1))
    return fragment
      ? <button type="button" className="wc-path-reference wc-file-link wc-focus-ring" data-kind="heading"
          title={`跳转到本页 · #${fragment}`} onClick={() => onAnchor({ kind: 'heading', fragment })}>{children}</button>
      : children
  }
  const sourceUrl = normalizeSourceUrl(href)
  const source = citationUrl ? response?.sources.find(source => source.url === citationUrl) : undefined
  const siteOrigin = sourceUrl && !source ? new URL(sourceUrl).origin : null
  const handleClick = (event: MouseEvent<HTMLAnchorElement>) => {
    onClick?.(event)
    if (event.defaultPrevented || !sourceUrl) return
    if (source) {
      event.preventDefault()
      onSourceClick(sourceUrl)
    }
  }
  return <MarkdownAnchor
    {...props}
    href={href}
    inlineSource={!!source}
    webLink={!!siteOrigin}
    {...(sourceUrl ? { 'data-source-url': sourceUrl, target: '_blank', rel: 'noreferrer noopener' } : {})}
    onClick={handleClick}
    title={source ? `跳转到来源：${source.title}` : props.title === WEB_SOURCE_CITATION_MARKER ? undefined : props.title}
  >
    {source ? <>
      <SourceIcon kind={sourceKindForUrl(source.url)} />
      <span className="sr-only">来源：{source.title}</span>
    </> : <>{siteOrigin && !imageLink && <SiteIcon key={siteOrigin} origin={siteOrigin} />}{children}</>}
  </MarkdownAnchor>
}

/**
 * 最终事件先提交轻量的运行态收尾；完整 Markdown/TeX 在浏览器空闲阶段升级。
 * 历史静态正文首次打开仍直接渲染，不引入二次闪烁。
 */
function useDeferredStaticMarkdown(streaming: boolean): boolean {
  const [ready, setReady] = useState(!streaming)
  useEffect(() => {
    if (streaming) {
      setReady(false)
      return
    }
    if (ready) return
    const commit = () => startTransition(() => setReady(true))
    if (typeof window.requestIdleCallback === 'function') {
      const id = window.requestIdleCallback(commit, { timeout: 250 })
      return () => window.cancelIdleCallback(id)
    }
    const id = window.setTimeout(commit, 0)
    return () => window.clearTimeout(id)
  }, [ready, streaming])
  return ready
}
