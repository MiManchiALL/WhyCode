import { once } from 'node:events'
import { z } from 'zod'
import { isUnknownWorkspaceOutcome, unknownWorkspaceOutcome, type WorkspaceIO } from '@whycode/core'
import type { RemoteProcess, RemoteProcessHost } from './process.ts'
import { SFTP_TIMEOUT_MS } from './sftp.ts'

const MAX_INDEX_BYTES = 1024 * 1024
const directoryPart = z.string().min(1).max(255).regex(/^[^./\0][^/\0]*$/u)
const directory = z.string().transform(value => value.split('/')).pipe(z.array(directoryPart).min(1))
const indexedFile = z.union([
  z.strictObject({ directory, signature: z.string().regex(/^[a-f0-9]{64}$/u) }),
  z.strictObject({ directory, document: z.base64().min(1).transform(text => Buffer.from(text, 'base64')) }),
]).transform(value => ({ directory: value.directory, source: 'signature' in value ? value.signature : value.document }))
const indexReply = z.array(z.array(indexedFile).nullable()).nullable()

/** 复用进程通道，不占用新的 SSH 会话。目录只接受相对于请求根的普通路径段。 */
export function remoteSkillIndexer(host: RemoteProcessHost, executable: string): NonNullable<WorkspaceIO['indexSkillFiles']> {
  return async (roots, limits, signal) => {
    signal?.throwIfAborted()
    const index = new Map<string, z.infer<typeof indexedFile>[]>()
    const args = ['skill-index', JSON.stringify({ ...limits, maxReply: MAX_INDEX_BYTES }), ...roots]
    // 极深仓库的路径总长可能超过进程通道的单包上限。
    if (Buffer.byteLength(JSON.stringify(args)) > MAX_INDEX_BYTES / 2) return index
    const data = await readIndexOutput(host.spawn({ executable, args }, '/'), signal)
    signal?.throwIfAborted()
    if (!data) return index
    const reply = indexReply.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data)))
    if (!reply) return index
    if (reply.length !== roots.length) throw new Error('远端 Skill 索引缺少目录')
    let directories = limits.maxDirectories
    let remaining = limits.maxInlineBytes
    for (const [i, files] of reply.entries()) {
      if (!files) continue
      directories -= files.length
      for (const { source, directory } of files) {
        if (directories < 0 || directory.length > limits.maxDepth) throw new Error('远端 Skill 目录超过扫描上限')
        if (Buffer.isBuffer(source)) {
          remaining -= source.length
          if (remaining < 0 || source.length > limits.maxFileBytes) throw new Error('远端 Skill 正文超过预读上限')
        }
      }
      index.set(roots[i]!, files)
    }
    return index
  }
}

async function readIndexOutput(process: RemoteProcess, signal?: AbortSignal): Promise<Buffer | undefined> {
  const chunks: Buffer[] = []
  let bytes = 0
  let stop!: () => void
  const stopping = new Promise<void>(resolve => { stop = resolve })
  const closed = once(process, 'close')
  const timer = setTimeout(stop, SFTP_TIMEOUT_MS)
  signal?.addEventListener('abort', stop, { once: true })
  process.stderr.resume()
  const collect = (chunk: Buffer) => {
    if (bytes > MAX_INDEX_BYTES) return
    bytes += chunk.length
    if (bytes > MAX_INDEX_BYTES) stop()
    else chunks.push(chunk)
  }
  process.stdout.on('data', collect)
  process.stdin.end()
  try {
    await Promise.race([closed, stopping])
    if (!process.closed) {
      // 停止失败时仍由进程通道跟踪真实终态，不能假定稍后一定收到退出事件。
      if (!await process.terminate() && !process.closed) {
        throw unknownWorkspaceOutcome('无法确认远端 Skill 索引进程已停止')
      }
      await closed
    }
  } catch (error) {
    // 组件进程名额已满时，现有 SFTP 通道仍能正常发现。连接丢失则保留原错误。
    if (isUnknownWorkspaceOutcome(error)) throw error
    return
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', stop)
    process.stdout.off('data', collect)
    if (!process.closed) process.stdout.resume()
  }
  if (process.exitCode !== 0 || bytes > MAX_INDEX_BYTES) return
  return Buffer.concat(chunks, bytes)
}
