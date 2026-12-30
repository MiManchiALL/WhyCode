import { spawn, type ChildProcess, type ChildProcessByStdio } from 'node:child_process'
import type { Readable, Writable } from 'node:stream'
import { turnAbortReason } from '../../session/interruption.ts'
import { TOOL_OUTCOME_UNKNOWN } from '../../session/tool-execution.ts'
import type { CapturedCommandOutput, CommandOutputTransfer, WorkspaceIO } from '../../workspace/io.ts'
import { stopWorkspaceProcess, type WorkspaceProcess } from '../../workspace/process.ts'
import { shellCommand, type ShellCommand } from '../../workspace/shell.ts'
import type { ToolContext, ToolResult } from '../tool.ts'
import type { ForegroundRunCommandInput } from './index.ts'
import { commandLaunchMessage } from './launch-error.ts'
import { CommandOutput, captureCommandOutput } from './output.ts'
import { COMMAND_PREVIEW_BYTES, COMMAND_PREVIEW_LINES, serializeCommandOutputResult } from './output-result.ts'

export const FOREGROUND_WAIT_MS = 120_000

export interface ForegroundCommand {
  server?: ToolContext['sshOwner']
  command: string
  cwd: string
  startedAt: string
  timeoutMs?: number
  child: ChildProcess | WorkspaceProcess
  transfer(output: Writable): CommandOutputTransfer | undefined
}

type HandoffReason = 'wait' | 'steer'
export type MoveToBackground = (command: ForegroundCommand, reason: HandoffReason) => Promise<ToolResult | undefined>

