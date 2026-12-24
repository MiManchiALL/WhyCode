import { setImmediate } from 'node:timers/promises'
import {
  WEB_FETCH_DEFAULT_LINES,
  WEB_FETCH_MAX_OUTPUT_CHARS,
  normalizeWebFindText,
  webArtifactId,
  type WebFetchPdfResponse,
  type WebFindRequest,
  type WebPageLine,
  type WebPageReader,
  type PdfAttachment,
  type ToolContext,
} from '@whycode/core'
import { needsArtifact, saveWebArtifact, visitWebArtifact, type PageHeader, type VisitLine } from './artifacts.ts'
import type { WebPageExtraction } from './content.ts'
import { decodeWebTextContent, type WebDocument, type WebPdfDocument, type WebTextDocument } from './network.ts'

export interface WebPageReaderOptions {
  artifactDirectory: string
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

type LoadedResource = (PageHeader & { kind: 'page'; artifactUrl?: string | null }) | WebFetchPdfResponse

export function createWebPageReader(options: WebPageReaderOptions): WebPageReader {
  async function visitResource(
    url: string, signal: AbortSignal, visit: VisitLine, onStepDiscard?: ToolContext['onStepDiscard'],
  ): Promise<LoadedResource> {
    const id = webArtifactId(url)
    if (id) {
      const header = await visitWebArtifact(options.artifactDirectory, id, signal, visit)
      return { kind: 'page', ...header, artifactUrl: url }
    }
    let document = await options.fetchDocument(url, signal)
    signal.throwIfAborted()
    const { requestedUrl, finalUrl } = document
    if (document.kind !== 'text') {
      const attachment = await options.importPdfDocument(document, signal)
      if (attachment) return { kind: 'pdf', requestedUrl, finalUrl, contentType: document.contentType, attachment }
      document = { requestedUrl, finalUrl, ...decodeWebTextContent(document.bytes) }
    }
    const original = await options.extractDocument(document, signal)
    let page = original
    if (original.markdownUrl) {
      // 替代页的下载或转换失败时保留原文，用户取消仍由下方的信号检查处理。
      const markdown = await options.fetchLinkedMarkdown(original.markdownUrl, finalUrl, signal)
      if (markdown) page = await options.extractDocument({ ...markdown, title: original.title }, signal).catch(() => original)
    }
    signal.throwIfAborted()
    const header: PageHeader = {
      requestedUrl, finalUrl: page.finalUrl, contentType: page.contentType, title: page.title,
      totalLines: page.lines.length, sourceTruncated: page.sourceTruncated,
    }
    for (let index = 0; index < page.lines.length; index++) {
      if (index && index % 1024 === 0) await setImmediate(undefined, { signal })
      if (!visit(page.lines[index]!, index + 1)) break
    }
    if (!needsArtifact(page)) return { kind: 'page', ...header }
    const artifactUrl = await saveWebArtifact(options.artifactDirectory, header, page.lines, signal, onStepDiscard)
    return { kind: 'page', ...header, artifactUrl }
  }

  return {
    async fetchPage({ url, offset = 1, limit = WEB_FETCH_DEFAULT_LINES }, signal, onStepDiscard) {
      const lines: string[] = []
      let chars = 0
      const resource = await visitResource(url, signal, (line, number) => {
        if (number < offset) return true
        if (chars + line.length > WEB_FETCH_MAX_OUTPUT_CHARS) return false
        lines.push(line)
        chars += line.length
        return lines.length < limit
      }, onStepDiscard)
      if (resource.kind === 'pdf') return resource
      return { ...resource, offset, lines }
    },
    async findInPage(request, signal, onStepDiscard) {
      const search = findMatchingLines(request)
      const resource = await visitResource(request.url, signal, search.visit, onStepDiscard)
      if (resource.kind === 'pdf') return resource
      return { ...resource, kind: 'matches', ...search.result() }
    },
  }
}

function findMatchingLines({ patterns, offset, maxResults }: WebFindRequest) {
  // 每个词的首条命中排在其余命中之前。首条可能在文末，预留至多 patterns.length 个位置即可单遍分页。
  const first = new Map<string, WebPageLine>()
  const skip = Math.max(0, offset - 1 - patterns.length)
  const rows: WebPageLine[] = []
  let otherCount = 0
  function visit(text: string, lineNumber: number) {
    const normalized = normalizeWebFindText(text)
    let match: WebPageLine | undefined
    const before = first.size
    for (const word of patterns) {
      if (!normalized.includes(word)) continue
      match ??= { text, lineNumber }
      if (!first.has(word)) first.set(word, match)
    }
    if (match && first.size === before) {
      otherCount++
      if (otherCount > skip && otherCount <= offset + maxResults) rows.push(match)
    }
    return first.size < patterns.length || otherCount < offset + maxResults
  }
  function result() {
    const priority = new Set<WebPageLine>()
    for (const word of patterns) {
      const line = first.get(word)
      if (line) priority.add(line)
    }
    const candidates = [...priority, ...rows].slice(offset - 1 - skip)
    const matches: WebPageLine[] = []
    let chars = 0
    for (const line of candidates) {
      if (matches.length === maxResults || chars + line.text.length > WEB_FETCH_MAX_OUTPUT_CHARS) break
      matches.push(line)
      chars += line.text.length
    }
    matches.sort((a, b) => a.lineNumber - b.lineNumber)
    return { matches, hasMore: matches.length < candidates.length }
  }
  return { visit, result }
}
