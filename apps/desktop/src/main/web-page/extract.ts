import { createRequire } from 'node:module'
import { unicodeSafePrefix } from '@whycode/core/text'
import { WEB_PAGE_MAX_URL_CHARS } from '@whycode/core/web-page'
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

const load = createRequire(import.meta.url)
interface Renderer {
  render(html: string, pageUrl: string, maxUrlChars: number): RenderedHtml
}

export function extractWebPage(source: WebTextDocument): WebPageExtraction {
  if (!isHtmlContentType(source.contentType)) {
    return createExtractedWebPage(source, source.text, cleanTitle(source.title))
  }
  const renderer: Renderer = load('#web-renderer')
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
