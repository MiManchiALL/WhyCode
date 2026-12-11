import type { WebSearchQuery } from '@whycode/core'

// 本地筛选值只是检索线索。带操作符的值如 -ads、site:example.com 须按字面量发送。
function searchLiteral(value: string): string {
  return /^[\p{L}\p{N}_/.@][\p{L}\p{N}_/.@-]*$/u.test(value) && value !== 'OR'
    ? value
    : `"${value.replace(/["\\]/gu, ' ')}"`
}

function alternatives(group: string[]): string {
  const terms = [...new Set(group.map(searchLiteral))]
  return terms.length === 1 ? terms[0]! : `(${terms.join(' OR ')})`
}

function readablePath(path: string): string {
  try {
    return decodeURI(path.slice(1))
  } catch {
    // 不可解码的路径仍由 Core 按 URL 匹配，无需作为额外关键词。
    return ''
  }
}

export function searchText(query: WebSearchQuery, options: { pathHint?: boolean; maxChars?: number } = {}): string {
  const fits = (text: string) => options.maxChars === undefined || Array.from(text).length <= options.maxChars
  const hints = [...query.inUrl.map(alternatives), ...query.titles.map(alternatives)]
  if (query.filetypes.length) hints.push(alternatives(query.filetypes))
  let text = query.text
  if (!text && query.sites.length) {
    // 纯站点查询用目录区分来源，超出服务预算时整组退回域名。
    const sources = query.sites.map(({ host, path }) => options.pathHint ? readablePath(path) || host : host)
    const terms = alternatives(sources)
    text = fits(terms) ? terms : alternatives(query.sites.map(site => site.host))
  } else if (options.pathHint && query.sites.length === 1 && query.sites[0]!.path) {
    const hint = readablePath(query.sites[0]!.path)
    if (hint && !text.includes(hint)) hints.push(searchLiteral(hint))
  }
  for (const hint of hints) {
    const next = text ? `${text} ${hint}` : hint
    if (!text || fits(next)) text = next
  }
  return text
}

export function domainFilters(query: WebSearchQuery) {
  const include = [...new Set(query.sites.map(site => site.host))]
  // 支持整站排除的服务不能用域名代替排除目录，否则会漏掉同站其它路径。
  const exclude = [...new Set(query.excludedSites.filter(site => !site.path).map(site => site.host))]
  return { include, exclude }
}
