import {
  canCombineSearchQueries,
  WebSearchError,
  type WebSearchHandler,
  type WebSearchQuery,
  type WebSearchResult,
} from '@whycode/core'
import {
  postWebJson,
  WEB_API_TIMEOUT_MS,
} from '../web-http.ts'
import { searchIndividually } from './batch.ts'
import { searchText } from './query-text.ts'

const PERPLEXITY_SEARCH_ENDPOINT = 'https://api.perplexity.ai/search'
const MAX_DOMAIN_FILTER_CHARS = 253

export interface PerplexitySearchOptions {
  getApiKey: () => string | undefined
  fetchImpl?: (input: string, init: RequestInit) => Promise<Response>
  timeoutMs?: number
}

export function createPerplexitySearchHandler(
  options: PerplexitySearchOptions,
): WebSearchHandler {
  return async (request, abortSignal) => {
    const timeoutSignal = AbortSignal.timeout(options.timeoutMs ?? WEB_API_TIMEOUT_MS)
    const signal = AbortSignal.any([abortSignal, timeoutSignal])
    const apiKey = options.getApiKey()?.trim()
    if (!apiKey) {
      throw new WebSearchError('尚未配置 Perplexity Search API key，请在“设置 → 网页搜索与抓取”中配置')
    }
    const search = async (body: Record<string, unknown>, maxResponseBytes?: number) => {
      try {
        const response = await postWebJson({
          endpoint: PERPLEXITY_SEARCH_ENDPOINT,
          apiKey,
          body: { ...body, search_context_size: 'low' },
          serviceName: 'Perplexity 搜索',
          signal,
          statusError,
          error: message => new WebSearchError(message),
          ...(maxResponseBytes ? { maxResponseBytes } : {}),
          ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
        })
        return parseSearchResponse(response)
      } catch (error) {
        if (abortSignal.aborted) throw new WebSearchError('网页搜索已取消')
        if (timeoutSignal.aborted) throw new WebSearchError('Perplexity 网页搜索请求超时')
        if (error instanceof WebSearchError) throw error
        throw new WebSearchError('无法连接 Perplexity 网页搜索服务')
      }
    }
    // 批量接口共享筛选条件，且可能只返回合并排名。仅合并普通查询。
    if (canCombineSearchQueries(request.queries)) {
      const results = await search({
        query: request.queries.map(query => query.text),
        max_results: request.maxResults * request.queries.length,
      })
      return { results }
    }
    return searchIndividually(request, abortSignal, (query, count, maxBytes) =>
      search(perplexityRequestBody(query, count), maxBytes))
  }
}

function perplexityRequestBody(query: WebSearchQuery, count: number) {
  const domains = [
    ...query.sites.map(site => {
      const entry = site.host + site.path
      return entry.length <= MAX_DOMAIN_FILTER_CHARS ? entry : site.host
    }),
    ...query.excludedSites.map(site => '-' + site.host + site.path)
      .filter(entry => entry.length <= MAX_DOMAIN_FILTER_CHARS),
  ]
  const date = (iso: string) => `${iso.slice(5, 7)}/${iso.slice(8)}/${iso.slice(0, 4)}`
  return {
    query: searchText(query),
    max_results: count,
    ...(domains.length ? { search_domain_filter: domains } : {}),
    ...(query.after ? { search_after_date_filter: date(query.after) } : {}),
    ...(query.before ? { search_before_date_filter: date(query.before) } : {}),
  }
}

function statusError(status: number): WebSearchError {
  if (status === 401 || status === 403) {
    return new WebSearchError('Perplexity Search API key 无效或没有搜索权限')
  }
  if (status === 402) return new WebSearchError('Perplexity Search API 账户余额不足')
  if (status === 429) return new WebSearchError('Perplexity 搜索请求过于频繁或额度已用尽')
  if (status === 400 || status === 422) {
    return new WebSearchError('Perplexity 拒绝了当前搜索请求')
  }
  if (status >= 500) return new WebSearchError('Perplexity 网页搜索服务暂时不可用')
  return new WebSearchError(`Perplexity 网页搜索失败（HTTP ${status}）`)
}

function parseSearchResponse(value: unknown): WebSearchResult[] {
  if (!isRecord(value) || !Array.isArray(value.results)) {
    throw new WebSearchError('Perplexity 搜索响应格式不受支持')
  }
  const grouped = value.results.every(Array.isArray)
  if (!grouped && value.results.some(Array.isArray)) {
    throw new WebSearchError('Perplexity 搜索响应格式不受支持')
  }
  const groups = grouped ? value.results : [value.results]
  const results: WebSearchResult[] = []
  for (const [index, group] of groups.entries()) {
    for (const item of group) {
      const result = parseResult(item)
      if (result) results.push(grouped ? { ...result, queryIndex: index } : result)
    }
  }
  if (groups.some(group => group.length) && !results.length) {
    throw new WebSearchError('Perplexity 搜索结果格式不受支持')
  }
  return results
}

function parseResult(value: unknown): WebSearchResult | null {
  if (
    !isRecord(value)
    || typeof value.title !== 'string'
    || typeof value.url !== 'string'
    || typeof value.snippet !== 'string'
  ) return null
  return {
    title: value.title,
    url: value.url,
    snippet: value.snippet,
    ...(typeof value.date === 'string' ? { publishedDate: value.date } : {}),
    ...(typeof value.last_updated === 'string' ? { lastUpdated: value.last_updated } : {}),
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
