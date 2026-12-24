import { z } from 'zod'
import type { PdfAttachment } from '../../pdf/types.ts'
import type { ToolContext } from '../tool.ts'
import {
  WEB_FETCH_DEFAULT_LINES,
  WEB_FETCH_DEFAULT_RESULTS,
  WEB_FETCH_MAX_LINES,
  WEB_PAGE_MAX_URL_CHARS,
  normalizeWebPageUrl,
  webArtifactId,
} from './shared.ts'

export * from './shared.ts'

const MAX_RESULTS = 50
const MAX_PATTERNS = 8
const MAX_KEYWORD_CHARS = 200

const webPageUrlSchema = z.string()
  .trim()
  .min(1)
  .max(WEB_PAGE_MAX_URL_CHARS)
  .refine((value) => webArtifactId(value) || normalizeWebPageUrl(value) !== null, {
    message: '只接受不含账号密码的 HTTP/HTTPS URL 或本会话的 webfetch:// 正文引用',
  })
  .overwrite((value) => normalizeWebPageUrl(value) ?? value)

const keyword = z.string().trim().min(1).max(MAX_KEYWORD_CHARS)
  .overwrite((value) => value.replace(/\s+/gu, ' '))

export const webFetchRequestSchema = z.strictObject({
  url: webPageUrlSchema.describe(`网页、API 响应、文本文件或 PDF 的 HTTP(S) 地址，或本会话 WebFetch 返回的 webfetch:// 正文引用。最长 ${WEB_PAGE_MAX_URL_CHARS} 个字符。`),
  pattern: z.union([keyword, z.array(keyword).min(1).max(MAX_PATTERNS)]).optional()
    .describe(`在正文中按字面查找 1～${MAX_PATTERNS} 个关键词，每个最多 ${MAX_KEYWORD_CHARS} 个字符。匹配任一词，忽略大小写和连续空白差异。同一行命中多个词只返回一次。`),
  offset: z.number()
    .int()
    .min(1)
    .optional()
    .describe('起始位置，默认 1。读取正文时按行号计数，查找时按匹配结果的序号计数。'),
  limit: z.number()
    .int()
    .min(1)
    .max(WEB_FETCH_MAX_LINES)
    .optional()
    .describe(`读取正文时，每页最多返回的行数。默认 ${WEB_FETCH_DEFAULT_LINES}，范围 1～${WEB_FETCH_MAX_LINES}。`),
  max_results: z.number()
    .int()
    .min(1)
    .max(MAX_RESULTS)
    .optional()
    .describe(`关键词查找时，每页最多返回的匹配行数，多个关键词合计。默认 ${WEB_FETCH_DEFAULT_RESULTS}，范围 1～${MAX_RESULTS}。`),
}).superRefine((input, ctx) => {
  if (input.pattern === undefined && input.max_results !== undefined) {
    ctx.addIssue({ code: 'custom', path: ['max_results'], message: 'max_results 需要与 pattern 一起使用' })
  }
  if (input.pattern !== undefined && input.limit !== undefined) {
    ctx.addIssue({ code: 'custom', path: ['limit'], message: 'limit 仅用于读取正文，查找数量请用 max_results' })
  }
})

export type WebFetchToolInput = z.infer<typeof webFetchRequestSchema>
export type WebFetchRequest = Pick<WebFetchToolInput, 'url' | 'offset' | 'limit'>

export interface WebPageLine {
  lineNumber: number
  text: string
}

interface WebTextResult {
  requestedUrl: string
  finalUrl: string
  title?: string
  totalLines: number
  sourceTruncated: boolean
  /** 有引用表示已保存，null 表示保存失败，短页面省略。 */
  artifactUrl?: string | null
}

export interface WebFetchPageResponse extends WebTextResult {
  kind: 'page'
  contentType: string
  offset: number
  lines: readonly string[]
}

export interface WebFetchPdfResponse {
  kind: 'pdf'
  requestedUrl: string
  finalUrl: string
  contentType: 'application/pdf'
  attachment: PdfAttachment
}

export type WebFetchResponse = WebFetchPageResponse | WebFetchPdfResponse

export interface WebFindRequest {
  url: string
  patterns: readonly string[]
  offset: number
  maxResults: number
}

export interface WebFindResponse extends WebTextResult {
  kind: 'matches'
  matches: readonly WebPageLine[]
  hasMore: boolean
}

export interface WebPageReader {
  fetchPage(
    request: WebFetchRequest, abortSignal: AbortSignal, onStepDiscard?: ToolContext['onStepDiscard'],
  ): Promise<WebFetchResponse>
  findInPage(
    request: WebFindRequest, abortSignal: AbortSignal, onStepDiscard?: ToolContext['onStepDiscard'],
  ): Promise<WebFindResponse | WebFetchPdfResponse>
}
