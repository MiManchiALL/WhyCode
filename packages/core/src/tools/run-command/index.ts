import { localWorkspaceIO, type CapturedCommandOutput } from '../../workspace/io.ts'
import { stopWorkspaceProcess, type WorkspaceProcess } from '../../workspace/process.ts'
import { spawn, type ChildProcessByStdio } from 'node:child_process'
import { isAbsolute, resolve } from 'node:path'
import type { Readable } from 'node:stream'
import { CommandOutput, captureCommandOutput } from './output.ts'
import { commandLaunchMessage } from './launch-error.ts'
import { COMMAND_PREVIEW_BYTES, COMMAND_PREVIEW_LINES, serializeCommandOutputResult } from './output-result.ts'
import { z } from 'zod'
import { TOOL_OUTCOME_UNKNOWN } from '../../session/tool-execution.ts'
import { turnAbortReason } from '../../session/interruption.ts'
import { powerShellCommandArgs } from '../powershell.ts'
import {
  buildTool,
  type ToolContext,
  type ToolDefinition,
  type ToolResult,
} from '../tool.ts'

export const RUN_COMMAND_TOOL_NAME = 'RunCommand'

const DEFAULT_TIMEOUT_MS = 120_000
const MAX_TIMEOUT_MS = 86_400_000
// PowerShell 也识别弯引号，双引号内还支持变量、子表达式和反引号转义。
const LITERAL_OUTPUT_RE = /^\s*(?:Write-Output|Write-Host|echo)[ \t]+(?:'[^'‘’‚‛]*'|"[^"“”„‟$`]*")\s*(?:;\s*)?$/i
const QUOTED_ENV_PATH_RE = /["'](\$env:([A-Za-z_][A-Za-z0-9_]*)(?:[\\/][^"']*)?)["']/gi
const BARE_ENV_PATH_RE = /(?:^|[\s=(,])(\$env:([A-Za-z_][A-Za-z0-9_]*)(?:[\\/][^\s"'|<>)\],;]+)?)/gi

function spawnNonInteractiveCommand(
  command: string,
  cwd: string,
): ChildProcessByStdio<null, Readable, Readable> {
  const options = {
    cwd,
    windowsHide: true,
    // POSIX 以独立进程组启动，停止时才能连同 shell 的后代一起终止。
    detached: process.platform !== 'win32',
  }
  if (process.platform === 'win32') {
    return spawn('powershell.exe', powerShellCommandArgs(command, 'ignore'), { ...options, stdio: ['ignore', 'pipe', 'pipe'] })
  }
  return spawn(command, { ...options, shell: true, stdio: ['ignore', 'pipe', 'pipe'] })
}

function expandEnvironmentPath(raw: string, name: string): string | null {
  const value = Object.entries(process.env).find(
    ([key]) => key.toLowerCase() === name.toLowerCase(),
  )?.[1]
  if (!value || !isAbsolute(value)) return null
  const suffix = raw.slice(raw.indexOf(name) + name.length)
  return resolve(`${value}${suffix}`)
}

/**
 * 提取命令中显式出现的 Windows 路径供审批使用，不能推断脚本运行时拼接的路径。
 */
export function scanCommandPaths(command: string): string[] {
  // 只有整条命令仅输出字面量时才能排除路径。插值、管道和重定向都可能访问文件。
  if (LITERAL_OUTPUT_RE.test(command)) return []
  const found = new Set<string>()
  // PowerShell 常用的 $env:USERPROFILE\Desktop 写法也必须进入权限与检查点边界。
  for (const match of command.matchAll(QUOTED_ENV_PATH_RE)) {
    const expanded = expandEnvironmentPath(match[1]!, match[2]!)
    if (expanded) found.add(expanded)
  }
  for (const match of command.matchAll(BARE_ENV_PATH_RE)) {
    const expanded = expandEnvironmentPath(match[1]!, match[2]!)
    if (expanded) found.add(expanded)
  }
  // 引号内的完整路径（可含空格）优先
  for (const m of command.matchAll(/["']((?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/"']+[\\/])[^"']*)["']/g)) {
    found.add(m[1]!)
  }
  // 裸路径 token（到空白或 shell 元字符为止）
  for (const m of command.matchAll(/(?:^|[\s=(,])((?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/\s"']+[\\/])[^\s"'|<>)\],;]*)/g)) {
    found.add(m[1]!)
  }
  return [...found]
}

const foregroundInputSchema = z.strictObject({
  command: z.string().refine(command => command.trim().length > 0, '命令不能为空').describe('要执行的命令'),
  cwd: z.string().optional().describe('工作目录，支持项目相对路径和绝对路径，默认项目目录'),
  timeoutMs: z.number().int().min(1000).max(MAX_TIMEOUT_MS).optional()
    .describe('前台命令超时毫秒数，默认 120000'),
})

const backgroundCapableInputSchema = foregroundInputSchema.extend({
  timeoutMs: z.number().int().min(1000).max(MAX_TIMEOUT_MS).optional()
    .describe('超时毫秒数；前台默认 120000，后台省略则不设超时'),
  runInBackground: z.boolean().optional()
    .describe('需要脱离当前工具步骤、跨回合继续运行并由后台任务工具管理时设 true；默认 false 并等待命令结束'),
  wakeOnCompletion: z.boolean().optional()
    .describe('仅在后台模式有效；若你需要在任务自然完成或失败后收到通知并自动继续，则设 true；默认 false'),
}).superRefine((input, ctx) => {
  if (input.wakeOnCompletion === true && input.runInBackground !== true) {
    ctx.addIssue({
      code: 'custom',
      path: ['wakeOnCompletion'],
      message: 'wakeOnCompletion=true 仅可与 runInBackground=true 同时使用',
    })
  }
})

const terminalInputSchema = backgroundCapableInputSchema.safeExtend({
  tty: z.boolean().optional().describe('为后台命令分配交互式终端，适用于交互式 CLI、REPL 和需要保留状态的 Shell，默认 false'),
}).refine(input => !input.tty || input.runInBackground === true, {
  path: ['tty'], message: 'tty=true 仅可与 runInBackground=true 同时使用',
})

type ForegroundRunCommandInput = z.infer<typeof foregroundInputSchema>
type RunCommandInput = z.infer<typeof terminalInputSchema>

export interface RunCommandToolOptions {
  ttyPlatform?: NodeJS.Platform
  startInBackground?: (
    input: Omit<RunCommandInput, 'runInBackground'>,
    ctx: ToolContext,
  ) => Promise<ToolResult>
}

export function createRunCommandTool(
  options: RunCommandToolOptions = {},
): ToolDefinition {
  const inputSchema: z.ZodType<RunCommandInput> = !options.startInBackground
    ? foregroundInputSchema
    : options.ttyPlatform ? terminalInputSchema : backgroundCapableInputSchema
  const shellExample = options.ttyPlatform === 'win32'
    ? "powershell.exe -NoLogo -NoProfile -NoExit -Command 'Remove-Module PSReadLine -ErrorAction Ignore'"
    : 'bash -i'
  const backgroundPrompt = options.startInBackground
    ? '跨回合运行或需要后续输入时设 runInBackground=true，凭任务 ID 用 ManageCommand 管理。自然完成或失败后需通知并自动继续时设 wakeOnCompletion=true。用户手动停止时单独通知。'
      + (options.ttyPlatform
        ? '交互式 CLI 或 REPL 同时设 tty=true 和 runInBackground=true。普通命令无需 tty。' +
          `需保留 Shell 状态时可启动 \`${shellExample}\`，再向同一任务写入命令。`
        : '')
    : ''
  return buildTool({
    name: RUN_COMMAND_TOOL_NAME,
    description: options.startInBackground ? '执行前台命令或启动后台进程' : '执行终端命令',
    prompt:
      '每次从项目目录或指定的 cwd 启动独立 Shell，不继承上次调用的目录和变量。Windows 使用 PowerShell 5.1，不支持 &&，分号分隔的命令不会在失败时自动停止。' +
      '默认前台等待结束，不接受 stdin。长任务保持前台，按需增大 timeoutMs。' +
      backgroundPrompt +
      '多行或包含复杂引号的脚本不要塞进 python -c 或 node -e。导入第三方包前先检查环境是否已有。' +
      '命令副作用不建立检查点，无法回滚。' +
      `前台默认超时 ${DEFAULT_TIMEOUT_MS / 1000} 秒，返回 stdout+stderr。超过 ${COMMAND_PREVIEW_LINES} 行或 ${COMMAND_PREVIEW_BYTES / 1024} KiB 时返回 command-output JSON。` +
      'output 只含尾部完整行（超长单行省略），fullOutputPath 指向当前角色临时目录 command-output/ 下的完整 UTF-8 日志，可用 ReadFile 分页读取或 Grep 搜索。日志随会话删除，保存失败会停止命令并报错。',
    inputSchema,
    isReadOnly: false,
    kind: 'execute',
    extractPaths: (input) => [
      ...(input.cwd ? [input.cwd] : []),
      ...scanCommandPaths(input.command),
    ],
    async execute(input, ctx) {
      if (input.runInBackground === true && options.startInBackground) {
        const { runInBackground: _runInBackground, ...command } = input
        return options.startInBackground(command, ctx)
      }
      return executeForegroundCommand(input, ctx)
    },
  })
}

async function executeForegroundCommand(
  input: ForegroundRunCommandInput,
  ctx: ToolContext,
): Promise<ToolResult> {
  // 相对 cwd 按项目目录解析（与权限引擎判定基准一致），防 spawn 按进程目录解析造成错位。
  const io = ctx.workspaceIO ?? localWorkspaceIO
  const cwd = io.path.resolve(ctx.projectDir, input.cwd ?? '.')
  const remote = io.captureCommand?.(input.command, cwd, { directory: ctx.scratchDirectory,
    maxBytes: COMMAND_PREVIEW_BYTES, maxLines: COMMAND_PREVIEW_LINES, onProgress: ctx.onProgress })
  let child: WorkspaceProcess | ReturnType<typeof spawnNonInteractiveCommand>
  try {
    child = remote?.process ?? (io.spawn ? io.spawn(input.command, cwd, 'ignore') : spawnNonInteractiveCommand(input.command, cwd))
  } catch (error) {
    return { data: `[命令失败：${await commandLaunchMessage(error, io, input.cwd && cwd)}]`, isError: true }
  }
  const output = remote ? null : new CommandOutput(io, ctx.scratchDirectory, ctx.onProgress)
  let summary: CapturedCommandOutput | undefined
  let unconfirmedStop = false
  let outputError: Error | undefined
  let launchError: Error | undefined
  let captured: Promise<void>
  const outcome = await new Promise<{ suffix: string; isError: boolean }>((resolvePromise) => {
    let done = false
    let stopping = false
    const finish = (suffix: string, isError: boolean) => {
      if (done) return
      done = true
      clearTimeout(timeout)
      ctx.abortSignal.removeEventListener('abort', onAbort)
      resolvePromise({ suffix, isError })
    }

    const requestStop = (reason: 'timeout' | 'abort' | 'output') => {
      if (done || stopping) return
      stopping = true
      void stopWorkspaceProcess(child)
        .catch(() => false)
        .then((treeStopped) => {
          const suffix =
            reason === 'timeout'
              ? `[命令超时（${input.timeoutMs ?? DEFAULT_TIMEOUT_MS}ms），已请求终止]`
              : reason === 'output'
                ? '[命令输出保存失败，已请求终止]'
                : turnAbortReason(ctx.abortSignal) === 'user-cancel'
                ? '[用户已停止]'
                : '[应用关闭或进程中断，命令已停止]'
          const warning = treeStopped ? '' : '\n[警告：未能确认全部子进程均已终止]'
          unconfirmedStop = !treeStopped
          if (!treeStopped) output?.destroy(new Error('未能确认命令停止，输出可能不完整'))
          finish(`${suffix}${warning}\n${TOOL_OUTCOME_UNKNOWN}\n`, true)
        })
    }
    const timeout = setTimeout(
      () => requestStop('timeout'),
      input.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    )
    const onAbort = () => requestStop('abort')
    ctx.abortSignal.addEventListener('abort', onAbort, { once: true })

    child.on('close', (code) => {
      if (stopping) return
      finish(code === 0 ? '' : `\n[退出码 ${code}]`, code !== 0)
    })
    child.on('error', (err) => {
      if (stopping || done) return
      launchError = err
      finish('', true)
    })
    const collecting = remote ? remote.result.then(value => {
      summary = value
      if (value.error) outputError = new Error(value.error)
    }) : captureCommandOutput([child.stdout, child.stderr], output!)
    captured = collecting.catch(error => {
      outputError = error instanceof Error ? error : new Error(String(error))
      requestStop('output')
    })
    // 远端命令与本地 ignore stdin 保持一致，不能等待无人提供的输入。
    child.stdin?.end()
    // AbortSignal 在监听器注册前已中止时不会补发事件，必须显式检查。
    if (ctx.abortSignal.aborted) requestStop('abort')
  })
  // 已确认退出后等日志排空。远端停止未获确认时，组件可能无法再交付日志终态。
  if (!remote || !unconfirmedStop) await captured!
  const isError = outcome.isError || !!outputError
  const suffix = launchError ? `[命令失败：${await commandLaunchMessage(launchError, io, input.cwd && cwd)}]` : outcome.suffix
  const diagnostic = [suffix, outputError && `[完整输出未保存：${outputError.message}]`,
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

export const runCommandTool = createRunCommandTool()
