import { WebSearchError, type WebSearchHandler, type WebSearchResult } from '@whycode/core'
import type { TavilySearchDepth } from '../../shared/settings.ts'
import { postWebJson, WEB_API_TIMEOUT_MS } from '../web-http.ts'
import { searchIndividually } from './batch.ts'
import { domainFilters, searchText } from './query-text.ts'

const TAVILY_SEARCH_ENDPOINT = 'https://api.tavily.com/search'

export interface TavilySearchOptions {
  getApiKey: () => string | undefined
  searchDepth: TavilySearchDepth
  fetchImpl?: (input: string, init: RequestInit) => Promise<Response>
  timeoutMs?: number
}

export function createTavilySearchHandler(options: TavilySearchOptions): WebSearchHandler {
  return async (request, abortSignal) => {
    const apiKey = options.getApiKey()?.trim()
    if (!apiKey) {
      throw new WebSearchError('尚未配置 Tavily Search API key，请在“设置 → 网页搜索与抓取”中配置')
    }
    const timeout = AbortSignal.timeout(options.timeoutMs ?? WEB_API_TIMEOUT_MS)
    const signal = AbortSignal.any([abortSignal, timeout])
    return searchIndividually(request, abortSignal, async (query, count, maxResponseBytes) => {
      const { include, exclude } = domainFilters(query)
      // 多级域名的下级主机也在搜索范围内。让服务优先检索该来源，再按返回 URL 严格筛选。
      const preferDomains = include.some(host => host.split('.').length > 2)
      try {
        const payload = await postWebJson({
          endpoint: TAVILY_SEARCH_ENDPOINT,
          apiKey,
          body: {
            query: searchText(query, { pathHint: true }),
            max_results: preferDomains ? request.maxResults * 2 : count,
            search_depth: options.searchDepth,
            include_answer: false,
            include_raw_content: false,
            include_images: false,
            auto_parameters: true,
            ...(include.length ? { include_domains: include } : {}),
            ...(preferDomains ? { include_domains_mode: 'prefer' } : {}),
            ...(exclude.length ? { exclude_domains: exclude } : {}),
            ...(query.after ? { start_date: query.after } : {}),
            ...(query.before ? { end_date: query.before } : {}),
            ...(query.after || query.before ? { include_published_date: true } : {}),
          },
          serviceName: 'Tavily 搜索',
          signal,
          statusError,
          error: message => new WebSearchError(message),
          maxResponseBytes,
          ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
        })
        return parseSearchResponse(payload)
      } catch (error) {
        if (timeout.aborted) throw new WebSearchError('Tavily 网页搜索请求超时')
        if (error instanceof WebSearchError) throw error
        throw new WebSearchError('无法连接 Tavily 网页搜索服务')
      }
    })
  }
}

function statusError(status: number): WebSearchError {
  if (status === 401 || status === 403) {
    return new WebSearchError('Tavily Search API key 无效或没有搜索权限')
  }
  if (status === 402 || status === 432 || status === 433) {
    return new WebSearchError('Tavily Search API 账户额度或计划限制已达到')
  }
  if (status === 429) return new WebSearchError('Tavily 搜索请求过于频繁')
  if (status === 400 || status === 422) {
    return new WebSearchError('Tavily 拒绝了当前搜索请求')
  }
  if (status >= 500) return new WebSearchError('Tavily 网页搜索服务暂时不可用')
  return new WebSearchError(`Tavily 网页搜索失败（HTTP ${status}）`)
}

function parseSearchResponse(value: unknown): WebSearchResult[] {
  if (!isRecord(value) || !Array.isArray(value.results)) {
    throw new WebSearchError('Tavily 搜索响应格式不受支持')
  }
  const results = value.results.flatMap((item): WebSearchResult[] => {
    if (!isRecord(item) || typeof item.title !== 'string' || typeof item.url !== 'string'
      || typeof item.content !== 'string') return []
    return [{
      title: item.title,
      url: item.url,
      snippet: item.content,
      ...(typeof item.published_date === 'string' ? { publishedDate: item.published_date } : {}),
      ...(typeof item.score === 'number' && Number.isFinite(item.score) ? { score: item.score } : {}),
    }]
  })
  if (value.results.length && !results.length) throw new WebSearchError('Tavily 搜索响应格式不受支持')
  return results
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
