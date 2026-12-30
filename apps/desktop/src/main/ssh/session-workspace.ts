import { posix } from 'node:path'
import { restoreMissingUploads, uploadedFiles, type SshAgentWorkspace } from '@whycode/core'
import { serverViewKey, sshServers, type SshServer, type SshWorkspace } from '@whycode/core/ssh'
import type { DesktopSessionRuntime } from '../desktop-session-runtime.ts'
import type { ConnectedHost } from './connections.ts'
import type { SshWorkspaces } from './workspaces.ts'
import { sshScratchPaths } from './scratch.ts'

interface ActiveOperation {
  controller: AbortController
  done: Promise<unknown>
}

/** 会话拥有操作和临时目录，SSH 连接由应用共享，移除成员不会断开其它会话。 */
export class SshSessionWorkspace {
  private readonly runtime: DesktopSessionRuntime
  private readonly ssh: SshWorkspaces
  private preparing = new WeakMap<ConnectedHost, { id: string; ready: Promise<void> }>()
  private readonly operations = new Map<string, Set<ActiveOperation>>()
  private readonly removing = new Set<string>()

  constructor(runtime: DesktopSessionRuntime, ssh: SshWorkspaces) {
    this.runtime = runtime
    this.ssh = ssh
  }

  current(): SshWorkspace {
    const workspace = this.runtime.workspace
    if (workspace.mode !== 'ssh') throw new Error('当前会话不是 SSH 会话')
    return workspace
  }

  paths(member: SshServer) {
    return sshScratchPaths(member.home, member.scratchId ?? this.runtime.sessionId ?? this.runtime.runtimeId)
  }

  agent(subagentId?: string): SshAgentWorkspace {
    const { connections } = this.ssh
    return {
      current: () => this.current(),
      multi: () => !!this.runtime.journal?.sshBaseline,
      connected: member => connections.isTargetConnected(member.target),
      statuses: async () => {
        const statuses = { connected: '已连接', connecting: '连接中', interrupted: '连接中断', disconnected: '未连接', releasing: '清理中' }
        const configured = await connections.configuredTargets()
        return new Map([...configured].map(([target, connection]) =>
          [target, connections.isTargetConnected(target) ? '已连接' : statuses[connections.status(connection.id)]]))
      },
      scratch: member => {
        const paths = this.paths(member)
        if (subagentId) {
          const dir = posix.join(paths.subagentsDirectory, subagentId)
          return { rootDir: dir, workingDir: dir }
        }
        return { rootDir: paths.rootDirectory, workingDir: paths.mainDirectory }
      },
      io: member => connections.io(member.target),
      prepare: (member, signal) => this.run(member, async removing => {
        const active = AbortSignal.any([signal, removing])
        active.throwIfAborted()
        const host = await this.host(member)
        active.throwIfAborted()
        const id = member.scratchId ?? this.runtime.sessionId ?? this.runtime.runtimeId
        let job = this.preparing.get(host)
        if (job?.id !== id) {
          const ready = this.prepare(host, id, member, active).catch(error => {
            this.preparing.delete(host)
            throw error
          })
          job = { id, ready }
          this.preparing.set(host, job)
        }
        await job.ready
        active.throwIfAborted()
        if (subagentId) {
          const dir = posix.join(this.paths(member).subagentsDirectory, subagentId)
          await host.io.fs.mkdir(dir, { recursive: true })
          if (await host.io.fs.realpath(dir) !== dir) throw new Error('子代理临时目录不能经过符号链接')
        }
      }),
      run: (member, operation) => this.run(member, operation),
    }
  }

  private async host(member: SshServer) {
    const { connections } = this.ssh
    if (connections.isTargetConnected(member.target)) return connections.targetHost(member.target)
    const offline = new Error(`服务器 ${member.label} 当前未连接，本次操作未执行。请等待用户重新连接。`)
    const connection = (await connections.configuredTargets()).get(member.target)
    if (!connection || connections.status(connection.id) !== 'interrupted') throw offline
    try {
      await connections.resume(connection.id)
      return connections.host(connection.id, member.target)
    } catch (cause) {
      throw new Error(`服务器 ${member.label} 连接失败，本次操作未执行。`, { cause })
    }
  }

  private async prepare(host: ConnectedHost, id: string, member: SshServer, signal: AbortSignal) {
    if (host.home !== member.home) throw new Error(`服务器 ${member.label} 的用户主目录已变化，本次操作未执行。`)
    if (!(await host.io.fs.stat(member.workingDirectory)).isDirectory()) throw new Error('远端工作目录不是文件夹')
    const scratch = await this.ssh.ensureScratch(host, id)
    const journal = this.runtime.journal
    if (!journal) return
    const uploads = uploadedFiles(journal.initialFileAttachments).filter(file => file.serverKey === serverViewKey(member))
    if (!uploads.length) return
    await restoreMissingUploads({ directory: journal.attachmentDirectory, scratch: scratch.mainDirectory, io: host.io }, uploads, signal)
  }

  private async run<T>(member: SshServer, operation: (signal: AbortSignal) => Promise<T>) {
    const { target, scratchId } = member
    if (this.removing.has(target) || !sshServers(this.current()).some(item => item.target === target && item.scratchId === scratchId)) {
      throw new Error(`服务器 ${member.label} 已移除，本次操作未执行。`)
    }
    const running = this.operations.get(target) ?? new Set<ActiveOperation>()
    this.operations.set(target, running)
    const controller = new AbortController()
    const job = { controller, done: operation(controller.signal) }
    running.add(job)
    try { return await job.done }
    finally {
      running.delete(job)
      if (!running.size) this.operations.delete(target)
    }
  }

  /** 整会话清理可能只完成了一部分，用户取消删除后应能重新准备已清理的目录。 */
  invalidateScratch() {
    this.preparing = new WeakMap()
  }

  async removingMember<T>(target: string, remove: () => Promise<T>) {
    this.removing.add(target)
    try {
      const jobs = [...this.operations.get(target) ?? []]
      for (const job of jobs) job.controller.abort()
      await Promise.allSettled(jobs.map(job => job.done))
      if (this.ssh.connections.isTargetConnected(target)) this.preparing.delete(this.ssh.connections.targetHost(target))
      return await remove()
    } finally {
      this.removing.delete(target)
    }
  }
}
