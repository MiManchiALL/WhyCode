import { finished } from 'node:stream/promises'
import { captureCommandOutput } from '../run-command/output.ts'
import { commandLaunchMessage } from '../run-command/launch-error.ts'
import { localWorkspaceIO, type WorkspaceIO } from '../../workspace/io.ts'
import { stopWorkspaceProcess, type WorkspaceProcess, type WorkspaceStopResult } from '../../workspace/process.ts'
import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from 'node:child_process'
import type { Writable } from 'node:stream'
import { compactBackgroundTaskText } from './list.ts'
import { DEFAULT_READ_BYTES, MANAGE_COMMAND_TOOL_NAME, MAX_RETAINED_TERMINAL_TASKS } from './constants.ts'
import {
  isCommandTaskActive,
  type BackgroundTaskState,
  type BackgroundTaskSummary,
  type CommandOutputChunk,
  type CommandTaskSnapshot,
  type CommandTaskStatus,
  type CommandTaskTerminalNotification,
  type PersistedCommandTask,
} from './types.ts'
import { CommandTaskStorage } from './storage.ts'
import { shellCommand, type CommandShell } from '../../workspace/shell.ts'
import type { ForegroundCommand } from '../run-command/foreground.ts'
import { ToolResultError } from '../tool.ts'

const MAX_RUNNING_COMMANDS = 16
const PROCESS_CLOSE_GRACE_MS = 2_000
const MAX_BACKGROUND_TASK_LABEL_CHARS = 500
const MAX_BACKGROUND_TASK_DETAIL_CHARS = 240

type CommandStopRequest = { source: 'model'; detail?: string } | { source: 'user' }
type CommandStopReason = CommandStopRequest | { source: 'removed' | 'timeout' | 'shutdown' | 'output-error' }
const COMMAND_STOP_DETAILS: Record<CommandStopReason['source'], string> = {
  model: '模型主动停止',
  user: '用户主动停止',
  timeout: '后台命令超时，已请求终止进程树',
  shutdown: '应用退出时已终止',
  removed: '服务器已从会话移除',
  'output-error': '日志保存失败，已请求停止后台命令',
}

interface OutputReader {
  wake?: () => void
  wakeAt: number
}

interface LiveCommandTask extends PersistedCommandTask {
  child?: ChildProcess | WorkspaceProcess
  timeout?: ReturnType<typeof setTimeout>
  stopReason?: CommandStopReason
  outputError?: Error
  terminalPersisted?: boolean
  outputDone: Promise<void | string>
  persistTail: Promise<void>
  finishPromise?: Promise<void>
  stopPromise?: Promise<void>
  readers: Set<OutputReader>
  notification?: 'pending' | 'delivered'
}

export interface CommandStartInput {
  server?: CommandTaskSnapshot['server']
  workspaceIO?: WorkspaceIO
  sessionId: string
  command: string
  shell?: CommandShell
  cwd: string
  timeoutMs?: number
  tty?: boolean
}

export interface CommandSessionManagerOptions {
  sessionsRoot?: string
  onBackgroundTaskTerminal?: (notification: CommandTaskTerminalNotification) => void
  onBackgroundTasksChanged?: (state: BackgroundTaskState) => void
}

/**
 * 宿主级后台命令管理器。任务按会话隔离，但管理器跨 AgentSession 存活，
 * 因而切换对话不会丢进程；重启只恢复日志与终态，不尝试附着到未知旧进程。
 */
export class CommandSessionManager {
  private readonly tasks = new Map<string, LiveCommandTask>()
  private readonly starting = new Set<{ sessionId: string }>()
  private readonly storage: CommandTaskStorage
  private initialized = false
  private initialization: Promise<void> | null = null
  private readonly onBackgroundTaskTerminal?: CommandSessionManagerOptions['onBackgroundTaskTerminal']
  private readonly onBackgroundTasksChanged?: CommandSessionManagerOptions['onBackgroundTasksChanged']
  private backgroundTaskRevision = 0

