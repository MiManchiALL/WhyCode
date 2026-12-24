import ipaddr from 'ipaddr.js'
import { WEB_PAGE_MAX_URL_CHARS, WebPageError } from '@whycode/core/web-page'

export interface ResolvedWebHost {
  endpoints: readonly { address: string }[]
}

export type WebHostResolver = (hostname: string) => Promise<ResolvedWebHost>

const NON_PUBLIC_HOST_SUFFIXES = [
  '.internal',
  '.home.arpa',
  '.invalid',
  '.lan',
  '.local',
  '.localhost',
  '.onion',
  '.test',
]
const PLATFORM_SERVICE_ADDRESSES = new Set(['168.63.129.16'])

export function parseWebPageUrl(value: string): URL {
  if (value.length > WEB_PAGE_MAX_URL_CHARS) throw new WebPageError('网页地址无效')
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new WebPageError('网页地址无效')
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new WebPageError('网页读取只支持不含账号密码的 HTTP/HTTPS 地址')
  }
  url.hash = ''
  if (url.toString().length > WEB_PAGE_MAX_URL_CHARS) throw new WebPageError('网页地址无效')
  return url
}

/** 只接受页面自身的 Markdown 表示，排除整站索引及指向另一条记录的查询。 */
export function pageMarkdownUrl(href: unknown, pageUrl: string, baseUrl = pageUrl): string | undefined {
  if (typeof href !== 'string' || !href.trim() || href.length > WEB_PAGE_MAX_URL_CHARS) return
  const page = new URL(pageUrl)
  const url = URL.parse(href, baseUrl)
  if (!url || url.origin !== page.origin || url.username || url.password) return
  url.hash = ''
  if (url.href === page.href || url.href.length > WEB_PAGE_MAX_URL_CHARS) return
  if (pageQuery(url) !== pageQuery(page)) return
  const pagePath = (pathname: string) => pathname.replace(/(?:\/index)?\.(?:html?|md|markdown)$|\/$/iu, '')
  if (pagePath(url.pathname) === pagePath(page.pathname)) return url.href
}

function pageQuery(url: URL): string {
  const params = new URLSearchParams(url.search)
  const formats = params.getAll('format')
  if (formats.length === 1 && /^(?:html?|md|markdown)$/iu.test(formats[0]!)) params.delete('format')
  // sort 按键稳定排序，同名参数的数量和值顺序仍参与页面身份判断。
  params.sort()
  return params.toString()
}

export async function assertPublicWebTarget(
  url: URL,
  resolveHost: WebHostResolver,
  abortSignal?: AbortSignal,
): Promise<void> {
  const hostname = unbracketedHostname(url.hostname).toLowerCase().replace(/\.$/u, '')
  if (!hostname || hostname === 'localhost' || NON_PUBLIC_HOST_SUFFIXES.some((suffix) =>
    hostname.endsWith(suffix))) {
    throw blockedTargetError()
  }

  if (ipaddr.isValid(hostname)) {
    if (!isPublicAddress(hostname)) throw blockedTargetError()
    return
  }
  // 单标签主机名只在本机或内网 DNS 中有意义；网页读取不应探测它们。
  if (!hostname.includes('.')) throw blockedTargetError()

  let resolved: ResolvedWebHost
  try {
    resolved = await waitForResolution(resolveHost(hostname), abortSignal)
  } catch {
    if (abortSignal?.aborted) throw abortSignal.reason
    throw new WebPageError('无法解析目标网站地址')
  }
  if (
    !Array.isArray(resolved.endpoints)
    || resolved.endpoints.length === 0
    || resolved.endpoints.some((endpoint) => !isPublicAddress(endpoint.address))
  ) throw blockedTargetError()
}

function waitForResolution<T>(promise: Promise<T>, abortSignal?: AbortSignal): Promise<T> {
  if (!abortSignal) return promise
  if (abortSignal.aborted) return Promise.reject(abortSignal.reason)
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      cleanup()
      reject(abortSignal.reason)
    }
    const cleanup = () => abortSignal.removeEventListener('abort', onAbort)
    abortSignal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        cleanup()
        resolve(value)
      },
      (error: unknown) => {
        cleanup()
        reject(error)
      },
    )
  })
}

function isPublicAddress(value: string): boolean {
  try {
    const address = ipaddr.parse(unbracketedHostname(value))
    return address.range() === 'unicast' && !PLATFORM_SERVICE_ADDRESSES.has(address.toString())
  } catch {
    return false
  }
}

function unbracketedHostname(value: string): string {
  return value.startsWith('[') && value.endsWith(']') ? value.slice(1, -1) : value
}

function blockedTargetError(): WebPageError {
  return new WebPageError('此请求不能访问本机、内网或保留地址')
}
