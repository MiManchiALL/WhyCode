import { randomUUID } from 'node:crypto'
import { serverViewKey, sshServers, sshWorkspaceSchema, type SshServer, type SshWorkspace } from '@whycode/core/ssh'
import type { SshSelection } from '../../shared/ssh.ts'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { join, posix } from 'node:path'
import { localCommandShells, localWorkspaceIO, uploadedFiles, validateSessionId, type SessionJournal, type WorkspaceBinding } from '@whycode/core'
import type { RuntimeWorkspace } from '../../shared/workspace.ts'
import type { SessionScratchPaths } from '../session-scratch.ts'
import type { DesktopSessionRuntime } from '../desktop-session-runtime.ts'
import { resolveRemoteDirectory, SshConnections, type ConnectedHost } from './connections.ts'
import { SshConnectionMissingError } from './store.ts'
import { SshScratch, sshScratchPaths, type ScratchReferences } from './scratch.ts'
import type { TerminalPty } from '../terminal-sessions.ts'
import { spawnCommandPty } from '../local-pty.ts'
import { registeredGitRoots } from '../windows-git.ts'
import type { RemoteCleanupFailure } from '../../shared/session.ts'
import { SshSessionWorkspace } from './session-workspace.ts'

export class RemoteCleanupError extends Error {
  readonly failure: RemoteCleanupFailure
  readonly cleaned?: string[]
  constructor(cause: unknown, cleaned?: string[]) {
    super(cause instanceof Error ? cause.message : String(cause), { cause })
    this.cleaned = cleaned
    this.failure = cause instanceof SshConnectionMissingError ? 'connection-missing' : 'failed'
  }
}

