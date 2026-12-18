import { localWorkspaceIO, type CapturedCommandOutput, type WorkspaceIO } from '../../workspace/io.ts'
import { stopWorkspaceProcess, type WorkspaceProcess } from '../../workspace/process.ts'
import { spawn, type ChildProcessByStdio } from 'node:child_process'
import { win32 } from 'node:path'
import type { Readable } from 'node:stream'
import { CommandOutput, captureCommandOutput } from './output.ts'
import { commandLaunchMessage } from './launch-error.ts'
import { COMMAND_PREVIEW_BYTES, COMMAND_PREVIEW_LINES, serializeCommandOutputResult } from './output-result.ts'
import { z } from 'zod'
import { TOOL_OUTCOME_UNKNOWN } from '../../session/tool-execution.ts'
import { turnAbortReason } from '../../session/interruption.ts'
import { defaultCommandShell, shellCommand, type CommandShell, type ShellCommand } from '../../workspace/shell.ts'
import {
  buildTool,
  type ToolContext,
  type ToolDefinition,
  type ToolResult,
} from '../tool.ts'

export const RUN_COMMAND_TOOL_NAME = 'RunCommand'

const DEFAULT_TIMEOUT_MS = 120_000
const MAX_TIMEOUT_MS = 86_400_000
// PowerShell 也识别弯引号。双引号内只接受没有插值和转义的文本，右括号或结束引号前的 $ 是字面量。
const POWERSHELL_LITERAL = /(?:'[^'‘’‚‛]*'|"(?:[^"“”„‟$`]|\$(?=[)"]))*")/
const LITERAL_OUTPUT_RE = new RegExp(String.raw`^\s*(?:Write-Output|Write-Host|echo)[ \t]+${POWERSHELL_LITERAL.source}\s*(?:;\s*)?$`, 'i')
const QUOTED_PATH_RE = /(?:(?:^|\s)(-[ci]?(?:(?:not)?match|replace|split))\s*)?["']((?:[a-z]:[\\/]|[\\/]{2}([^\\/"']+)[\\/])[^"']*)["']/gi
const QUOTED_ENV_PATH_RE = /["'](\$env:([A-Za-z_][A-Za-z0-9_]*)(?:[\\/][^"']*)?)["']/gi
// 赋值左侧只指定变量名，不会访问它原先指向的文件。
const BARE_ENV_PATH_RE = /(?:^|[\s=(,])(\$env:([A-Za-z_][A-Za-z0-9_]*)\b(?!\s*=(?!=))(?:[\\/][^\s"'|<>)\],;]+)?)/gi
// 保留脚本和选项中显式写出的路径。引号内操作符后的空白仍属于同一段文本。
const BARE_GIT_BASH_PATH_RE = /(?:^|[=(,]|(?<![\s;|&<>])\s+)((?:[a-z]:[\\/]|[\\/]{2}[^\\/\s"']+[\\/]|\/[a-z](?=\/|$|[\s"'|<>)\],;&]))(?:\\[ \t;|&<>]|[^\s"'|<>)\],;&])*)/gi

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

function expandEnvironmentPath(raw: string, name: string): string | null {
  const value = Object.entries(process.env).find(
    ([key]) => key.toLowerCase() === name.toLowerCase(),
  )?.[1]
  if (!value || !win32.isAbsolute(value)) return null
  // PATH 等搜索列表中的第二个盘符不属于第一个文件名。单一路径本身也可以含分号。
  if (/;\s*"?(?:[a-z]:[\\/]|[\\/]{2})/i.test(value)) return null
  const suffix = raw.slice(raw.indexOf(name) + name.length)
  return win32.resolve(`${value}${suffix}`)
}

/**
 * 提取命令中显式出现的 Windows 路径供审批使用，不能推断脚本运行时拼接的路径。
 */
export function scanCommandPaths(command: string, shell: CommandShell = 'powershell', windows = true): string[] {
  // 只有整条命令仅输出字面量时才能排除路径。插值、管道和重定向都可能访问文件。
  if (LITERAL_OUTPUT_RE.test(command)) return []
  const found = new Set<string>()
  const powerShellOnWindows = windows && shell === 'powershell'
  if (powerShellOnWindows) {
    for (const pattern of [QUOTED_ENV_PATH_RE, BARE_ENV_PATH_RE]) {
      for (const match of command.matchAll(pattern)) {
        const expanded = expandEnvironmentPath(match[1]!, match[2]!)
        if (expanded) found.add(expanded)
      }
    }
  }
  for (const [token, operator, path, server] of command.matchAll(QUOTED_PATH_RE)) {
    // 仅排除明确的静态正则。双引号中的变量名可以含有 |，展开后仍可能指向共享。
    if (powerShellOnWindows && operator && server && /[|<>]/.test(server) && POWERSHELL_LITERAL.test(token)) continue
    found.add(path!)
  }
  if (windows && shell === 'bash') {
    for (const match of command.matchAll(/["'](\/[a-z](?:\/[^"']*)?)["']/gi)) found.add(gitBashPath(match[1]!))
    for (const word of gitBashWords(command)) {
      for (const match of word.matchAll(BARE_GIT_BASH_PATH_RE)) {
        found.add(gitBashPath(match[1]!.replace(/\\([ \t;|&<>])/g, '$1')))
      }
    }
  } else {
    for (const m of command.matchAll(/(?:^|[\s=(,])((?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/\s"']+[\\/])[^\s"'|<>)\],;]*)/g)) {
      found.add(m[1]!)
    }
  }
  return [...found]
}

// 只有引号外未转义的空白和操作符能分隔参数。保留参数原文供显式路径检查。
function* gitBashWords(command: string) {
  const groups: { end: string; quoted: boolean }[] = []
  let quoted = false
  let start = 0
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!
    if (ch === '\\') {
      i++
      continue
    }
    if (ch === '"') {
      quoted = !quoted
      continue
    }
    if (!quoted && ch === "'") {
      const end = command.indexOf("'", i + 1)
      if (end === -1) break
      i = end
      continue
    }
    const boundary = i
    if (!quoted && ch === groups.at(-1)?.end) {
      quoted = groups.pop()!.quoted
    } else if (ch === '`' || (ch === '$' && command[i + 1] === '(') || (!quoted && ch === '(')) {
      // 双引号内的命令替换也可以重定向。结束后恢复外层引号。
      groups.push({ end: ch === '`' ? '`' : ')', quoted })
      quoted = false
      if (ch === '$') i++
    } else if (quoted || !/[\s;|&<>]/.test(ch)) {
      continue
    }
    if (start < boundary) yield command.slice(start, boundary)
    start = i + 1
  }
  if (start < command.length) yield command.slice(start)
}

function gitBashPath(value: string): string {
  return value.replace(/^\/([a-z])(?:\/|$)/i, '$1:/')
}

const GIT_BASH_CWD_ERROR = 'Git Bash 的 cwd 请使用项目相对路径、Windows 绝对路径或 /e/... 形式的盘符路径，不支持 /、/tmp 等挂载路径。'

function commandCwd(cwd: string | undefined, shell: CommandShell, windows: boolean) {
  if (!windows || shell !== 'bash' || !cwd?.startsWith('/') || cwd.startsWith('//')) return cwd
  // cwd 由 Windows 在启动前解析。除盘符写法外，单斜杠根路径只有 Git Bash 自己能映射。
  const path = gitBashPath(cwd)
  return path === cwd ? null : path
}

const foregroundInputSchema = z.strictObject({
  command: z.string().refine(command => command.trim().length > 0, '命令不能为空').describe('要执行的命令。'),
  cwd: z.string().optional().describe('工作目录，支持项目相对路径和绝对路径，默认项目目录。'),
  timeoutMs: z.number().int().min(1000).max(MAX_TIMEOUT_MS).optional()
    .describe(`执行超时毫秒数，默认 ${DEFAULT_TIMEOUT_MS}。范围 1000–${MAX_TIMEOUT_MS}。`),
})

const backgroundCapableInputSchema = foregroundInputSchema.extend({
  timeoutMs: z.number().int().min(1000).max(MAX_TIMEOUT_MS).optional()
    .describe(`执行超时毫秒数，前台默认 ${DEFAULT_TIMEOUT_MS}，后台省略则不设超时。范围 1000–${MAX_TIMEOUT_MS}。`),
  runInBackground: z.boolean().optional()
    .describe('在后台运行并返回任务 ID，默认 false。'),
  wakeOnCompletion: z.boolean().optional()
    .describe('后台任务自然完成或失败后通知你并自动继续，默认 false。设为 true 时须同时设置 runInBackground=true。'),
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
  tty: z.boolean().optional().describe('为后台命令分配交互式终端，默认 false。设为 true 时须同时设置 runInBackground=true。'),
}).refine(input => !input.tty || input.runInBackground === true, {
  path: ['tty'], message: 'tty=true 仅可与 runInBackground=true 同时使用',
})

type ForegroundRunCommandInput = z.infer<typeof foregroundInputSchema> & { shell: CommandShell }
type RunCommandInput = z.infer<typeof terminalInputSchema> & { shell?: CommandShell }

export interface RunCommandToolOptions {
  workspaceIO?: WorkspaceIO
  startInBackground?: (
    input: Omit<RunCommandInput, 'runInBackground'>,
    ctx: ToolContext,
  ) => Promise<ToolResult>
}

export function createRunCommandTool(
  options: RunCommandToolOptions = {},
): ToolDefinition {
  const io = options.workspaceIO ?? localWorkspaceIO
  const tty = !!options.startInBackground && !!io.spawnPty
  const windows = io.platform === 'win32'
  const shells = io.commandShells
  const defaultShell = defaultCommandShell(io)
  const alternative = windows ? 'bash' : 'powershell'
  const multiple = !!shells?.[alternative]
  const legacyPS = windows && !!shells?.powershell && !shells.powershell.toLowerCase().endsWith('pwsh.exe')
  const labels = {
    powershell: legacyPS ? 'Windows PowerShell 5.1' : 'PowerShell 7',
    bash: windows ? 'Bash（Git Bash）' : 'Bash',
    sh: '/bin/sh',
  }
  const shellPrompt = !shells ? '' : multiple
    ? `默认使用 ${labels[defaultShell]}，也可选择 ${labels[alternative]}。`
    : `使用 ${labels[defaultShell]}。`
  const baseSchema = !options.startInBackground
    ? foregroundInputSchema
    : tty ? terminalInputSchema : backgroundCapableInputSchema
  const schema: z.ZodType<RunCommandInput> = multiple
    ? baseSchema.safeExtend({ shell: z.enum([defaultShell, alternative]).optional().describe(`执行命令的 Shell，默认 ${defaultShell}。`) })
    : baseSchema
  return buildTool({
    name: RUN_COMMAND_TOOL_NAME,
    description: options.startInBackground ? '执行前台命令或启动后台进程' : '执行终端命令',
    prompt: [
      '在当前工作环境中执行命令。',
      shellPrompt + (legacyPS ? 'PowerShell 5.1 不支持 && 和 ||。' : '')
        + '每次调用启动独立的 Shell，不继承上次调用的工作目录和环境变量。',
      options.startInBackground
        ? '默认前台执行，等待命令结束，不接受标准输入。需要跨回合运行或后续输入时，设置 runInBackground=true，使用返回的任务 ID 通过 ManageCommand 管理。'
        : '前台执行，等待命令结束，不接受标准输入。',
      tty && '交互式 CLI、REPL 或交互式 Shell 可同时设置 tty=true 和 runInBackground=true。需要保留 Shell 状态时，启动交互式 Shell，后续向同一任务写入命令。交互进程会跨回合保留，不再需要时主动退出或停止。',
      `前台返回 stdout 和 stderr。输出超过 ${COMMAND_PREVIEW_LINES} 行或 ${COMMAND_PREVIEW_BYTES / 1024} KiB 时返回 command-output JSON，output 保留末尾完整行，fullOutputPath 指向 command-output/ 下的完整 UTF-8 日志。`,
    ].filter(Boolean).join('\n\n'),
    // 审批和执行使用同一步确定的 Shell，模型仍可省略该参数。
    inputSchema: schema.transform((input, ctx) => {
      const shell = input.shell ?? defaultShell
      const cwd = commandCwd(input.cwd, shell, windows)
      if (cwd === null) {
        ctx.addIssue({ code: 'custom', path: ['cwd'], message: GIT_BASH_CWD_ERROR })
        return z.NEVER
      }
      return { ...input, shell, cwd }
    }),
    isReadOnly: false,
    kind: 'execute',
    extractPaths(input) {
      const cwd = commandCwd(input.cwd, input.shell, windows)
      return [
        ...(cwd ? [cwd] : []),
        ...scanCommandPaths(input.command, input.shell ?? defaultShell, windows),
      ]
    },
    async execute(input, ctx) {
      const workspace = ctx.workspaceIO ?? io
      const shell = input.shell ?? (workspace === io ? defaultShell : defaultCommandShell(workspace))
      const cwd = commandCwd(input.cwd, shell, workspace.platform === 'win32')
      if (cwd === null) return { isError: true, data: GIT_BASH_CWD_ERROR }
      const { runInBackground, ...command } = input
      if (runInBackground && options.startInBackground) {
        return options.startInBackground({ ...command, cwd, shell }, ctx)
      }
      return executeForegroundCommand({ ...command, cwd, shell }, ctx, workspace)
    },
  })
}

async function executeForegroundCommand(
  input: ForegroundRunCommandInput,
  ctx: ToolContext,
  io: WorkspaceIO,
): Promise<ToolResult> {
  // 相对 cwd 按项目目录解析（与权限引擎判定基准一致），防 spawn 按进程目录解析造成错位。
  const cwd = io.path.resolve(ctx.projectDir, input.cwd ?? '.')
  let remote: ReturnType<NonNullable<WorkspaceIO['captureCommand']>> | undefined
  let child: WorkspaceProcess | ReturnType<typeof spawnNonInteractiveCommand>
  try {
    const command = shellCommand(io, input.command, 'ignore', input.shell)
    remote = io.captureCommand?.(command, cwd, { directory: ctx.scratchDirectory,
      maxBytes: COMMAND_PREVIEW_BYTES, maxLines: COMMAND_PREVIEW_LINES, onProgress: ctx.onProgress })
    child = remote?.process ?? (io.spawn ? io.spawn(command, cwd) : spawnNonInteractiveCommand(command, cwd))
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
        .then((stopResult) => {
          const treeStopped = stopResult === true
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
