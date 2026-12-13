import { documentFormat } from '@whycode/core/document-formats'
import type { FileLineLocation } from './right-panel-state.ts'

export interface MarkdownFileTarget extends Partial<FileLineLocation> {
  path: string
  anchor?: string
}

export function decodeMarkdownTarget(value: string): string | null {
  try {
    return decodeURIComponent(value.replace(/%(?![\da-f]{2})/giu, '%25'))
  } catch {
    return null
  }
}

/** 先拆位置再解码，让文件名中的 %23 和 %3A 保持字面含义。 */
export function markdownFileTarget(url: string): MarkdownFileTarget | null {
  const hash = url.indexOf('#')
  const destination = hash < 0 ? url : url.slice(0, hash)
  if (!destination || destination.includes('?')) return null
  const suffix = hash < 0 && /[.\\/]/u.test(destination) ? /:(\d+)(?::\d+|-(\d+))?$/u.exec(destination) : null
  const location = hash < 0 ? suffix : /^L(\d+)(?:-L?(\d+))?$/iu.exec(url.slice(hash + 1))
  const encodedPath = suffix ? destination.slice(0, suffix.index) : destination
  const path = decodeMarkdownTarget(encodedPath)
  if (!path || /^[\\/]{2}|[\u0000-\u001f\u007f]/u.test(path)
    || /^[a-z][a-z\d+.-]*:/iu.test(path) && !/^[a-z]:[\\/]/iu.test(path)) return null
  if (!location && hash >= 0 && documentFormat(path) === 'markdown') {
    const anchor = decodeMarkdownTarget(url.slice(hash + 1))
    if (anchor) return { path, anchor }
  }
  const line = Number(location?.[1])
  if (!Number.isSafeInteger(line) || line < 1) return { path }
  const endLine = Number(location?.[2])
  return Number.isSafeInteger(endLine) && endLine > line ? { path, line, endLine } : { path, line }
}
