import * as fs from 'node:fs/promises'
import { createReadStream, createWriteStream } from 'node:fs'
import path from 'node:path'
import type { Readable, Writable } from 'node:stream'
import type { WorkspaceProcess } from './process.ts'
import { localCommandShells, type CommandShells, type ShellCommand } from './shell.ts'
import { expandWindowsNames, windowsFilePath } from './windows-path.ts'

export interface WorkspaceStat {
  size: number
  mode: number
  dev?: number
  ino?: number
  mtimeMs?: number
  isFile(): boolean
  isDirectory(): boolean
  isSymbolicLink(): boolean
}
export interface WorkspaceDirent extends WorkspaceStat { name: string }
export interface WorkspaceReader {
  stat(): Promise<WorkspaceStat>
  read(buffer: Buffer, offset: number, length: number, position: number): Promise<{ bytesRead: number }>
  close(): Promise<void>
}

export interface WorkspaceWriter {
  write(buffer: Buffer, offset: number, length: number, position: number): Promise<{ bytesWritten: number }>
  close(): Promise<void>
}

/** Only workspace resources use this interface. Journals, credentials and blobs stay on the host. */
export interface WorkspaceFileSystem {
  stat(path: string): Promise<WorkspaceStat>
  lstat(path: string): Promise<WorkspaceStat>
  realpath(path: string): Promise<string>
  readFile(path: string): Promise<Buffer>
  readFile(path: string, encoding: 'utf8'): Promise<string>
  writeFile(path: string, data: string | Uint8Array, options?: 'utf8' | { mode?: number; flag?: string; flush?: boolean }): Promise<void>
  open(path: string, flags: 'r'): Promise<WorkspaceReader>
  openExclusive(path: string, mode: number): Promise<WorkspaceWriter>
  createReadStream(path: string, options?: { encoding?: BufferEncoding; start?: number; end?: number; signal?: AbortSignal }): Readable
  createWriteStream(path: string, options?: { flags?: 'w' | 'wx'; mode?: number; flush?: boolean }): Writable
  readdir(path: string, options: { withFileTypes: true }): Promise<WorkspaceDirent[]>
  mkdir(path: string, options?: { recursive?: boolean; mode?: number }): Promise<unknown>
  rm(path: string, options: { force?: boolean; recursive?: boolean }): Promise<void>
  unlink(path: string): Promise<void>
  rmdir(path: string): Promise<void>
  rename(source: string, destination: string): Promise<void>
  copyFile(source: string, destination: string, mode?: number): Promise<void>
  chmod(path: string, mode: number): Promise<void>
}

export interface CapturedCommandOutput {
  output: string
  totalBytes: number
  totalLines: number
  fullOutputPath?: string
  error?: string
}

export interface CommandOutputTransfer {
  /** 远端确认不再保存前台副本后，才可交付后台任务。 */
  ready?: Promise<void>
  /** 写入失败会拒绝，成功后可附带独立的副本清理诊断。 */
  done: Promise<void | string>
}

export interface WorkspaceIO {
  /** Stable target identity, independent of display names and network reconnects. */
  readonly identity: string
  readonly platform: NodeJS.Platform
  readonly path: typeof path
  readonly fs: WorkspaceFileSystem
  readonly commandShells?: CommandShells
  spawn?: (command: string | ShellCommand, cwd: string) => WorkspaceProcess
  /** 独立的模型终端。只在工作区支持时提供，终端内容由 stdout 交付。 */
  spawnPty?: (command: ShellCommand, cwd: string) => WorkspaceProcess
  captureCommand?: (command: ShellCommand, cwd: string, options: {
    directory?: string; maxBytes: number; maxLines: number; onProgress?: (text: string) => void; transferable?: boolean
  }) => { process: WorkspaceProcess; result: Promise<CapturedCommandOutput>; transfer?: (output: Writable) => CommandOutputTransfer }
  /** 定位逻辑行和 Unicode 列，只传回有界文本及判断下一行所需的前瞻。 */
  readTextWindow?: (path: string, range: { offset: number; column: number; limit?: number; maxBytes: number },
    signal: AbortSignal) => Promise<{ text: string } | { lines: number } | { columns: number } | { unreadable: 'not-file' | 'binary' }>
  /** 只返回扫描完整的根目录。source 为正文的 SHA-256，首次扫描可直接携带小文件的原始字节。 */
  indexSkillFiles?: (roots: readonly string[], limits: {
    maxDepth: number; maxDirectories: number; maxEntries: number; maxFileBytes: number; maxBytes: number; maxInlineBytes: number
  }, signal?: AbortSignal) => Promise<ReadonlyMap<string, readonly { directory: string[]; source: string | Buffer }[]>>
  /** 宿主提供的受管搜索程序；参数直接传递，不经过 shell。 */
  ripgrep?: (args: string[], cwd: string) => WorkspaceProcess
  /** 本地桌面分发的搜索程序绝对路径。 */
  readonly ripgrepPath?: string
}

