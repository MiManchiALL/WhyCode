import { createRequire } from 'node:module'
import { win32 } from 'node:path'
import type { CommandShells } from './shell.ts'

/** 常规候选都未命中时才加载 Win32 绑定，直接读取 UTF-16 安装目录。 */
function* registeredGitRoots(): Generator<string> {
  if (process.platform !== 'win32') return
  const koffi: typeof import('koffi') = createRequire(import.meta.url)('koffi')
  const registry = koffi.load(win32.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'advapi32.dll'))
  const getValue = registry.func('__stdcall', 'RegGetValueW', 'int32_t',
    ['intptr_t', 'str16', 'str16', 'uint32_t', 'void *', 'void *', 'void *'])
  const path = Buffer.alloc(32_768 * 2)
  // HKEY_CURRENT_USER、HKEY_LOCAL_MACHINE 是从有符号 LONG 扩展的预定义句柄。
  for (const key of [0x80000001 | 0, 0x80000002 | 0]) {
    const bytes = new Uint32Array([path.length])
    const result = getValue(key, 'SOFTWARE\\GitForWindows', 'InstallPath', 0x02 /* RRF_RT_REG_SZ */, null, path, bytes)
    if (result === 0) yield path.toString('utf16le', 0, bytes[0]! - 2)
  }
}

export function windowsCommandShells(
  env: NodeJS.ProcessEnv, available: (file: string) => boolean, registered: Iterable<string> = registeredGitRoots(),
): CommandShells {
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
  function findBash(candidates: Iterable<string>) {
    for (const root of candidates) {
      if (!/^[a-z]:[\\/]/i.test(root)) continue
      const bash = join(root, 'bin', 'bash.exe')
      if (available(bash) && available(join(root, 'cmd', 'git.exe')) && available(join(root, 'usr', 'bin', 'bash.exe'))) return bash
    }
  }
  const bash = findBash(roots) ?? findBash(registered)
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
