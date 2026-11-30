export function isHtmlContentType(type: string): boolean {
  return type === 'text/html' || type === 'application/xhtml+xml'
}

export function isMarkdownContentType(type: string | null): boolean {
  return type === 'text/markdown' || type === 'text/x-markdown'
}

export function isJsonContentType(type: string): boolean {
  return type === 'application/json' || type === 'text/json' || type.endsWith('+json')
}

export function isXmlContentType(type: string): boolean {
  return type === 'application/xml' || type === 'text/xml' || type.endsWith('+xml')
}

const textApplicationTypes = new Set([
  'application/javascript', 'application/x-javascript',
  'application/yaml', 'application/x-yaml', 'application/toml',
  'application/ndjson', 'application/x-ndjson', 'application/jsonl',
])

export function isSupportedTextContentType(type: string): boolean {
  if (type.startsWith('text/')) return type !== 'text/event-stream'
  return isJsonContentType(type) || isXmlContentType(type) || type.endsWith('+yaml') || textApplicationTypes.has(type)
}
