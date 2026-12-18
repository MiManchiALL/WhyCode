import { accessSync, constants, statSync } from 'node:fs'
import { posix } from 'node:path'
import { windowsCommandShells, checkWindowsCommandLength, findGitBash } from './windows-command.ts'
import type { WorkspaceIO } from './io.ts'
import { powerShellCommandArgs } from '../tools/powershell.ts'

/** 模型只选择方言。路径由执行命令的主机提供，不接受工具参数指定程序。 */
export type CommandShell = 'powershell' | 'bash' | 'sh'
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

function posixCommandShells(): CommandShells {
  const dirs = [...(process.env.PATH ?? '').split(':').filter(posix.isAbsolute), '/usr/bin', '/bin']
  const find = (name: string) => dirs.map(dir => posix.join(dir, name)).find(executable)
  const bash = find('bash')
  const powershell = find('pwsh')
  return { ...(bash ? { bash } : { sh: '/bin/sh' }), ...(powershell ? { powershell } : {}) }
}

const installedShells = process.platform === 'win32' ? windowsCommandShells(process.env, executable) : posixCommandShells()

export function localCommandShells(registeredGitRoots?: Iterable<string>): CommandShells {
  if (!registeredGitRoots || process.platform !== 'win32' || installedShells.bash) return installedShells
  const bash = findGitBash(registeredGitRoots, executable)
  return bash ? { ...installedShells, bash } : installedShells
}

export function defaultCommandShell(io: WorkspaceIO): CommandShell {
  return io.platform === 'win32' ? 'powershell' : io.commandShells?.bash ? 'bash' : 'sh'
}

export interface ShellCommand {
  shell: CommandShell
  file: string
  args: string[]
}

export function shellCommand(
  io: WorkspaceIO, command: string, stdin: 'ignore' | 'pipe', shell = defaultCommandShell(io),
): ShellCommand {
  const shells = io.commandShells
  if (!shells) throw new Error('当前工作区未连接或不支持执行命令')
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
