import {
  WEB_FETCH_DEFAULT_LINES,
  WEB_FETCH_MAX_OUTPUT_CHARS,
  normalizeWebFindText,
  type WebFetchPageResponse,
  type WebFetchPdfResponse,
  type WebFindRequest,
  type WebPageLine,
  type WebPageReader,
  type PdfAttachment,
} from '@whycode/core'
import { createExtractedWebPage, type ExtractedWebPage, type WebPageExtraction } from './content.ts'
import { decodeWebTextContent, type WebDocument, type WebPdfDocument, type WebTextDocument } from './network.ts'

export interface WebPageReaderOptions {
  fetchDocument: (url: string, abortSignal: AbortSignal) => Promise<WebDocument>
  fetchLinkedMarkdown: (url: string, pageUrl: string, abortSignal: AbortSignal) => Promise<WebTextDocument | null>
  extractDocument: (
    document: WebTextDocument,
    abortSignal: AbortSignal,
  ) => Promise<WebPageExtraction>
  importPdfDocument: (
    document: WebPdfDocument,
    abortSignal: AbortSignal,
  ) => Promise<PdfAttachment | null>
}

type LoadedResource =
  | { kind: 'page'; requestedUrl: string; page: ExtractedWebPage }
  | WebFetchPdfResponse

export function createWebPageReader(options: WebPageReaderOptions): WebPageReader {
  async function loadResource(url: string, abortSignal: AbortSignal): Promise<LoadedResource> {
    let document = await options.fetchDocument(url, abortSignal)
    abortSignal.throwIfAborted()
    const { requestedUrl, finalUrl } = document
    if (document.kind !== 'text') {
      const attachment = await options.importPdfDocument(document, abortSignal)
      if (attachment) {
        return { kind: 'pdf', requestedUrl, finalUrl, contentType: document.contentType, attachment }
      }
      document = { requestedUrl, finalUrl, ...decodeWebTextContent(document.bytes) }
    }
    const extracted = await options.extractDocument(document, abortSignal)
    let page: ExtractedWebPage = extracted
    if (extracted.markdownUrl) {
      const markdown = await options.fetchLinkedMarkdown(extracted.markdownUrl, finalUrl, abortSignal)
      if (markdown) page = createExtractedWebPage(markdown, markdown.text, extracted.title)
    }
    abortSignal.throwIfAborted()
    return { kind: 'page', requestedUrl, page }
  }

  return {
    async fetchPage(request, abortSignal) {
      const resource = await loadResource(request.url, abortSignal)
      if (resource.kind === 'pdf') return resource
      return pageSlice(resource.page, resource.requestedUrl, request.offset ?? 1, request.limit ?? WEB_FETCH_DEFAULT_LINES)
    },
    async findInPage(request, abortSignal) {
      const resource = await loadResource(request.url, abortSignal)
      if (resource.kind === 'pdf') return resource
      const { requestedUrl, page } = resource
      return {
        kind: 'matches',
        requestedUrl,
        finalUrl: page.finalUrl,
        title: page.title,
        totalLines: page.lines.length,
        sourceTruncated: page.sourceTruncated,
        ...findMatchingLines(page.lines, request, abortSignal),
      }
    },
  }
}

function pageSlice(
  page: ExtractedWebPage,
  requestedUrl: string,
  offset: number,
  limit: number,
): WebFetchPageResponse {
  const lines: string[] = []
  let outputChars = 0
  for (let index = offset - 1; index < page.lines.length && lines.length < limit; index++) {
    const line = page.lines[index]!
    if (lines.length > 0 && outputChars + line.length > WEB_FETCH_MAX_OUTPUT_CHARS) break
    lines.push(line)
    outputChars += line.length
  }
  return {
    kind: 'page',
    requestedUrl,
    finalUrl: page.finalUrl,
    ...(page.title ? { title: page.title } : {}),
    contentType: page.contentType,
    offset,
    totalLines: page.lines.length,
    lines,
    sourceTruncated: page.sourceTruncated,
  }
}

function findMatchingLines(lines: readonly string[], request: WebFindRequest, signal: AbortSignal) {
  const matches: WebPageLine[] = []
  let chars = 0
  let position = 0
  let hasMore = false
  for (const index of matchingLineIndices(lines, request.patterns, signal)) {
    position++
    if (position < request.offset) continue
    const text = lines[index]!
    if (matches.length === request.maxResults || chars + text.length > WEB_FETCH_MAX_OUTPUT_CHARS) {
      hasMore = true
      break
    }
    matches.push({ lineNumber: index + 1, text })
    chars += text.length
  }
  matches.sort((a, b) => a.lineNumber - b.lineNumber)
  return { matches, hasMore }
}

// 先枚举各关键词的首次命中，再按原文补齐。翻页只依赖这个顺序，与每次能显示几行无关。
function* matchingLineIndices(lines: readonly string[], patterns: readonly string[], signal: AbortSignal) {
  const priority = new Set<number>()
  if (patterns.length > 1) {
    const first = new Map<string, number>()
    for (let index = 0; index < lines.length && first.size < patterns.length; index++) {
      if (index % 256 === 0) signal.throwIfAborted()
      const text = normalizeWebFindText(lines[index]!)
      for (const word of patterns) {
        if (!first.has(word) && text.includes(word)) first.set(word, index)
      }
    }
    if (first.size === 0) return
    for (const word of patterns) {
      const index = first.get(word)
      if (index !== undefined) priority.add(index)
    }
    yield* priority
  }

  for (let index = 0; index < lines.length; index++) {
    if (index % 256 === 0) signal.throwIfAborted()
    if (priority.has(index)) continue
    const text = normalizeWebFindText(lines[index]!)
    if (patterns.some((word) => text.includes(word))) yield index
  }
}
