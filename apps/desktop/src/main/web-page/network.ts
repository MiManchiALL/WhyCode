import { PDF_ATTACHMENT_MAX_SOURCE_BYTES, WebPageError } from '@whycode/core'
import { webFetchHttpMessage, webFetchTransportMessage } from './fetch-errors.ts'
import { isHtmlContentType, isMarkdownContentType, isSupportedTextContentType, isXmlContentType } from './media-type.ts'
import {
  assertPublicWebTarget,
  pageMarkdownUrl,
  parseWebPageUrl,
  type WebHostResolver,
} from './url-safety.ts'

export const WEB_DOCUMENT_MAX_BYTES = 20 * 1024 * 1024
export const WEB_PDF_MAX_BYTES = PDF_ATTACHMENT_MAX_SOURCE_BYTES
export const WEB_DOCUMENT_MAX_REDIRECTS = 5
export const WEB_DOCUMENT_TIMEOUT_MS = 20_000
const LEADING_PDF_HEADER = /^\s*%PDF-\d\.\d(?:\s|$)/u
const WEB_DOCUMENT_ACCEPT = [
  'text/markdown, text/x-markdown',
  'text/html;q=0.9, application/xhtml+xml;q=0.9, application/pdf;q=0.9',
  'text/plain;q=0.8, application/json;q=0.8, application/xml;q=0.8',
  'text/*;q=0.7, */*;q=0.1',
].join(', ')

export type WebPageFetchInit = RequestInit & { bypassCustomProtocolHandlers?: boolean }
export type WebPageFetch = (
  input: string,
  init: WebPageFetchInit,
) => Promise<Response>

interface WebDocumentBase {
  requestedUrl: string
  finalUrl: string
  contentType: string
}

export interface WebTextDocument extends WebDocumentBase {
  kind: 'text'
  title?: string
  text: string
  sourceTruncated?: boolean
}

export interface WebPdfDocument extends WebDocumentBase {
  kind: 'pdf' | 'possible-pdf'
  contentType: 'application/pdf'
  bytes: Uint8Array
}

export type WebDocument = WebTextDocument | WebPdfDocument

export interface WebDocumentFetcherOptions {
  fetchImpl: WebPageFetch
  timeoutMs?: number
}

export interface PublicWebOptions {
  fetchImpl: WebPageFetch
  resolveHost: WebHostResolver
}

type WebTextContent = Pick<WebTextDocument, 'kind' | 'contentType' | 'text' | 'sourceTruncated'>
type WebDocumentContent = WebTextContent | Pick<WebPdfDocument, 'kind' | 'contentType' | 'bytes'>

export function createWebDocumentFetcher(options: WebDocumentFetcherOptions) {
  return async (requestedUrl: string, abortSignal: AbortSignal): Promise<WebDocument> => {
    const initialUrl = parseWebPageUrl(requestedUrl)
    const timeoutSignal = AbortSignal.timeout(options.timeoutMs ?? WEB_DOCUMENT_TIMEOUT_MS)
    const signal = AbortSignal.any([abortSignal, timeoutSignal])
    let bodyStatus: number | undefined
    try {
      const accept = initialUrl.pathname.toLowerCase().endsWith('.pdf')
        ? 'application/pdf, */*;q=0.1'
        : WEB_DOCUMENT_ACCEPT
      const { response, finalUrl } = await fetchWebResponse(initialUrl, options.fetchImpl, signal, accept)
      bodyStatus = response.status
      const content = await readDocumentResponse(response, new URL(finalUrl))
      return { requestedUrl: initialUrl.toString(), finalUrl, ...content }
    } catch (error) {
      if (abortSignal.aborted) throw new WebPageError('网页读取已取消')
      if (error instanceof WebPageError) throw error
      if (timeoutSignal.aborted && bodyStatus === undefined) throw new WebPageError('网页读取请求超时')
      const cause = timeoutSignal.aborted ? timeoutSignal.reason : error
      throw new WebPageError(webFetchTransportMessage(cause, 'website', bodyStatus), { cause: error })
    }
  }
}

/** 一个显式声明的 Markdown 表示不可用时，调用方仍有已经提取的 HTML 正文。 */
export async function fetchLinkedMarkdown(
  url: string,
  pageUrl: string,
  options: WebDocumentFetcherOptions,
  abortSignal: AbortSignal,
): Promise<WebTextDocument | null> {
  const signal = AbortSignal.any([abortSignal, AbortSignal.timeout(options.timeoutMs ?? WEB_DOCUMENT_TIMEOUT_MS)])
  try {
    const { response, finalUrl } = await fetchWebResponse(parseWebPageUrl(url), options.fetchImpl, signal,
      'text/markdown, text/x-markdown, text/plain;q=0.8', candidate => {
        if (!pageMarkdownUrl(candidate.href, pageUrl)) throw new WebPageError('网页地址超出本次请求范围')
      })
    const { mediaType, charset } = parseContentType(response.headers.get('content-type'))
    if (!mediaType || (!isMarkdownContentType(mediaType) && mediaType !== 'text/plain')) {
      await response.body?.cancel()
      return null
    }
    const bytes = await readBoundedBody(response, WEB_DOCUMENT_MAX_BYTES)
    const text = decodeWebDocument(bytes, charset, mediaType)
    if (!text.trim() || text.includes('\u0000') || LEADING_PDF_HEADER.test(text) || looksLikeHtmlPage(text)) return null
    return { kind: 'text', requestedUrl: url, finalUrl, contentType: 'text/markdown', text }
  } catch {
    if (abortSignal.aborted) throw new WebPageError('网页读取已取消')
    return null
  }
}

