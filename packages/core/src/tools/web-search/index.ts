import { z } from 'zod'
import { normalizeBoundedText } from '../../text.ts'
import { buildTool } from '../tool.ts'
import { formatWebSource } from '../../web-source.ts'
import { WEB_SEARCH_QUERY_PROMPT, WEB_SEARCH_TOOL_NAME, WEB_SEARCH_TOOL_PROMPT } from './prompt.ts'
import { canCombineSearchQueries, filterSearchResults, parseWebSearchQuery, WebSearchError, type WebSearchQuery } from './query.ts'

export const WEB_SEARCH_MAX_RESULTS = 10
export const WEB_SEARCH_MAX_QUERIES = 4
export const WEB_SEARCH_MAX_TOTAL_RESULTS = 20
export const WEB_SEARCH_MAX_QUERY_CHARS = 500
export const WEB_SEARCH_MAX_TITLE_CHARS = 300
export const WEB_SEARCH_MAX_SNIPPET_CHARS = 1_200
export const WEB_SEARCH_MAX_URL_CHARS = 2_048

const dateValueMaxChars = 64
const searchQuerySchema = z.string()
  .trim()
  .min(1)
  .max(WEB_SEARCH_MAX_QUERY_CHARS)
  .overwrite((value) => value.replace(/\s+/gu, ' ').trim())

export const webSearchRequestSchema = z.strictObject({
  query: z.union([
    searchQuerySchema,
    z.array(searchQuerySchema)
      .min(2)
      .max(WEB_SEARCH_MAX_QUERIES)
      .overwrite((values) => [...new Set(values)])
      .refine((values) => values.length >= 2, '批量查询至少需要两个不同的查询'),
  ]).describe(WEB_SEARCH_QUERY_PROMPT),
  max_results: z.number()
    .int()
    .min(1)
    .max(WEB_SEARCH_MAX_RESULTS)
    .default(WEB_SEARCH_MAX_RESULTS)
    .describe(`每个查询最多返回的结果数，范围 1～${WEB_SEARCH_MAX_RESULTS}，默认 ${WEB_SEARCH_MAX_RESULTS}。单次调用总计最多返回 ${WEB_SEARCH_MAX_TOTAL_RESULTS} 条结果。`),
})

export type WebSearchToolInput = z.infer<typeof webSearchRequestSchema>

export interface WebSearchRequest {
  queries: readonly WebSearchQuery[]
  maxResults: number
}

export interface WebSearchResult {
  title: string
  url: string
  snippet: string
  publishedDate?: string
  lastUpdated?: string
  queryIndex?: number
  score?: number
}

export interface WebSearchQueryFailure {
  query: string
  message: string
}

export interface WebSearchResponse {
  results: readonly WebSearchResult[]
  failures?: readonly WebSearchQueryFailure[]
}

export type WebSearchHandler = (
  request: WebSearchRequest,
  abortSignal: AbortSignal,
) => Promise<WebSearchResponse>

export function createWebSearchTool(options: { search: WebSearchHandler }) {
  return buildTool({
    name: WEB_SEARCH_TOOL_NAME,
    description: '搜索公开网页并返回带来源 URL 的结构化结果',
    prompt: WEB_SEARCH_TOOL_PROMPT,
    inputSchema: webSearchRequestSchema,
    isReadOnly: true,
    kind: 'read',
    initialApprovalReason: '网页搜索会把本次搜索词发送给已配置的外部搜索服务',
    async execute(input, ctx) {
      try {
        const queries = (Array.isArray(input.query) ? input.query : [input.query]).map(parseWebSearchQuery)
        const maxResults = Math.min(input.max_results, Math.floor(WEB_SEARCH_MAX_TOTAL_RESULTS / queries.length))
        const request = { queries, maxResults }
        const response = await options.search(request, ctx.abortSignal)
        return {
          data: formatSearchResults(request, response),
          isError: false,
        }
      } catch (error) {
        return {
          data: ctx.abortSignal.aborted
            ? '网页搜索已取消'
            : error instanceof WebSearchError
              ? error.message
              : '网页搜索暂时不可用',
          isError: true,
        }
      }
    },
  })
}