  constructor(storageRoot: string, options: CommandSessionManagerOptions = {}) {
    this.storage = new CommandTaskStorage(storageRoot, options.sessionsRoot)
    this.onBackgroundTaskTerminal = options.onBackgroundTaskTerminal
    this.onBackgroundTasksChanged = options.onBackgroundTasksChanged
  }

  async initialize(): Promise<void> {
    if (this.initialized) return
    this.initialization ??= this.loadPersistedTasks()
    try {
      await this.initialization
      this.initialized = true
    } catch (error) {
      this.initialization = null
      throw error
    }
  }

  private async loadPersistedTasks(): Promise<void> {
    await this.storage.initialize()
    const sessionIds = new Set<string>()
    for (const persisted of await this.storage.loadAll()) {
      const task = this.hydrate(persisted)
      this.tasks.set(this.key(task.sessionId, task.id), task)
      sessionIds.add(task.sessionId)
      if (isCommandTaskActive(task.status)) {
        task.status = 'interrupted'
        task.endedAt = new Date().toISOString()
        task.failureReason = '上次应用异常退出，原进程无法安全重连'
        await this.persist(task)
        task.terminalPersisted = true
      }
    }
    for (const sessionId of sessionIds) await this.pruneTerminalTasks(sessionId)
  }

  async start(input: CommandStartInput): Promise<CommandTaskSnapshot> {
    const io = input.workspaceIO ?? localWorkspaceIO
    if (input.tty && !io.spawnPty) throw new Error('当前工作区不支持交互式终端')
    await this.initialize()

    const cwd = io.path.resolve(input.cwd)
    const reservation = { sessionId: input.sessionId }
    this.reserveStart(reservation)
    let task: LiveCommandTask
    let output: Writable
    try {
      task = await this.createTask({ ...input, cwd })
      output = await this.prepareOutput(task)
      this.tasks.set(this.key(input.sessionId, task.id), task)
    } finally {
      this.starting.delete(reservation)
    }

    let child: ChildProcessWithoutNullStreams | WorkspaceProcess
    try {
      const command = shellCommand(io, input.command, 'pipe', input.shell)
      // 准备日志时可能发生重连，按实际启动时的连接取终端，不能改用管道或重发命令。
      const launch = input.tty ? io.spawnPty : io.spawn
      if (input.tty && !launch) throw new Error('当前工作区不支持交互式终端')
      task.startedAt = new Date().toISOString()
      if (launch) child = launch(command, cwd)
      else {
        child = spawn(command.file, command.args, {
          cwd, windowsHide: true, detached: process.platform !== 'win32',
          env: { ...process.env, NO_COLOR: '1', PAGER: 'cat', GIT_PAGER: 'cat' },
        })
      }
    } catch (error) {
      task.outputDone = finished(output, { cleanup: true }).catch(error => {
        task.outputError = error instanceof Error ? error : new Error(String(error))
      })
      output.end()
      await this.finish(task, 'failed', null, `启动失败：${await commandLaunchMessage(error, io, cwd)}`)
      return this.snapshot(task)
    }
    // stdin 关闭只取消交互能力，不代表进程结束；写入回调把错误交还当前工具调用。
    void finished(child.stdin, { cleanup: true }).catch(() => this.notify(task))
    const onClose = this.watchCommand(task, child, captureCommandOutput([child.stdout, child.stderr], output))

    const launchError = await new Promise<Error | null>((done) => {
      // 远端和 PTY 可以在同一轮同步发出 error 和 close，不能让空退出码盖掉启动原因。
      const failed = (error: Error) => {
        child.off('close', onClose)
        done(error)
      }
      child.once('spawn', () => {
        child.off('error', failed)
        done(null)
      })
      child.once('error', failed)
    })
    if (launchError) {
      await this.trackFinish(task, async () =>
        this.finish(task, 'failed', null, `启动失败：${await commandLaunchMessage(launchError, io, cwd)}`),
      )
      return this.snapshot(task)
    }
    this.watchRunningProcess(task, child, input.timeoutMs)
    try {
      await this.persist(task)
    } catch (error) {
      // 没有可靠 manifest 就不能把进程交给后台；先清理进程树，避免生成无法管理的孤儿。
      await this.stopTask(task, { source: 'shutdown' }).catch(() => undefined)
      this.tasks.delete(this.key(task.sessionId, task.id))
      await this.storage.removeTask(task).catch(() => undefined)
      throw error
    }

    if (task.status === 'running') this.publishBackgroundTasks(task.sessionId)

    return this.snapshot(task)
  }

