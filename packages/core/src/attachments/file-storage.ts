import { randomUUID } from 'node:crypto'
import { lstat, mkdir, open, rm } from 'node:fs/promises'
import { basename, isAbsolute, join } from 'node:path'
import { fileReadKind } from '../file-read.ts'
import type { WorkspaceDirent, WorkspaceIO, WorkspaceWriter } from '../workspace/io.ts'
import { archiveEntries, processArchive } from './file-archive.ts'
import { FILE_ATTACHMENT_DIRECTORY, localFileSchema, uploadedFilePath, fileStorageName, type FileAttachment, type FileMessageAttachmentInput, type UploadedFile } from './files.ts'

export interface FileUploadTarget {
  directory: string
  scratch: string
  serverKey?: string
  io: WorkspaceIO
}

export type FileTransferProgress = (sourcePath: string, percent: number) => void

async function copiesDirectory({ scratch, io }: FileUploadTarget): Promise<string> {
  const path = io.path.join(scratch, FILE_ATTACHMENT_DIRECTORY)
  await io.fs.mkdir(path, { recursive: true, mode: 0o700 })
  if (!(await io.fs.lstat(path)).isDirectory()) throw new Error('附件副本目录必须是普通目录')
  return path
}

async function transferArchive(
  archive: string, byteLength: number, destination: WorkspaceWriter,
  signal: AbortSignal, onBytes?: (bytes: number) => void,
): Promise<void> {
  const source = await open(archive, 'r')
  // ssh2 对普通 SFTP 服务的单次写入上限为 31,952 字节。32 KiB 会被拆成两次串行往返。
  const block = 30 * 1024
  let stopped = false
  let next = 0
  // 每个写入确认后再领取下一块。四个按偏移写入的请求可以重叠网络往返，且只保留四块数据。
  const send = async () => {
    const buffer = Buffer.allocUnsafe(Math.min(block, byteLength))
    while (!stopped && next < byteLength) {
      signal.throwIfAborted()
      const position = next
      const length = Math.min(block, byteLength - position)
      next += length
      const { bytesRead } = await source.read(buffer, 0, length, position)
      if (stopped) return
      if (bytesRead !== length) throw new Error('附件原件读取不完整')
      signal.throwIfAborted()
      const { bytesWritten } = await destination.write(buffer, 0, length, position)
      if (stopped) return
      if (bytesWritten !== length) throw new Error('附件副本写入不完整')
      signal.throwIfAborted()
      onBytes?.(length)
    }
  }
  const writes = Array.from({ length: Math.min(4, Math.ceil(byteLength / block)) }, send)
  try {
    await Promise.all(writes)
  } catch (error) {
    stopped = true
    await Promise.allSettled(writes)
    throw error
  } finally {
    await source.close()
  }
}

type PathInput = Extract<FileMessageAttachmentInput, { kind: 'path' }>

async function inspectLocalFile({ path, directory }: PathInput) {
  const name = basename(path)
  if (!isAbsolute(path)) throw new Error(`附件需要绝对路径：${name}`)
  const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') throw new Error(`找不到附件“${name}”，请检查路径或重新添加`, { cause: error })
    throw error
  })
  if (directory) {
    if (!info.isDirectory()) throw new Error(`附件不是普通文件夹：${name}`)
  } else if (!info.isFile() || fileReadKind(path) !== 'text') {
    throw new Error(`附件不是普通文件：${name}`)
  }
  return localFileSchema.parse({ kind: 'local', id: randomUUID(), name, byteLength: directory ? null : info.size, path })
}

export function referenceLocalFiles(inputs: readonly PathInput[]) {
  return Promise.all(inputs.map(inspectLocalFile))
}

function entryKey(io: WorkspaceIO, name: string) {
  return io.platform === 'win32' ? name.toLowerCase() : name
}

async function directoryEntries(io: WorkspaceIO, path: string) {
  return new Map((await io.fs.readdir(path, { withFileTypes: true })).map(entry => [entryKey(io, entry.name), entry]))
}

async function removeCopy(target: FileUploadTarget, file: UploadedFile): Promise<void> {
  const { io } = target
  const path = uploadedFilePath(target.scratch, file)
  if (file.byteLength === null) {
    await io.fs.rm(io.path.dirname(path), { force: true, recursive: true })
    return
  }
  await io.fs.rm(path, { force: true })
  await io.fs.rmdir(io.path.dirname(path))
}

