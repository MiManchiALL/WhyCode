import { sshServers, type SshWorkspace } from '@whycode/core/ssh'
import { createHash } from 'node:crypto'
import { posix } from 'node:path'
import type { Client } from 'ssh2'
import { isSessionId, validateSessionId, type WorkspaceDirent, type WorkspaceFileSystem } from '@whycode/core'
import { scratchSelectionSchema, type SshScratchEntry, type SshScratchListing, type SshScratchSelection } from '../../shared/ssh.ts'
import type { SidebarProject } from '../../shared/projects.ts'
import type { DesktopSessionSummary } from '../../shared/session.ts'
import type { DesktopSessionRuntime } from '../desktop-session-runtime.ts'
import type { NewSessionState } from '../new-session-state.ts'
import type { SessionScratchPaths } from '../session-scratch.ts'
import type { SshConnections } from './connections.ts'
import { mapFileOperations } from './config-files.ts'
import { removeRemoteDirectory } from './provision.ts'

// 盘点独占可取消的 SFTP 通道，只读取元数据，不与会话争用文件句柄。
const SCAN_CONCURRENCY = 16

export function scratchParent(home: string): string {
  return posix.join(home, '.cache', 'whycode-scratch')
}

export function sshScratchPaths(home: string, sessionId: string): SessionScratchPaths {
  validateSessionId(sessionId)
  const rootDirectory = posix.join(scratchParent(home), sessionId)
  return { rootDirectory, mainDirectory: posix.join(rootDirectory, 'Main'), subagentsDirectory: posix.join(rootDirectory, 'subagents') }
}

function missingParent(error: NodeJS.ErrnoException): null {
  if (error.code === 'ENOENT') return null
  throw error
}

async function checkParent(fs: WorkspaceFileSystem, parent: string): Promise<boolean> {
  const canonical = await fs.realpath(parent).catch(missingParent)
  if (canonical === null) return false
  if (canonical !== parent) throw new Error('远端临时目录不能经过符号链接，已保留文件')
  return true
}

async function readParent(fs: WorkspaceFileSystem, parent: string): Promise<WorkspaceDirent[] | null> {
  if (!await checkParent(fs, parent)) return null
  // OpenSSH 的 REALPATH 允许末级目录不存在，OPENDIR 才会返回 ENOENT。
  return fs.readdir(parent, { withFileTypes: true }).catch(missingParent)
}

export interface ScratchReferences {
  sessions: readonly Pick<DesktopSessionSummary, 'sessionId' | 'title' | 'workspace'>[]
  runtimes: readonly Pick<DesktopSessionRuntime, 'runtimeId' | 'sessionId' | 'workspace'>[]
  draft: NewSessionState | null
  projects: readonly Pick<SidebarProject, 'directory' | 'remote'>[]
}

function* workspaceDirectories(refs: ScratchReferences) {
  for (const project of refs.projects) if (project.remote) yield project.directory
  for (const { workspace } of [...refs.runtimes, ...refs.sessions, ...(refs.draft ? [refs.draft] : [])]) {
    if (workspace?.mode === 'ssh') for (const server of sshServers(workspace)) yield server.workingDirectory
  }
}

/** 已损坏的会话和经不同地址登录的同一账号也可能拥有目录，不能仅按目标过滤 ID。 */
function localReferences(target: string, parent: string, refs: ScratchReferences) {
  const owners = new Map<string, string>()
  for (const path of workspaceDirectories(refs)) {
    const relative = posix.relative(parent, path)
    if (relative && relative !== '..' && !relative.startsWith('../')) owners.set(relative.split('/')[0]!, '包含本机登记的 SSH 项目')
  }
  const track = (id: string, workspace: SshWorkspace | undefined, reason: string) => {
    owners.set(id, reason)
    if (!workspace) return
    for (const server of sshServers(workspace)) owners.set(server.scratchId ?? id, reason)
    for (const item of workspace.pendingCleanup ?? []) owners.set(item.scratchId, '会话待清理的临时目录')
  }
  for (const { runtimeId, sessionId, workspace } of refs.runtimes) {
    track(sessionId ?? runtimeId, workspace.mode === 'ssh' ? workspace : undefined, '本机正在使用')
  }
  if (refs.draft) track(refs.draft.runtimeId, refs.draft.workspace.mode === 'ssh' ? refs.draft.workspace : undefined, '未发送的草稿')
  for (const { sessionId, title, workspace } of refs.sessions) {
    const ssh = workspace?.mode === 'ssh' ? workspace : undefined
    track(sessionId, ssh, ssh && sshServers(ssh).some(server => server.target === target) ? title : '本机有同 ID 会话')
  }
  return owners
}