/** 自动加载的图标和配图只能访问公网，每次跳转都要重新校验。 */
export async function fetchPublicImage(
  initialUrl: URL,
  { resolveHost, fetchImpl }: PublicWebOptions,
  signal: AbortSignal,
): Promise<Response> {
  const { response } = await fetchWebResponse(initialUrl, fetchImpl, signal, 'image/*',
    url => assertPublicWebTarget(url, resolveHost, signal))
  return response
}

async function fetchWebResponse(
  initialUrl: URL,
  fetchImpl: WebPageFetch,
  signal: AbortSignal,
  accept: string,
  checkTarget?: (url: URL) => void | Promise<void>,
): Promise<{ response: Response; finalUrl: string }> {
  let currentUrl = initialUrl
  for (let redirects = 0; ; redirects++) {
    if (checkTarget) await checkTarget(currentUrl)
    signal.throwIfAborted()
    const response = await fetchImpl(currentUrl.toString(), {
      method: 'GET',
      headers: { accept },
      cache: 'no-store',
      credentials: 'omit',
      redirect: 'manual',
      referrerPolicy: 'no-referrer',
      signal,
      bypassCustomProtocolHandlers: true,
    })
    const location = response.status >= 300 && response.status < 400 ? response.headers.get('location') : null
    if (location) {
      await response.body?.cancel().catch(() => {})
      if (redirects >= WEB_DOCUMENT_MAX_REDIRECTS) {
        throw new WebPageError('目标网站重定向次数过多')
      }
      currentUrl = redirectUrl(location, currentUrl)
      continue
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {})
      throw new WebPageError(webFetchHttpMessage(response.status, response.headers, 'website'))
    }
    return { response, finalUrl: currentUrl.toString() }
  }
}

async function readDocumentResponse(response: Response, url: URL): Promise<WebDocumentContent> {
  const declaredType = parseContentType(response.headers.get('content-type'))
  const mayBePdf = declaredType.mediaType === 'application/pdf'
    || (declaredType.mediaType === 'application/octet-stream' && url.pathname.toLowerCase().endsWith('.pdf'))
  if (declaredType.mediaType && !isSupportedTextContentType(declaredType.mediaType) && !mayBePdf) {
    await response.body?.cancel().catch(() => {})
    throw new WebPageError(`暂不支持读取此网页类型（${declaredType.mediaType}）`)
  }
  if (mayBePdf) {
    const bytes = await readBoundedBody(response, WEB_PDF_MAX_BYTES)
    return { kind: 'pdf', contentType: 'application/pdf', bytes }
  }
  let truncated = false
  const body = await boundedWebBody(response, WEB_DOCUMENT_MAX_BYTES, () => { truncated = true })
  const bytes = new Uint8Array(await new Response(body).arrayBuffer())
  const pdfKind = !declaredType.mediaType && sniffPdfKind(bytes)
  if (pdfKind) {
    if (truncated) throw new WebPageError('目标网页超过安全大小限制')
    return { kind: pdfKind, contentType: 'application/pdf', bytes }
  }
  return decodeWebTextContent(bytes, declaredType.mediaType, declaredType.charset, truncated)
}

export function decodeWebTextContent(
  bytes: Uint8Array,
  mediaType: string | null = null,
  charset: string | null = null,
  truncated = false,
): WebTextContent {
  const contentType = mediaType ?? sniffTextContentType(bytes)
  const text = decodeWebDocument(bytes, charset, contentType, truncated)
  return {
    kind: 'text',
    contentType: isMarkdownContentType(contentType) && looksLikeHtmlPage(text) ? 'text/html' : contentType,
    text,
    ...(truncated ? { sourceTruncated: true } : {}),
  }
}

/** 只允许能向调用者标明截断的正文保留前缀。附件、图片和候选 Markdown 仍须完整。 */
export async function boundedWebBody(
  response: Response, maxBytes: number, onTruncated?: () => void,
): Promise<ReadableStream<Uint8Array> | null> {
  const declaredLength = Number(response.headers.get('content-length'))
  if (!onTruncated && Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    await response.body?.cancel().catch(() => {})
    throw new WebPageError('目标网页超过安全大小限制')
  }
  let totalBytes = 0
  return response.body?.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      if (chunk.byteLength > maxBytes - totalBytes) {
        if (!onTruncated) throw new WebPageError('目标网页超过安全大小限制')
        if (totalBytes < maxBytes) controller.enqueue(chunk.subarray(0, maxBytes - totalBytes))
        onTruncated()
        controller.terminate()
        return
      }
      totalBytes += chunk.byteLength
      controller.enqueue(chunk)
    },
  })) ?? null
}

