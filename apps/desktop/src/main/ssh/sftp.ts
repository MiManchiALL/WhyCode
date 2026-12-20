import { constants } from 'node:fs'
import { posix, type PlatformPath } from 'node:path'
import { randomUUID } from 'node:crypto'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { Attributes, FileEntry, SFTPWrapper } from 'ssh2'
import { isUnknownWorkspaceOutcome, unknownWorkspaceOutcome, type WorkspaceFileSystem, type WorkspaceReader } from '@whycode/core'

export const SFTP_TIMEOUT_MS = 30_000

interface ReadDeadline {
  signal?: AbortSignal
  timer?: ReturnType<typeof setTimeout>
}

/** Map SFTP status to filesystem errors consumed by the existing file/checkpoint tools. */
function fileError(error: Error & { code?: number | string }): Error & { code?: number | string } {
  if (error.code === 6 || error.code === 7 || error.code === 'ECONNRESET' || /connection|channel|no response|closed/i.test(error.message)) return unknownWorkspaceOutcome('SSH 文件连接中断')
  const codes: Record<number, string> = { 2: 'ENOENT', 3: 'EACCES', 6: 'ENOTCONN', 7: 'ENOTCONN', 11: 'EEXIST', 18: 'ENOTEMPTY' }
  return Object.assign(new Error(error.message), { code: typeof error.code === 'number' ? codes[error.code] ?? 'EIO' : error.code })
}

/** 先于消费者注册，让流错误沿用普通 SFTP 调用的结果未知和文件错误语义。 */
function normalizeStreamError(error: Error & { code?: number | string }): void {
  const normalized = fileError(error)
  error.message = normalized.message
  error.code = normalized.code
}

function workspaceStat({ size, mode, mtime }: Attributes) {
  return {
    size, mode, mtimeMs: mtime === undefined ? undefined : mtime * 1000,
    isFile: () => (mode & 0o170000) === 0o100000,
    isDirectory: () => (mode & 0o170000) === 0o040000,
    isSymbolicLink: () => (mode & 0o170000) === 0o120000,
  }
}

