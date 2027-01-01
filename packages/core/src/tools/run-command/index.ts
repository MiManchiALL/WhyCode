import { win32 } from 'node:path'
import { z } from 'zod'
import { localWorkspaceIO, type WorkspaceIO } from '../../workspace/io.ts'
import { commandShellChoices, type CommandShell } from '../../workspace/shell.ts'
import { executeForegroundCommand, FOREGROUND_WAIT_MS, type MoveToBackground } from './foreground.ts'
import { COMMAND_PREVIEW_BYTES, COMMAND_PREVIEW_LINES } from './output-result.ts'
import {
  buildTool,
  type ToolContext,
  type ToolDefinition,
  type ToolResult,
} from '../tool.ts'

export const RUN_COMMAND_TOOL_NAME = 'RunCommand'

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

function commandCwd(cwd: string | undefined, shell: CommandShell | undefined, windows: boolean) {
  if (!windows || shell !== 'bash' || !cwd?.startsWith('/') || cwd.startsWith('//')) return cwd
  // cwd 由 Windows 在启动前解析。除盘符写法外，单斜杠根路径只有 Git Bash 自己能映射。
  const path = gitBashPath(cwd)
  return path === cwd ? null : path
}

const foregroundInputSchema = z.strictObject({
  command: z.string().refine(command => command.trim().length > 0, '命令不能为空').describe('要执行的命令。'),
  cwd: z.string().optional().describe('工作目录，支持项目相对路径和绝对路径，默认项目目录。'),
  timeoutMs: z.number().int().min(1000).max(MAX_TIMEOUT_MS).optional()
    .describe(`执行超时毫秒数，默认 ${FOREGROUND_WAIT_MS}。范围 1000–${MAX_TIMEOUT_MS}。`),
})

const backgroundCapableInputSchema = foregroundInputSchema.extend({
  timeoutMs: z.number().int().min(1000).max(MAX_TIMEOUT_MS).optional()
    .describe(`命令最长运行时间，单位为毫秒，范围 1000–${MAX_TIMEOUT_MS}。后台省略时不限制总运行时间。前台省略时默认等待 ${FOREGROUND_WAIT_MS}（2 分钟）。指定后从命令启动时开始计时，转入后台后继续计时。`),
  runInBackground: z.boolean().optional()
    .describe('立即在后台运行并返回任务 ID，默认 false。'),
})

const terminalInputSchema = backgroundCapableInputSchema.safeExtend({
  tty: z.boolean().optional().describe('为后台命令分配交互式终端，默认 false。设为 true 时须同时设置 runInBackground=true。'),
}).refine(input => !input.tty || input.runInBackground === true, {
  path: ['tty'], message: 'tty=true 仅可与 runInBackground=true 同时使用',
})

export type ForegroundRunCommandInput = z.infer<typeof foregroundInputSchema> & { shell: CommandShell }
type RunCommandInput = z.infer<typeof terminalInputSchema> & { shell?: CommandShell }

/** SSH 工具目录由所有成员共用，目标就绪后才能确定本次审批和执行的 Shell。 */
export function resolveSshCommand(input: RunCommandInput, io: WorkspaceIO) {
  const shell = input.shell ?? commandShellChoices(io)[0]
  if (!shell) throw new Error('当前工作区不支持执行命令')
  if (!io.commandShells?.[shell]) throw new Error(`当前工作区不支持 ${shell}`)
  return { ...input, shell }
}

export interface RunCommandToolOptions {
  workspaceIO?: WorkspaceIO
  /** SSH 目录不随连接状态改变，实际可用的 Shell 由已选服务器决定。 */
  ssh?: boolean
  background?: {
    start(input: Omit<RunCommandInput, 'runInBackground'>, ctx: ToolContext): Promise<ToolResult>
    adopt: MoveToBackground
  }
}