export async function readBoundedBody(response: Response, maxBytes: number): Promise<Uint8Array> {
  return new Uint8Array(await new Response(await boundedWebBody(response, maxBytes)).arrayBuffer())
}

function decodeWebDocument(
  bytes: Uint8Array,
  headerCharset: string | null,
  contentType: string,
  truncated = false,
): string {
  const xml = isXmlContentType(contentType)
  const bom = bomCharset(bytes)
  const charset = xml
    ? bom ?? headerCharset ?? xmlDeclarationCharset(bytes)
    : headerCharset ?? bom ?? (isHtmlContentType(contentType) ? htmlMetaCharset(bytes) : null)
  try {
    return new TextDecoder(charset ?? 'utf-8').decode(bytes, { stream: truncated })
  } catch {
    if (xml) throw new WebPageError('暂不支持该 XML 文档使用的字符编码')
    return new TextDecoder().decode(bytes, { stream: truncated })
  }
}

function xmlDeclarationCharset(bytes: Uint8Array): string | null {
  const probe = new TextDecoder('windows-1252').decode(bytes.subarray(0, 2_048))
  if (probe.startsWith('<\0?\0')) return 'utf-16le'
  if (probe.startsWith('\0<\0?')) return 'utf-16be'
  return /^<\?xml(?=\s)[^?>]*?\sencoding\s*=\s*(["'])([A-Za-z][\w.-]*)\1/u.exec(probe)?.[2] ?? null
}

function htmlMetaCharset(bytes: Uint8Array): string | null {
  const probe = new TextDecoder('windows-1252').decode(bytes.subarray(0, 2_048))
  return probe.match(/<meta[^>]+charset\s*=\s*["']?\s*([^\s"'/>;]+)/iu)?.[1]?.trim() ?? null
}

function bomCharset(bytes: Uint8Array): string | null {
  if (bytes[0] === 0xEF && bytes[1] === 0xBB && bytes[2] === 0xBF) return 'utf-8'
  if (bytes[0] === 0xFF && bytes[1] === 0xFE) return 'utf-16le'
  if (bytes[0] === 0xFE && bytes[1] === 0xFF) return 'utf-16be'
  return null
}

function parseContentType(value: string | null): { mediaType: string | null; charset: string | null } {
  if (!value) return { mediaType: null, charset: null }
  const [rawMediaType = '', ...parameters] = value.split(';')
  const mediaType = rawMediaType.trim().toLowerCase() || null
  const charset = parameters
    .map((part) => part.match(/^\s*charset\s*=\s*["']?([^\s"']+)["']?\s*$/iu)?.[1] ?? null)
    .find((part): part is string => Boolean(part))
    ?? null
  return { mediaType, charset }
}

function sniffTextContentType(bytes: Uint8Array): string {
  if (bytes.subarray(0, 512).includes(0)) throw new WebPageError('暂不支持读取此网页类型（application/octet-stream）')
  const probe = new TextDecoder().decode(bytes.subarray(0, 512)).trimStart().toLowerCase()
  return /<!doctype\s+html|<(?:html|head|body|title|main)(?:\s|>)/u.test(probe)
    ? 'text/html'
    : 'text/plain'
}

function looksLikeHtmlPage(text: string): boolean {
  let start = text.trimStart()
  while (start.startsWith('<!--')) {
    const end = start.indexOf('-->', 4)
    if (end < 0) return false
    start = start.slice(end + 3).trimStart()
  }
  return /^(?:<!doctype\s+html|<(?:html|head|body)(?:\s|>))/iu.test(start)
}

function sniffPdfKind(bytes: Uint8Array): WebPdfDocument['kind'] | undefined {
  const decoder = new TextDecoder()
  const head = decoder.decode(bytes.subarray(0, 1_024))
  if (LEADING_PDF_HEADER.test(head)) return 'pdf'
  // 带前缀的 PDF 和展示 PDF 结构的文章都可能含有这两个标记。
  if (head.includes('%PDF-') && /(?:^|[\r\n])%%EOF[\t \r\n]*$/u.test(decoder.decode(bytes.subarray(-1_024)))) {
    return 'possible-pdf'
  }
}

function redirectUrl(location: string, currentUrl: URL): URL {
  try {
    const nextUrl = parseWebPageUrl(new URL(location, currentUrl).toString())
    if (currentUrl.protocol === 'https:' && nextUrl.protocol !== 'https:') {
      throw new WebPageError('目标网站尝试从 HTTPS 重定向到不安全的 HTTP 地址')
    }
    return nextUrl
  } catch (error) {
    if (error instanceof WebPageError) throw error
    throw new WebPageError('目标网站返回了无效的重定向地址')
  }
}
