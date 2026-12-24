import {
  WEB_PAGE_MAX_LINE_CHARS,
  WEB_PAGE_MAX_URL_CHARS,
} from '@whycode/core'
import {
  WEB_PAGE_MAX_CONTENT_BYTES,
  WEB_PAGE_MAX_CONTENT_LINES,
  type WebPageExtraction,
} from './content.ts'
import { isHtmlContentType } from './media-type.ts'
import type { WebTextDocument } from './network.ts'
import { pageMarkdownUrl } from './url-safety.ts'

export interface WebPageWorkerRequest {
  id: string
  document: WebTextDocument
}

export type WebPageWorkerResponse =
  | { id: string; ok: true; result: WebPageExtraction }
  | { id: string; ok: false; error: string }

export function isWebPageWorkerResponse(
  value: unknown,
  request: WebPageWorkerRequest,
): value is WebPageWorkerResponse {
  if (!isRecord(value) || value.id !== request.id || typeof value.ok !== 'boolean') return false
  if (!value.ok) return typeof value.error === 'string' && value.error.length <= 500
  if (!isRecord(value.result)) return false
  const result = value.result
  if (
    result.requestedUrl !== request.document.requestedUrl
    || result.finalUrl !== request.document.finalUrl
    || result.contentType !== request.document.contentType
    || typeof result.sourceTruncated !== 'boolean'
    || (request.document.sourceTruncated && !result.sourceTruncated)
    || !Array.isArray(result.lines)
    || result.lines.length > WEB_PAGE_MAX_CONTENT_LINES
    || result.requestedUrl.length > WEB_PAGE_MAX_URL_CHARS
    || result.finalUrl.length > WEB_PAGE_MAX_URL_CHARS
    || ('markdownUrl' in result && (!isHtmlContentType(request.document.contentType)
      || typeof result.markdownUrl !== 'string'
      || pageMarkdownUrl(result.markdownUrl, result.finalUrl) !== result.markdownUrl))
    || ('title' in result && (typeof result.title !== 'string' || result.title.length > 500))
  ) return false

  let contentBytes = 0
  for (const [index, line] of result.lines.entries()) {
    if (typeof line !== 'string' || line.length > WEB_PAGE_MAX_LINE_CHARS || /[\r\n]/u.test(line)) return false
    contentBytes += Buffer.byteLength(line) + (index > 0 ? 1 : 0)
    if (contentBytes > WEB_PAGE_MAX_CONTENT_BYTES) return false
  }
  return true
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
