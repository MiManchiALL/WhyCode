import { z } from 'zod'
import type { WebSearchResult } from './index.ts'

/** 只向模型传递可直接展示的查询或服务错误。 */
export class WebSearchError extends Error {
  override readonly name = 'WebSearchError'
}

interface SearchSite {
  host: string
  path: string
}

export interface WebSearchQuery {
  raw: string
  text: string
  sites: SearchSite[]
  excludedSites: SearchSite[]
  inUrl: string[][]
  excludedInUrl: string[]
  titles: string[][]
  filetypes: string[]
  after?: string
  before?: string
}

// 仅统一转义字节的大小写，保留路径大小写和编码后的斜杠。
function normalizePathEncoding(path: string): string {
  return path.replace(/%[\da-f]{2}/giu, byte => byte.toUpperCase())
}

function parseSite(value: string): SearchSite {
  const address = value.replace(/^https?:\/\//iu, '').replace(/^\*\./u, '')
  const url = URL.parse(`https://${address}`)
  if (!url || !url.hostname.includes('.') || /[?#@\\]/u.test(address) || url.port || address.startsWith('/')) {
    throw new WebSearchError('site: 请填写域名或域名下的路径，如 github.com/openai/codex')
  }
  return { host: url.hostname.replace(/\.$/u, ''), path: normalizePathEncoding(url.pathname.replace(/\/+$/u, '')) }
}

function searchTerms(group: string[]): string {
  const terms = group.map(value => value.includes(' ') ? `"${value}"` : value)
  return terms.length === 1 ? terms[0]! : `(${terms.join(' OR ')})`
}

function parseDirective(token: string) {
  const match = /^\(?(-?site|-?inurl|intitle|filetype|after|before):(.*)$/iu.exec(token)
  if (!match) return
  const key = match[1]!.toLowerCase()
  const argument = match[2]!
  const value = (argument.includes('(') ? argument : argument.replace(/\)$/u, '')).replace(/^"(.*)"$/u, '$1')
  if (!value.trim()) throw new WebSearchError(`请在 ${key}: 后填写筛选条件`)
  return { key, value }
}

export function parseWebSearchQuery(raw: string): WebSearchQuery {
  const query: WebSearchQuery = {
    raw, text: '', sites: [], excludedSites: [], inUrl: [], excludedInUrl: [], titles: [], filetypes: [],
  }
  const words: string[] = []
  // 保留引号内的空格和字面操作符。
  const tokens = raw.match(/(?:[^\s"]|"[^"]*"?)+/gu) ?? []
  const directives = tokens.map(parseDirective)
  for (const [index, token] of tokens.entries()) {
    const directive = directives[index]
    if (!directive) {
      if (token === 'OR' && (directives[index - 1] || directives[index + 1])) {
        const left = directives[index - 1]?.key
        const right = directives[index + 1]?.key
        if (!left || left !== right || !['site', 'filetype', 'inurl', 'intitle'].includes(left)) {
          throw new WebSearchError('这组条件不支持 OR，请拆成独立查询')
        }
        continue
      }
      words.push(token)
      continue
    }
    const { key, value } = directive
    switch (key) {
      case 'site': query.sites.push(parseSite(value)); break
      case '-site': query.excludedSites.push(parseSite(value)); break
      case 'inurl':
      case 'intitle': {
        const groups = key === 'inurl' ? query.inUrl : query.titles
        if (tokens[index - 1] === 'OR') groups.at(-1)!.push(value)
        else groups.push([value])
        break
      }
      case '-inurl': query.excludedInUrl.push(value); break
      case 'filetype': query.filetypes.push(value.toLowerCase().replace(/^\./u, '')); break
      case 'after':
      case 'before':
        if (!z.iso.date().safeParse(value).success) throw new WebSearchError(`${key}: 请使用有效日期 YYYY-MM-DD`)
        if (query[key] && query[key] !== value) throw new WebSearchError(`每个查询只能指定一个 ${key}:`)
        query[key] = value
    }
  }
  if (query.after && query.before && query.after >= query.before) {
    throw new WebSearchError('after: 日期应早于 before: 日期')
  }
  // 不支持 URL、标题或文件类型语法的服务仍可用这些词查找候选网页。
  words.push(...query.inUrl.map(searchTerms), ...query.titles.map(searchTerms))
  if (query.filetypes.length === 1) words.push(query.filetypes[0]!)
  query.text = words.join(' ') || query.sites.map(site => site.host + site.path).join(' ') || query.filetypes.join(' ')
  if (!query.text) throw new WebSearchError('请提供搜索关键词')
  return query
}

export function canCombineSearchQueries(queries: readonly WebSearchQuery[]): boolean {
  return queries.length > 1 && queries.every(query =>
    !query.sites.length && !query.excludedSites.length && !query.inUrl.length && !query.excludedInUrl.length
    && !query.titles.length && !query.filetypes.length && !query.after && !query.before)
}

export function filterSearchResults(query: WebSearchQuery, candidates: WebSearchResult[]) {
  // URL.href 已将中文和空格转义，保留查询里已有的百分号编码。
  const urlFragment = (part: string) => encodeURI(part).replace(/%25([\da-f]{2})/giu, '%$1').toLowerCase()
  const included = query.inUrl.map(group => group.map(urlFragment))
  const excluded = query.excludedInUrl.map(urlFragment)
  let results = candidates.filter((item) => {
    const url = new URL(item.url)
    const href = url.href.toLowerCase()
    const host = url.hostname.replace(/\.$/u, '')
    const path = normalizePathEncoding(url.pathname)
    const matchesSite = (site: SearchSite) => (host === site.host || host.endsWith(`.${site.host}`))
      && (path === site.path || path.startsWith(`${site.path}/`))
    return (!query.sites.length || query.sites.some(matchesSite))
      && !query.excludedSites.some(matchesSite)
      && included.every(group => group.some(part => href.includes(part)))
      && !excluded.some(part => href.includes(part))
  })
  const relaxed: string[] = []
  function prefer(label: string, matches: (item: WebSearchResult) => boolean) {
    const filtered = results.filter(matches)
    if (filtered.length) results = filtered
    else if (results.length) relaxed.push(label)
  }
  if (query.titles.length) {
    prefer('intitle:', item => {
      const title = item.title.toLowerCase()
      return query.titles.every(group => group.some(term => title.includes(term.toLowerCase())))
    })
  }
  if (query.filetypes.length) {
    prefer('filetype:', item => {
      const path = new URL(item.url).pathname.toLowerCase()
      return query.filetypes.some(ext => path.endsWith(`.${ext}`))
    })
  }
  if (query.after || query.before) {
    prefer('日期', item => {
      const time = Date.parse(item.publishedDate ?? '')
      if (!Number.isFinite(time)) return true
      const day = new Date(time).toISOString().slice(0, 10)
      return (!query.after || day >= query.after) && (!query.before || day < query.before)
    })
  }
  return { results, relaxed }
}
