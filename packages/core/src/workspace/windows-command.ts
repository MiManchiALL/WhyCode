import { win32 } from 'node:path'
import type { CommandShells } from './shell.ts'

export function findGitBash(candidates: Iterable<string>, available: (file: string) => boolean): string | undefined {
  const { join } = win32
  for (const root of candidates) {
    if (!/^[a-z]:[\\/]/i.test(root)) continue
    const bash = join(root, 'bin', 'bash.exe')
    if (available(bash) && available(join(root, 'cmd', 'git.exe')) && available(join(root, 'usr', 'bin', 'bash.exe'))) return bash
  }
}

export function windowsCommandShells(env: NodeJS.ProcessEnv, available: (file: string) => boolean): CommandShells {
  const { join, dirname, basename } = win32
  const dirs = (env.PATH?.match(/(?:[^";]|"[^"]*")+/g) ?? []).map(dir => dir.replaceAll('"', '').trim())
    .filter(dir => /^[a-z]:[\\/]/i.test(dir))
  const programs = env.ProgramFiles ?? 'C:\\Program Files'
  const powershell = [join(programs, 'PowerShell', '7'), ...dirs].map(dir => join(dir, 'pwsh.exe')).find(available)
    ?? join(env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  // System32 的 bash.exe 是 WSL 入口。Git 的 bin 启动器还会把 Unix 工具加到 PATH 前面。
  const roots = new Set<string>()
  for (const dir of dirs) {
    if (!/^(cmd|bin)$/i.test(basename(dir))) continue
    const parent = dirname(dir)
    roots.add(basename(parent).toLowerCase() === 'usr' ? dirname(parent) : parent)
  }
  roots.add(join(programs, 'Git'))
  if (env.LOCALAPPDATA) roots.add(join(env.LOCALAPPDATA, 'Programs', 'Git'))
  const bash = findGitBash(roots, available)
  return bash ? { powershell, bash } : { powershell }
}

/** 创建 ConPTY 或发送 SSH 请求前检查 CreateProcessW 上限，包含分隔符和末尾 NUL。 */
export function checkWindowsCommandLength(file: string, args: string[]): void {
  let length = 0
  for (const arg of [file, ...args]) {
    const quote = !arg || /[ \t"]/.test(arg)
    length += arg.length + 1 + (quote ? 2 : 0)
    if (quote) {
      // 引号前的反斜杠和外层引号前的尾随反斜杠都要加倍。
      let slashes = 0
      for (const char of arg) {
        if (char === '"') length += slashes + 1
        slashes = char === '\\' ? slashes + 1 : 0
      }
      length += slashes
    }
  }
  if (length > 32_767) throw new Error('超过 Windows 命令行长度限制，请将脚本保存到文件后运行')
}
