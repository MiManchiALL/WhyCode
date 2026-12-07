import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { randomUUID } from 'node:crypto'
import type { Client, ClientChannel } from 'ssh2'
import { unknownWorkspaceOutcome, type WorkspaceProcess } from '@whycode/core'

export class HostProcess extends EventEmitter implements WorkspaceProcess {
  readonly stdin = new PassThrough()
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  exitCode: number | null = null
  signalCode: NodeJS.Signals | null = null
  private channel?: ClientChannel
  private termination?: Promise<boolean>
  private closed = false
  private readonly completion: Promise<void>
  private readonly client: Client
  private readonly operation = randomUUID()
  private resolve!: () => void

  constructor(client: Client, request: object) {
    super()
    this.client = client
    this.completion = new Promise(resolve => { this.resolve = resolve })
    this.stdin.on('error', () => {})
    client.exec(`whycode ${Buffer.from(JSON.stringify({ ...request, operation: this.operation })).toString('base64')}`, (error, channel) => {
      if (error) { this.finish(error); return }
      this.channel = channel
      channel.on('error', (failure: Error) => { channel.close(); this.finish(failure) })
      channel.on('exit', (code: number | null) => { this.exitCode = code })
      channel.on('close', () => this.finish(this.exitCode === null && !this.termination ? unknownWorkspaceOutcome('远端主机连接中断') : undefined))
      this.stdin.pipe(channel)
      channel.pipe(this.stdout)
      channel.stderr.pipe(this.stderr)
      if (this.termination) this.cancelRemote()
      this.emit('spawn')
    })
  }
  private finish(error?: Error): void {
    if (this.closed) return
    this.closed = true
    this.stdout.end(); this.stderr.end(); this.stdin.destroy()
    if (error) this.emit('error', error)
    this.resolve()
    this.emit('close', this.exitCode, this.signalCode)
  }
  terminate(): Promise<boolean> {
    return this.termination ??= this.stop()
  }
  private async stop(): Promise<boolean> {
    if (this.closed) return true
    if (this.channel) this.cancelRemote()
    let timeout: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([this.completion, new Promise<void>(resolve => {
        timeout = setTimeout(() => { this.channel?.close(); resolve() }, 5_000)
      })])
      return this.closed && this.exitCode !== null
    } finally { clearTimeout(timeout) }
  }
  private cancelRemote(): void {
    // ssh2 suppresses channel.signal() after stdin EOF. A separate control
    // channel remains usable and the original channel acknowledges final cleanup.
    const request = { action: 'cancel', operation: this.operation }
    this.client.exec(`whycode ${Buffer.from(JSON.stringify(request)).toString('base64')}`, (error, channel) => {
      if (error) { this.channel?.close(); return }
      channel.on('error', () => channel.close())
      channel.resume()
      channel.stderr.resume()
      channel.end()
    })
  }
}

export async function hostRequest(
  client: Client, request: object, signal?: AbortSignal,
  { maxBytes = 1024 * 1024, errorPrefixChars, onFirstData }: {
    maxBytes?: number; errorPrefixChars?: number; onFirstData?: () => void
  } = {},
): Promise<Buffer> {
  signal?.throwIfAborted()
  const child = new HostProcess(client, request)
  const chunks: Buffer[] = []; let length = 0; let stderr = ''
  const abort = () => { void child.terminate() }
  signal?.addEventListener('abort', abort, { once: true })
  let timeout: ReturnType<typeof setTimeout> | undefined
  try {
    return await new Promise<Buffer>((resolve, reject) => {
      timeout = setTimeout(() => { abort(); reject(new Error('远端操作连续 30 秒没有返回数据，结果未知')) }, 30_000)
      child.stdout.on('data', (data: Buffer) => {
        if (!length) onFirstData?.()
        length += data.length
        if (length > maxBytes) { abort(); reject(new Error('远端响应超过大小限制')); return }
        timeout?.refresh()
        chunks.push(data)
      })
      child.stderr.setEncoding('utf8').on('data', (data: string) => {
        stderr = errorPrefixChars ? (stderr + data).slice(0, errorPrefixChars) : (stderr + data).slice(-4000)
      })
      child.on('error', reject)
      child.once('close', code => {
        if (signal?.aborted) { reject(signal.reason); return }
        code === 0 ? resolve(Buffer.concat(chunks)) : reject(new Error(stderr.trim() || '远端操作未完成'))
      })
      child.stdin.end()
    })
  } finally {
    clearTimeout(timeout)
    signal?.removeEventListener('abort', abort)
    if (!await child.terminate()) throw unknownWorkspaceOutcome('远端任务停止状态未确认，请检查连接后再继续')
  }
}