  /** 前台在准备期间继续拥有进程，交接前的取消、超时和退出仍由前台处理。 */
  async adopt(input: ForegroundCommand & { sessionId: string }): Promise<CommandTaskSnapshot | undefined> {
    await this.initialize()
    const reservation = { sessionId: input.sessionId }
    if (!this.reserveStart(reservation, true)) return
    let task: LiveCommandTask | undefined
    let ready: Promise<void> | undefined
    let output: Writable | undefined
    try {
      task = await this.createTask(input)
      output = await this.prepareOutput(task)
      await this.persist(task)
      const capture = input.transfer(output)
      if (!capture) return
      ready = capture.ready
      this.watchCommand(task, input.child, capture.done)
      this.watchRunningProcess(task, input.child, input.timeoutMs)
      this.tasks.set(this.key(task.sessionId, task.id), task)
    } finally {
      this.starting.delete(reservation)
      if (output && task && !task.child) {
        await finished(output.end(), { cleanup: true })
        await this.storage.removeTask(task)
      }
    }
    // 交接确认失败也会使日志管道失败，通过同一个停止流程结算并保留任务 ID。
    if (ready) await ready.catch(async () => {
      await task.outputDone
      // 两个操作的失败由 runDetached 记录，不能再抛回已交接的前台。
      await Promise.allSettled([task.stopPromise, task.finishPromise])
    })
    if (isCommandTaskActive(task.status)) task.notification = 'pending'
    this.publishBackgroundTasks(task.sessionId)
    return this.snapshot(task)
  }

  private async createTask(input: CommandStartInput & { startedAt?: string }): Promise<LiveCommandTask> {
    return this.hydrate({
      schemaVersion: 1,
      id: await this.storage.nextId(input.sessionId),
      sessionId: input.sessionId,
      ...(input.server && { server: input.server }),
      command: input.command,
      cwd: input.cwd,
      ...(input.tty ? { tty: true } : {}),
      status: 'running',
      startedAt: input.startedAt ?? new Date().toISOString(),
      outputBytes: 0,
    })
  }

  private async prepareOutput(task: LiveCommandTask) {
    if (await this.pruneTerminalTasks(task.sessionId)) this.publishBackgroundTasks(task.sessionId)
    return this.storage.createOutput(task, bytes => {
      task.outputBytes += bytes
      this.notify(task)
    })
  }

  private watchCommand(task: LiveCommandTask, child: ChildProcess | WorkspaceProcess, capture: Promise<void | string>) {
    task.child = child
    task.outputDone = capture.catch(error => {
      task.outputError = error instanceof Error ? error : new Error(String(error))
      this.runDetached(task, this.stopTask(task, { source: 'output-error' }))
    })
    const onClose = (code: number | null) => {
      // 停止请求需同时结算进程树终止结果；close 不能抢先宣布成功或丢掉失败诊断。
      if (task.status === 'stopping') return
      this.runDetached(task, this.trackFinish(task, () => this.finishFromClose(task, code)))
    }
    child.once('close', onClose)
    return onClose
  }

