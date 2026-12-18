import { createRequire } from 'node:module'
import { win32 } from 'node:path'

/** 常规候选都未命中时才加载 Win32 绑定，直接读取 UTF-16 安装目录。 */
export function* registeredGitRoots(): Generator<string> {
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
