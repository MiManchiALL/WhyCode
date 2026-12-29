import {
  WEB_FETCH_MAX_LINES,
  WEB_PAGE_MAX_LINE_CHARS,
  WebPageError,
  createWebFetchByteBudget,
  normalizeWebFindText,
  normalizeWebPageUrl,
  webArtifactId,
  type WebFetchRequest,
  type WebFetchResponse,
  type WebFindRequest,
  type WebFindResponse,
} from './contract.ts'
import { pdfAttachmentSchema } from '../../pdf/types.ts'
import { attachmentReference } from '../../file-read.ts'
import { normalizeBoundedText } from '../../text.ts'
import { formatWebSource } from '../../web-source.ts'

function pageSource(finalUrl: string, title: string | null | undefined, range = ''): string {
  return `来源: ${formatWebSource(finalUrl, title)}${range ? ` （${range}）` : ''}`
}

function matchesRequest(url: string, requestedUrl: string, artifactUrl: unknown): artifactUrl is string | null | undefined {
  if (webArtifactId(url)) return url === artifactUrl
  return requestedUrl === url && (artifactUrl == null || !!webArtifactId(artifactUrl))
}

const ARTIFACT_HINT = '[使用 url='

function appendPageHint(
  output: string[], request: WebFetchRequest | WebFindRequest,
  artifactUrl: string | null | undefined, nextOffset?: number,
) {
  if (artifactUrl === null) output.push('[正文副本保存失败，使用原地址会重新抓取]')
  if (nextOffset !== undefined) {
    const start = artifactUrl ? `${ARTIFACT_HINT}${artifactUrl}、` : '[使用 '
    const action = 'patterns' in request
      ? '和相同的 pattern 继续查找'
      : artifactUrl ? '继续读取正文副本' : '继续读取'
    output.push(`${start}offset=${nextOffset} ${action}]`)
  } else if (artifactUrl && artifactUrl !== request.url) {
    output.push(`${ARTIFACT_HINT}${artifactUrl} 离线读取或查找正文副本]`)
  }
}

/** Fork 只认工具生成的末行提示。正文行总带行号，即使包含相同提示也不能当作副本引用。 */
export function webArtifactIdInResult(text: string): string | undefined {
  const lastLine = text.slice(text.lastIndexOf('\n') + 1)
  if (lastLine.startsWith(ARTIFACT_HINT)) {
    return webArtifactId(lastLine.slice(ARTIFACT_HINT.length).split(/[、 ]/u, 1)[0])
  }
}

export function formatFetchResponse(
  request: WebFetchRequest,
  value: WebFetchResponse,
): string {
  const response = normalizeFetchResponse(value, request)
  if (response.kind === 'pdf') {
    const attachment = response.attachment
    return [
      '远程 PDF 已保存为当前会话附件',
      pageSource(response.finalUrl, attachment.name),
      `ReadFile ${JSON.stringify({ path: attachmentReference(attachment.ref) })}`,
    ].join('\n')
  }
  const endLine = response.offset + response.lines.length - 1
  const range = response.lines.length ? `L${response.offset}-L${endLine}` : ''
  const output = [pageSource(response.finalUrl, response.title, range)]
  if (response.lines.length) {
    output.push(`正文共 ${response.totalLines} 行`)
    for (const [index, line] of response.lines.entries()) {
      output.push(`${String(response.offset + index).padStart(5)}\t${line}`)
    }
  } else {
    output.push(response.totalLines === 0
      ? '（未提取到可读正文）'
      : `（从第 ${response.offset} 行起无内容；正文共 ${response.totalLines} 行）`)
  }
  if (response.sourceTruncated) output.push('[源页面正文超过安全内容上限，末尾已截断]')
  const hasMore = response.lines.length > 0 && endLine < response.totalLines
  appendPageHint(output, request, response.artifactUrl, hasMore ? endLine + 1 : undefined)
  return output.join('\n')
}