  private watchRunningProcess(task: LiveCommandTask, child: ChildProcess | WorkspaceProcess, timeoutMs?: number) {
    child.on('error', (error) => {
      this.runDetached(
        task,
        this.trackFinish(task, () =>
          this.finish(task, 'failed', child.exitCode, `进程错误：${error.message}`),
        ),
      )
    })
    if (timeoutMs && task.status === 'running') {
      const remaining = timeoutMs - (Date.now() - Date.parse(task.startedAt))
      task.timeout = setTimeout(
        () => this.runDetached(task, this.stopTask(task, { source: 'timeout' })),
        Math.max(0, remaining),
      )
      task.timeout.unref()
    }
  }

  async readOutput(
    sessionId: string,
    taskId: string,
    position: number | { latestFrom: number; sinceRevision?: number } = 0,
    maxBytes = DEFAULT_READ_BYTES,
    wait: number | { collectMs: number; endOffset?: number } = 0,
    abortSignal?: AbortSignal,
  ): Promise<CommandOutputChunk> {
    const task = await this.getOwnedTask(sessionId, taskId)
    abortSignal?.throwIfAborted()
    // 读取者一直登记到日志与终态一并返回；只唤醒等待者还不代表结果已交付。
    const offset = typeof position === 'number' ? position : position.latestFrom
    const endOffset = typeof wait === 'number' ? undefined : wait.endOffset
    const latest = task.tty && typeof position !== 'number' && endOffset === undefined ? position : undefined
    const waitMs = typeof wait === 'number' ? wait : wait.collectMs
    const wakeAt = typeof wait === 'number' ? offset + 1 : Math.min(offset + maxBytes, endOffset ?? Infinity)
    const reader: OutputReader = { wakeAt }
    task.readers.add(reader)
    const release = () => {
      reader.wake?.()
      task.readers.delete(reader)
      this.emitTerminalNotification(task)
    }
    abortSignal?.addEventListener('abort', release, { once: true })
    try {
      if (waitMs > 0 && offset !== endOffset && isCommandTaskActive(task.status)) {
        const deadline = Date.now() + waitMs
        if (task.outputBytes < wakeAt) await this.waitForChange(reader, waitMs)
        // 刷新进度就可能写满日志页。等待期间若转为普通滚动输出，应立即交付。
        while (latest && typeof wait !== 'number' && task.outputBytes >= wakeAt) {
          const bytes = task.outputBytes
          if (!await this.storage.screen(task)?.usesScreen(offset)) break
          const remaining = deadline - Date.now()
          if (remaining <= 0 || abortSignal?.aborted || !isCommandTaskActive(task.status)) break
          // 等待 xterm 解析时已有新输出，就直接判断这批数据。
          if (task.outputBytes === bytes) await this.waitForChange(reader, remaining)
        }
      }
      abortSignal?.throwIfAborted()
      const chunk = await this.storage.readOutput(task, {
        offset, maxBytes, endOffset, latest: !!latest, sinceRevision: latest?.sinceRevision,
      })
      abortSignal?.throwIfAborted()
      const snapshot = this.snapshot(task)
      if (!isCommandTaskActive(snapshot.status)) task.notification = 'delivered'
      // 读取文件期间可能继续落盘甚至结束；hasMore 必须与一并返回的最新状态一致。
      return { task: snapshot, ...chunk, hasMore: chunk.nextOffset < Math.min(snapshot.outputBytes, endOffset ?? Infinity) }
    } finally {
      abortSignal?.removeEventListener('abort', release)
      release()
    }
  }

  /** 已结束的命令由 RunCommand 直接交付，只有仍在运行的任务需要后续通知。 */
  async armTerminalNotification(sessionId: string, taskId: string): Promise<CommandTaskSnapshot> {
    const task = await this.getOwnedTask(sessionId, taskId)
    if (isCommandTaskActive(task.status)) task.notification = 'pending'
    return this.snapshot(task)
  }

