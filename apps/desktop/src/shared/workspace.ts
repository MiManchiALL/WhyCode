import { serverViewKey, sshServers, type SshServerView, type SshWorkspace } from '@whycode/core/ssh'
import type { WorkspaceBinding } from '@whycode/core'

/** 浏览身份与会话路由分开。重新加入同一台机器也不会复用旧视图。 */
export { serverViewKey }
export function serverViewId(runtimeId: string, server: SshServerView) {
  return `${runtimeId}/${serverViewKey(server)}`
}

export function sshWorkspaceView(workspace: SshWorkspace, key: string): SshWorkspace {
  const member = sshServers(workspace).find(item => serverViewKey(item) === key)
  if (!member) throw new Error('此服务器已从会话移除')
  return { mode: 'ssh', ...member }
}

export function workspaceViewId(runtimeId: string, workspace: RuntimeWorkspace) {
  return workspace.mode === 'ssh' ? serverViewId(runtimeId, workspace) : runtimeId
}

export function isRemoteWorkspace(workspace: { mode: string } | undefined): boolean {
  return workspace?.mode === 'ssh' || workspace?.mode === 'host'
}

export interface WorktreeBase {
  ref: string | null
  commit: string
}

export interface WorkspaceCandidate {
  selectedDirectory: string
  repositoryDirectory: string | null
  relativeWorkingDirectory: string
  worktreeBases: WorktreeBase[]
  dirty: boolean
  changedFileCount: number
  worktreeUnavailableReason: string | null
}

export type StartWorkspaceRequest =
  | { mode: 'host'; hostId: string; selectedDirectory: string }
  | { mode: 'ssh'; target: string; selectedDirectory: string }
  | { mode: 'ssh'; members: import('./ssh.ts').SshSelection[] }
  | {
      mode: 'local'
      selectedDirectory: string
    }
  | {
      mode: 'worktree'
      selectedDirectory: string
      baseRef: string | null
      expectedBaseCommit: string
      acknowledgeUncommittedChangesExcluded: boolean
    }

export type WorktreeStartRequest = Extract<StartWorkspaceRequest, { mode: 'worktree' }>

/**
 * 尚未完成检出的 Worktree 选择，由 Desktop 草稿或首次发送登记保存；
 * 不写入 Core Journal，也不代表磁盘上已经存在 Git Worktree。
 */
export interface PendingWorktreeWorkspace {
  mode: 'pending-worktree'
  selectedDirectory: string
  baseRef: string | null
  expectedBaseCommit: string
  acknowledgeUncommittedChangesExcluded: boolean
}

/** 尚未物化的受管默认目录计划；路径只展示，不代表目录已创建。 */
export interface PendingManagedWorkspace {
  mode: 'pending-managed'
  id: string
  workingDirectory: string
}

export type RuntimeWorkspace =
  | WorkspaceBinding
  | PendingManagedWorkspace
  | PendingWorktreeWorkspace

/** 未物化的选择没有可以清理或认领的目录，不能把来源项目当作 Worktree。 */
export function runtimeWorkspaceBinding(workspace: RuntimeWorkspace | undefined): WorkspaceBinding | undefined {
  return workspace?.mode === 'pending-worktree' || workspace?.mode === 'pending-managed'
    ? { mode: 'none' }
    : workspace
}

export type WorkspaceActionResult<T = undefined> =
  | (T extends undefined ? { ok: true } : { ok: true; value: T })
  | { ok: false; error: string }

export function pendingWorktreeWorkspace(
  request: WorktreeStartRequest,
): PendingWorktreeWorkspace {
  return {
    mode: 'pending-worktree',
    selectedDirectory: request.selectedDirectory,
    baseRef: request.baseRef,
    expectedBaseCommit: request.expectedBaseCommit,
    acknowledgeUncommittedChangesExcluded: request.acknowledgeUncommittedChangesExcluded,
  }
}

export function pendingWorktreeRequest(
  workspace: PendingWorktreeWorkspace,
): WorktreeStartRequest {
  return {
    mode: 'worktree',
    selectedDirectory: workspace.selectedDirectory,
    baseRef: workspace.baseRef,
    expectedBaseCommit: workspace.expectedBaseCommit,
    acknowledgeUncommittedChangesExcluded: workspace.acknowledgeUncommittedChangesExcluded,
  }
}

export function pendingManagedWorkspace(
  id: string,
  workingDirectory: string,
): PendingManagedWorkspace {
  return { mode: 'pending-managed', id, workingDirectory }
}

export function workspaceDisplayDirectory(binding: RuntimeWorkspace): string | null {
  if (binding.mode === 'pending-worktree') return binding.selectedDirectory
  if (binding.mode === 'pending-managed') return binding.workingDirectory
  if (binding.mode === 'none') return null
  if (binding.mode === 'local' || binding.mode === 'managed' || binding.mode === 'ssh' || binding.mode === 'host') {
    return binding.workingDirectory
  }
  return directoryWithin(binding.worktreeDirectory, binding.relativeWorkingDirectory)
}

/** 项目分组沿用用户选择的源目录，受管默认目录不自动登记为项目。 */
export function workspaceProjectDirectory(binding: RuntimeWorkspace): string | null {
  if (binding.mode === 'local' || binding.mode === 'ssh' || binding.mode === 'host') return binding.workingDirectory
  if (binding.mode === 'pending-worktree') return binding.selectedDirectory
  if (binding.mode === 'worktree') return directoryWithin(binding.repositoryDirectory, binding.relativeWorkingDirectory)
  return null
}

function directoryWithin(root: string, relative: string): string {
  if (relative === '.') return root
  const separator = root.includes('\\') ? '\\' : '/'
  return `${root.replace(/[\\/]+$/u, '')}${separator}${relative.replaceAll('/', separator)}`
}