export function formatFindResponse(
  request: WebFindRequest,
  value: WebFindResponse,
): string {
  if (!isRecord(value) || value.kind !== 'matches' || !Array.isArray(value.matches)) throw invalidFindResponse()
  const requestedUrl = normalizeWebPageUrl(value.requestedUrl)
  const finalUrl = normalizeWebPageUrl(value.finalUrl)
  const totalLines = normalizedInteger(value.totalLines, 0)
  const lastMatchPosition = request.offset - 1 + value.matches.length
  if (!requestedUrl || !matchesRequest(request.url, requestedUrl, value.artifactUrl) || !finalUrl || totalLines === null
    || typeof value.hasMore !== 'boolean' || typeof value.sourceTruncated !== 'boolean'
    || value.matches.length > request.maxResults
    || (value.matches.length > 0 && lastMatchPosition > totalLines)
    || (value.hasMore && (!value.matches.length || lastMatchPosition >= totalLines))) {
    throw invalidFindResponse()
  }

  const title = normalizeBoundedText(value.title, 500, true)
  const output = [pageSource(finalUrl, title)]
  const takeLine = createWebFetchByteBudget()
  let previous = 0
  for (const match of value.matches) {
    if (!isRecord(match)) throw invalidFindResponse()
    const line = normalizedInteger(match.lineNumber, 1)
    const text = normalizedLine(match.text)
    if (line === null || line <= previous || line > totalLines || text === null) throw invalidFindResponse()
    const normalized = normalizeWebFindText(text)
    if (!takeLine(text) || !request.patterns.some((word) => normalized.includes(word))) {
      throw invalidFindResponse()
    }
    output.push(`${String(line).padStart(5)}\t${text}`)
    previous = line
  }
  if (!value.matches.length) output.push(request.offset === 1 ? '未找到匹配文本。' : '该匹配位置没有更多结果。')
  if (value.sourceTruncated) output.push('[源页面正文超过提取上限，仅查找了已提取的部分]')
  appendPageHint(output, request, value.artifactUrl, value.hasMore ? lastMatchPosition + 1 : undefined)
  return output.join('\n')
}

function normalizeFetchResponse(
  value: unknown,
  request: WebFetchRequest,
): WebFetchResponse {
  if (!isRecord(value)) throw invalidFetchResponse()
  if (value.kind === 'pdf') return normalizePdfFetchResponse(value, request)
  if (value.kind !== 'page' || !Array.isArray(value.lines)) throw invalidFetchResponse()
  const requestedUrl = normalizeWebPageUrl(value.requestedUrl)
  const finalUrl = normalizeWebPageUrl(value.finalUrl)
  const title = normalizeBoundedText(value.title, 500, true)
  const contentType = normalizeBoundedText(value.contentType, 200)
  const offset = normalizedInteger(value.offset, 1)
  const totalLines = normalizedInteger(value.totalLines, 0)
  const requestedOffset = request.offset ?? 1
  const requestedLimit = request.limit ?? WEB_FETCH_MAX_LINES
  if (
    !requestedUrl
    || !finalUrl
    || !contentType
    || !matchesRequest(request.url, requestedUrl, value.artifactUrl)
    || offset !== requestedOffset
    || totalLines === null
    || typeof value.sourceTruncated !== 'boolean'
    || value.lines.length > requestedLimit
  ) throw invalidFetchResponse()

  const lines: string[] = []
  const takeLine = createWebFetchByteBudget()
  for (const valueLine of value.lines) {
    const line = normalizedLine(valueLine)
    if (line === null || !takeLine(line)) throw invalidFetchResponse()
    lines.push(line)
  }
  if (lines.length > 0 && offset - 1 + lines.length > totalLines) throw invalidFetchResponse()
  return {
    kind: 'page',
    requestedUrl,
    finalUrl,
    ...(title ? { title } : {}),
    contentType,
    offset,
    totalLines,
    lines,
    artifactUrl: value.artifactUrl,
    sourceTruncated: value.sourceTruncated,
  }
}

function normalizePdfFetchResponse(
  value: Record<string, unknown>,
  request: WebFetchRequest,
): WebFetchResponse {
  const requestedUrl = normalizeWebPageUrl(value.requestedUrl)
  const finalUrl = normalizeWebPageUrl(value.finalUrl)
  const attachment = pdfAttachmentSchema.safeParse(value.attachment)
  if (
    !requestedUrl
    || !finalUrl
    || requestedUrl !== request.url
    || value.contentType !== 'application/pdf'
    || !attachment.success
    || attachment.data.origin !== 'web'
  ) throw invalidFetchResponse()
  return {
    kind: 'pdf',
    requestedUrl,
    finalUrl,
    contentType: 'application/pdf',
    attachment: attachment.data,
  }
}

function normalizedLine(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > WEB_PAGE_MAX_LINE_CHARS || /[\r\n]/u.test(value)) return null
  return value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/gu, '')
}

function normalizedInteger(value: unknown, minimum: number): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= minimum
    ? value
    : null
}

function invalidFetchResponse(): WebPageError {
  return new WebPageError('网页读取后端返回了无效结果')
}

function invalidFindResponse(): WebPageError {
  return new WebPageError('网页查找后端返回了无效结果')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