  async writeInput(
    sessionId: string,
    taskId: string,
    input: string,
    closeAfterWrite = false,
    abortSignal?: AbortSignal,
  ): Promise<{ task: CommandTaskSnapshot; offset: number; revision?: number }> {
    const task = await this.getOwnedTask(sessionId, taskId)
    abortSignal?.throwIfAborted()
    if (task.status !== 'running' || !task.child?.stdin?.writable) {
      const detail = task.status === 'interrupted' ? '已中断，无法重新连接' : `已不接受输入（状态：${task.status}）`
      const hint = isCommandTaskActive(task.status) ? '' : '，仍可用 read 查看旧任务日志'
      throw new ToolResultError(`后台命令${detail}${hint}。`)
    }
    if (task.tty && closeAfterWrite) throw new Error('交互终端不能单独关闭输入，请发送程序的退出命令或使用 stop')
    // 响应可能在写入回调之前落盘，回读起点必须在提交输入之前取。
    const offset = task.outputBytes
    const revision = task.tty ? this.storage.screen(task)?.currentRevision : undefined
    const stdin = task.child.stdin
    await new Promise<void>((done, reject) => {
      const complete = (error?: Error | null) => {
        abortSignal?.removeEventListener('abort', onAbort)
        stdin.off('close', onClose)
        stdin.off('error', complete)
        if (error) reject(error)
        else done()
      }
      const onClose = () => complete(new Error('标准输入已关闭，无法确认本次输入是否完整写入'))
      const onAbort = () => complete(new Error('输入等待已取消；已提交的内容可能已被进程接收，请先查看输出，不要直接重发', { cause: abortSignal?.reason }))
      stdin.once('close', onClose)
      stdin.once('error', complete)
      abortSignal?.addEventListener('abort', onAbort, { once: true })
      if (closeAfterWrite) stdin.end(input, complete)
      else stdin.write(input, complete)
    })
    return { task: this.snapshot(task), offset, revision }
  }

  /** 来源由工具或宿主入口指定，不能从停止说明推断。 */
  async stop(sessionId: string, taskId: string, reason: CommandStopRequest): Promise<CommandTaskSnapshot> {
    const task = await this.getOwnedTask(sessionId, taskId)
    await this.stopTask(task, reason)
    return this.snapshot(task)
  }

  async list(sessionId: string): Promise<CommandTaskSnapshot[]> {
    await this.initialize()
    return [...this.tasks.values()]
      .filter((task) => task.sessionId === sessionId)
      .sort(compareBackgroundTasks)
      .map((task) => this.snapshot(task))
  }

  hasPrunedHistory(sessionId: string): Promise<boolean> {
    return this.storage.hasPrunedHistory(sessionId)
  }

  async backgroundTasks(sessionId: string): Promise<BackgroundTaskState> {
    await this.initialize()
    return this.backgroundTaskState(sessionId)
  }

  async taskOwner(sessionId: string, taskId: string) {
    return (await this.getOwnedTask(sessionId, taskId)).server
  }

  async stopSession(sessionId: string, target?: string): Promise<void> {
    await this.initialize()
    const owned = [...this.tasks.values()].filter(task =>
      task.sessionId === sessionId && (!target || task.server?.target === target))
    await Promise.all(
      owned
        .filter((task) => isCommandTaskActive(task.status))
        .map((task) => this.stopTask(task, { source: target ? 'removed' : 'shutdown' })),
    )
    await Promise.all(owned.map((task) => this.settleTask(task)))
  }

  async removeSession(sessionId: string): Promise<void> {
    await this.stopSession(sessionId)
    const hadTasks = [...this.tasks.values()].some((task) => task.sessionId === sessionId)
    for (const task of [...this.tasks.values()]) {
      if (task.sessionId === sessionId) this.tasks.delete(this.key(sessionId, task.id))
    }
    await this.storage.removeSession(sessionId)
    if (hadTasks) this.publishBackgroundTasks(sessionId)
  }

