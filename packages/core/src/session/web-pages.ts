import { readdir, rename } from 'node:fs/promises'
import { join } from 'node:path'
import { isWebArtifactId } from '../tools/web-page/shared.ts'
import { withSessionPathAccess } from './metadata.ts'

/** 文件名同时保存会话编号和内容摘要。重开、Fork 后都能从目录恢复，无需额外索引。 */
export async function webPageFiles(directory: string): Promise<Map<string, string>> {
  const files = new Map<string, string>()
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (!entry.isFile()) continue
    const id = /^([^-]+)-[a-f0-9]{64}$/u.exec(entry.name)?.[1]
    if (!id || !isWebArtifactId(id)) continue
    if (files.has(id)) throw new Error('网页副本编号冲突')
    files.set(id, entry.name)
  }
  return files
}

/** 只串行化编号分配和发布。下载、提取和写临时文件仍可并行。 */
export function publishWebPage(directory: string, pending: string, digest: string, signal: AbortSignal) {
  return withSessionPathAccess(directory, async () => {
    const files = await webPageFiles(directory)
    signal.throwIfAborted()
    let next = 1
    for (const [id, name] of files) {
      if (name.endsWith(digest)) {
        await rename(pending, join(directory, name))
        return { id }
      }
      next = Math.max(next, Number(id) + 1)
    }
    if (!Number.isSafeInteger(next)) throw new Error('网页副本编号超出范围')
    const id = String(next)
    const createdPath = join(directory, `${id}-${digest}`)
    await rename(pending, createdPath)
    return { id, createdPath }
  })
}