export class SshWorkspaces {
  readonly connections: SshConnections
  readonly scratch: SshScratch
  private readonly localIO: typeof localWorkspaceIO
  constructor(connections: SshConnections, references: () => Promise<ScratchReferences> = async () => ({
    sessions: [], runtimes: [], draft: null, projects: [],
  })) {
    this.connections = connections
    this.scratch = new SshScratch(connections, references)
    const bundled = join(connections.resources, `ripgrep-win32-${process.arch}.exe`)
    this.localIO = {
      ...localWorkspaceIO, commandShells: localCommandShells(registeredGitRoots()), spawnPty: spawnCommandPty,
      ...(process.platform === 'win32' && existsSync(bundled) ? { ripgrepPath: bundled } : {}),
    }
  }
  describe(runtime: DesktopSessionRuntime) {
    const workspace = runtime.workspace
    if (workspace.mode !== 'ssh') throw new Error('不是 SSH 工作区')
    runtime.ssh ??= new SshSessionWorkspace(runtime, this)
    runtime.workspaceIO = this.io(workspace)
    runtime.workspaceScratch = runtime.ssh.paths(workspace)
    return { home: workspace.home, scratch: runtime.workspaceScratch }
  }
  /** 登记新项目前，必须在用户已连接的服务器上取得真实路径。 */
  async select(target: string, directory: string) {
    const id = await this.connections.connectionIdForTarget(target)
    const selectedDirectory = await resolveRemoteDirectory(this.connections.host(id, target), directory)
    return this.selectServers([{ target, selectedDirectory }])
  }
  /** 已选目录只需本机的身份与主目录记录，远端校验留给实际访问。 */
  async selectServers(selection: readonly SshSelection[], current?: SshWorkspace) {
    const members = current ? sshServers(current) : []
    const configured = await this.connections.configuredTargets()
    for (const { target, label, selectedDirectory } of selection) {
      const connection = configured.get(target)
      if (!connection) throw new SshConnectionMissingError()
      if (!connection.home) throw new Error('请先连接一次服务器')
      members.push({
        target, label: label ?? connection.name, home: connection.home, workingDirectory: selectedDirectory,
        ...(members.length ? { scratchId: randomUUID() } : {}),
      })
    }
    return sshBinding(members, current?.pendingCleanup)
  }
  io(workspace: RuntimeWorkspace) {
    return workspace.mode === 'ssh' ? this.connections.io(workspace.target) : this.localIO
  }
  async connect(workspace: RuntimeWorkspace) {
    if (workspace.mode !== 'ssh') return null
    const id = await this.connections.connectionIdForTarget(workspace.target)
    const result = await this.connections.resume(id)
    if (result.status !== 'connected') throw new Error('请先在连接设置中确认服务器指纹')
    const host = this.connections.host(id, workspace.target)
    await this.checkDirectory(host, workspace)
    return host
  }
  async checkDirectory(host: ConnectedHost, member: SshServer) {
    if (host.home !== member.home) throw new Error(`服务器 ${member.label} 的用户主目录已变化，本次操作未执行。`)
    if (await resolveRemoteDirectory(host, member.workingDirectory) !== member.workingDirectory) {
      throw new Error(`服务器 ${member.label} 的工作目录已变化，本次操作未执行。`)
    }
  }
  async prepare(runtime: DesktopSessionRuntime): Promise<{ home: string; scratch: SessionScratchPaths } | null> {
    const host = await this.connect(runtime.workspace)
    if (!host) return null
    const remote = this.describe(runtime)
    const member = runtime.ssh!.current()
    await runtime.journal?.claimSshScratch(serverViewKey(member))
    await this.ensureScratch(host, member.scratchId ?? runtime.sessionId ?? runtime.runtimeId)
    return remote
  }
  async ensureScratch(host: ConnectedHost, sessionId: string) {
    const scratch = sshScratchPaths(host.home, sessionId)
    for (const directory of [posix.dirname(scratch.rootDirectory), scratch.rootDirectory, scratch.mainDirectory, scratch.subagentsDirectory]) {
      await host.io.fs.mkdir(directory, { recursive: true })
      if (await host.io.fs.realpath(directory) !== directory) throw new Error('远端临时目录不能经过符号链接')
    }
    return scratch
  }
  async snapshotServers(source: SessionJournal, fork: SessionJournal) {
    const from = source.workspace
    const to = fork.workspace
    if (from.mode !== 'ssh' || to.mode !== 'ssh') throw new Error('不是 SSH 会话')
    const destinations = new Map(sshServers(to).map(member => [member.target, member]))
    const uploads = uploadedFiles(fork.initialFileAttachments)
    const completed: SshServer[] = []
    try {
      for (const member of sshServers(from)) {
        if (!from.scratchKeys?.includes(serverViewKey(member))) continue
        const destination = destinations.get(member.target)
        if (!destination) throw new Error('分支的服务器与来源会话不一致')
        const host = await this.connect({ mode: 'ssh', ...member })
        if (!host) throw new Error('不是 SSH 工作区')
        await fork.claimSshScratch(serverViewKey(destination))
        await this.snapshot(host, member.scratchId ?? source.sessionId, destination.scratchId ?? fork.sessionId,
          uploads.filter(file => file.serverKey === serverViewKey(destination)).map(file => file.id))
        completed.push(destination)
      }
    } catch (error) {
      if (completed.length) {
        await this.removeOwnedScratch(fork.sessionId, completed).catch(cleanup => {
          throw new AggregateError([error, cleanup], '创建服务器组临时目录快照失败且未能完整清理')
        })
      }
      throw error
    }
  }
  async snapshot(host: ConnectedHost, sourceId: string, targetId: string, attachmentIds: readonly string[]): Promise<void> {
    const source = await this.ensureScratch(host, sourceId)
    const target = sshScratchPaths(host.home, targetId)
    await host.io.fs.mkdir(target.rootDirectory)
    try {
      const copy = host.processes.spawn({
        executable: host.executable,
        args: ['copy-scratch', source.rootDirectory, target.rootDirectory],
      }, host.home)
      let diagnostic = ''
      copy.stdout.resume()
      copy.stderr.setEncoding('utf8').on('data', (text: string) => { diagnostic = (diagnostic + text).slice(-4096) })
      let inputError: Error | undefined
      copy.stdin.once('error', error => { inputError = error; void copy.terminate() })
      // 远端 stdin 使用分帧 RPC，长会话的附件清单按批次写入。
      for (let i = 0; i < attachmentIds.length; i += 256) {
        copy.stdin.write(attachmentIds.slice(i, i + 256).join('\n') + '\n')
      }
      copy.stdin.end()
      const [code] = await once(copy, 'close')
      if (inputError) throw inputError
      if (code !== 0) throw new Error(diagnostic.trim() || '远端临时目录复制失败')
    } catch (error) {
      await this.removeScratchOnTarget(targetId, host.target).catch(cleanup => {
        throw new AggregateError([error, cleanup], '创建远端临时目录快照失败且未能完整清理')
      })
      throw error
    }
  }
  async removeScratch(sessionId: string, workspace: WorkspaceBinding | undefined, cleaned?: readonly string[]): Promise<void> {
    validateSessionId(sessionId)
    if (workspace?.mode !== 'ssh') return
    const active = sshServers(workspace).filter(member => workspace.scratchKeys?.includes(serverViewKey(member)))
    await this.removeOwnedScratch(sessionId, [...active, ...workspace.pendingCleanup ?? []], cleaned)
  }
  private async removeOwnedScratch(
    sessionId: string, owned: readonly Omit<SshServer, 'workingDirectory'>[], cleaned: readonly string[] = [],
  ) {
    const first = owned[0]
    if (!first) return
    if (owned.length === 1 && !first.scratchId) return this.removeScratchOnTarget(sessionId, first.target, first.home)
    const completed = new Set(cleaned)
    const failures: string[] = []
    for (const item of owned) {
      const id = item.scratchId ?? sessionId
      if (completed.has(id)) continue
      try {
        await this.scratch.removeSession(id, item.target, item.home)
        completed.add(id)
      } catch (error) {
        failures.push(`${item.label} · ${error instanceof Error ? error.message : String(error)}\n${id}`)
      }
    }
    if (failures.length) {
      const done = owned.filter(item => completed.has(item.scratchId ?? sessionId)).map(item => item.label)
      if (done.length) failures.unshift(`已清理 ${done.join('、')}`)
      throw new RemoteCleanupError(new Error(failures.join('\n')), [...completed])
    }
  }
  private async removeScratchOnTarget(sessionId: string, target: string, home?: string): Promise<void> {
    return this.scratch.removeSession(sessionId, target, home).catch((error: unknown) => {
      throw new RemoteCleanupError(error)
    })
  }
  async terminal(runtime: Pick<DesktopSessionRuntime, 'workspace'>, cwd: string): Promise<TerminalPty> {
    // 草稿可能只打开终端就更换项目，不会登记为可删除的会话。
    const host = await this.connect(runtime.workspace)
    if (!host) throw new Error('不是 SSH 工作区')
    const process = host.processes.spawn('exec "${SHELL:-/bin/sh}" -l', cwd, { cols: 80, rows: 24 })
    process.on('error', () => {})
    let cols = 80
    let rows = 24
    const pty: TerminalPty = {
      get cols() { return cols }, get rows() { return rows },
      write: value => { process.stdin.write(value) },
      resize: (nextCols, nextRows) => { cols = nextCols; rows = nextRows; void process.resize(cols, rows).catch(() => {}) },
      pause: () => { process.stdout.pause() }, resume: () => { process.stdout.resume() },
      kill: () => { void process.terminate() },
      terminate: () => process.terminate(),
      onData: callback => { process.stdout.setEncoding('utf8'); process.stdout.on('data', callback); return { dispose: () => { process.stdout.off('data', callback) } } },
      onExit: callback => {
        const listener = (code: number | null) => callback({ exitCode: code ?? 1 })
        process.on('close', listener)
        if (process.closed) queueMicrotask(() => listener(process.exitCode))
        return { dispose: () => { process.off('close', listener) } }
      },
    }
    return pty
  }
}

export function sshBinding(members: readonly SshServer[], pendingCleanup?: SshWorkspace['pendingCleanup']): SshWorkspace {
  const [first, ...additional] = members
  if (!first) throw new Error('会话至少需要保留一台服务器')
  const parsed = sshWorkspaceSchema.safeParse({
    mode: 'ssh', ...first, ...(additional.length ? { additional } : {}), ...(pendingCleanup?.length ? { pendingCleanup } : {}),
  })
  if (!parsed.success) throw new Error(parsed.error.issues[0]?.message)
  return parsed.data
}
