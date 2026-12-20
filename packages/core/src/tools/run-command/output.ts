import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { PassThrough, Writable, type Readable } from 'node:stream'
import { finished, pipeline } from 'node:stream/promises'
import type { WorkspaceIO } from '../../workspace/io.ts'
import { commandTailPreview, COMMAND_PREVIEW_BYTES, COMMAND_PREVIEW_LINES } from './output-result.ts'

/** 有界尾部与延迟落盘借鉴 Pi OutputAccumulator；写入由 Node 流背压控制。 */
export class CommandOutput extends Writable {
  private readonly io: WorkspaceIO
  private readonly scratchDirectory: string | undefined
  private onProgress: ((text: string) => void) | undefined
  private prefix: Buffer[] = []
  private tail?: Buffer
  private tailOffset = 0
  private completedLines = 0
  private hasOpenLine = false
  private file: Writable | undefined
  private fileDone: Promise<void> | undefined
  private readonly fileClosed = new AbortController()
  private filePath: string | undefined
  private pendingWrite: Promise<void> = Promise.resolve()
  totalBytes = 0

  constructor(io: WorkspaceIO, scratchDirectory: string | undefined, onProgress?: (text: string) => void) {
    super()
    this.io = io
    this.scratchDirectory = scratchDirectory
    this.onProgress = onProgress
  }

  get totalLines(): number { return this.completedLines + Number(this.hasOpenLine) }
  get truncated(): boolean { return this.totalBytes > COMMAND_PREVIEW_BYTES || this.totalLines > COMMAND_PREVIEW_LINES }
  get fullOutputPath(): string | undefined { return this.writableFinished && !this.errored ? this.filePath : undefined }

  preview(): string {
    if (!this.tail) return Buffer.concat(this.prefix).toString('utf8')
    if (this.totalBytes <= COMMAND_PREVIEW_BYTES) return commandTailPreview(this.tail.subarray(0, this.tailOffset), true)
    const tail = Buffer.concat([this.tail.subarray(this.tailOffset), this.tail.subarray(0, this.tailOffset)])
    return commandTailPreview(tail.subarray(1), tail[0] === 10)
  }

  /** 在两路解码器之后切换日志，跨交接点的 UTF-8 字符仍由原解码器拼接。 */
  captureForHandoff(streams: readonly Readable[]) {
    const merged = new PassThrough()
    merged.pipe(this)
    void captureCommandOutput(streams, merged).catch(error => this.destroy(error))
    const done = finished(this, { cleanup: true })
    void done.catch(error => merged.destroy(error))
    return {
      done,
      transfer: (output: Writable) => {
        this.onProgress = undefined
        merged.unpipe(this)
        this.end()
        // 先排空交接前已接收的写入。回填期间由流背压限制新增输出。
        // 日志写入可在生成器等待下一块数据时失败，及时关闭源才能结束等待并停止进程。
        output.once('error', () => merged.destroy())
        return pipeline(this.backgroundLog(done, merged), output)
      },
    }
  }

  private async *backgroundLog(done: Promise<void>, merged: Readable) {
    await done
    if (this.filePath) {
      const fs = this.io.fs
      const stat = await fs.lstat(this.filePath)
      if (!stat.isFile() || stat.size !== this.totalBytes) throw new Error('转入后台时前台命令日志已更改')
      yield* fs.createReadStream(this.filePath)
      await fs.unlink(this.filePath)
    } else if (this.prefix.length) {
      yield Buffer.concat(this.prefix)
    }
    this.prefix = []
    this.tail = undefined
    yield* merged
  }

  override _write(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    this.pendingWrite = this.append(chunk)
    this.pendingWrite.then(() => callback(), callback)
  }

  override _final(callback: (error?: Error | null) => void): void {
    this.file?.end()
    if (this.fileDone) this.fileDone.then(() => callback(), callback)
    else callback()
  }

