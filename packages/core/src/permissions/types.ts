/**
 * 权限系统类型。审批规则见 docs/tools/overview.md。
 * 两轴：审批策略档位（mode）× 工作区边界（projectDir + 会话 scratch + 授权目录）。
 */

export type PermissionMode = 'readonly' | 'default' | 'acceptEdits' | 'auto'

export const PERMISSION_MODES: { id: PermissionMode; label: string }[] = [
  { id: 'readonly', label: '只读' },
  { id: 'default', label: '默认' },
  { id: 'acceptEdits', label: '自动编辑' },
  { id: 'auto', label: '全自动' },
]

import type { WorkspaceIO } from '../workspace/io.ts'

export interface PermissionContext {
  workspaceIO?: WorkspaceIO
  mode: PermissionMode
  /** 当前会话的真实工作目录。 */
  projectDir: string
  /** 会话固定 scratch 与用户本会话内授权的额外目录（绝对路径） */
  additionalDirs: string[]
  /** 本会话「记住允许」的整工具名规则 */
  sessionAllowedTools: string[]
  /**
   * 讨论档（M3 协商讨论阶段，协议 §11.1）：写只许 scratch 内（项目一律拒绝），
   * scratch 内命令自动放行，越界一律拒绝（不给 add-dir 建议）。
   */
  discussion?: { scratchDir: string }
}

export function createPermissionContext(
  projectDir: string,
  discussion?: { scratchDir: string },
  sessionScratchDir?: string,
): PermissionContext {
  const additionalDirs = [sessionScratchDir, discussion?.scratchDir]
    .filter((path): path is string => Boolean(path))
  return {
    mode: 'default',
    projectDir,
    additionalDirs: [...new Set(additionalDirs)],
    sessionAllowedTools: [],
    discussion,
  }
}

/** 判定结果：ask 可携带批准后的持久化建议（由判定层生成，UI 只负责选择回传） */
export type PermissionDecision =
  | { behavior: 'allow' }
  | { behavior: 'deny'; reason: string }
  | { behavior: 'ask'; reason: string; suggestion?: ApprovalSuggestion }

export type ApprovalSuggestion =
  | { kind: 'add-dir'; dir: string }
  | { kind: 'allow-tool'; toolName: string }