/** 只读 SFTP 目录项。摘要绑定服务器、规范路径和整棵树的元数据，不读取附件正文。 */
async function inspect(fs: WorkspaceFileSystem, target: string, parent: string, entry: WorkspaceDirent, signal?: AbortSignal): Promise<SshScratchEntry> {
  signal?.throwIfAborted()
  const { name } = entry
  const protect = (reason: string): SshScratchEntry => ({ name, status: 'protected', reason })
  if (!entry.isDirectory() || entry.isSymbolicLink()) return protect('不是普通目录')
  if (!scratchSelectionSchema.shape.name.safeParse(name).success) return protect('无法识别目录名')
  const root = posix.join(parent, name)
  if (await fs.realpath(root) !== root) return protect('目录路径经过符号链接')
  const regular = isSessionId(name)
  const hash = createHash('sha256').update(JSON.stringify([target, root, entry.mode, entry.mtimeMs]))
  let files = 0, bytes = 0
  const pending = [root]
  let count = 0
  while (pending.length) {
    signal?.throwIfAborted()
    const directory = pending.pop()!
    const children = await fs.readdir(directory, { withFileTypes: true })
    count += children.length
    if (count > 100_000) return protect('目录项超过 10 万，未完成统计')
    if (directory === root) {
      const unknown = children.some(child => !child.isDirectory() || !['Main', 'subagents'].includes(child.name))
      if (unknown || (!regular && !children.length)) return protect('无法确认临时目录结构')
    }
    children.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
    for (const child of children) {
      if (child.name === '.' || child.name === '..' || /[/\0]/u.test(child.name)) return protect('文件名无效')
      const path = posix.join(directory, child.name)
      hash.update(JSON.stringify([path, child.mode, child.mtimeMs, child.size]))
      if (child.isDirectory()) pending.push(path)
      else if (child.isFile() && Number.isSafeInteger(child.size) && child.size >= 0) {
        files++
        bytes += child.size
      } else return protect('含链接或特殊文件')
    }
  }
  return { name, status: regular ? 'unreferenced' : 'irregular', files, bytes, revision: hash.digest('hex') }
}

export class SshScratch {
  private readonly connections: SshConnections
  private readonly references: () => Promise<ScratchReferences>

  constructor(connections: SshConnections, references: () => Promise<ScratchReferences>) {
    this.connections = connections
    this.references = references
  }

  async list(id: string, signal?: AbortSignal): Promise<SshScratchListing> {
    const target = await this.connections.verifiedTarget(id)
    const { directory, entries } = await this.connections.withFiles(id, async (fs, home) => {
      const directory = scratchParent(home)
      const children = await readParent(fs, directory) ?? []
      const entries = await mapFileOperations(children, async (child): Promise<SshScratchEntry> => {
        try { return await inspect(fs, target, directory, child, signal) }
        catch (error) {
          const code = (error as NodeJS.ErrnoException).code
          if (code !== 'ENOENT' && code !== 'EACCES') throw error
          return { name: child.name, status: 'protected', reason: code === 'ENOENT' ? '目录已变化，请刷新' : '没有读取权限' }
        }
      }, SCAN_CONCURRENCY)
      return { directory, entries }
    }, target, { signal })
    signal?.throwIfAborted()
    if (!entries.length) return { directory, entries }
    const refs = await this.references()
    signal?.throwIfAborted()
    const owners = localReferences(target, directory, refs)
    const rows = entries.map((entry): SshScratchEntry => {
      const reason = owners.get(entry.name)
      return reason === undefined ? entry : { name: entry.name, files: entry.files, bytes: entry.bytes, status: 'referenced', reason }
    })
    rows.sort((a, b) => Number('revision' in b) - Number('revision' in a) || (b.bytes ?? 0) - (a.bytes ?? 0) || a.name.localeCompare(b.name))
    return { directory, entries: rows }
  }

  async remove(id: string, selection: SshScratchSelection): Promise<void> {
    const target = await this.connections.verifiedTarget(id)
    await this.connections.withConfigurationFiles(id, async (fs, home, client) => {
      const directory = scratchParent(home)
      const children = await readParent(fs, directory)
      if (!children) throw new Error('远端临时目录已不存在，请刷新')
      const child = children.find(item => item.name === selection.name)
      const entry = child && await inspect(fs, target, directory, child)
      if (!entry || !('revision' in entry) || entry.revision !== selection.revision) throw new Error('远端临时目录已变化或无法确认归属，请刷新后重新确认')
      const owners = localReferences(target, directory, await this.references())
      if (owners.has(entry.name)) throw new Error('本机仍在使用此目录，已保留文件')
      await this.removeDirectory(fs, client, posix.join(directory, entry.name))
    }, target)
  }

  async removeSession(sessionId: string, target: string, expectedHome?: string): Promise<void> {
    const id = await this.connections.connectionIdForTarget(target)
    await this.connections.withFiles(id, (fs, home, client) => {
      if (expectedHome && home !== expectedHome) throw new Error('服务器用户主目录已变化，已保留文件')
      return this.removeDirectory(fs, client, sshScratchPaths(home, sessionId).rootDirectory)
    }, target)
  }

  private async removeDirectory(fs: WorkspaceFileSystem, client: Client, directory: string): Promise<void> {
    const parent = posix.dirname(directory)
    if (!await checkParent(fs, parent)) return
    await removeRemoteDirectory(client, directory)
    await this.removeEmptyParent(fs, parent)
  }

  async removeEmptyParent(fs: WorkspaceFileSystem, parent: string): Promise<void> {
    // 仅最后一项需要读本机会话。递归清理可能耗时，回收父目录时重新核对工作区绑定。
    const entries = await fs.readdir(parent, { withFileTypes: true }).catch(missingParent)
    if (entries?.length !== 0) return
    for (const directory of workspaceDirectories(await this.references())) {
      if (posix.relative(parent, directory) === '') return
    }
    await fs.rmdir(parent).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTEMPTY') throw error
    })
  }
}
