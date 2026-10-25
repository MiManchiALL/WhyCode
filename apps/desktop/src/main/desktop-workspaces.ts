import { win32 } from 'node:path'
import { validateSessionId, type WorkspaceBinding } from '@whycode/core'
import type { RuntimeWorkspace } from '../shared/workspace.ts'
import type { DesktopSessionRuntime } from './desktop-session-runtime.ts'
import type { SessionScratchPaths } from './session-scratch.ts'
import { SshWorkspaces, SshScratchCleanupError, sshScratchPaths } from './ssh/workspaces.ts'
import { RemoteHosts } from './remote-host/hosts.ts'
import { hostRequest } from './remote-host/process.ts'
import { copyDirectorySnapshot } from './directory-snapshot.ts'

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
    validateSessionId(sessionId)
    if (workspace.mode !== 'host') {
      if (workspace.mode !== 'ssh') throw new Error('不是远端工作区')
      return sshScratchPaths(this.ssh.connections.targetHost(workspace.target).home, sessionId)
    }
    const rootDirectory = win32.join(this.hosts.connection(workspace.hostId).root, 'scratch', sessionId)
    return { rootDirectory, mainDirectory: win32.join(rootDirectory, 'Main'), subagentsDirectory: win32.join(rootDirectory, 'subagents') }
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
  async snapshot(workspace: WorkspaceBinding, sourceId: string, targetId: string): Promise<void> {
    if (workspace.mode !== 'host') {
      const host = await this.ssh.connect(workspace)
      if (!host) throw new Error('不是远端工作区')
      return this.ssh.snapshot(host, sourceId, targetId)
    }
    const host = this.hosts.connection(workspace.hostId)
    const source = this.scratchPaths(workspace, sourceId); const target = this.scratchPaths(workspace, targetId)
    await hostRequest(host.client, { action: 'scratch', id: targetId })
    await copyDirectorySnapshot(source.rootDirectory, target.rootDirectory, host.io)
  }
  async removeScratch(sessionId: string, workspace: WorkspaceBinding | undefined): Promise<void> {
    if (workspace?.mode !== 'host') return this.ssh.removeScratch(sessionId, workspace)
    try { await hostRequest(this.hosts.connection(workspace.hostId).client, { action: 'remove-scratch', id: sessionId }) }
    catch (error) { throw new SshScratchCleanupError(error) }
  }
}