  async shutdown(): Promise<void> {
    await this.initialize()
    const tasks = [...this.tasks.values()]
    await Promise.all(
      tasks
        .filter((task) => isCommandTaskActive(task.status))
        .map((task) => this.stopTask(task, { source: 'shutdown' })),
    )
    await Promise.all(tasks.map((task) => this.settleTask(task)))
  }

  private reserveStart(task: { sessionId: string }, automatic = false): boolean {
    const active = [...this.tasks.values()].filter(item => isCommandTaskActive(item.status))
    if (active.length + this.starting.size >= MAX_RUNNING_COMMANDS) {
      if (automatic) return false
      const owned = [...active, ...this.starting].filter(item => item.sessionId === task.sessionId).length
      const hint = owned > 0
        ? `当前会话占用 ${owned} 个。可用 ${MANAGE_COMMAND_TOOL_NAME} 的 list 查看任务，停止不再需要的任务后重试。`
        : '全部由其他会话占用。可等待名额释放或使用前台命令。'
      throw new Error(`后台命令已达到全局上限 ${MAX_RUNNING_COMMANDS}，${hint}`)
    }
    this.starting.add(task)
    return true
  }

  private async getOwnedTask(sessionId: string, taskId: string): Promise<LiveCommandTask> {
    await this.initialize()
    const task = this.tasks.get(this.key(sessionId, taskId))
    if (!task) throw new Error('当前会话不存在该后台命令，可用 list 查看保留的任务。')
    return task
  }

  private async finishFromClose(task: LiveCommandTask, code: number | null): Promise<void> {
    task.stopReason = undefined
    const signal = task.child?.signalCode
    if (signal) return this.finish(task, 'failed', null, `进程因信号 ${signal} 退出`)
    await this.finish(task, code === 0 ? 'completed' : 'failed', code, code === 0 ? undefined : `退出码 ${code}`)
  }

  private stopTask(
    task: LiveCommandTask,
    reason: CommandStopReason,
  ): Promise<void> {
    if (task.stopPromise) return task.stopPromise
    if (!isCommandTaskActive(task.status)) return task.finishPromise ?? Promise.resolve()
    task.stopPromise = this.performStop(task, reason).finally(() => { task.stopPromise = undefined })
    return task.stopPromise
  }

  private async performStop(
    task: LiveCommandTask,
    reason: CommandStopReason,
  ): Promise<void> {
    const child = task.child
    // exit 可先于 close 到达，此时保留进程自己的结果并等待剩余输出。
    const exited = child && (child.exitCode !== null || child.signalCode !== null)
    if (exited) {
      if (!task.finishPromise) await waitForProcessClose(child)
      if (task.finishPromise) return task.finishPromise
      if (!child.stdout?.readable && !child.stderr?.readable) {
        return this.trackFinish(task, () => this.finishFromClose(task, child.exitCode))
      }
    }
    task.stopReason = reason
    task.status = 'stopping'
    this.publishBackgroundTasks(task.sessionId)
    let stopResult: WorkspaceStopResult = false
    if (exited) {
      // 后代可长期持有管道。根进程退出后不再以旧 PID 杀树，关闭读端并明确标记未确认。
      for (const stream of [child.stdout, child.stderr]) {
        if (stream?.readable) stream.destroy(new Error('根进程退出后输出管道仍未关闭'))
      }
    } else if (child) {
      stopResult = await stopWorkspaceProcess(child).catch(() => false)
    }
    if (child && child.exitCode === null && child.signalCode === null) {
      await waitForProcessClose(child)
    }
    if (!isCommandTaskActive(task.status)) {
      await task.finishPromise
      return
    }
    if (!child || (child.exitCode === null && child.signalCode === null)) {
      task.stopReason = undefined
      task.status = 'running'
      this.publishBackgroundTasks(task.sessionId)
      throw new Error('未能确认后台命令已停止，请重试')
    }
    // 主动关闭终端后仍可能收到根进程的退出码 0，不能据此判定为自然完成。
    if (!exited && stopResult === false && child.exitCode === 0) {
      await this.trackFinish(task, () => this.finishFromClose(task, 0))
      return
    }
    const status: CommandTaskStatus = reason.source === 'timeout' || reason.source === 'output-error' ? 'failed' : 'stopped'
    const label = commandStopDetail(reason)
    await this.trackFinish(task, () =>
      this.finish(
        task,
        status,
        task.child?.exitCode ?? null,
        stopResult === true ? label : `${label}；未能确认全部子进程均已终止`,
      ),
    )
  }

