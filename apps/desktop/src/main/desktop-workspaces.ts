import { win32 } from 'node:path'
import { validateSessionId, type WorkspaceBinding } from '@whycode/core'
import type { RuntimeWorkspace } from '../shared/workspace.ts'
import type { DesktopSessionRuntime } from './desktop-session-runtime.ts'
import type { SessionScratchPaths } from './session-scratch.ts'
import { SshWorkspaces, SshScratchCleanupError, sshScratchPaths } from './ssh/workspaces.ts'
import type { ConnectedHost } from './ssh/connections.ts'
import { FILE_ATTACHMENT_DIRECTORY } from '@whycode/core/file-attachments'
import { RemoteHosts, type HostConnection } from './remote-host/hosts.ts'
import { hostRequest } from './remote-host/process.ts'
import { copyDirectorySnapshot } from './directory-snapshot.ts'

function hostScratchPaths(root: string, sessionId: string): SessionScratchPaths {
  validateSessionId(sessionId)
  const rootDirectory = win32.join(root, 'scratch', sessionId)
  return { rootDirectory, mainDirectory: win32.join(rootDirectory, 'Main'), subagentsDirectory: win32.join(rootDirectory, 'subagents') }
}

/** Dispatch only at the workspace boundary; existing local/Linux SSH implementations stay intact. */
export class DesktopWorkspaces {
  readonly ssh: SshWorkspaces
  readonly hosts: RemoteHosts
  constructor(ssh: SshWorkspaces, hosts: RemoteHosts) { this.ssh = ssh; this.hosts = hosts }
  io(workspace: RuntimeWorkspace) { return workspace.mode === 'host' ? this.hosts.io(workspace.hostId) : this.ssh.io(workspace) }
  async assertMessageAllowed(workspace: RuntimeWorkspace): Promise<void> {
    if (workspace.mode === 'host') { this.hosts.connection(workspace.hostId); return }
    await this.ssh.assertMessageAllowed(workspace)
  }
  async connect(workspace: RuntimeWorkspace) {
    if (workspace.mode !== 'host') return this.ssh.connect(workspace)
    const host = this.hosts.connection(workspace.hostId)
    if (workspace.managed) {
      const id = win32.basename(workspace.workingDirectory); validateSessionId(id)
      if (win32.join(host.root, 'workspaces', id).toLowerCase() !== workspace.workingDirectory.toLowerCase()) throw new Error('远端默认工作区归属不一致')
      await hostRequest(host.client, { action: 'workspace', id })
    }
    if (!(await host.io.fs.stat(workspace.workingDirectory)).isDirectory()) throw new Error('远端工作目录不存在')
    return host
  }
  scratchPaths(workspace: WorkspaceBinding, sessionId: string): SessionScratchPaths {
    if (workspace.mode === 'host') return hostScratchPaths(this.hosts.connection(workspace.hostId).root, sessionId)
    if (workspace.mode === 'ssh') return sshScratchPaths(this.ssh.connections.targetHost(workspace.target).home, sessionId)
    throw new Error('不是远端工作区')
  }
  async prepare(runtime: DesktopSessionRuntime) {
    if (runtime.workspace.mode !== 'host') return this.ssh.prepare(runtime)
    const host = await this.connect(runtime.workspace)
    if (!host) throw new Error('远端主机未连接')
    const scratch = this.scratchPaths(runtime.workspace, runtime.sessionId ?? runtime.runtimeId)
    await hostRequest(this.hosts.connection(runtime.workspace.hostId).client, { action: 'scratch', id: runtime.sessionId ?? runtime.runtimeId })
    for (const directory of [scratch.mainDirectory, scratch.subagentsDirectory]) await host.io.fs.mkdir(directory, { recursive: true })
    runtime.workspaceIO = this.io(runtime.workspace); runtime.workspaceScratch = scratch
    return { home: host.home, scratch }
  }
  async snapshot(host: ConnectedHost | HostConnection, sourceId: string, targetId: string, attachmentIds: readonly string[]): Promise<void> {
    if ('target' in host) return this.ssh.snapshot(host, sourceId, targetId, attachmentIds)
    const source = hostScratchPaths(host.root, sourceId)
    const target = hostScratchPaths(host.root, targetId)
    const uploads = win32.join(source.mainDirectory, FILE_ATTACHMENT_DIRECTORY).toLowerCase()
    const retained = new Set(attachmentIds)
    await hostRequest(host.client, { action: 'scratch', id: sourceId })
    await host.io.fs.mkdir(target.rootDirectory)
    try {
      await copyDirectorySnapshot(source.rootDirectory, target.rootDirectory, host.io, path => {
        const key = path.toLowerCase()
        if (key === uploads) return retained.size > 0
        return win32.dirname(key) !== uploads || retained.has(win32.basename(key))
      })
    } catch (error) {
      await hostRequest(host.client, { action: 'remove-scratch', id: targetId }).catch(cleanup => {
        throw new AggregateError([error, cleanup], '创建远端临时目录快照失败且未能完整清理')
      })
      throw error
    }
  }
  async removeScratch(sessionId: string, workspace: WorkspaceBinding | undefined): Promise<void> {
    if (workspace?.mode !== 'host') return this.ssh.removeScratch(sessionId, workspace)
    try { await hostRequest(this.hosts.connection(workspace.hostId).client, { action: 'remove-scratch', id: sessionId }) }
    catch (error) { throw new SshScratchCleanupError(error) }
  }
}
