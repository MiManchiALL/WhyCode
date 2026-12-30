import { z } from 'zod'

export const sshServerNameSchema = z.string().trim().min(1, '请填写服务器名称').max(100, '服务器名称不能超过 100 个字符')

const remotePath = z.string().startsWith('/').refine(value => !value.includes('\0'))
const server = z.object({
  target: z.string().min(1),
  label: sshServerNameSchema,
  workingDirectory: remotePath,
  home: remotePath,
  /** 首台沿用会话 ID，后来加入的成员独占一个 ID，即使主目录挂载在同一文件系统上。 */
  scratchId: z.string().uuid().optional(),
})

export type SshServer = z.infer<typeof server>
export const sshServerViewSchema = server.pick({ label: true, workingDirectory: true, scratchId: true })
export type SshServerView = z.infer<typeof sshServerViewSchema>
export const sshCheckpointServerSchema = server.omit({ home: true })

export function serverViewKey(server: Pick<SshServer, 'scratchId'>) {
  return server.scratchId ?? 'initial'
}

export function sshServerView({ label, workingDirectory, scratchId }: SshServerView): SshServerView {
  return { label, workingDirectory, ...(scratchId && { scratchId }) }
}
export const sshEnvironmentSchema = z.array(server).nonempty()

const retiredServer = server.pick({ target: true, label: true, home: true }).extend({ scratchId: z.string().uuid() })
export const sshWorkspaceSchema = server.extend({
  mode: z.literal('ssh'),
  additional: z.array(server.required({ scratchId: true })).nonempty().optional(),
  pendingCleanup: z.array(retiredServer).nonempty().optional(),
}).superRefine((workspace, ctx) => {
  const members = [workspace, ...workspace.additional ?? []]
  if (new Set(members.map(item => item.target)).size !== members.length) {
    ctx.addIssue({ code: 'custom', message: '同一台服务器只能加入一次' })
  }
  if (new Set(members.map(item => item.label)).size !== members.length) {
    ctx.addIssue({ code: 'custom', message: '服务器名称重复，请在会话中使用不同名称' })
  }
  const ids = [...members, ...workspace.pendingCleanup ?? []].map(item => item.scratchId)
  if (new Set(ids).size !== ids.length) ctx.addIssue({ code: 'custom', message: '服务器临时工作区重复' })
})

export type SshWorkspace = z.infer<typeof sshWorkspaceSchema>

export function sshServers({ mode: _, additional, pendingCleanup: _pending, ...first }: SshWorkspace): SshServer[] {
  return [first, ...additional ?? []]
}
