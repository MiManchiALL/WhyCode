import { createHash, randomUUID, type Hash } from 'node:crypto'
import { mkdir, open, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  WEB_ARTIFACT_PREFIX, WEB_FETCH_DEFAULT_LINES, WEB_FETCH_MAX_OUTPUT_CHARS,
  WEB_PAGE_MAX_LINE_CHARS, WEB_PAGE_MAX_URL_CHARS, WebPageError, publishWebPage, webPageFiles, type ToolContext,
} from '@whycode/core'
import { z } from 'zod'
import { WEB_PAGE_MAX_CONTENT_BYTES, WEB_PAGE_MAX_CONTENT_LINES, type ExtractedWebPage } from './content.ts'
import { parseWebPageUrl } from './url-safety.ts'

const address = z.string().max(WEB_PAGE_MAX_URL_CHARS).transform(value => parseWebPageUrl(value).href)
const header = z.strictObject({
  requestedUrl: address,
  finalUrl: address,
  title: z.string().max(500).optional(),
  contentType: z.string().min(1).max(200),
  totalLines: z.number().int().min(0).max(WEB_PAGE_MAX_CONTENT_LINES),
  bodyBytes: z.number().int().min(0).max(WEB_PAGE_MAX_CONTENT_BYTES + 1),
  sourceTruncated: z.boolean(),
})
export type PageHeader = Omit<z.infer<typeof header>, 'bodyBytes'>
export type VisitLine = (text: string, lineNumber: number) => boolean

export function needsArtifact(page: ExtractedWebPage): boolean {
  return page.sourceTruncated || page.lines.length > WEB_FETCH_DEFAULT_LINES
    || page.lines.reduce((sum, line) => sum + line.length, 0) > WEB_FETCH_MAX_OUTPUT_CHARS
}

// 第一行只保存来源和页长，后续每行与工具行号一一对应，续读时无需反序列化整页。
function* contents(metadata: z.infer<typeof header>, lines: readonly string[], hash: Hash) {
  let block = JSON.stringify(metadata) + '\n'
  for (const line of lines) {
    block += line + '\n'
    if (block.length >= 64 * 1024) {
      hash.update(block)
      yield block
      block = ''
    }
  }
  if (block) {
    hash.update(block)
    yield block
  }
}

export async function saveWebArtifact(
  directory: string, metadata: PageHeader, lines: readonly string[], signal: AbortSignal,
  onStepDiscard?: ToolContext['onStepDiscard'],
): Promise<string | null> {
  const hash = createHash('sha256')
  let pending: string | undefined
  try {
    signal.throwIfAborted()
    // 每行落盘时都带一个 LF，包括最后一行。
    const bodyBytes = lines.reduce((total, line) => total + Buffer.byteLength(line) + 1, 0)
    const parsed = header.parse({ ...metadata, bodyBytes })
    await mkdir(directory, { recursive: true, mode: 0o700 })
    const path = join(directory, randomUUID() + '.tmp')
    const file = await open(path, 'wx', 0o600)
    pending = path
    try {
      await writeFile(file, contents(parsed, lines, hash), { signal })
    } finally {
      await file.close()
    }
    signal.throwIfAborted()
    const { id, createdPath } = await publishWebPage(directory, pending, hash.digest('hex'), signal)
    if (createdPath) onStepDiscard?.(() => rm(createdPath, { force: true }))
    return WEB_ARTIFACT_PREFIX + id
  } catch (error) {
    if (pending) await rm(pending, { force: true })
    signal.throwIfAborted()
    console.warn('网页副本保存失败', error)
    return null
  }
}

export async function visitWebArtifact(
  directory: string, id: string, signal: AbortSignal, visit: VisitLine,
): Promise<PageHeader> {
  signal.throwIfAborted()
  try {
    const name = (await webPageFiles(directory)).get(id)
    if (!name) throw new Error('找不到网页副本')
    const file = await open(join(directory, name), 'r')
    try {
      const stat = await file.stat()
      if (!stat.isFile() || stat.size > WEB_PAGE_MAX_CONTENT_BYTES + 16_384) throw new Error('正文大小无效')
      let metadata: PageHeader | undefined
      let lineNumber = 0
      // readLines 会预读多行。在消费端取消，避免迭代结束后底层流再发出 AbortError。
      for await (const line of file.readLines()) {
        signal.throwIfAborted()
        if (!metadata) {
          const { bodyBytes, ...fields } = header.parse(JSON.parse(line))
          if (stat.size !== Buffer.byteLength(line) + 1 + bodyBytes) throw new Error('正文不完整')
          metadata = fields
          continue
        }
        lineNumber++
        if (line.length > WEB_PAGE_MAX_LINE_CHARS || lineNumber > metadata.totalLines) throw new Error('正文行无效')
        if (!visit(line, lineNumber)) return metadata
      }
      if (!metadata || lineNumber !== metadata.totalLines) throw new Error('正文不完整')
      return metadata
    } finally {
      await file.close()
    }
  } catch (error) {
    signal.throwIfAborted()
    throw new WebPageError('本会话的网页副本不可用，可用原网址重新抓取', { cause: error })
  }
}