  private async finish(
    task: LiveCommandTask,
    status: CommandTaskStatus,
    exitCode: number | null,
    failureReason?: string,
  ): Promise<void> {
    if (!isCommandTaskActive(task.status)) return
    const cleanupWarning = await task.outputDone
    task.status = task.outputError && status === 'completed' ? 'failed' : status
    task.exitCode = exitCode
    task.endedAt = new Date().toISOString()
    task.failureReason = [failureReason, task.outputError ? `输出日志不完整：${task.outputError.message}` : undefined, cleanupWarning]
      .filter(Boolean)
      .join('；') || undefined
    if (task.timeout) clearTimeout(task.timeout)
    task.child = undefined
    await this.persist(task)
    task.terminalPersisted = true
    await this.pruneTerminalTasks(task.sessionId)
    this.notify(task)
    this.publishBackgroundTasks(task.sessionId)
    this.emitTerminalNotification(task)
  }

  private emitTerminalNotification(task: LiveCommandTask): void {
    if (
      task.notification === 'delivered'
      || !task.terminalPersisted
      || task.readers.size > 0
      || (!task.notification && task.stopReason?.source !== 'user')
      || !this.onBackgroundTaskTerminal
      || (task.status !== 'completed' && task.status !== 'failed' && task.status !== 'stopped')
      || task.stopReason?.source === 'model'
      || task.stopReason?.source === 'shutdown'
      || task.stopReason?.source === 'removed'
    ) return
    task.notification = 'delivered'
    this.onBackgroundTaskTerminal({
      task: this.snapshot(task),
    })
  }

  private waitForChange(
    reader: OutputReader,
    waitMs: number,
  ): Promise<void> {
    return new Promise((done) => {
      const complete = () => {
        clearTimeout(timeout)
        reader.wake = undefined
        done()
      }
      const timeout = setTimeout(complete, waitMs)
      reader.wake = complete
    })
  }

  private notify(task: LiveCommandTask): void {
    for (const reader of task.readers) {
      if (task.outputBytes >= reader.wakeAt || !isCommandTaskActive(task.status)) reader.wake?.()
    }
  }

  private runDetached(task: LiveCommandTask, operation: Promise<void>): void {
    void operation.catch((error) => {
      const message = error instanceof Error ? error.message : String(error)
      task.failureReason = `${task.failureReason ? `${task.failureReason}；` : ''}后台任务操作失败：${message}`
      this.notify(task)
      this.publishBackgroundTasks(task.sessionId)
    })
  }

  private trackFinish(task: LiveCommandTask, operation: () => Promise<void>): Promise<void> {
    task.finishPromise ??= operation()
    return task.finishPromise
  }

  private async settleTask(task: LiveCommandTask): Promise<void> {
    await task.finishPromise
    await task.outputDone
    await task.persistTail
  }

