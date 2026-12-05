import { windowsFilePath } from '../workspace/windows-path.ts'

const SENSITIVE_FILES = new Set([
  '.gitconfig',
  '.gitmodules',
  '.bashrc',
  '.bash_profile',
  '.zshrc',
  '.profile',
  '.npmrc',
])

const SENSITIVE_DIRS = new Set(['.git', '.whycode', '.vscode', '.idea'])

export function isSensitivePath(absPath: string): boolean {
  const parts = absPath.toLowerCase().split(/[\\/]/)
  const name = parts.at(-1)!
  return SENSITIVE_FILES.has(name) || name.startsWith('.env') || parts.some(part => SENSITIVE_DIRS.has(part))
}

// Win32 设备名即使带扩展名仍有设备语义。
const DOS_DEVICE_NAMES = /^(con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\..*)?$/i

/** 只接受能按普通文件语义处理的路径。网络共享的授权由权限引擎在访问前检查。 */
export function windowsPathIssue(rawPath: string): string | null {
  const path = windowsFilePath(rawPath)
  if (/^\\\\[?.]\\|^\\\?\?\\/.test(path)) return '不支持 Windows 设备路径'
  if (path.startsWith('\\\\')) {
    const [, , server, share] = path.split('\\')
    if (!server || !share || /^(pipe|mailslot|ipc\$)$/i.test(share)) return '请指定普通共享文件夹'
  }
  if (/^[a-z]:(?!\\)/i.test(path)) return '请使用带盘符的完整路径'
  if (path.replace(/^[a-z]:/i, '').includes(':')) return '不支持 NTFS 数据流'
  const extended = rawPath.replaceAll('/', '\\').startsWith('\\\\?\\')
  for (const segment of path.split('\\')) {
    if (segment === '.' || segment === '..') {
      if (extended) return '长路径前缀后请使用完整路径，省略 . 和 ..'
      continue
    }
    if (/[. ]$/.test(segment)) return '请去掉文件名末尾的点或空格'
    if (DOS_DEVICE_NAMES.test(segment)) return '不支持 DOS 设备名'
  }
  return null
}
