import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, mkdir, open, readdir, realpath } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path'
import { attachmentNameSchema } from './files.ts'

interface Entry {
  path: string
  parts: string[]
  size: number | null
  mtimeMs: number
}

/** 同一遍历顺序用于归档、校验和上传。保留空目录，不跟随链接或联接。 */
export async function* archiveEntries(path: string, parts: string[] = []): AsyncGenerator<Entry> {
  const info = await lstat(path)
  if (!info.isDirectory() && !info.isFile()) throw new Error(`附件不支持链接或特殊文件：${path}`)
  yield { path, parts, size: info.isDirectory() ? null : info.size, mtimeMs: info.mtimeMs }
  if (!info.isDirectory()) return
  for (const name of (await readdir(path)).sort()) {
    attachmentNameSchema.parse(name)
    yield* archiveEntries(join(path, name), [...parts, name])
  }
  if ((await lstat(path)).mtimeMs !== info.mtimeMs) throw new Error(`附件目录在读取期间发生变化：${path}`)
}

/** 写入和重新校验使用同一摘要。目录摘要包含相对路径、类型和长度，单文件沿用内容摘要。 */
export async function processArchive(source: string, byteLength: number | null, copy?: { path: string; signal: AbortSignal }) {
  if (copy && byteLength === null) {
    const rel = relative(await realpath(source), await realpath(dirname(copy.path)))
    if (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)) {
      throw new Error('不能发送包含当前会话存储目录的文件夹，请选择其中的文件或子目录')
    }
  }
  const hash = createHash('sha256')
  let total = 0
  for await (const entry of archiveEntries(source)) {
    copy?.signal.throwIfAborted()
    if (!entry.parts.length && entry.size !== byteLength) throw new Error(`附件原件无效：${basename(source)}`)
    if (byteLength === null) hash.update(JSON.stringify([entry.parts, entry.size]) + '\n')
    const target = copy && join(copy.path, ...entry.parts)
    if (entry.size === null) {
      if (target) await mkdir(target, { mode: 0o700 })
      continue
    }
    let length = 0
    const output = target ? await open(target, 'wx', 0o600) : undefined
    try {
      for await (const chunk of createReadStream(entry.path, { signal: copy?.signal })) {
        length += chunk.length
        if (length > entry.size) throw new Error(`附件在读取期间发生变化：${entry.path}`)
        hash.update(chunk)
        if (output) await output.writeFile(chunk)
      }
      await output?.sync()
    } finally {
      await output?.close()
    }
    if (length !== entry.size || (await lstat(entry.path)).mtimeMs !== entry.mtimeMs) {
      throw new Error(`附件在读取期间发生变化：${entry.path}`)
    }
    total += length
  }
  return { sha256: hash.digest('hex'), total }
}
