import { EventEmitter } from 'node:events'
import { randomUUID } from 'node:crypto'
import { PassThrough, Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { ClientChannel } from 'ssh2'
import { posix } from 'node:path'
import { z } from 'zod'
import { commandTailPreview, COMMAND_PREVIEW_BYTES } from '@whycode/core/command-output'
import { unknownWorkspaceOutcome, type CapturedCommandOutput, type ShellCommand, type CommandShells, type WorkspaceIO, type WorkspaceProcess } from '@whycode/core'

const executablePath = z.string().refine(posix.isAbsolute)
const shellsSchema = z.strictObject({
  bash: executablePath.optional(), sh: z.literal('/bin/sh').optional(), powershell: executablePath.optional(),
}).refine(shells => !!shells.bash !== !!shells.sh)

const packetSchema = z.object({
  id: z.string().optional(), task: z.string().optional(),
  event: z.enum(['data', 'exit']).optional(), data: z.string().max(24 * 1024).optional(),
  stream: z.enum(['stdout', 'stderr']).optional(),
  code: z.number().int().optional(), error: z.string().optional(), version: z.number().int().optional(),
  shells: shellsSchema.optional(),
  capture: z.object({
    tail: z.base64().max(4 * Math.ceil(COMMAND_PREVIEW_BYTES / 3)), boundary: z.boolean(),
    bytes: z.int().nonnegative(), lines: z.int().nonnegative(), saved: z.boolean().optional(), error: z.string().optional(),
  }).optional(),
})
type Packet = z.infer<typeof packetSchema>

/** 本机队列已满或远端明确拒绝启动。通道故障无法证明进程是否已启动。 */
export class RemoteStartRejectedError extends Error {}

function requestRejection(isStart: boolean, message: string): Error {
  return isStart ? new RemoteStartRejectedError(message) : new Error(message)
}

export class RemoteProcess extends EventEmitter implements WorkspaceProcess {
  readonly id = randomUUID()
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  readonly stdin: Writable
  exitCode: number | null = null
  signalCode: NodeJS.Signals | null = null
  closed = false
  capture?: Packet['capture']
  streamOnly = false
  private readonly rpc: RemoteProcessHost
  constructor(rpc: RemoteProcessHost) {
    super()
    this.rpc = rpc
    this.stdin = new Writable({
      write: (data: Buffer, _encoding, done) => { void rpc.request({ method: 'input', task: this.id, data: data.toString('base64') }).then(() => done(), done) },
      final: done => { void rpc.request({ method: 'input', task: this.id, end: true }).then(() => done(), done) },
    })
    this.stdin.on('error', () => {})
  }
  async terminate(): Promise<boolean> {
    if (this.closed) return true
    try { await this.rpc.request({ method: 'stop', task: this.id }); return true } catch { return false }
  }
  resize(cols: number, rows: number): Promise<Packet> { return this.rpc.request({ method: 'resize', task: this.id, cols, rows }) }
  finish(code: number | null, error?: Error): void {
    if (this.closed) return
    this.closed = true; this.exitCode = code
    this.stdout.end(); this.stderr.end(); this.stdin.destroy()
    if (error) this.emit('error', error)
    this.emit('close', code)
  }
}

/** One bounded RPC channel per connection; no request is retried after transport loss. */
export class RemoteProcessHost {
  private readonly pending = new Map<string, {
    isStart: boolean
    resolve: (packet: Packet) => void
    reject: (error: Error) => void
    timer: ReturnType<typeof setTimeout>
  }>()
  private readonly processes = new Map<string, RemoteProcess>()
  private buffer = ''
  private closed = false
  private readonly heartbeat: ReturnType<typeof setInterval>
  private readonly channel: ClientChannel
  private readonly onFailure: () => void
  constructor(channel: ClientChannel, onFailure: () => void = () => {}) {
    this.channel = channel; this.onFailure = onFailure
    channel.setEncoding('utf8')
    channel.on('data', (data: string) => this.accept(data))
    channel.on('error', (error: Error) => this.fail(error))
    channel.on('close', () => this.fail(unknownWorkspaceOutcome('SSH 连接已断开')))
    channel.stderr.resume()
    this.heartbeat = setInterval(() => { void this.request({ method: 'ping' }).catch(error => this.fail(error)) }, 15_000)
    this.heartbeat.unref()
  }
  async ready(): Promise<CommandShells> {
    const reply = await this.request({ method: 'hello' })
    if (reply.version !== 4 || !reply.shells) { this.close(); throw new Error('远端组件版本不匹配') }
    return reply.shells
  }
  captureCommand(command: ShellCommand, cwd: string, options: Parameters<NonNullable<WorkspaceIO['captureCommand']>>[2], fs: WorkspaceIO['fs']) {
    const { directory, maxBytes, maxLines, transferable } = options
    let onProgress = options.onProgress
    const process = this.spawn(command, cwd, undefined, { directory, maxBytes, maxLines, progress: !!onProgress || !!transferable })
    const logPath = directory && posix.join(directory, 'command-output', process.id + '.log')
    let bytes = 0
    let prefix = ''
    const progress = (text: string) => {
      if (transferable) {
        bytes += Buffer.byteLength(text)
        prefix = bytes <= maxBytes ? prefix + text : ''
      }
      onProgress?.(text)
    }
    if (onProgress || transferable) process.stdout.setEncoding('utf8').on('data', progress)
    else process.stdout.resume()
    process.stderr.resume()
    const result = new Promise<CapturedCommandOutput>((resolve, reject) => {
      process.once('error', error => {
        // 明确拒绝的命令未产生输出，由进程事件报告启动错误，不能再报日志丢失或结果未知。
        if (error instanceof RemoteStartRejectedError) resolve({ output: '', totalBytes: 0, totalLines: 0 })
        else reject(error)
      })
      process.once('close', () => {
        const capture = process.capture
        if (!capture || (!capture.error && !!capture.saved !== (capture.bytes > maxBytes || capture.lines > maxLines))) {
          reject(unknownWorkspaceOutcome('远端命令缺少完整的日志终态'))
          return
        }
        resolve({ output: commandTailPreview(Buffer.from(capture.tail, 'base64'), capture.boundary), totalBytes: capture.bytes,
          totalLines: capture.lines, error: capture.error,
          fullOutputPath: capture.saved ? logPath : undefined })
      })
    })
    // 组件在发送进度前已保存同一批字节。仅交接时取回超出内存前缀的日志。
    async function* historyAndStream() {
      if (bytes > maxBytes) {
        if (!logPath) throw new Error('缺少远端前台日志目录')
        const stat = await fs.lstat(logPath)
        if (!stat.isFile() || stat.size < bytes) throw new Error('远端前台日志不完整')
        yield* fs.createReadStream(logPath, { end: bytes - 1 })
      } else if (prefix) {
        yield prefix
      }
      prefix = ''
      yield* process.stdout
      const summary = await result
      if (summary.error) throw new Error(summary.error)
      if (summary.fullOutputPath) await fs.unlink(summary.fullOutputPath)
    }
    const transfer = (output: Writable) => {
      process.stdout.pause().off('data', progress)
      onProgress = undefined
      process.streamOnly = true
      output.once('error', () => process.stdout.destroy())
      return pipeline(historyAndStream(), output)
    }
    return { process, result, transfer: transferable ? transfer : undefined }
  }
  spawn(command: string | { executable: string; args: string[] } | ShellCommand, cwd: string, terminal?: { cols: number; rows: number },
    capture?: { directory?: string; maxBytes: number; maxLines: number; progress: boolean }): RemoteProcess {
    const process = new RemoteProcess(this)
    this.processes.set(process.id, process)
    const launch = typeof command === 'string' ? { command }
      : 'shell' in command ? { shell: command.shell, args: command.args } : command
    void this.request({ method: 'start', task: process.id, ...launch, cwd, pty: Boolean(terminal), ...terminal, capture })
      .then(() => process.emit('spawn'), error => { this.processes.delete(process.id); process.finish(null, error) })
    return process
  }
  request(value: Record<string, unknown>): Promise<Packet> {
    if (this.closed) return Promise.reject(new Error('SSH 连接已断开'))
    const isStart = value.method === 'start'
    if (this.pending.size >= 64) return Promise.reject(requestRejection(isStart, '远端请求过多，请稍后重试'))
    const id = randomUUID()
    const packet = `${JSON.stringify({ ...value, id })}\n`
    // Linux 组件按行读取。超出 bufio.Scanner 的单行上限会关闭整条连接。
    if (Buffer.byteLength(packet) > 1024 * 1024) {
      return Promise.reject(requestRejection(isStart, '请求超过远端组件的 1 MiB 限制，请将脚本保存到文件后运行'))
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.fail(unknownWorkspaceOutcome('远端组件响应超时')), 12_000)
      this.pending.set(id, { isStart, resolve, reject, timer })
      this.channel.write(packet, error => { if (error) this.fail(error) })
    })
  }
  close(): void { this.fail(unknownWorkspaceOutcome('SSH 连接已关闭'), false) }
  private accept(data: string): void {
    this.buffer += data
    if (this.buffer.length > 2 * 1024 * 1024) { this.fail(unknownWorkspaceOutcome('远端组件响应超过限制')); return }
    for (;;) {
      const end = this.buffer.indexOf('\n')
      if (end < 0) return
      const line = this.buffer.slice(0, end); this.buffer = this.buffer.slice(end + 1)
      let packet: Packet
      try { packet = packetSchema.parse(JSON.parse(line)) } catch { this.fail(unknownWorkspaceOutcome('远端组件响应格式无效')); return }
      const pending = packet.id && this.pending.get(packet.id)
      if (pending) {
        this.pending.delete(packet.id!); clearTimeout(pending.timer)
        packet.error ? pending.reject(requestRejection(pending.isStart, packet.error)) : pending.resolve(packet)
      }
      const process = packet.task && this.processes.get(packet.task)
      if (!process) continue
      if (packet.event === 'data' && typeof packet.data === 'string') {
        const output = packet.stream === 'stderr' ? process.stderr : process.stdout
        output.write(Buffer.from(packet.data, 'base64'), () => {
          if (!this.closed) this.channel.write(`${JSON.stringify({ id: randomUUID(), method: 'ack', task: process.id, streamOnly: process.streamOnly || undefined })}\n`)
        })
      }
      if (packet.event === 'exit') {
        this.processes.delete(process.id)
        process.capture = packet.capture
        process.finish(packet.code ?? null)
      }
    }
  }
  private fail(error: Error, notify = true): void {
    if (this.closed) return
    this.closed = true; clearInterval(this.heartbeat)
    for (const item of this.pending.values()) { clearTimeout(item.timer); item.reject(error) }
    this.pending.clear()
    for (const process of this.processes.values()) process.finish(null, error)
    this.processes.clear(); this.channel.close()
    if (notify) this.onFailure()
  }
}