function spawnNonInteractiveCommand(
  command: ShellCommand,
  cwd: string,
): ChildProcessByStdio<null, Readable, Readable> {
  return spawn(command.file, command.args, {
    cwd,
    windowsHide: true,
    // POSIX 以独立进程组启动，停止时才能连同 shell 的后代一起终止。
    detached: process.platform !== 'win32',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

type StopReason = 'timeout' | 'abort' | 'output'

function stopMessage(reason: StopReason, timeoutMs: number | undefined, signal: AbortSignal) {
  if (reason === 'timeout') return `[命令超时（${timeoutMs}ms），已请求终止]`
  if (reason === 'output') return '[命令输出保存失败，已请求终止]'
  return turnAbortReason(signal) === 'user-cancel' ? '[用户已停止]' : '[应用关闭或进程中断，命令已停止]'
}

export async function executeForegroundCommand(
  input: ForegroundRunCommandInput,
  ctx: ToolContext,
  io: WorkspaceIO,
  moveToBackground?: MoveToBackground,
): Promise<ToolResult> {
  // 相对 cwd 按项目目录解析（与权限引擎判定基准一致），防 spawn 按进程目录解析造成错位。
  const cwd = io.path.resolve(ctx.projectDir, input.cwd ?? '.')
  const timeoutMs = input.timeoutMs ?? (moveToBackground ? undefined : FOREGROUND_WAIT_MS)
  const { abortSignal, steering } = ctx
  const canAutoTransfer = !!moveToBackground && (timeoutMs === undefined || timeoutMs > FOREGROUND_WAIT_MS)
  const canTransfer = canAutoTransfer || (!!moveToBackground && !!steering)
  const startedAt = new Date().toISOString()
  let remote: ReturnType<NonNullable<WorkspaceIO['captureCommand']>> | undefined
  let child: WorkspaceProcess | ReturnType<typeof spawnNonInteractiveCommand>
  try {
    const command = shellCommand(io, input.command, 'ignore', input.shell)
    remote = io.captureCommand?.(command, cwd, { directory: ctx.scratchDirectory,
      maxBytes: COMMAND_PREVIEW_BYTES, maxLines: COMMAND_PREVIEW_LINES, onProgress: ctx.onProgress, transferable: canTransfer })
    child = remote?.process ?? (io.spawn ? io.spawn(command, cwd) : spawnNonInteractiveCommand(command, cwd))
  } catch (error) {
    return { data: `[命令失败：${await commandLaunchMessage(error, io, input.cwd && cwd)}]`, isError: true }
  }
  const output = remote ? null : new CommandOutput(io, ctx.scratchDirectory, ctx.onProgress)
  let summary: CapturedCommandOutput | undefined
  let unconfirmedStop = false
  let outputError: Error | undefined
  let launchError: Error | undefined
  const streams = [child.stdout, child.stderr]
  const local = canTransfer && output ? output.captureForHandoff(streams) : undefined
  const transfer = remote?.transfer ?? local?.transfer
  const collecting = remote ? remote.result.then(value => {
    summary = value
    if (value.error) outputError = new Error(value.error)
  }) : local?.done ?? captureCommandOutput(streams, output!)
  let captured: Promise<void>
  let handoff: Promise<void> | undefined
  let handoffWarning: string | undefined
  const outcome = await new Promise<ToolResult | { suffix: string; isError: boolean }>((resolvePromise, rejectPromise) => {
    let done = false
    let stopping = false
    let foregroundWait: ReturnType<typeof setTimeout> | undefined
    const detach = () => {
      done = true
      clearTimeout(timeout)
      clearTimeout(foregroundWait)
      abortSignal.removeEventListener('abort', onAbort)
      if (steering) steering.onSteer = undefined
      // 远端启动回执可能晚于停止确认的期限。未确认时保留错误接收者直到 close。
      if (!unconfirmedStop) {
        child.off('close', onClose)
        child.off('error', onError)
      }
    }
    const finish = (suffix: string, isError: boolean) => {
      if (done) return
      detach()
      resolvePromise({ suffix, isError })
    }

    const requestStop = (reason: StopReason) => {
      if (done || stopping) return
      stopping = true
      void stopWorkspaceProcess(child)
        .catch(() => false)
        .then((stopResult) => {
          const treeStopped = stopResult === true
          const suffix = stopMessage(reason, timeoutMs, abortSignal)
          const warning = treeStopped ? '' : '\n[警告：未能确认全部子进程均已终止]'
          unconfirmedStop = !treeStopped
          if (!treeStopped) output?.destroy(new Error('未能确认命令停止，输出可能不完整'))
          finish(`${suffix}${warning}\n${TOOL_OUTCOME_UNKNOWN}\n`, true)
        })
    }
    const timeout = timeoutMs === undefined ? undefined : setTimeout(() => requestStop('timeout'), timeoutMs)
    const onAbort = () => requestStop('abort')
    abortSignal.addEventListener('abort', onAbort, { once: true })
    const onClose = (code: number | null) => {
      if (stopping) child.off('error', onError)
      else finish(code === 0 ? '' : `\n[退出码 ${code}]`, code !== 0)
    }
    const onError = (error: Error) => {
      if (stopping || done) return
      launchError = error
      finish('', true)
    }
    child.once('close', onClose)
    child.on('error', onError)

    const onOutputFailure = (error: unknown) => {
      outputError = error instanceof Error ? error : new Error(String(error))
      requestStop('output')
    }
    captured = collecting.catch(onOutputFailure)
    const tryHandoff = (reason: HandoffReason) => {
      if (stopping || done || handoff || !moveToBackground || !transfer) return
      handoff = moveToBackground({
        command: input.command, server: ctx.sshOwner, cwd, child, startedAt, timeoutMs,
        transfer(destination) {
          // 根进程 exit 后，子进程仍可持有输出管道。以 close 为交接截止点。
          if (done || stopping) return
          const capture = transfer(destination)
          detach()
          return capture
        },
      }, reason).then(result => {
        if (result) resolvePromise(result)
        else handoff = undefined // 名额已满，保留前台所有权，仍可在下次触发时交接。
      }, error => {
        if (done) return rejectPromise(error)
        // 接管前的任务准备失败不影响前台采集。交接后的日志错误由后台任务处理。
        handoff = undefined
        handoffWarning = `[转入后台失败，命令继续在前台运行：${error instanceof Error ? error.message : String(error)}]`
      })
    }
    if (canAutoTransfer && transfer) foregroundWait = setTimeout(() => tryHandoff('wait'), FOREGROUND_WAIT_MS)
    if (transfer && steering) steering.onSteer = () => tryHandoff('steer')
    // 远端命令与本地 ignore stdin 保持一致，不能等待无人提供的输入。
    child.stdin?.end()
    // AbortSignal 在监听器注册前已中止时不会补发事件，必须显式检查。
    if (abortSignal.aborted) requestStop('abort')
    else if (steering?.signal.aborted) tryHandoff('steer')
  })
  if ('data' in outcome) return outcome
  await handoff
  // 已确认退出后等日志排空。远端停止未获确认时，组件可能无法再交付日志终态。
  if (!remote || !unconfirmedStop) await captured!
  const isError = outcome.isError || !!outputError
  const suffix = launchError ? `[命令失败：${await commandLaunchMessage(launchError, io, input.cwd && cwd)}]` : outcome.suffix
  const diagnostic = [suffix, handoffWarning && `\n${handoffWarning}`, outputError && `[完整输出未保存：${outputError.message}]`,
    outputError && !outcome.suffix.includes(TOOL_OUTCOME_UNKNOWN) && TOOL_OUTCOME_UNKNOWN].filter(Boolean).join('\n')
  const preview = summary?.output ?? output?.preview() ?? ''
  const totalBytes = summary?.totalBytes ?? output?.totalBytes ?? 0
  const totalLines = summary?.totalLines ?? output?.totalLines ?? 0
  const fullOutputPath = unconfirmedStop ? undefined : summary?.fullOutputPath ?? output?.fullOutputPath
  const data = totalBytes > COMMAND_PREVIEW_BYTES || totalLines > COMMAND_PREVIEW_LINES
    ? serializeCommandOutputResult({
      type: 'command-output', output: preview, totalBytes, totalLines,
      ...(fullOutputPath ? { fullOutputPath } : {}),
      ...(diagnostic ? { diagnostic } : {}),
    })
    : preview + diagnostic
  return { data: data || (isError ? '（命令失败，无标准输出）' : '（命令成功，无标准输出）'), isError }
}
