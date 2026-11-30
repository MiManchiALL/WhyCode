import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, mkdir, open, rm } from 'node:fs/promises'
import { basename, isAbsolute, join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { fileReadKind } from '../file-read.ts'
import type { WorkspaceIO } from '../workspace/io.ts'
import { FILE_ATTACHMENT_DIRECTORY, fileAttachmentSchema, fileCopyPath, fileStorageName, type FileAttachment } from './files.ts'

export interface FileAttachmentTarget {
  directory: string
  scratch: string
  io: WorkspaceIO
}

export type FileTransferProgress = (sourcePath: string, percent: number) => void

async function copiesDirectory({ scratch, io }: FileAttachmentTarget): Promise<string> {
  const path = io.path.join(scratch, FILE_ATTACHMENT_DIRECTORY)
  await io.fs.mkdir(path, { recursive: true, mode: 0o700 })
  if (!(await io.fs.lstat(path)).isDirectory()) throw new Error('附件副本目录必须是普通目录')
  return path
}

async function writeCopy(
  target: FileAttachmentTarget, file: FileAttachment, signal: AbortSignal, progress?: (percent: number) => void,
  existingDirectory = false,
): Promise<void> {
  const { io } = target
  const path = fileCopyPath(io.path.join, target.scratch, file)
  const parent = io.path.dirname(path)
  if (!existingDirectory) await io.fs.mkdir(parent, { mode: 0o700 })
  try {
    const source = createReadStream(join(target.directory, fileStorageName(file)))
    let bytes = 0
    let percent = 0
    progress?.(0)
    if (progress) source.on('data', chunk => {
      bytes += chunk.length
      const next = Math.min(99, Math.floor(100 * bytes / file.byteLength))
      if (next >= percent + 5) {
        percent = next
        progress(next)
      }
    })
    await pipeline(source, io.fs.createWriteStream(path, { flags: 'wx', mode: 0o400 }), { signal })
    progress?.(100)
  } catch (error) {
    await removeCopy(target, file, !existingDirectory).catch(cleanup => {
      throw new AggregateError([error, cleanup], '写入附件副本失败且未完全清理', { cause: error })
    })
    throw error
  }
}

async function removeCopy(target: FileAttachmentTarget, file: FileAttachment, removeDirectory: boolean): Promise<void> {
  const { io } = target
  const path = fileCopyPath(io.path.join, target.scratch, file)
  await io.fs.rm(path, { force: true })
  if (removeDirectory) await io.fs.rmdir(io.path.dirname(path))
}

/** 先流式冻结发送时的字节，再将同一份内容写到工具所在设备。回滚只清理本次新建的资源。 */
export async function importFileAttachments(
  paths: readonly string[], target: FileAttachmentTarget, signal: AbortSignal, onProgress?: FileTransferProgress,
) {
  const files: FileAttachment[] = []
  const archives = new Map<string, string>()
  const rollback = async (retained: readonly FileAttachment[] = []) => {
    const keep = new Set(retained.map(file => file.id))
    const results = await Promise.allSettled([
      ...files.filter(file => !keep.has(file.id)).map(file => removeCopy(target, file, true)),
      ...[...archives].filter(([id]) => !keep.has(id)).map(([, path]) => rm(path, { force: true })),
    ])
    const errors = results.flatMap(result => result.status === 'rejected' ? [result.reason] : [])
    if (errors.length) throw new AggregateError(errors, '清理附件副本失败')
  }
  if (paths.length) {
    await mkdir(target.directory, { recursive: true, mode: 0o700 })
    await copiesDirectory(target)
  }
  try {
    for (const path of paths) {
      signal.throwIfAborted()
      const name = basename(path)
      if (!isAbsolute(path) || fileReadKind(path) !== 'text') throw new Error(`请选择普通文件：${name}`)
      const info = await lstat(path)
      if (!info.isFile()) throw new Error(`附件不是普通文件：${name}`)
      const id = randomUUID()
      const hash = createHash('sha256')
      const archive = join(target.directory, fileStorageName({ id }))
      const destination = await open(archive, 'wx', 0o600)
      archives.set(id, archive)
      let length = 0
      try {
        await pipeline(createReadStream(path), async function* (chunks) {
          for await (const chunk of chunks) {
            length += chunk.length
            if (length > info.size) throw new Error(`附件在读取期间发生变化：${name}`)
            hash.update(chunk)
            yield chunk
          }
        }, destination.createWriteStream({ flush: true }), { signal })
      } finally {
        await destination.close()
      }
      if (length !== info.size || (await lstat(path)).mtimeMs !== info.mtimeMs) {
        throw new Error(`附件在读取期间发生变化：${name}`)
      }
      const file = fileAttachmentSchema.parse({ id, name, sha256: hash.digest('hex'), byteLength: length })
      await writeCopy(target, file, signal, onProgress && (percent => onProgress(path, percent)))
      files.push(file)
    }
    return { files, rollback }
  } catch (error) {
    await rollback().catch(cleanup => { throw new AggregateError([error, cleanup], '附件导入失败且未完全清理', { cause: error }) })
    throw error
  }
}

export async function validateStoredFiles(directory: string, files: readonly FileAttachment[]): Promise<void> {
  for (const file of files) {
    const path = join(directory, fileStorageName(file))
    const info = await lstat(path)
    const hash = createHash('sha256')
    if (!info.isFile() || info.size !== file.byteLength) throw new Error(`附件原件无效：${file.name}`)
    for await (const chunk of createReadStream(path)) hash.update(chunk)
    if (hash.digest('hex') !== file.sha256) throw new Error(`附件原件内容不匹配：${file.name}`)
  }
}

/** 从已校验的本机原件恢复丢失的执行副本，包括独立的 Fork 会话。 */
export async function restoreFileCopies(target: FileAttachmentTarget, files: readonly FileAttachment[], signal: AbortSignal): Promise<void> {
  if (!files.length) return
  const directory = await copiesDirectory(target)
  const present = new Map((await target.io.fs.readdir(directory, { withFileTypes: true })).map(entry => [entry.name, entry]))
  for (const file of files) {
    signal.throwIfAborted()
    const entry = present.get(file.id)
    if (!entry) {
      await writeCopy(target, file, signal)
      continue
    }
    if (!entry.isDirectory() || entry.isSymbolicLink()) throw new Error(`附件副本目录无效：${file.name}`)
    const path = fileCopyPath(target.io.path.join, target.scratch, file)
    const info = await target.io.fs.lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null
      throw error
    })
    if (info && !info.isFile()) throw new Error(`附件只读副本无效：${file.name}`)
    if (info && info.size === file.byteLength && !(info.mode & 0o222)) continue
    if (info) await target.io.fs.rm(path, { force: true })
    await writeCopy(target, file, signal, undefined, true)
  }
}
