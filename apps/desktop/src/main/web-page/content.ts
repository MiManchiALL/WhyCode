import { unicodeSafePrefix, WEB_PAGE_MAX_LINE_CHARS } from '@whycode/core'
import { formatCompactJson } from './json.ts'
import { isHtmlContentType, isJsonContentType, isMarkdownContentType } from './media-type.ts'

export const WEB_PAGE_MAX_CONTENT_CHARS = 250_000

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
}

export function createExtractedWebPage(
  source: WebPageContentSource,
  text: string,
  title?: string,
): ExtractedWebPage {
  const formatted = isJsonContentType(source.contentType)
    ? formatCompactJson(text, WEB_PAGE_MAX_CONTENT_CHARS)
    : { text, truncated: false }
  const prose = isHtmlContentType(source.contentType) || isMarkdownContentType(source.contentType)
  const bounded = toBoundedLines(formatted.text, prose)
  return {
    requestedUrl: source.requestedUrl,
    finalUrl: source.finalUrl,
    ...(title ? { title } : {}),
    contentType: source.contentType,
    lines: bounded.lines,
    sourceTruncated: formatted.truncated || bounded.truncated,
  }
}

function toBoundedLines(text: string, prose: boolean): { lines: string[]; truncated: boolean } {
  const cleaned = text.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/gu, '')
  const normalized = prose ? cleaned.trim() : cleaned
  const lines: string[] = []
  let totalChars = 0
  for (const match of normalized.matchAll(/([^\r\n]*)(?:\r\n?|\n|$)/gu)) {
    if (!match[0]) break
    const line = prose ? match[1]!.trimEnd() : match[1]!
    if (prose && !line && lines.at(-1) === '') continue
    let offset = 0
    do {
      const part = unicodeSafePrefix(line.slice(offset), WEB_PAGE_MAX_LINE_CHARS)
      const separatorChars = lines.length > 0 ? 1 : 0
      const addedChars = part.length + separatorChars
      if (totalChars + addedChars > WEB_PAGE_MAX_CONTENT_CHARS) {
        const available = WEB_PAGE_MAX_CONTENT_CHARS - totalChars - separatorChars
        if (available > 0) lines.push(unicodeSafePrefix(part, available))
        return { lines, truncated: true }
      }
      lines.push(part)
      totalChars += addedChars
      offset += part.length
    } while (offset < line.length)
  }
  return { lines, truncated: false }
}