  override _destroy(error: Error | null, callback: (error: Error | null) => void): void {
    this.file?.destroy(error ?? undefined)
    // _destroy 可以与 mkdir / 写入同时发生；清理必须等在途操作收束。
    void Promise.allSettled([this.pendingWrite, this.fileDone]).then(results => {
      const failed = results.find(result => result.status === 'rejected')
      callback(error ?? (failed?.status === 'rejected' ? failed.reason : null))
    })
  }

  private async append(chunk: Buffer): Promise<void> {
    if (chunk.length === 0) return
    this.totalBytes += chunk.length
    for (let at = chunk.indexOf(10); at !== -1; at = chunk.indexOf(10, at + 1)) this.completedLines++
    this.hasOpenLine = chunk.at(-1) !== 10
    if (!this.truncated) this.prefix.push(chunk)
    else this.appendTail(chunk)
    this.onProgress?.(chunk.toString('utf8'))
    if (this.truncated && !this.file) await this.openLog()
    if (this.file) await this.writeLog(chunk)
  }

  private appendTail(chunk: Buffer): void {
    // 超限才建立环形缓冲，多留一个字节判断首行是否完整。半行在 UTF-8 解码前整段丢弃。
    if (!this.tail) {
      this.tail = Buffer.allocUnsafe(COMMAND_PREVIEW_BYTES + 1)
      for (const part of this.prefix) this.tailOffset += part.copy(this.tail, this.tailOffset)
    }
    const bytes = chunk.subarray(-this.tail.length)
    const copied = bytes.copy(this.tail, this.tailOffset)
    if (copied < bytes.length) bytes.copy(this.tail, 0, copied)
    this.tailOffset = (this.tailOffset + bytes.length) % this.tail.length
  }

  private async openLog(): Promise<void> {
    if (!this.scratchDirectory) throw new Error('当前会话没有临时工作目录，无法保存完整命令输出')
    const { fs, path } = this.io
    const root = await fs.lstat(this.scratchDirectory)
    if (!root.isDirectory() || root.isSymbolicLink()) throw new Error('命令日志的会话临时目录不是普通目录')
    const directory = path.join(this.scratchDirectory, 'command-output')
    await fs.mkdir(directory, { recursive: true, mode: 0o700 })
    const stat = await fs.lstat(directory)
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('命令日志目录不是普通目录')
    // 取消/流错误可能发生在异步目录准备期间，不得在清理后迟到创建文件。
    if (this.destroyed) throw this.errored ?? new Error('命令输出已关闭')
    this.filePath = path.join(directory, `${randomUUID()}.log`)
    this.file = fs.createWriteStream(this.filePath, { flags: 'wx', mode: 0o600 })
    this.fileDone = finished(this.file, { cleanup: true })
    void this.fileDone.then(
      () => this.fileClosed.abort(),
      error => { this.destroy(error); this.fileClosed.abort(error) },
    )
    if (this.prefix.length) await this.writeLog(Buffer.concat(this.prefix))
    this.prefix = []
  }

  private async writeLog(chunk: Buffer): Promise<void> {
    // close 不保证伴随 error/drain（例如 SFTP 断线），不能留下永远等待的写入。
    if (!this.file!.write(chunk)) await once(this.file!, 'drain', { signal: this.fileClosed.signal })
  }
}

/** 两路独立解码后合流；读端暂停会沿本地管道或 SSH ACK 窗口传回生产端。 */
export async function captureCommandOutput(streams: readonly Readable[], output: Writable): Promise<void> {
  const outputDone = finished(output, { cleanup: true })
  const readers = streams.map(stream => finished(stream, { cleanup: true }))
  void outputDone.catch(() => { for (const stream of streams) stream.destroy() })
  void Promise.all(readers).then(() => output.end(), error => output.destroy(error))
  for (const stream of streams) stream.setEncoding('utf8').pipe(output, { end: false })
  const results = await Promise.allSettled([outputDone, ...readers])
  const failure = results.find(result => result.status === 'rejected')
  if (failure?.status === 'rejected') throw failure.reason
}
