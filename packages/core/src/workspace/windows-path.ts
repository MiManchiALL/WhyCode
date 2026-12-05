import { win32 } from 'node:path'
import type { WorkspaceFileSystem } from './io.ts'

/** 普通盘符和共享目录的长路径前缀不改变授权范围。其它设备命名空间不做转换。 */
export function windowsFilePath(value: string): string {
  const path = value.replaceAll('/', '\\')
  if (/^\\\\\?\\[a-z]:\\/i.test(path)) return path.slice(4)
  if (/^\\\\\?\\UNC\\/i.test(path)) return '\\\\' + path.slice(8)
  return path
}

const shortName = /~\d+(?:\.[^\\]*)?(?:\\|$)/

/** 只展开短名段，保留目录联接本身的授权边界和新文件尚不存在的后缀。 */
export async function expandWindowsNames(fs: WorkspaceFileSystem, absolute: string) {
  const path = windowsFilePath(absolute)
  if (!shortName.test(path)) return { path, linkedAlias: false }
  const { root } = win32.parse(path)
  const parts = path.slice(root.length).split('\\')
  let linkedAlias = false
  for (let i = 0; i < parts.length; i++) {
    if (!shortName.test(parts[i]!)) continue
    const entry = root + parts.slice(0, i + 1).join('\\')
    try {
      if ((await fs.lstat(entry)).isSymbolicLink()) {
        // realpath 只能得到链接目标，无法判断入口的长名是否为 .git 等敏感名称。
        linkedAlias = true
      } else {
        parts[i] = win32.basename(await fs.realpath(entry))
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      break
    }
  }
  return { path: root + parts.join('\\'), linkedAlias }
}