  private snapshot(task: LiveCommandTask): CommandTaskSnapshot {
    return {
      schemaVersion: 1,
      id: task.id,
      sessionId: task.sessionId,
      command: task.command,
      ...(task.server && { server: { ...task.server } }),
      cwd: task.cwd,
      ...(task.tty ? { tty: task.tty } : {}),
      status: task.status,
      startedAt: task.startedAt,
      ...(task.endedAt ? { endedAt: task.endedAt } : {}),
      ...(task.exitCode !== undefined ? { exitCode: task.exitCode } : {}),
      ...(task.failureReason ? { failureReason: task.failureReason } : {}),
      outputBytes: task.outputBytes,
      canWrite: task.status === 'running' && Boolean(task.child?.stdin?.writable),
    }
  }

  private hydrate(persisted: PersistedCommandTask): LiveCommandTask {
    return {
      ...persisted,
      terminalPersisted: !isCommandTaskActive(persisted.status),
      outputDone: Promise.resolve(),
      persistTail: Promise.resolve(),
      readers: new Set(),
    }
  }

  private async persist(task: LiveCommandTask): Promise<void> {
    const snapshot = this.snapshot(task)
    const write = task.persistTail.then(() => this.storage.persist(snapshot))
    task.persistTail = write.catch(() => undefined)
    await write
  }

  private async pruneTerminalTasks(sessionId: string): Promise<boolean> {
    const terminal = [...this.tasks.values()]
      .filter((task) => task.sessionId === sessionId && task.terminalPersisted)
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
    let removedTask = false
    for (const task of terminal.slice(MAX_RETAINED_TERMINAL_TASKS)) {
      await this.storage.removeTask(task)
      if (!removedTask) await this.storage.markHistoryPruned(sessionId)
      this.tasks.delete(this.key(sessionId, task.id))
      removedTask = true
    }
    return removedTask
  }

  private backgroundTaskState(sessionId: string): BackgroundTaskState {
    const tasks = [...this.tasks.values()]
      .filter((task) => task.sessionId === sessionId)
      .sort(compareBackgroundTasks)
      .map((task): BackgroundTaskSummary => ({
        id: task.id,
        sessionId: task.sessionId,
        kind: 'command',
        label: compactBackgroundTaskText([task.server?.label, task.tty && '交互终端', task.command].filter(Boolean).join(' · '), MAX_BACKGROUND_TASK_LABEL_CHARS),
        status: task.status,
        startedAt: task.startedAt,
        ...(task.endedAt ? { endedAt: task.endedAt } : {}),
        ...(task.failureReason
          ? { detail: compactBackgroundTaskText(task.failureReason, MAX_BACKGROUND_TASK_DETAIL_CHARS) }
          : {}),
      }))
    return { sessionId, revision: this.backgroundTaskRevision, tasks }
  }

  private publishBackgroundTasks(sessionId: string): void {
    if (!this.onBackgroundTasksChanged) return
    this.backgroundTaskRevision += 1
    this.onBackgroundTasksChanged(this.backgroundTaskState(sessionId))
  }

  private key(sessionId: string, taskId: string): string {
    return `${sessionId}:${taskId}`
  }
}

function commandStopDetail(reason: CommandStopReason): string {
  const label = COMMAND_STOP_DETAILS[reason.source]
  return reason.source === 'model' && reason.detail ? `${label}：${reason.detail}` : label
}

function compareBackgroundTasks(left: LiveCommandTask, right: LiveCommandTask): number {
  const leftRunning = isCommandTaskActive(left.status)
  const rightRunning = isCommandTaskActive(right.status)
  if (leftRunning !== rightRunning) return leftRunning ? -1 : 1
  if (leftRunning) return left.startedAt.localeCompare(right.startedAt)
  return (right.endedAt ?? right.startedAt).localeCompare(left.endedAt ?? left.startedAt)
}

function waitForProcessClose(child: ChildProcess | WorkspaceProcess): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer)
      child.off('close', done)
      child.off('error', done)
      resolve()
    }
    const timer = setTimeout(done, PROCESS_CLOSE_GRACE_MS)
    child.once('close', done)
    child.once('error', done)
  })
}
