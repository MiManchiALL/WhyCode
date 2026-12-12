import { once } from 'node:events'
import { z } from 'zod'
import { isUnknownWorkspaceOutcome, type WorkspaceIO } from '@whycode/core'
import type { RemoteProcessHost } from './process.ts'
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
    const process = host.spawn({ executable, args }, '/')
    const chunks: Buffer[] = []
    let bytes = 0
    const stop = () => { void process.terminate() }
    const timer = setTimeout(stop, SFTP_TIMEOUT_MS)
    signal?.addEventListener('abort', stop, { once: true })
    process.stderr.resume()
    process.stdout.on('data', (chunk: Buffer) => {
      if (bytes > MAX_INDEX_BYTES) return
      bytes += chunk.length
      if (bytes > MAX_INDEX_BYTES) stop()
      else chunks.push(chunk)
    })
    process.stdin.end()
    try {
      await once(process, 'close')
    } catch (error) {
      // 组件进程名额已满时，现有 SFTP 通道仍能正常发现。连接丢失则保留原错误。
      if (isUnknownWorkspaceOutcome(error)) throw error
      return index
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', stop)
    }
    signal?.throwIfAborted()
    if (process.exitCode !== 0 || bytes > MAX_INDEX_BYTES) return index
    const reply = indexReply.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, bytes))))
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
