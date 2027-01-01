import { isCommandTaskActive, type CommandSessionManager } from '@whycode/core'
import { serverViewKey, sshServers, type SshServer, type SshWorkspace } from '@whycode/core/ssh'
import type { SshRequest, SshResult } from '../../shared/ssh.ts'
import type { DesktopSessionRuntime } from '../desktop-session-runtime.ts'
import type { TerminalSessions } from '../terminal-sessions.ts'
import { sshBinding, type SshWorkspaces } from './workspaces.ts'

type Request = Extract<SshRequest, { action: 'session-add' | 'session-usage' | 'session-remove' }>

interface Services {
  workspaces: SshWorkspaces
  commands: CommandSessionManager
  terminals: TerminalSessions
  runtime: (runtimeId: string) => DesktopSessionRuntime
  closing: (runtime: DesktopSessionRuntime) => boolean
  save: (runtime: DesktopSessionRuntime, workspace: SshWorkspace) => Promise<void>
  releaseView: (runtimeId: string, member: SshServer) => Promise<void>
  changePrimary: (runtime: DesktopSessionRuntime) => Promise<void>
  attachSession: (sessionId: string, workspace: SshWorkspace) => Promise<void>
  idle: (runtime: DesktopSessionRuntime) => void
}

/** 与消息交付共用 FIFO，不需要等待正在运行的整轮对话结束。 */
export async function manageSessionServers(request: Request, services: Services): Promise<SshResult> {
  const { workspaces, commands, terminals } = services
  const runtime = services.runtime(request.runtimeId)
  const reservation = runtime.routingGate.reserve()
  try {
    await reservation.ready
    if (runtime.isDisposed || services.closing(runtime)) throw new Error('当前会话正在关闭')
    if (runtime.checkpointRestoreToolUseId) throw new Error('请等待文件回滚完成')
    const current = runtime.workspace
    if (current.mode !== 'ssh') throw new Error('当前会话不是 SSH 会话')
    if (request.action === 'session-add') {
      const workspace = await workspaces.selectServers(request.members, current)
      await services.save(runtime, workspace)
      return { ok: true, workspace: runtime.ssh!.current() }
    }

    const { target } = request
    const members = sshServers(current)
    const server = members.find(item => item.target === target)
    if (!server) throw new Error('服务器已从会话中移除')
    if (members.length === 1) throw new Error('会话至少需要保留一台服务器')
    const { sessionId, runtimeId } = runtime
    const owner = sessionId ? { sessionId, target } : { runtimeId, target }
    if (request.action === 'session-usage') {
      const tasks = sessionId ? (await commands.list(sessionId)).filter(task =>
        task.server?.target === target && isCommandTaskActive(task.status)).length : 0
      return { ok: true, usage: { tasks, terminals: terminals.activeCount(owner) } }
    }

    workspaces.describe(runtime)
    return await runtime.ssh!.removingMember(target, async (): Promise<SshResult> => {
      await terminals.stopOwner(owner)
      if (sessionId) await commands.stopSession(sessionId, target)
      const pending = [...current.pendingCleanup ?? []]
      if (sessionId && runtime.ssh!.current().scratchKeys?.includes(serverViewKey(server))) {
        const scratchId = server.scratchId ?? sessionId
        if (request.keepFiles) {
          pending.push({ target, label: server.label, home: server.home, scratchId })
        } else {
          try { await workspaces.scratch.removeSession(scratchId, target, server.home) }
          catch (error) {
            return { ok: false, cleanupFailed: true, error: error instanceof Error ? error.message : String(error) }
          }
        }
      }
      await services.save(runtime, sshBinding(members.filter(item => item !== server), pending))
      const workspace = runtime.ssh!.current()
      // 成员变更已经提交。旧主机的资源释放失败也不能阻断项目归组或要求用户重复移除。
      const jobs = [services.releaseView(runtimeId, server)]
      if (current.target === target) {
        jobs.push(services.changePrimary(runtime))
        if (sessionId) jobs.push(services.attachSession(sessionId, workspace))
      }
      const errors = (await Promise.allSettled(jobs)).flatMap(result => result.status === 'rejected'
        ? [result.reason instanceof Error ? result.reason.message : String(result.reason)] : [])
      return { ok: true, workspace, ...(errors.length && { warning: `已移除 ${server.label}，部分操作未完成：${errors.join('、')}` }) }
    })
  } finally {
    reservation.release()
    runtime.notifyStateChanged()
    services.idle(runtime)
  }
}
