import {
  copyFile,
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import { Writable } from 'node:stream'
import { dirname, resolve } from 'node:path'
import { nextToolId } from '../../session/tool-numbers.ts'
import { terminalPreview } from './terminal-output.ts'
import type { TerminalScreen } from './terminal-screen.ts'
import {
  persistedCommandTaskSchema,
  type PersistedCommandTask,
  type CommandOutputChunk,
} from './types.ts'

// 活动终端需要随时读屏。剩余名额缓存已结束的终端，淘汰后仍能读取文本日志。
const MAX_CACHED_SCREENS = 16

/** 后台命令的小型磁盘层：manifest 原子更新、日志追加与会话级清理集中在这里。 */
export class CommandTaskStorage {
  private readonly root: string
  private readonly sessionsRoot: string
  private readonly screens = new Map<string, TerminalScreen>()

  constructor(root: string, sessionsRoot = root) {
    this.root = root
    this.sessionsRoot = sessionsRoot
  }

  nextId(sessionId: string) {
    return nextToolId(this.sessionDir(sessionId, this.sessionsRoot), 'C')
  }

  async initialize(): Promise<void> {
    await mkdir(this.root, { recursive: true })
  }

  async loadAll(): Promise<PersistedCommandTask[]> {
    const result: PersistedCommandTask[] = []
    const sessionDirs = await readdir(this.root, { withFileTypes: true }).catch(() => [])
    for (const sessionDir of sessionDirs) {
      if (!sessionDir.isDirectory()) continue
      const dir = resolve(this.root, sessionDir.name)
      const files = await readdir(dir).catch(() => [])
      for (const file of files.filter((name) => name.endsWith('.json'))) {
        const parsed = await this.readManifest(resolve(dir, file))
        if (
          parsed &&
          file === `${parsed.id}.json` &&
          this.sessionDir(parsed.sessionId) === dir
        ) {
          // 活动任务的 manifest 不逐块重写；崩溃恢复以实际落盘长度恢复读取游标。
          const size = await stat(this.outputPath(parsed)).then(info => info.size, () => parsed.outputBytes)
          result.push({ ...parsed, outputBytes: size })
        }
      }
    }
    return result
  }

  async createOutput(
    task: Pick<PersistedCommandTask, 'sessionId' | 'id' | 'tty' | 'outputBytes'>,
    onWrite: (bytes: number) => void,
  ): Promise<Writable> {
    await mkdir(this.sessionDir(task.sessionId), { recursive: true })
    const path = this.outputPath(task)
    const screen = task.tty ? new (await import('./terminal-screen.ts')).TerminalScreen() : undefined
    const handle = await open(path, 'wx', 0o600).catch(async error => {
      await screen?.dispose()
      throw error
    })
    if (screen) {
      if (this.screens.size >= MAX_CACHED_SCREENS) {
        const oldest = [...this.screens].find(([, cached]) => cached.closed)
        if (oldest) this.screens.delete(oldest[0])
      }
      this.screens.set(path, screen)
    }
    let pending: Promise<void> | undefined
    const append = async (chunk: Buffer | string) => {
      if (!screen) {
        await handle.writeFile(chunk)
        onWrite(Buffer.byteLength(chunk))
        return
      }
      const raw = chunk.toString()
      const { text, redrawn } = screen.decode(raw)
      if (text) await handle.writeFile(text)
      // 只发布已落盘的数据。即使只有清屏等控制序列，终端也要更新。
      const bytes = Buffer.byteLength(text)
      const drain = screen.write(raw, redrawn, task.outputBytes + bytes)
      if (bytes) onWrite(bytes)
      await drain
    }
    return new Writable({
      decodeStrings: !screen,
      // writeFile 结算后才交付游标与 drain；pipe 的背压限制待写队列。
      write(chunk: Buffer | string, _encoding, callback) {
        pending = append(chunk)
        pending.then(() => callback(), callback)
      },
      destroy(error, callback) {
        void Promise.allSettled([pending]).then(async () => {
          await Promise.all([screen?.dispose(), handle.close()])
        }).then(() => callback(error), callback)
      },
    })
  }

  screen(task: Pick<PersistedCommandTask, 'sessionId' | 'id'>) {
    return this.screens.get(this.outputPath(task))
  }

  async readOutput(
    task: Pick<PersistedCommandTask, 'sessionId' | 'id' | 'outputBytes' | 'tty'>,
    options: { offset: number; maxBytes: number; endOffset?: number; latest?: boolean; sinceRevision?: number },
  ): Promise<Omit<CommandOutputChunk, 'task'>> {
    const { offset, maxBytes, endOffset, latest, sinceRevision } = options
    const path = this.outputPath(task)
    // 在任何异步文件操作前一起取画面和已提交的字节位置。
    const committed = task.outputBytes
    const remaining = committed - offset
    const screen = latest ? await this.screens.get(path)?.snapshot(offset, maxBytes, sinceRevision) : undefined
    // 屏幕预览能容纳完整结果时，无需逐页回放中间帧。显式指定字节位置仍能逐页回看。
    if (screen && (screen.alternate || (screen.redrawn && (remaining === 0 || remaining > maxBytes)))) {
      return {
        output: '', preview: terminalPreview('', screen, false),
        offset, nextOffset: committed, hasMore: false, partialLine: false,
      }
    }
    const available = Math.min((await stat(path)).size, committed)
    const size = Math.min(available, endOffset ?? Infinity)
    const safeOffset = Math.min(offset, size)
    if (safeOffset === size) return { output: '', offset: size, nextOffset: size, hasMore: false, partialLine: false }

    const handle = await open(path, 'r')
    try {
      // 任意 offset 也不能从 UTF-8 字符中间解码；最多向前对齐三个字节。
      const position = Math.max(0, safeOffset - 3)
      // 多看截止位置的一个字节，避免把截断的 UTF-8 字符当成完整内容。
      const buffer = Buffer.alloc(Math.min(available - position, size - position + 1, maxBytes + 6))
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, position)
      let start = safeOffset - position
      while (start > 0 && (buffer[start]! & 0xc0) === 0x80) start--
      let end = Math.min(bytesRead, size - position, start + maxBytes)
      if (position + end === endOffset && (buffer[end]! & 0xc0) === 0x80) {
        throw new Error('endOffset 位于 UTF-8 字符中间，请使用完整字符边界或之前返回的 nextOffset')
      }
      while (end < bytesRead && (buffer[end]! & 0xc0) === 0x80) end--
      // 优先完整行；超长单行仍可按字符边界前进，不跳过任何已保存的内容。
      if (position + end < size) {
        const newline = buffer.lastIndexOf(0x0a, end - 1)
        if (newline >= start) end = newline + 1
      }
      const nextOffset = position + end
      const bytes = buffer.subarray(start, end)
      const output = bytes.toString('utf-8')
      const continuesCRLF = buffer[start - 1] === 0x0d && bytes[0] === 0x0a
      const preview = task.tty ? terminalPreview(output, nextOffset === committed ? screen : undefined, continuesCRLF) : undefined
      return {
        output,
        ...(preview !== undefined && preview !== output ? { preview } : {}),
        offset: position + start,
        nextOffset,
        hasMore: nextOffset < size,
        partialLine: (position + start > 0 && buffer[start - 1] !== 0x0a)
          || (nextOffset < size && buffer[end - 1] !== 0x0a),
      }
    } finally {
      await handle.close()
    }
  }

  async persist(task: PersistedCommandTask): Promise<void> {
    const data = JSON.stringify(persistedCommandTaskSchema.parse(task), null, 2)
    const target = this.manifestPath(task)
    const temporary = `${target}.${crypto.randomUUID()}.tmp`
    await writeFile(temporary, data)
    try {
      await rename(temporary, target)
    } catch (error) {
      if (!isWindowsReplaceError(error)) throw error
      // Windows 的 rename 不能稳定覆盖现有文件；copyFile 可替换目标，临时文件仍确保内容先完整落盘。
      await copyFile(temporary, target)
      await rm(temporary, { force: true })
    }
  }

  async removeTask(task: Pick<PersistedCommandTask, 'sessionId' | 'id'>): Promise<void> {
    this.screens.delete(this.outputPath(task))
    await Promise.all([
      rm(this.manifestPath(task), { force: true }),
      rm(this.outputPath(task), { force: true }),
    ])
  }

  async removeSession(sessionId: string): Promise<void> {
    const dir = this.sessionDir(sessionId)
    for (const path of this.screens.keys()) if (dirname(path) === dir) this.screens.delete(path)
    await rm(dir, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 100,
    })
  }

  markHistoryPruned(sessionId: string): Promise<void> {
    return writeFile(resolve(this.sessionDir(sessionId), '.history-pruned'), '', { flag: 'a' })
  }

  async hasPrunedHistory(sessionId: string): Promise<boolean> {
    try {
      await stat(resolve(this.sessionDir(sessionId), '.history-pruned'))
      return true
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return false
      throw error
    }
  }

  private async readManifest(path: string): Promise<PersistedCommandTask | null> {
    try {
      const parsed = persistedCommandTaskSchema.safeParse(JSON.parse(await readFile(path, 'utf-8')))
      return parsed.success ? parsed.data : null
    } catch {
      return null
    }
  }

  private sessionDir(sessionId: string, root = this.root): string {
    return resolve(root, sessionId.replace(/[^a-zA-Z0-9_-]/g, '-'))
  }

  private manifestPath(task: Pick<PersistedCommandTask, 'sessionId' | 'id'>): string {
    return resolve(this.sessionDir(task.sessionId), `${task.id}.json`)
  }

  private outputPath(task: Pick<PersistedCommandTask, 'sessionId' | 'id'>): string {
    return resolve(this.sessionDir(task.sessionId), `${task.id}.log`)
  }
}

function isWindowsReplaceError(error: unknown): boolean {
  if (process.platform !== 'win32' || !(error instanceof Error)) return false
  return 'code' in error && (error.code === 'EPERM' || error.code === 'EEXIST')
}
