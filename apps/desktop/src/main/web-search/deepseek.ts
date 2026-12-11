import { z } from 'zod'
import { WebSearchError, type WebSearchHandler } from '@whycode/core'
import { requestDeepSeekWeb, type DeepSeekWebOptions } from '../deepseek-web.ts'
import { searchIndividually } from './batch.ts'
import { domainFilters, searchText } from './query-text.ts'

const searchResponse = z.object({
  results: z.array(z.object({
    title: z.string(),
    url: z.string(),
    snippet: z.string(),
    summary: z.string(),
    date: z.string().nullable(),
  })).max(50),
})

export function createDeepSeekSearchHandler(options: DeepSeekWebOptions): WebSearchHandler {
  return (request, signal) => searchIndividually(request, signal, async (query, count, maxBytes) => {
    const { include, exclude } = domainFilters(query)
    const parts: string[] = []
    if (include.length) parts.push(include.map(domain => `site:${domain}`).join(' OR '))
    parts.push(...exclude.map(domain => `-site:${domain}`))
    if (query.after) parts.push(`after:${query.after}`)
    if (query.before) parts.push(`before:${query.before}`)
    const suffix = parts.length ? ' ' + parts.join(' ') : ''
    const filtered = searchText(query, { pathHint: true, maxChars: 128 - Array.from(suffix).length }) + suffix
    if (Array.from(filtered).length > 128) {
      throw new WebSearchError('DeepSeek 查询（含筛选条件）最多 128 个 Unicode 字符，请缩短搜索词或减少筛选条件后重试')
    }
    const payload = await requestDeepSeekWeb(options, 'search', {
      query: filtered, count, need_content: false,
    }, signal, WebSearchError, maxBytes)
    const parsed = searchResponse.safeParse(payload)
    if (!parsed.success) throw new WebSearchError('DeepSeek 搜索响应格式不受支持')
    return parsed.data.results.map(item => ({
      title: item.title,
      url: item.url,
      snippet: item.summary.trim() || item.snippet,
      ...(item.date ? { publishedDate: item.date } : {}),
    }))
  })
}
