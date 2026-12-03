export const WEB_SOURCE_CITATION_MARKER = 'whycode:source'

export interface WebSource {
  title: string
  url: string
}

export function normalizeSourceUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null
  try {
    const url = new URL(value)
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null
    return url.toString()
  } catch {
    return null
  }
}

export function formatWebSource(url: string, title?: string | null): string {
  return title ? `[${title}] ${url}` : url
}