export function createSftpFileSystem(sftp: SFTPWrapper, removeDirectory: (path: string) => Promise<void>,
  paths: PlatformPath = posix, signal?: AbortSignal): WorkspaceFileSystem {
  // 服务端可以只对某个请求报告连接错误。只在通道实际结束或本端主动关闭时停止发送请求。
  let closed = false
  const markClosed = () => { closed = true }
  sftp.once('end', markClosed)
  sftp.once('close', markClosed)
  const call = <T>(
    operation: (callback: (error: Error | undefined | null, result: T) => void) => void,
    deadline?: ReadDeadline,
  ): Promise<T> => new Promise((resolve, reject) => {
    signal?.throwIfAborted()
    if (closed) throw unknownWorkspaceOutcome('SSH 文件连接中断')
    const abort = () => { clearTimeout(timeout); reject(signal?.reason) }
    const timeout = setTimeout(() => {
      signal?.removeEventListener('abort', abort)
      reject(unknownWorkspaceOutcome('SSH 文件请求超时'))
      closed = true
      sftp.end()
    }, SFTP_TIMEOUT_MS)
    if (deadline) deadline.timer = timeout
    signal?.addEventListener('abort', abort, { once: true })
    const finish = () => { clearTimeout(timeout); signal?.removeEventListener('abort', abort) }
    try { operation((error, result) => { finish(); error ? reject(fileError(error)) : resolve(result) }) }
    catch (error) { finish(); reject(fileError(error as Error)) }
  })
  const openReader = async (path: string, deadline?: ReadDeadline): Promise<WorkspaceReader> => {
    const handle = await call<Buffer>(done => sftp.open(path, 'r', done), deadline)
    return {
      stat: () => call<Attributes>(done => sftp.fstat(handle, done)).then(workspaceStat),
      read: async (buffer, offset, length, position) => ({
        bytesRead: await call<number>(done => sftp.read(handle, buffer, offset, length, position, done), deadline),
      }),
      close: async () => {
        // 取消的读取仍要释放句柄，但迟到的 CLOSE 回执不能拖住任务或超时关闭共享通道。
        if (deadline?.signal?.aborted) {
          if (!closed) sftp.close(handle, () => {})
          return
        }
        await call<void>(done => sftp.close(handle, done))
      },
    }
  }
  const io: WorkspaceFileSystem = {
    stat: path => call<Attributes>(done => sftp.stat(path, done)).then(workspaceStat),
    lstat: path => call<Attributes>(done => sftp.lstat(path, done)).then(workspaceStat),
    realpath: path => call(done => sftp.realpath(path, done)),
    readFile: ((path: string, encoding?: 'utf8') => call<Buffer>(done => sftp.readFile(path, done)).then(buffer => encoding ? buffer.toString(encoding) : buffer)) as WorkspaceFileSystem['readFile'],
    writeFile: async (path, data, options) => {
      const settings = typeof options === 'object' ? options : {}
      await call<void>(done => sftp.writeFile(path, typeof data === 'string' ? data : Buffer.from(data), { mode: settings.mode, flag: settings.flag ?? 'w' }, done))
    },
    open: path => openReader(path),
    openExclusive: async (path, mode) => {
      const handle = await call<Buffer>(done => sftp.open(path, 'wx', mode, done))
      return {
        write: async (buffer, offset, length, position) => {
          await call<void>(done => sftp.write(handle, buffer, offset, length, position, done))
          return { bytesWritten: length }
        },
        close: () => call<void>(done => sftp.close(handle, done)),
      }
    },
    createReadStream: (path, { start = 0, end = Infinity, encoding, signal } = {}) => {
      // 流依次等待 OPEN 和单次 READ。销毁时撤销当前请求的超时，
      // 保留 ssh2 回调以关闭迟到的句柄，不能让旧请求关闭共享通道。
      const deadline: ReadDeadline = { signal }
      let file: WorkspaceReader | undefined
      let position = start
      const stream = new Readable({
        encoding, signal,
        read(size) { void pull(size).catch(error => stream.destroy(error)) },
        destroy(error, done) {
          clearTimeout(deadline.timer)
          if (!file || closed) return done(error)
          void file.close().then(() => done(error), failure => done(error ?? failure))
        },
      })
      async function pull(size: number) {
        if (!file) {
          file = await openReader(path, deadline)
          if (stream.destroyed) return file.close()
        }
        const length = Math.min(size, end - position + 1)
        if (length <= 0) return stream.push(null)
        const buffer = Buffer.allocUnsafe(length)
        const { bytesRead } = await file.read(buffer, 0, length, position)
        if (stream.destroyed) return
        position += bytesRead
        stream.push(bytesRead ? buffer.subarray(0, bytesRead) : null)
      }
      return stream
    },
    createWriteStream: (path, options) => sftp.createWriteStream(path, options).on('error', normalizeStreamError),
    readdir: async path => (await call<FileEntry[]>(done => sftp.readdir(path, done)))
      .map(entry => ({ name: entry.filename, ...workspaceStat(entry.attrs) })),
    mkdir: async (path, options) => {
      if (path === paths.parse(path).root && options?.recursive) return
      try { await call<void>(done => sftp.mkdir(path, { mode: options?.mode ?? 0o700 }, done)) }
      catch (error) {
        if (!options?.recursive || isUnknownWorkspaceOutcome(error)) throw error
        const existing = await io.stat(path).catch((failure: NodeJS.ErrnoException) => { if (failure.code === 'ENOENT') return null; throw failure })
        if (existing?.isDirectory()) return
        if (existing) throw error
        await io.mkdir(paths.dirname(path), { recursive: true })
        await call<void>(done => sftp.mkdir(path, { mode: 0o700 }, done))
      }
    },
    unlink: path => call<void>(done => sftp.unlink(path, done)),
    rmdir: async path => {
      for (let attempt = 0; ; attempt++) {
        try { await call<void>(done => sftp.rmdir(path, done)); return }
        catch (error) {
          // SFTP v3 的非空目录只返回 FAILURE；复查时另一清理可能已删完目录内容。
          if ((error as NodeJS.ErrnoException).code !== 'EIO') throw error
          if ((await io.readdir(path, { withFileTypes: true })).length) {
            throw Object.assign(new Error('目录非空', { cause: error }), { code: 'ENOTEMPTY' })
          }
          if (attempt === 1) throw error
        }
      }
    },
    rm: async (path, options) => {
      try {
        const stats = await io.lstat(path)
        if (stats.isDirectory()) {
          if (!options.recursive) throw new Error('不能将目录当作文件删除')
          await removeDirectory(path)
        } else await io.unlink(path)
      } catch (error) { if (!options.force || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    },
    rename: (from, to) => call<void>(done => sftp.ext_openssh_rename(from, to, done)),
    copyFile: async (from, to, mode) => {
      await pipeline(sftp.createReadStream(from), sftp.createWriteStream(to, { flags: mode === constants.COPYFILE_EXCL ? 'wx' : 'w' })).catch(error => { throw fileError(error) })
    },
    chmod: (path, mode) => call<void>(done => sftp.chmod(path, mode & 0o777, done)),
  }
  return io
}

/** Publish a binary or complete file only after upload finishes; failed uploads leave no partial destination. */
export async function atomicSftpWrite(fs: WorkspaceFileSystem, path: string, data: Uint8Array, mode: number): Promise<void> {
  const temporary = `${path}.${randomUUID()}.tmp`
  try {
    await fs.writeFile(temporary, data, { flag: 'wx', mode })
    await fs.rename(temporary, path)
  } finally { await fs.rm(temporary, { force: true }).catch(() => undefined) }
}
