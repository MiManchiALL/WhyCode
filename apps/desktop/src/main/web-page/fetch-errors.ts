import { STATUS_CODES } from 'node:http'

type FetchSource = 'website' | 'deepseek'

export function webFetchHttpMessage(status: number, headers: Headers, source: FetchSource): string {
  const http = `${source === 'deepseek' ? 'DeepSeek 抓取服务返回 ' : ''}HTTP ${status}`
  if (source === 'deepseek') {
    if (status === 401) return `${http}，API Key 认证失败。`
    if (status === 402) return `${http}，账户余额不足。`
    if (status === 404) return `${http}，未取得目标网页正文。`
  }
  const reason = STATUS_CODES[status]
  const label = reason ? `${http} ${reason}` : http
  if (source === 'website' && [301, 302, 303, 307, 308].includes(status)) return `${label}，重定向响应缺少 Location。`
  if (status === 429 || status === 503) {
    const seconds = retryAfterSeconds(headers.get('retry-after'))
    if (seconds !== undefined) return `${label}，服务器要求 ${seconds} 秒后再试。`
  }
  return `${label}，${source === 'deepseek' ? '未取得目标网页正文' : '未读取到正文'}。`
}

function retryAfterSeconds(value: string | null): number | undefined {
  if (!value) return
  if (/^\d+$/u.test(value)) {
    const seconds = Number(value)
    return Number.isSafeInteger(seconds) ? seconds : undefined
  }
  const utc = normalizeHttpDate(value)
  const date = new Date(utc)
  // Date.parse 也接受负数和无效日期，回验格式及日历值后才向模型报告。
  if (Number.isFinite(date.getTime()) && date.toUTCString() === utc) {
    return Math.max(0, Math.ceil((date.getTime() - Date.now()) / 1000))
  }
}

/** 将 HTTP 接收端支持的 RFC 850 和 asctime 旧日期转换为标准 GMT 写法。 */
function normalizeHttpDate(value: string): string {
  const legacy = /^(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), (\d{2})-([A-Z][a-z]{2})-(\d{2}) ([\d:]{8} GMT)$/u.exec(value)
  if (legacy) {
    const [, weekday, day, month, shortYear, time] = legacy
    const latest = new Date()
    latest.setUTCFullYear(latest.getUTCFullYear() + 50)
    let year = Math.floor(latest.getUTCFullYear() / 100) * 100 + Number(shortYear)
    if (Date.parse(`${day} ${month} ${year} ${time}`) > latest.getTime()) year -= 100
    return `${weekday!.slice(0, 3)}, ${day} ${month} ${year} ${time}`
  }
  return value.replace(/^([A-Z][a-z]{2}) ([A-Z][a-z]{2}) ([ \d]\d) ([\d:]{8}) (\d{4})$/u,
    (_, weekday: string, month: string, day: string, time: string, year: string) =>
      `${weekday}, ${day.trim().padStart(2, '0')} ${month} ${year} ${time} GMT`)
}

const transportFailures: ReadonlyArray<[reason: string, codes: readonly string[]]> = [
  ['无法连接代理', ['ERR_PROXY_CONNECTION_FAILED', 'ERR_SOCKS_CONNECTION_FAILED']],
  ['代理隧道建立失败', ['ERR_TUNNEL_CONNECTION_FAILED']],
  ['域名解析失败', ['ERR_NAME_NOT_RESOLVED', 'ERR_NAME_RESOLUTION_FAILED', 'ENOTFOUND', 'EAI_AGAIN']],
  ['连接被拒绝', ['ERR_CONNECTION_REFUSED', 'ECONNREFUSED']],
  ['连接被重置', ['ERR_CONNECTION_RESET', 'ECONNRESET']],
  ['连接中断', ['ERR_CONNECTION_CLOSED', 'ERR_CONNECTION_ABORTED', 'ECONNABORTED', 'EPIPE', 'UND_ERR_SOCKET']],
  ['网络不可达', ['ERR_ADDRESS_UNREACHABLE', 'ERR_INTERNET_DISCONNECTED', 'ENETUNREACH', 'EHOSTUNREACH']],
  ['请求超时', ['ERR_TIMED_OUT', 'ERR_CONNECTION_TIMED_OUT', 'ETIMEDOUT',
    'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT']],
  ['证书验证失败', ['ERR_CERT_AUTHORITY_INVALID', 'ERR_CERT_COMMON_NAME_INVALID', 'ERR_CERT_DATE_INVALID',
    'ERR_CERT_INVALID', 'ERR_CERT_REVOKED', 'ERR_PROXY_CERTIFICATE_INVALID', 'ERR_TLS_CERT_ALTNAME_INVALID',
    'CERT_HAS_EXPIRED', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
    'UNABLE_TO_GET_ISSUER_CERT_LOCALLY']],
  ['响应内容不完整', ['ERR_CONTENT_LENGTH_MISMATCH', 'ERR_INCOMPLETE_CHUNKED_ENCODING', 'UND_ERR_RES_CONTENT_LENGTH_MISMATCH']],
]

export function webFetchTransportMessage(cause: unknown, source: FetchSource, bodyStatus?: number): string {
  const failure = knownTransportFailure(cause)
  if (bodyStatus !== undefined) {
    const response = source === 'deepseek' ? 'DeepSeek 抓取服务已返回' : '已收到'
    if (cause instanceof DOMException && cause.name === 'TimeoutError') return `${response} HTTP ${bodyStatus}，读取正文超时。`
    const detail = failure ? `读取正文时${failure.reason}` : '正文读取中断'
    return `${response} HTTP ${bodyStatus}，${detail}。`
  }
  const prefix = source === 'deepseek' ? '请求 DeepSeek 抓取服务时' : ''
  return failure
    ? `${prefix}${failure.reason}（${failure.code}）。`
    : `${prefix}网络请求失败，未取得 HTTP 状态码。`
}

function knownTransportFailure(cause: unknown): { code: string; reason: string } | undefined {
  // Electron 提供 net::ERR_* 消息，标准 fetch 通常把系统错误放在 cause 中。
  const seen = new Set<object>()
  while (cause !== null && typeof cause === 'object' && !seen.has(cause)) {
    const code = 'code' in cause && typeof cause.code === 'string' ? cause.code
      : cause instanceof Error ? /^net::(ERR_[A-Z0-9_]+)(?:\s|$)/u.exec(cause.message)?.[1] : undefined
    if (code) {
      const match = transportFailures.find(([, codes]) => codes.includes(code))
      if (match) return { code, reason: match[0] }
    }
    seen.add(cause)
    cause = 'cause' in cause ? cause.cause : undefined
  }
}
