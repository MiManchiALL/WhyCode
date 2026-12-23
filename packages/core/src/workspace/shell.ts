import { accessSync, constants, statSync } from 'node:fs'
import { posix } from 'node:path'
import { windowsCommandShells, checkWindowsCommandLength, findGitBash } from './windows-command.ts'
import type { WorkspaceIO } from './io.ts'
import { powerShellCommandArgs } from '../tools/powershell.ts'

/** 模型只选择方言。路径由执行命令的主机提供，不接受工具参数指定程序。 */
export type CommandShell = 'powershell' | 'bash' | 'zsh' | 'sh'
export type CommandShells = Readonly<Partial<Record<CommandShell, string>>>

function executable(file: string): boolean {
  try {
    if (!statSync(file, { throwIfNoEntry: false })?.isFile()) return false
    accessSync(file, constants.X_OK)
    return true
  } catch {
    return false
  }
}

export function posixCommandShells(env: NodeJS.ProcessEnv, available: (file: string) => boolean): CommandShells {
  const dirs = [...(env.PATH ?? '').split(':').filter(posix.isAbsolute), '/usr/bin', '/bin']
  const find = (name: string) => {
    const login = env.SHELL
    if (name !== 'pwsh' && login && posix.isAbsolute(login) && posix.basename(login) === name && available(login)) return login
    for (const dir of dirs) {
      const file = posix.join(dir, name)
      if (available(file)) return file
    }
  }
  const bash = find('bash')
  const zsh = find('zsh')
  const powershell = find('pwsh')
  return {
    ...(bash && { bash }),
    ...(zsh && { zsh }),
    ...(!bash && !zsh && { sh: '/bin/sh' }),
    ...(powershell && { powershell }),
  }
}

const installedShells = process.platform === 'win32'
  ? windowsCommandShells(process.env, executable)
  : posixCommandShells(process.env, executable)

export function localCommandShells(registeredGitRoots?: Iterable<string>): CommandShells {
  if (!registeredGitRoots || process.platform !== 'win32' || installedShells.bash) return installedShells
  const bash = findGitBash(registeredGitRoots, executable)
  return bash ? { ...installedShells, bash } : installedShells
}

/** 第一个可用选项是默认值，不依赖远端返回字段的顺序。 */
export function commandShellChoices({ platform, commandShells }: WorkspaceIO): CommandShell[] {
  const order: CommandShell[] = platform === 'win32' ? ['powershell', 'bash'] : ['bash', 'zsh', 'sh', 'powershell']
  return order.filter(name => commandShells?.[name])
}

export interface ShellCommand {
  shell: CommandShell
  file: string
  args: string[]
}

export function shellCommand(
  io: WorkspaceIO, command: string, stdin: 'ignore' | 'pipe', shell = commandShellChoices(io)[0],
): ShellCommand {
  const shells = io.commandShells
  if (!shells || !shell) throw new Error('当前工作区未连接或不支持执行命令')
  const file = shells[shell]
  if (!file) throw new Error(`当前工作区不支持 ${shell}`)
  const windows = io.platform === 'win32'
  if (shell === 'powershell') {
    return { shell, file, args: powerShellCommandArgs(command, stdin, windows ? file : null) }
  }
  // Git Bash 调用 wsl.exe 也会收到 UTF-16 诊断。只为未设置该变量的 Windows 进程指定 UTF-8。
  const args = ['-c', windows ? 'export WSL_UTF8="${WSL_UTF8-1}"; ' + command : command]
  if (windows) checkWindowsCommandLength(file, args)
  return { shell, file, args }
}
