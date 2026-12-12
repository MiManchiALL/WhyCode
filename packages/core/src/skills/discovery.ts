import { localWorkspaceIO, workspacePathKey, type WorkspaceIO, type WorkspaceDirent } from '../workspace/io.ts'
import { projectDirectories } from '../project-root.ts'
import type { SkillDiagnostic, SkillScope } from './types.ts'
import { SKILL_FILE_NAME, SKILL_MAX_DOCUMENT_BYTES } from './types.ts'
import { systemSkillsRoot, userSkillsRoot } from './system.ts'

const MAX_SCAN_DEPTH = 6
const MAX_DIRECTORIES_PER_ROOT = 2_000
export const MAX_SKILL_ENTRIES_PER_ROOT = 20_000
export const SKILL_IO_CONCURRENCY = 8

export interface DiscoveryRoot {
  path: string
  scope: SkillScope
}

export async function discoveryRoots(
  projectDir: string | null,
  homeDir: string | undefined,
  io: WorkspaceIO = localWorkspaceIO,
  signal?: AbortSignal,
): Promise<DiscoveryRoot[]> {
  const { resolve, join } = io.path
  const roots: DiscoveryRoot[] = []
  if (projectDir) {
    const selected = resolve(projectDir)
    const directories = await projectDirectories(selected, io, signal)
    roots.push(...directories.map((directory) => ({
      path: join(directory, '.agents', 'skills'),
      scope: 'project' as const,
    })))
  }
  if (homeDir) {
    roots.push({ path: userSkillsRoot(homeDir, io.path), scope: 'user' })
    roots.push({ path: systemSkillsRoot(homeDir, io.path), scope: 'system' })
    roots.push({ path: join(resolve(homeDir), '.agents', 'skills'), scope: 'user' })
  }
  return roots
}

// Linux 上不同的路径段可能有相同的排序权重。先区分父目录，不能让子目录名决定父目录的顺序。
function compareNames(a: string, b: string): number {
  if (a === b) return 0
  return a.localeCompare(b, 'en') || (a < b ? -1 : 1)
}

export async function indexSkillFiles(roots: DiscoveryRoot[], io: WorkspaceIO, maxBytes: number, cold: boolean, signal?: AbortSignal) {
  if (!io.indexSkillFiles || roots.length === 0) return
  const index = new Map<string, Map<string, string | Buffer>>()
  const files = await io.indexSkillFiles([...new Set(roots.map(root => root.path))], {
    maxDepth: MAX_SCAN_DEPTH, maxDirectories: MAX_DIRECTORIES_PER_ROOT,
    maxEntries: MAX_SKILL_ENTRIES_PER_ROOT, maxFileBytes: SKILL_MAX_DOCUMENT_BYTES, maxBytes,
    maxInlineBytes: cold ? Math.min(maxBytes, 64 * 1024) : 0,
  }, signal)
  for (const [root, entries] of files) {
    // 组件的文件系统枚举顺序不确定。目录深度相同时按各层名称比较，保持与逐层发现相同的优先级。
    const ordered = [...entries].sort((a, b) => {
      if (a.directory.length !== b.directory.length) return a.directory.length - b.directory.length
      for (let i = 0; i < a.directory.length; i++) {
        const order = compareNames(a.directory[i]!, b.directory[i]!)
        if (order) return order
      }
      return 0
    })
    index.set(root, new Map(ordered.map(file => [io.path.join(root, ...file.directory, SKILL_FILE_NAME), file.source])))
  }
  return index
}