function formatSearchResults(request: WebSearchRequest, response: WebSearchResponse): string {
  if (!isRecord(response) || !Array.isArray(response.results)) {
    throw new WebSearchError('网页搜索后端返回了无效结果')
  }
  const queries = request.queries.map(query => query.raw)
  const failures = normalizeQueryFailures(queries, response.failures)
  const notes = failures.length ? [formatQueryFailures(queries.length, failures)] : []
  const groups = request.queries.map((): WebSearchResult[] => [])
  // 部分服务对普通批量查询只返回一份合并排名，无法分配到单个查询。
  const combined = canCombineSearchQueries(request.queries)
    && response.results.every(item => item?.queryIndex === undefined)
  for (const value of response.results) {
    const result = normalizeResult(value)
    if (!result) continue
    const index = result.queryIndex ?? (combined || groups.length === 1 ? 0 : -1)
    if (!Number.isInteger(index) || !groups[index]) throw new WebSearchError('网页搜索结果缺少有效的查询归属')
    groups[index].push(result)
  }
  if (response.results.length && !groups.some(group => group.length)) {
    throw new WebSearchError('网页搜索后端返回了无效结果')
  }
  const candidates = request.queries.flatMap((query, index) => {
    const { results, relaxed } = filterSearchResults(query, groups[index]!)
    if (relaxed.length) notes.push(`“${query.raw}”未找到匹配结果，已放宽 ${relaxed.join('、')} 筛选。`)
    return results
  })
  const limit = combined ? request.maxResults * queries.length : request.maxResults
  const selected = selectResults(candidates, limit)
  const heading = !selected.length
    ? `没有找到与“${queries.join('；')}”相关的网页结果。`
    : queries.length === 1
      ? `网页搜索：“${queries[0]}”（${selected.length} 条）`
      : `批量网页搜索（${queries.length} 个查询，${selected.length} 条结果）：\n${queries.map(query => `- ${query}`).join('\n')}`
  return [heading, ...notes, ...selected.map((result, index) => formatResult(result, index))].join('\n\n')
}

function selectResults(candidates: WebSearchResult[], limit: number): WebSearchResult[] {
  candidates.sort((a, b) => (b.score ?? -Infinity) - (a.score ?? -Infinity))
  const seen = new Set<string>()
  const counts = new Map<number, number>()
  return candidates.filter(item => {
    const index = item.queryIndex ?? 0
    const count = counts.get(index) ?? 0
    if (count >= limit) return false
    const identity = webUrlIdentity(item.url)
    if (seen.has(identity)) return false
    seen.add(identity)
    counts.set(index, count + 1)
    return true
  })
}

function normalizeQueryFailures(
  queries: readonly string[],
  value: unknown,
): WebSearchQueryFailure[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > queries.length) {
    throw new WebSearchError('网页搜索后端返回了无效结果')
  }
  const querySet = new Set(queries)
  const seen = new Set<string>()
  const failures: WebSearchQueryFailure[] = []
  for (const item of value) {
    if (!isRecord(item)) throw new WebSearchError('网页搜索后端返回了无效结果')
    const query = normalizeBoundedText(item.query, WEB_SEARCH_MAX_QUERY_CHARS)
    const message = normalizeBoundedText(item.message, 300)
    if (!query || !message || !querySet.has(query) || seen.has(query)) {
      throw new WebSearchError('网页搜索后端返回了无效结果')
    }
    seen.add(query)
    failures.push({ query, message })
  }
  return failures
}

function formatQueryFailures(
  queryCount: number,
  failures: readonly WebSearchQueryFailure[],
): string {
  return [
    `部分查询未完成（${failures.length}/${queryCount}）：`,
    ...failures.map((failure) => `- ${JSON.stringify(failure.query)}：${failure.message}`),
  ].join('\n')
}

function normalizeResult(value: unknown): WebSearchResult | null {
  if (!isRecord(value)) return null
  const title = normalizeBoundedText(value.title, WEB_SEARCH_MAX_TITLE_CHARS, true)
  const snippet = normalizeBoundedText(value.snippet, WEB_SEARCH_MAX_SNIPPET_CHARS, true)
  const url = normalizedWebUrl(value.url)
  if (title === null || snippet === null || !url) return null
  const publishedDate = normalizeBoundedText(value.publishedDate, dateValueMaxChars, true)
  const lastUpdated = normalizeBoundedText(value.lastUpdated, dateValueMaxChars, true)
  return {
    title,
    url,
    snippet,
    ...(publishedDate ? { publishedDate } : {}),
    ...(lastUpdated ? { lastUpdated } : {}),
    ...(typeof value.queryIndex === 'number' ? { queryIndex: value.queryIndex } : {}),
    ...(typeof value.score === 'number' && Number.isFinite(value.score) ? { score: value.score } : {}),
  }
}

function formatResult(result: WebSearchResult, index: number): string {
  const dates = [
    result.publishedDate ? `发布：${result.publishedDate}` : '',
    result.lastUpdated ? `更新：${result.lastUpdated}` : '',
  ].filter(Boolean).join('；')
  return [
    `结果 ${index + 1}：${formatWebSource(result.url, result.title)}`,
    ...(dates ? [dates] : []),
    `摘要：${result.snippet || '无摘要'}`,
  ].join('\n')
}

function normalizedWebUrl(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > WEB_SEARCH_MAX_URL_CHARS) return null
  try {
    const url = new URL(value)
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null
    return url.toString()
  } catch {
    return null
  }
}

function webUrlIdentity(value: string): string {
  const url = new URL(value)
  url.hash = ''
  url.searchParams.sort()
  return url.toString()
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export { WEB_SEARCH_TOOL_NAME } from './prompt.ts'
export { WebSearchError, parseWebSearchQuery, canCombineSearchQueries, type WebSearchQuery } from './query.ts'
