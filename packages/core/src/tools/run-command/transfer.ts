import type { Readable, Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { CapturedCommandOutput, WorkspaceFileSystem } from '../../workspace/io.ts'

type LogPrefix = Buffer | string | { path: string; bytes: number }

/** 文件分块可能截断多字节字符，后台只能在完整字符边界发布可复用的游标。 */
async function* readPrefix(fs: WorkspaceFileSystem, path: string, bytes: number, signal: AbortSignal) {
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  let received = 0
  for await (const chunk of fs.createReadStream(path, { end: bytes - 1, signal })) {
    received += chunk.length
    const text = decoder.decode(chunk, { stream: true })
    if (text) yield text
  }
  if (received !== bytes) throw new Error(`前台日志回填不完整，预期 ${bytes} 字节，实际读取 ${received} 字节`)
  decoder.decode()
}

/** 先回填已交付的前缀，再接同一个进程的输出。仅在后台文件写完并关闭后删除副本。 */
export async function transferCommandLog(
  output: Writable,
  live: Readable,
  fs: WorkspaceFileSystem,
  prefix: Promise<LogPrefix>,
  remoteResult?: Promise<CapturedCommandOutput>,
): Promise<void | string> {
  const controller = new AbortController()
  let copy: string | undefined
  async function* chunks() {
    const history = await prefix
    if (typeof history === 'string' || Buffer.isBuffer(history)) {
      if (history.length) yield history
    } else {
      const { path, bytes } = history
      const stat = await fs.lstat(path)
      // SSH 服务端保存的内容可领先于控制端已收到的进度。
      if (!stat.isFile() || (remoteResult ? stat.size < bytes : stat.size !== bytes)) {
        throw new Error('转入后台时前台命令日志已更改')
      }
      yield* readPrefix(fs, path, bytes, controller.signal)
      copy = path
    }
    yield* live
  }
  // 写入失败时生成器可能正在等 SFTP 或下一段进程输出。
  output.once('error', error => {
    controller.abort(error)
    live.destroy()
  })
  await pipeline(chunks(), output)
  if (remoteResult) {
    const result = await remoteResult
    if (result.error) throw new Error(result.error)
    copy = result.fullOutputPath
  }
  if (copy) {
    return fs.unlink(copy).catch(error =>
      `前台日志副本清理失败，保留至会话清理：${error instanceof Error ? error.message : String(error)}`)
  }
}
