import {
  WebSearchError,
  type WebSearchQuery,
  type WebSearchRequest,
  type WebSearchResponse,
  type WebSearchResult,
} from '@whycode/core'
import { WEB_API_MAX_RESPONSE_BYTES } from '../web-http.ts'

export function domainFilters(query: WebSearchQuery) {
  // 排除目录只能在本地按路径处理，不能扩大为排除整个站点。
  const include = [...new Set(query.sites.map(site => site.host))]
  const exclude = [...new Set(query.excludedSites.filter(site => !site.path).map(site => site.host))]
  const site = query.sites.length === 1 ? query.sites[0] : undefined
  const text = site?.path && !query.text.includes(site.path) ? `${query.text} ${site.path.slice(1)}` : query.text
  return { include, exclude, text }
}

export async function searchIndividually(
  request: WebSearchRequest,
  signal: AbortSignal,
  search: (query: WebSearchQuery, count: number, maxBytes: number) => Promise<WebSearchResult[]>,
): Promise<WebSearchResponse> {
  const maxBytes = Math.floor(WEB_API_MAX_RESPONSE_BYTES / request.queries.length)
  const outcomes = await Promise.allSettled(request.queries.map(async (query) => {
    // 只在需要本地筛选时扩大候选集，不增加请求次数。
    const filterLocally = query.sites.some(site => site.path) || query.excludedSites.some(site => site.path)
      || query.inUrl.length || query.excludedInUrl.length || query.titles.length || query.filetypes.length
    const count = filterLocally ? request.maxResults * 2 : request.maxResults
    return search(query, count, maxBytes)
  }))
  if (signal.aborted) throw new WebSearchError('网页搜索已取消')
  const results: WebSearchResult[] = []
  const failures = []
  for (const [index, outcome] of outcomes.entries()) {
    if (outcome.status === 'fulfilled') {
      for (const item of outcome.value) {
        results.push(outcomes.length === 1 ? item : { ...item, queryIndex: index })
      }
    } else {
      failures.push({
        query: request.queries[index]!.raw,
        message: outcome.reason instanceof WebSearchError ? outcome.reason.message : '网页搜索失败',
      })
    }
  }
  if (failures.length === outcomes.length) throw new WebSearchError(failures[0]!.message)
  return failures.length ? { results, failures } : { results }
}
