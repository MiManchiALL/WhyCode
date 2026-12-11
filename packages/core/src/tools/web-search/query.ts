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
  if (!url || !url.hostname.includes('.') || /^[^/]*@|[?#\\]/u.test(address) || url.port || address.startsWith('/')) {
    throw new WebSearchError('site: 请填写域名或域名下的路径，如 github.com/openai/codex')
  }
  const host = url.hostname.replace(/\.$/u, '')
  if (host.length > 253) throw new WebSearchError('site: 域名最多 253 个字符')
  return { host, path: normalizePathEncoding(url.pathname.replace(/\/+$/u, '')) }
}

type QueryPart =
  | { kind: 'word'; text: string }
  | { kind: 'filter'; key: string; value: string }
  | { kind: 'group'; parts: QueryPart[] }

function queryPart(token: string): QueryPart {
  const match = /^(-?site|-?inurl|intitle|filetype|after|before):(.*)$/iu.exec(token)
  if (!match) return { kind: 'word', text: token }
  const key = match[1]!.toLowerCase()
  const value = match[2]!.replace(/^"(.*)"$/u, '$1')
  if (!value.trim()) throw new WebSearchError(`请在 ${key}: 后填写筛选条件`)
  return { kind: 'filter', key, value }
}

function isFilterOrChain(parts: QueryPart[]): boolean {
  return parts.length % 2 === 1 && parts.every((part, index) =>
    index % 2 === 0 ? part.kind === 'filter' : part.kind === 'word' && part.text === 'OR')
}

function tokenizeQuery(raw: string): QueryPart[] {
  let pos = 0
  function readGroup(grouped: boolean): QueryPart[] {
    const parts: QueryPart[] = []
    while (pos < raw.length) {
      const start = pos
      const ch = raw[pos]!
      if (/\s/u.test(ch)) { pos++; continue }
      if (ch === ')' && grouped) { pos++; return parts }
      if (ch === '(') {
        pos++
        const children = readGroup(true)
        if (children.every(part => part.kind === 'word')) {
          parts.push({ kind: 'word', text: raw.slice(start, pos) })
        } else if (isFilterOrChain(children)) {
          parts.push(...children)
        } else {
          parts.push({ kind: 'group', parts: children })
        }
        continue
      }
      // 引号和词内成对的括号属于该值，如 wiki/Function_(mathematics)。
      let quoted = false
      let parens = 0
      while (pos < raw.length) {
        const next = raw[pos]!
        if (!quoted) {
          if (/\s/u.test(next) || (grouped && next === ')' && parens === 0)) break
          if (next === '(') parens++
          if (next === ')' && parens > 0) parens--
        }
        if (next === '"') quoted = !quoted
        pos++
      }
      parts.push(queryPart(raw.slice(start, pos)))
    }
    if (grouped && parts.some(part => part.kind !== 'word')) throw new WebSearchError('搜索筛选分组缺少右括号')
    return parts
  }
  return readGroup(false)
}

function collectQueryParts(parts: QueryPart[], query: WebSearchQuery, words: string[]): void {
  for (const [index, part] of parts.entries()) {
    if (part.kind === 'group') {
      collectQueryParts(part.parts, query, words)
      continue
    }
    const left = parts[index - 1]
    if (part.kind === 'word') {
      const right = parts[index + 1]
      if (part.text === 'OR' && ((left && left.kind !== 'word') || (right && right.kind !== 'word'))) {
        if (left?.kind !== 'filter' || right?.kind !== 'filter' || left.key !== right.key
          || !['site', 'filetype', 'inurl', 'intitle'].includes(left.key)) {
          throw new WebSearchError('这组条件不支持 OR，请拆成独立查询')
        }
        continue
      }
      words.push(part.text)
      continue
    }
    const { key, value } = part
    switch (key) {
      case 'site': query.sites.push(parseSite(value)); break
      case '-site': query.excludedSites.push(parseSite(value)); break
      case 'inurl':
      case 'intitle': {
        const groups = key === 'inurl' ? query.inUrl : query.titles
        if (left?.kind === 'word' && left.text === 'OR') groups.at(-1)!.push(value)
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
}

export function parseWebSearchQuery(raw: string): WebSearchQuery {
  const query: WebSearchQuery = {
    raw, text: '', sites: [], excludedSites: [], inUrl: [], excludedInUrl: [], titles: [], filetypes: [],
  }
  const words: string[] = []
  collectQueryParts(tokenizeQuery(raw), query, words)
  if (query.after && query.before && query.after >= query.before) {
    throw new WebSearchError('after: 日期应早于 before: 日期')
  }
  query.text = words.join(' ')
  if (!query.text && !query.sites.length && !query.inUrl.length && !query.titles.length && !query.filetypes.length) {
    throw new WebSearchError('请提供搜索关键词')
  }
  return query
}

export function canCombineSearchQueries(queries: readonly WebSearchQuery[]): boolean {
  return queries.length > 1 && queries.every(query =>
    !query.sites.length && !query.excludedSites.length && !query.inUrl.length && !query.excludedInUrl.length
    && !query.titles.length && !query.filetypes.length && !query.after && !query.before)
}

export function filterSearchResults(query: WebSearchQuery, candidates: WebSearchResult[]) {
  // URL.href 会转义中文、保留方括号。两侧使用相同编码，并保留已有的转义字节。
  const urlFragment = (part: string) => encodeURI(part).replace(/%25([\da-f]{2})/giu, '%$1').toLowerCase()
  const included = query.inUrl.map(group => group.map(urlFragment))
  const excluded = query.excludedInUrl.map(urlFragment)
  let results = candidates.filter((item) => {
    const url = new URL(item.url)
    const href = urlFragment(url.href)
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