export function createRunCommandTool(
  options: RunCommandToolOptions = {},
): ToolDefinition {
  const { workspaceIO: io = localWorkspaceIO, background } = options
  const tty = !!background && (options.ssh || !!io.spawnPty)
  const windows = io.platform === 'win32'
  const choices = commandShellChoices(io)
  const [defaultShell, ...alternatives] = choices
  const powershell = io.commandShells?.powershell
  const legacyPS = windows && !!powershell && !powershell.toLowerCase().endsWith('pwsh.exe')
  const labels = {
    powershell: legacyPS ? 'Windows PowerShell 5.1' : 'PowerShell 7',
    bash: windows ? 'Bash（Git Bash）' : 'Bash',
    zsh: 'Zsh',
    sh: '/bin/sh',
  }
  const shellPrompt = options.ssh ? '默认使用目标服务器提供的首选 Shell。' : !defaultShell ? '' : alternatives.length
    ? `默认使用 ${labels[defaultShell]}，也可选择 ${alternatives.map(name => labels[name]).join('、')}。`
    : `使用 ${labels[defaultShell]}。`
  const baseSchema = !background
    ? foregroundInputSchema
    : tty ? terminalInputSchema : backgroundCapableInputSchema
  // SDK 会把转换后的参数交给宿主再次校验，单一 Shell 也必须接受补入的默认值。
  const schema: z.ZodType<RunCommandInput> = defaultShell
    ? baseSchema.safeExtend({ shell: z.enum(choices).optional().describe(`执行命令的 Shell，默认 ${defaultShell}。`) })
    : baseSchema
  return buildTool({
    name: RUN_COMMAND_TOOL_NAME,
    description: background ? '执行前台命令或启动后台进程' : '执行终端命令',
    prompt: [
      '在当前工作环境中执行命令。',
      shellPrompt + (legacyPS ? 'PowerShell 5.1 不支持 && 和 ||。' : '')
        + '每次调用启动独立的 Shell，不继承上次调用的工作目录和环境变量。',
      background
        ? '默认前台执行，不接受标准输入。前台等待 2 分钟仍未结束且后台有空位时，命令自动转入后台。需要立即后台运行或后续输入时，设置 runInBackground=true，使用返回的任务 ID 通过 ManageCommand 管理。'
        : '前台执行，等待命令结束，不接受标准输入。',
      tty && '交互式 CLI、REPL 或交互式 Shell 可同时设置 tty=true 和 runInBackground=true。需要保留 Shell 状态时，启动交互式 Shell，后续向同一任务写入命令。交互进程会跨回合保留，不再需要时主动退出或停止。',
      background && '后台命令自然完成或失败后会通知你并自动继续。',
      `前台返回 stdout 和 stderr。输出超过 ${COMMAND_PREVIEW_LINES} 行或 ${COMMAND_PREVIEW_BYTES / 1024} KiB 时返回 command-output JSON，output 保留末尾完整行，fullOutputPath 指向 command-output/ 下的完整 UTF-8 日志。`,
    ].filter(Boolean).join('\n\n'),
    // 审批和执行使用同一步确定的 Shell，模型仍可省略该参数。
    inputSchema: options.ssh ? baseSchema.safeExtend({
      shell: z.enum(['bash', 'zsh', 'sh', 'powershell']).optional().describe('仅可使用目标服务器支持的 Shell。'),
    }) : schema.transform((input, ctx) => {
      if (!defaultShell) {
        ctx.addIssue({ code: 'custom', message: '当前工作区未连接或不支持执行命令' })
        return z.NEVER
      }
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
      const shell = input.shell ?? commandShellChoices(workspace)[0]
      if (!shell || !workspace.commandShells?.[shell]) return { isError: true, data: shell ? `当前工作区不支持 ${shell}` : '当前工作区不支持执行命令' }
      const cwd = commandCwd(input.cwd, shell, workspace.platform === 'win32')
      if (cwd === null) return { isError: true, data: GIT_BASH_CWD_ERROR }
      const { runInBackground, ...command }: RunCommandInput = input
      if (runInBackground && background) {
        return background.start({ ...command, shell, cwd }, ctx)
      }
      return executeForegroundCommand({ ...command, shell, cwd }, ctx, workspace, background?.adopt)
    },
  })
}

export const runCommandTool = createRunCommandTool()