export const localWorkspaceIO: WorkspaceIO = {
  identity: 'local', platform: process.platform, path, commandShells: localCommandShells(),
  fs: {
    ...fs,
    openExclusive: (path, mode) => fs.open(path, 'wx', mode),
    createReadStream,
    createWriteStream,
    readdir: async (directory, options) => (await fs.readdir(directory, options)).map(entry => ({
      name: entry.name, size: 0, mode: 0,
      isFile: () => entry.isFile(), isDirectory: () => entry.isDirectory(),
      isSymbolicLink: () => entry.isSymbolicLink(),
    })),
  },
}

export function workspacePathKey(io: WorkspaceIO, value: string): string {
  const absolute = io.path.resolve(value)
  return io.platform === 'win32' ? windowsFilePath(absolute).toLowerCase() : absolute
}

/** Resolve through existing ancestors as well, so a new file cannot escape via a symlink. */
async function canonicalPath(io: WorkspaceIO, value: string): Promise<string> {
  let candidate = io.path.resolve(value)
  const tail: string[] = []
  for (;;) {
    try { return io.path.join(await io.fs.realpath(candidate), ...tail) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      const parent = io.path.dirname(candidate)
      if (parent === candidate) throw error
      tail.unshift(io.path.basename(candidate))
      candidate = parent
    }
  }
}

/** 授权与文件工具共用同一拼写。联接入口和真实目标必须同时落在对应的允许根内。 */
export async function inspectWorkspacePath(
  io: WorkspaceIO, input: string, project: string, additional: readonly string[],
) {
  if (input.includes('\0')) throw new Error('文件路径含有无效字符')
  const absolute = io.path.resolve(project, input)
  const expand = (value: string) => io.platform === 'win32'
    ? expandWindowsNames(io.fs, value)
    : { path: value, linkedAlias: false }
  const { path, linkedAlias } = await expand(absolute)
  const canonical = await canonicalPath(io, path)
  for (const root of [project, ...additional]) {
    const original = io.path.resolve(project, root)
    const resolved = original === absolute ? path : (await expand(original)).path
    if (!within(io, resolved, path)) continue
    if (resolved !== path && !within(io, await canonicalPath(io, resolved), canonical)) continue
    // 搜索结果、交付物和检查点都以会话的项目路径为基准，保留项目根原有的拼写。
    const allowedPath = root === project && original !== resolved
      ? io.path.join(original, io.path.relative(resolved, path))
      : path
    return { path, canonical, linkedAlias, allowedPath }
  }
  return { path, canonical, linkedAlias, allowedPath: null }
}

export async function outsideWorkspaceBoundary(
  io: WorkspaceIO, input: string, project: string, additional: readonly string[],
): Promise<string | null> {
  const { path, allowedPath } = await inspectWorkspacePath(io, input, project, additional)
  return allowedPath === null ? path : null
}

export function within(io: WorkspaceIO, root: string, value: string): boolean {
  const relative = io.path.relative(workspacePathKey(io, root), workspacePathKey(io, value))
  return relative === '' || (!io.path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${io.path.sep}`))
}
