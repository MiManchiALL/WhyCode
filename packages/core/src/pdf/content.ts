import { PDF_TEXT_MAX_CHARS } from './limits.ts'
import type { PdfPageReadResult } from './processor.ts'

export function formatPdfResult(result: PdfPageReadResult): string {
  const pages = result.mode === 'text' ? result.pages : result.renderedPages
  const first = pages[0]!.pageNumber
  const last = pages.at(-1)!.pageNumber
  const range = first === last ? String(first) : `${first}–${last}`
  const lines = [`第 ${range} 页，共 ${result.pageCount} 页`]

  if (result.mode === 'text') {
    let remaining = PDF_TEXT_MAX_CHARS
    for (const [index, page] of result.pages.entries()) {
      const allowance = Math.floor(remaining / (pages.length - index))
      const text = page.text.slice(0, allowance)
      remaining -= text.length
      lines.push('', `--- 第 ${page.pageNumber} 页 ---`, text || '（本页未提取到文字，可能是扫描页）')
      if (text.length < page.text.length) lines.push('[本页文字已按单次读取上限截断]')
    }
  }
  if (last < result.pageCount) lines.push(`[下一页 ${last + 1}]`)
  return lines.join('\n')
}
