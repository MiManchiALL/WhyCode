import { unicodeSafePrefix } from '@whycode/core/text'
import { WEB_PAGE_MAX_LINE_CHARS } from '@whycode/core/web-page'
import { formatCompactJson } from './json.ts'
import { isHtmlContentType, isJsonContentType, isMarkdownContentType } from './media-type.ts'

export const WEB_PAGE_MAX_CONTENT_BYTES = 16 * 1024 * 1024
export const WEB_PAGE_MAX_CONTENT_LINES = 250_000

export interface ExtractedWebPage {
  requestedUrl: string
  finalUrl: string
  title?: string
  contentType: string
  lines: readonly string[]
  sourceTruncated: boolean
}

export interface WebPageExtraction extends ExtractedWebPage {
  markdownUrl?: string
}

export interface WebPageContentSource {
  requestedUrl: string
  finalUrl: string
  contentType: string
  sourceTruncated?: boolean
}

export function createExtractedWebPage(
  source: WebPageContentSource,
  text: string,
  title?: string,
): ExtractedWebPage {
  const formatted = isJsonContentType(source.contentType)
    ? formatCompactJson(text, WEB_PAGE_MAX_CONTENT_BYTES, WEB_PAGE_MAX_CONTENT_LINES)
    : { text, truncated: false }
  const prose = isHtmlContentType(source.contentType) || isMarkdownContentType(source.contentType)
  const bounded = toBoundedLines(formatted.text, prose)
  return {
    requestedUrl: source.requestedUrl,
    finalUrl: source.finalUrl,
    ...(title ? { title } : {}),
    contentType: source.contentType,
    lines: bounded.lines,
    sourceTruncated: !!source.sourceTruncated || formatted.truncated || bounded.truncated,
  }
}

function toBoundedLines(text: string, prose: boolean): { lines: string[]; truncated: boolean } {
  const cleaned = text.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/gu, '')
  const normalized = prose ? cleaned.trim() : cleaned
  const lines: string[] = []
  let remaining = WEB_PAGE_MAX_CONTENT_BYTES
  for (const match of normalized.matchAll(/([^\r\n]*)(?:\r\n?|\n|$)/gu)) {
    if (!match[0]) break
    const line = match[1]!
    let offset = 0
    do {
      if (lines.length === WEB_PAGE_MAX_CONTENT_LINES) return { lines, truncated: true }
      if (lines.length) remaining--
      const part = unicodeSafePrefix(line.slice(offset), WEB_PAGE_MAX_LINE_CHARS)
      const bytes = Buffer.byteLength(part)
      if (bytes > remaining) {
        if (remaining > 0) {
          const { read } = new TextEncoder().encodeInto(part, new Uint8Array(remaining))
          if (read) lines.push(part.slice(0, read))
        }
        return { lines, truncated: true }
      }
      lines.push(part)
      remaining -= bytes
      offset += part.length
    } while (offset < line.length)
  }
  return { lines, truncated: false }
}
