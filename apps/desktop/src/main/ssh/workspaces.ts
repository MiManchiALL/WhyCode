import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { join, posix } from 'node:path'
import { localWorkspaceIO, validateSessionId, type WorkspaceBinding } from '@whycode/core'
import type { RuntimeWorkspace } from '../../shared/workspace.ts'
import type { SessionScratchPaths } from '../session-scratch.ts'
import type { DesktopSessionRuntime } from '../desktop-session-runtime.ts'
import { resolveRemoteDirectory, SshConnections, type ConnectedHost } from './connections.ts'
import { SshConnectionMissingError } from './store.ts'
import { removeRemoteDirectory } from './provision.ts'
import type { TerminalPty } from '../terminal-sessions.ts'
import type { RemoteCleanupFailure } from '../../shared/session.ts'
import { sshMessageUnavailableReason } from '../../shared/ssh.ts'

export class SshScratchCleanupError extends Error {
  readonly failure: RemoteCleanupFailure
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause })
    this.failure = cause instanceof SshConnectionMissingError ? 'connection-missing' : 'failed'
  }
}

export class SshWorkspaces {
  readonly connections: SshConnections
  private readonly localIO: typeof localWorkspaceIO
  constructor(connections: SshConnections) {
    this.connections = connections
    const bundled = join(connections.resources, `ripgrep-win32-${process.arch}.exe`)
    this.localIO = process.platform === 'win32' && existsSync(bundled)
      ? { ...localWorkspaceIO, ripgrepPath: bundled }
      : localWorkspaceIO
  }
  async assertMessageAllowed(workspace: RuntimeWorkspace): Promise<void> {
    if (workspace.mode !== 'ssh') return
    const id = await this.connections.connectionIdForTarget(workspace.target)
    const reason = sshMessageUnavailableReason(this.connections.status(id))
    if (reason) throw new Error(reason)
  }
  async select(target: string, directory: string): Promise<Extract<WorkspaceBinding, { mode: 'ssh' }>> {
    const id = await this.connections.connectionIdForTarget(target)
    const connected = await this.connections.resume(id)
    if (connected.status !== 'connected') throw new Error('请先在连接设置中确认服务器指纹')
    const path = await resolveRemoteDirectory(this.connections.host(id, target), directory)
    const connection = await this.connections.store.get(id)
    return { mode: 'ssh', target: this.connections.host(id, target).target, label: connection.connection.name, workingDirectory: path }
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
    if (!(await host.io.fs.stat(workspace.workingDirectory)).isDirectory()) throw new Error('远端工作目录不存在或不是文件夹')
    return host
  }
  async prepare(runtime: DesktopSessionRuntime): Promise<{ home: string; scratch: SessionScratchPaths } | null> {
    const host = await this.connect(runtime.workspace)
    if (!host) return null
    runtime.workspaceIO = this.io(runtime.workspace)
    const scratch = await ensureScratch(host, runtime.sessionId ?? runtime.runtimeId)
    runtime.workspaceScratch = scratch
    return { home: host.home, scratch }
  }
  async snapshot(host: ConnectedHost, sourceId: string, targetId: string, attachmentIds: readonly string[]): Promise<void> {
    const source = await ensureScratch(host, sourceId)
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
  async removeScratch(sessionId: string, workspace: WorkspaceBinding | undefined): Promise<void> {
    validateSessionId(sessionId)
    if (workspace?.mode !== 'ssh') return
    return this.removeScratchOnTarget(sessionId, workspace.target)
  }
  private async removeScratchOnTarget(sessionId: string, target: string): Promise<void> {
    return this.connections.connectionIdForTarget(target).then(id => this.connections.withFiles(id, async (fs, home, client) => {
      const { rootDirectory } = sshScratchPaths(home, sessionId)
      const parent = posix.dirname(rootDirectory)
      const canonical = await fs.realpath(parent).catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return null; throw error })
      if (canonical === null) return
      if (canonical !== parent) throw new Error('远端临时目录不能经过符号链接，已保留文件')
      await removeRemoteDirectory(client, rootDirectory)
      await fs.rmdir(parent).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT' && error.code !== 'ENOTEMPTY') throw error
      })
    }, target)).catch((error: unknown) => {
      throw new SshScratchCleanupError(error)
    })
  }
  async terminal(runtime: DesktopSessionRuntime, cwd: string): Promise<TerminalPty> {
    await this.prepare(runtime)
    const workspace = runtime.workspace
    if (workspace.mode !== 'ssh') throw new Error('不是 SSH 工作区')
    const process = this.connections.targetHost(workspace.target).processes.spawn('exec "${SHELL:-/bin/sh}" -l', cwd, { cols: 80, rows: 24 })
    process.on('error', () => {})
    let cols = 80
    let rows = 24
    const pty: TerminalPty = {
      get cols() { return cols }, get rows() { return rows },
      write: value => { process.stdin.write(value) },
      resize: (nextCols, nextRows) => { cols = nextCols; rows = nextRows; void process.resize(cols, rows).catch(() => {}) },
      pause: () => { process.stdout.pause() }, resume: () => { process.stdout.resume() },
      kill: () => { void process.terminate() },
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

export function sshScratchPaths(home: string, sessionId: string): SessionScratchPaths {
  validateSessionId(sessionId)
  const rootDirectory = posix.join(home, '.cache', 'whycode-scratch', sessionId)
  return { rootDirectory, mainDirectory: posix.join(rootDirectory, 'Main'), subagentsDirectory: posix.join(rootDirectory, 'subagents') }
}

async function ensureScratch(host: ConnectedHost, sessionId: string) {
  const scratch = sshScratchPaths(host.home, sessionId)
  for (const directory of [posix.dirname(scratch.rootDirectory), scratch.rootDirectory, scratch.mainDirectory, scratch.subagentsDirectory]) {
    await host.io.fs.mkdir(directory, { recursive: true })
    if (await host.io.fs.realpath(directory) !== directory) throw new Error('远端临时目录不能经过符号链接')
  }
  return scratch
}
