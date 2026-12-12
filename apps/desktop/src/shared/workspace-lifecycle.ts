export interface WorkspaceRetention {
  name: string
  retainedAt: string
}

export interface RetainedWorkspace extends WorkspaceRetention {
  id: string
  mode: 'managed' | 'worktree'
  directory: string
}

export type RetainedWorkspaceTarget = Pick<RetainedWorkspace, 'id' | 'mode'>

export interface WorkspaceDeletionPreview {
  directory: string | null
  disposition: 'local' | 'remote' | 'host-default' | 'shared' | 'empty' | 'optional' | 'unverified' | 'missing'
  /** 归属无法核实时展示原因；可选删除目录时展示风险。 */
  warning: string | null
}

export interface RetainedWorkspaceList {
  workspaces: RetainedWorkspace[]
  warnings: string[]
}