export async function discoverSkillFiles(
  root: string,
  diagnostics: SkillDiagnostic[],
  maxEntries = MAX_SKILL_ENTRIES_PER_ROOT,
  io: WorkspaceIO = localWorkspaceIO,
  signal?: AbortSignal,
): Promise<string[]> {
  const { resolve, join } = io.path
  const files: string[] = []
  const absoluteRoot = resolve(root)
  if (!await validateRoot(absoluteRoot, diagnostics, io)) return files

  const queue: { path: string; depth: number }[] = [{ path: absoluteRoot, depth: 0 }]
  let queueIndex = 0
  let visitedDirectories = 0
  let visitedEntries = 0
  while (queueIndex < queue.length) {
    signal?.throwIfAborted()
    if (visitedDirectories === MAX_DIRECTORIES_PER_ROOT) {
      diagnostics.push({ path: root, message: `目录扫描达到 ${MAX_DIRECTORIES_PER_ROOT} 个上限` })
      break
    }
    const batch = queue.slice(queueIndex, queueIndex + Math.min(
      SKILL_IO_CONCURRENCY, MAX_DIRECTORIES_PER_ROOT - visitedDirectories,
    ))
    queueIndex += batch.length
    visitedDirectories += batch.length
    // SFTP 每次访问都有网络往返；同层并行读取，仍按原 BFS 顺序应用结果和预算。
    const results = await Promise.all(batch.map(async current => {
      const errors: SkillDiagnostic[] = []
      if (current.depth > 0) {
        const info = await io.fs.lstat(current.path).catch(() => null)
        if (signal?.aborted || !info?.isDirectory() || info.isSymbolicLink()) return { entries: null, errors }
      }
      return { entries: await readDirectory(current.path, errors, io), errors }
    }))
    signal?.throwIfAborted()
    for (let index = 0; index < batch.length; index++) {
      const current = batch[index]!
      const { entries, errors } = results[index]!
      diagnostics.push(...errors)
      if (!entries) continue
      entries.sort((left, right) => compareNames(left.name, right.name))
      for (const entry of entries) {
        if (++visitedEntries > maxEntries) {
          diagnostics.push({ path: root, message: `目录条目扫描达到 ${maxEntries} 个上限` })
          return files
        }
        const path = join(current.path, entry.name)
        if (entry.isSymbolicLink()) continue
        if (entry.isFile() && entry.name === SKILL_FILE_NAME && current.depth > 0) {
          files.push(resolve(path))
          continue
        }
        if (entry.isDirectory() && current.depth < MAX_SCAN_DEPTH && !entry.name.startsWith('.')) {
          queue.push({ path, depth: current.depth + 1 })
        }
      }
    }
  }
  return files
}

export function skillPathKey(path: string, io: WorkspaceIO = localWorkspaceIO): string {
  const key = workspacePathKey(io, path)
  return io.platform === 'win32' ? key.replaceAll('\\', '/') : key
}

async function validateRoot(
  absoluteRoot: string,
  diagnostics: SkillDiagnostic[],
  io: WorkspaceIO,
): Promise<boolean> {
  try {
    const rootInfo = await io.fs.lstat(absoluteRoot)
    if (rootInfo.isSymbolicLink()) {
      diagnostics.push({ path: absoluteRoot, message: 'Skill 根目录是符号链接，已跳过' })
      return false
    }
    if (!rootInfo.isDirectory()) {
      diagnostics.push({ path: absoluteRoot, message: 'Skill 根路径不是目录，已跳过' })
      return false
    }
    return true
  } catch (error) {
    if (isNotFound(error)) return false
    diagnostics.push({
      path: absoluteRoot,
      message: `Skill 根目录检查失败：${error instanceof Error ? error.message : String(error)}`,
    })
    return false
  }
}

async function readDirectory(
  path: string,
  diagnostics: SkillDiagnostic[],
  io: WorkspaceIO,
): Promise<WorkspaceDirent[] | null> {
  try {
    return await io.fs.readdir(path, { withFileTypes: true })
  } catch (error) {
    if (isNotFound(error)) return null
    diagnostics.push({
      path,
      message: `目录读取失败：${error instanceof Error ? error.message : String(error)}`,
    })
    return null
  }
}

function isNotFound(error: unknown): boolean {
  return Boolean(
    error
    && typeof error === 'object'
    && 'code' in error
    && (error.code === 'ENOENT' || error.code === 'ENOTDIR'),
  )
}