/** 恢复时逐层检查已有目录，只补缺失项，保留远端修改。 */
async function writeCopy(
  target: FileUploadTarget, file: UploadedFile, signal: AbortSignal,
  existing?: WorkspaceDirent, onBytes?: (bytes: number) => void,
): Promise<void> {
  const { io } = target
  const root = uploadedFilePath(target.scratch, file)
  const parent = io.path.dirname(root)
  if (existing && !existing.isDirectory()) throw new Error(`附件副本目录无效：${file.name}`)
  if (!existing) await io.fs.mkdir(parent, { mode: 0o700 })
  try {
    // 深度优先遍历只保留当前路径上的目录。恢复大文件夹时，每个目录只需一次 SFTP 列表请求。
    const levels: (Map<string, WorkspaceDirent> | undefined)[] = []
    if (existing) levels.push(await directoryEntries(io, parent))
    for await (const entry of archiveEntries(join(target.directory, fileStorageName(file)))) {
      signal.throwIfAborted()
      const path = io.path.join(root, ...entry.parts)
      const depth = entry.parts.length
      const current = levels[depth]?.get(entryKey(io, io.path.basename(path)))
      if (entry.size === null) {
        if (current && !current.isDirectory()) throw new Error(`远端附件类型不匹配：${path}`)
        levels.length = depth + 1
        levels.push(current ? await directoryEntries(io, path) : undefined)
        if (!current) await io.fs.mkdir(path, { mode: 0o700 })
        continue
      }
      if (current) {
        if (!current.isFile()) throw new Error(`远端附件类型不匹配：${path}`)
        continue
      }
      const destination = await io.fs.openExclusive(path, 0o600)
      try {
        try {
          await transferArchive(entry.path, entry.size, destination, signal, onBytes)
        } finally {
          await destination.close()
        }
      } catch (error) {
        if (existing) await io.fs.rm(path, { force: true })
        throw error
      }
    }
    signal.throwIfAborted()
  } catch (error) {
    if (!existing) await removeCopy(target, file).catch(cleanup => {
      throw new AggregateError([error, cleanup], '写入附件副本失败且未完全清理', { cause: error })
    })
    throw error
  }
}

/** 远端附件归档保留发送时的字节，用于恢复缺失的远端文件。 */
export async function uploadFileAttachments(
  inputs: readonly PathInput[], target: FileUploadTarget, signal: AbortSignal, onProgress?: FileTransferProgress,
) {
  const files: UploadedFile[] = []
  const archives = new Map<string, string>()
  const rollback = async (retained: readonly FileAttachment[] = []) => {
    const keep = new Set(retained.map(file => file.id))
    const results = await Promise.allSettled([
      ...files.filter(file => !keep.has(file.id)).map(file => removeCopy(target, file)),
      ...[...archives].filter(([id]) => !keep.has(id)).map(([, path]) => rm(path, { recursive: true, force: true })),
    ])
    const errors = results.flatMap(result => result.status === 'rejected' ? [result.reason] : [])
    if (errors.length) throw new AggregateError(errors, '清理附件副本失败')
  }
  if (inputs.length) {
    await mkdir(target.directory, { recursive: true, mode: 0o700 })
    await copiesDirectory(target)
  }
  try {
    for (const input of inputs) {
      signal.throwIfAborted()
      const { id, name, byteLength, path } = await inspectLocalFile(input)
      const archive = join(target.directory, fileStorageName({ id }))
      archives.set(id, archive)
      onProgress?.(path, 0)
      const { sha256, total } = await processArchive(path, byteLength, { path: archive, signal })
      const file: UploadedFile = { kind: 'ssh', id, name, byteLength, sha256,
        ...(target.serverKey && { serverKey: target.serverKey }) }
      let confirmed = 0
      let percent = 0
      await writeCopy(target, file, signal, undefined, bytes => {
        confirmed += bytes
        const value = Math.min(99, Math.floor(100 * confirmed / total))
        if (value >= percent + 5) {
          percent = value
          onProgress?.(path, percent)
        }
      })
      files.push(file)
      onProgress?.(path, 100)
    }
    return { files, rollback }
  } catch (error) {
    await rollback().catch(cleanup => { throw new AggregateError([error, cleanup], '附件导入失败且未完全清理', { cause: error }) })
    throw error
  }
}

export async function validateUploadedFileArchives(directory: string, files: readonly UploadedFile[]): Promise<void> {
  for (const file of files) {
    const { sha256 } = await processArchive(join(directory, fileStorageName(file)), file.byteLength)
    if (sha256 !== file.sha256) throw new Error(`附件原件内容不匹配：${file.name}`)
  }
}

export async function restoreMissingUploads(target: FileUploadTarget, files: readonly UploadedFile[], signal: AbortSignal): Promise<void> {
  if (!files.length) return
  const present = await directoryEntries(target.io, await copiesDirectory(target))
  for (const file of files) {
    signal.throwIfAborted()
    await writeCopy(target, file, signal, present.get(file.id))
  }
}
