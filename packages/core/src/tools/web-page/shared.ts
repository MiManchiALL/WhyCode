export const WEB_PAGE_MAX_URL_CHARS = 2_048
export const WEB_PAGE_MAX_LINE_CHARS = 4_096
export const WEB_FETCH_MAX_LINES = 300
export const WEB_FETCH_MAX_OUTPUT_BYTES = 50 * 1024
export const WEB_FETCH_DEFAULT_RESULTS = 20

export const WEB_ARTIFACT_PREFIX = 'webfetch://'

/** 只计正文。接纳一行后，为可能的下一行预扣一个 LF，末行无须预留。 */
export function createWebFetchByteBudget() {
  let remaining = WEB_FETCH_MAX_OUTPUT_BYTES
  return (line: string) => {
    const bytes = Buffer.byteLength(line)
    if (bytes > remaining) return false
    remaining -= bytes + 1
    return true
  }
}

export function isWebArtifactId(id: string): boolean {
  return /^[1-9]\d*$/u.test(id) && Number.isSafeInteger(Number(id))
}

export function webArtifactId(url: unknown): string | undefined {
  if (typeof url !== 'string' || !url.startsWith(WEB_ARTIFACT_PREFIX)) return
  const id = url.slice(WEB_ARTIFACT_PREFIX.length)
  if (isWebArtifactId(id)) return id
}

export function normalizeWebFindText(value: string): string {
  return value.toLowerCase().replace(/\s+/gu, ' ')
}

/** 宿主只用此错误传递已脱敏、可直接展示的网页读取故障。 */
export class WebPageError extends Error {
  override readonly name = 'WebPageError'
}

export function normalizeWebPageUrl(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > WEB_PAGE_MAX_URL_CHARS) return null
  try {
    const url = new URL(value)
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null
    url.hash = ''
    return url.href.length <= WEB_PAGE_MAX_URL_CHARS ? url.href : null
  } catch {
    return null
  }
}
