import { createRequire } from 'node:module'
import { unicodeSafePrefix, WEB_PAGE_MAX_URL_CHARS } from '@whycode/core'
import { createExtractedWebPage, type WebPageExtraction } from './content.ts'
import { isHtmlContentType } from './media-type.ts'
import type { WebTextDocument } from './network.ts'
import { pageMarkdownUrl } from './url-safety.ts'

interface RenderedHtml {
  text: string
  title?: string
  base?: string
  alternates: string[]
}

const renderer: {
  render(html: string, pageUrl: string, maxUrlChars: number): RenderedHtml
} = createRequire(import.meta.url)('#web-renderer')

export function extractWebPage(source: WebTextDocument): WebPageExtraction {
  if (!isHtmlContentType(source.contentType)) {
    return createExtractedWebPage(source, source.text, cleanTitle(source.title))
  }
  const page = renderer.render(source.text, source.finalUrl, WEB_PAGE_MAX_URL_CHARS)
  const result = createExtractedWebPage(source, page.text, cleanTitle(page.title))
  const baseUrl = page.base ? URL.parse(page.base, source.finalUrl)?.href ?? source.finalUrl : source.finalUrl
  for (const href of page.alternates) {
    const markdownUrl = pageMarkdownUrl(href, source.finalUrl, baseUrl)
    if (markdownUrl) return { ...result, markdownUrl }
  }
  return result
}

function cleanTitle(value?: string): string | undefined {
  return value && unicodeSafePrefix(value.replace(/\s+/gu, ' ').trim(), 500)
}
