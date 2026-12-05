import { inspectWorkspacePath, localWorkspaceIO, outsideWorkspaceBoundary, within } from '../workspace/io.ts'
import { windowsFilePath } from '../workspace/windows-path.ts'
import { toolBehavior, type ToolDefinition } from '../tools/tool.ts'
import type { PermissionContext, PermissionDecision } from './types.ts'
import { isSensitivePath, windowsPathIssue } from './path-safety.ts'

/**
 * 返回工具首次隐私审批对本次调用的拦截决定；null 表示继续走常规权限链。
 *
 * 全自动是用户对当前会话的显式授权，不产生任何首次授权请求。
 */
export function checkInitialToolApproval(
  def: ToolDefinition,
  input: unknown,
  ctx: PermissionContext,
): Extract<PermissionDecision, { behavior: 'ask' }> | null {
  if (ctx.mode === 'auto' || ctx.sessionAllowedTools.includes(def.name)) return null
  const reason = def.initialApprovalReason ?? def.behavior?.(input).initialApprovalReason
  if (!reason) return null
  return {
    behavior: 'ask',
    reason,
    suggestion: { kind: 'allow-tool', toolName: def.name },
  }
}

/**
 * 单一工具授权入口：常规权限中的硬拒绝始终优先于首次隐私审批。
 *
 * 如果同一次调用同时需要首次审批和常规审批，只生成一张审批卡：
 * - 常规的同工具审批由信息更具体的首次审批替代；
 * - 路径/敏感审批与首次审批合并原因，并保留更严格的常规记忆边界。
 */
export async function checkToolAuthorization(
  def: ToolDefinition,
  input: unknown,
  ctx: PermissionContext,
): Promise<PermissionDecision> {
  const permission = await checkToolPermission(def, input, ctx)
  if (permission.behavior === 'deny') return permission

  const initial = checkInitialToolApproval(def, input, ctx)
  if (!initial) return permission
  if (permission.behavior === 'allow') return initial

  if (
    permission.suggestion?.kind === 'allow-tool'
    && initial.suggestion?.kind === 'allow-tool'
    && permission.suggestion.toolName === initial.suggestion.toolName
  ) {
    return initial
  }

  return {
    behavior: 'ask',
    reason: `${permission.reason}；${initial.reason}`,
    ...(permission.suggestion ? { suggestion: permission.suggestion } : {}),
  }
}

/**
 * 判定顺序：Windows 特殊路径和未知共享 → Main 全自动 → Main 只读 →
 * 讨论档硬边界 → 敏感/越界审批 → 角色、会话和档位策略。
 */
export async function checkToolPermission(
  def: ToolDefinition,
  input: unknown,
  ctx: PermissionContext,
): Promise<PermissionDecision> {
  const { kind } = toolBehavior(def, input)
  const io = ctx.workspaceIO ?? localWorkspaceIO
  const { resolve } = io.path
  const projectDir = ctx.projectDir
  const rawPaths = def.extractPaths?.(input as Record<string, unknown>) ?? []

  // UNC 的 realpath 本身就可能触发网络认证，必须先核对用户已授权的目录。
  if (io.platform === 'win32') {
    for (const path of rawPaths) {
      const issue = windowsPathIssue(path)
      if (issue) return { behavior: 'deny', reason: `${issue}：${path}` }
      const absolute = windowsFilePath(resolve(projectDir, path))
      if (!absolute.startsWith('\\\\')) continue
      if (![projectDir, ...ctx.additionalDirs].some(root => within(io, root, absolute))) {
        return { behavior: 'deny', reason: `请先将网络共享目录选为项目或授权目录：${absolute}` }
      }
    }
  }

  // 讨论 Agent 仍使用独立的 scratch 边界，不能借 Main 的档位获得项目写权限。
  if (ctx.mode === 'auto' && !ctx.discussion) return { behavior: 'allow' }

  // 只读是 Main 的硬能力边界，必须先于敏感路径、越界和首次审批，不能产生授权入口。
  if (
    !ctx.discussion
    && ctx.mode === 'readonly'
    && kind !== 'read'
    && kind !== 'control'
  ) {
    return { behavior: 'deny', reason: '当前为只读模式，不允许修改或执行' }
  }

  const paths = await Promise.all(rawPaths.map(path =>
    inspectWorkspacePath(io, path, projectDir, ctx.additionalDirs),
  ))
  const outsidePaths = uniquePaths(paths.filter(entry => entry.allowedPath === null).map(entry => entry.path))
  if (ctx.discussion && outsidePaths.length > 0) {
    return {
      behavior: 'deny',
      reason: `讨论阶段不可访问工作区之外的路径：${describePaths(outsidePaths)}`,
    }
  }

  if (ctx.discussion) {
    const scratchDir = ctx.discussion.scratchDir
    if (kind === 'edit' && rawPaths.length === 0) {
      return {
        behavior: 'deny',
        reason: '讨论阶段修改未声明临时工作区内的资源边界',
      }
    }
    const outsideScratch = uniquePaths((await Promise.all(rawPaths.map(path =>
      outsideWorkspaceBoundary(io, resolve(projectDir, path), scratchDir, []),
    ))).filter((path): path is string => path !== null))
    if (kind === 'edit' && outsideScratch.length > 0) {
      return {
        behavior: 'deny',
        reason: `讨论阶段禁止修改原项目或工作区外文件（${describePaths(outsideScratch)}），实验文件请写入你的临时工作区：${scratchDir}`,
      }
    }
    if (kind === 'execute' && (rawPaths.length === 0 || outsideScratch.length > 0)) {
      const reason = outsideScratch.length > 0
        ? `讨论阶段命令涉及临时工作区之外的路径：${describePaths(outsideScratch)}`
        : '讨论阶段命令未限定在临时工作区内（请显式传 cwd 为你的 scratch 目录）'
      return { behavior: 'deny', reason }
    }
  }

  // 敏感、越界和讨论命令审批必须合成同一决定；不能先批准一个条件后顺带放行其它路径。
  const approvalReasons: string[] = []
  if (kind === 'edit' || kind === 'execute') {
    const sensitive = uniquePaths(paths.flatMap(({ path, canonical }) => {
      if (isSensitivePath(path)) return [path]
      return io.platform === 'win32' && isSensitivePath(canonical) ? [canonical] : []
    }))
    if (sensitive.length) approvalReasons.push(`涉及敏感路径：${describePaths(sensitive)}`)
    const links = paths.filter(entry => entry.linkedAlias).map(entry => entry.path)
    if (links.length) approvalReasons.push(`短名指向链接，请确认操作路径：${describePaths(links)}`)
  }
  const canRememberDirectory = approvalReasons.length === 0 && outsidePaths.length > 0
  if (outsidePaths.length > 0) {
    approvalReasons.push(`路径超出项目目录：${describePaths(outsidePaths)}`)
  }
  if (approvalReasons.length > 0) {
    return {
      behavior: 'ask',
      reason: approvalReasons.join('；'),
      ...(canRememberDirectory
        ? { suggestion: { kind: 'add-dir' as const, dir: outsidePaths[0]! } }
        : {}),
    }
  }

  // 讨论档通过上述硬边界后，允许读取和 scratch 内的副作用。
  if (ctx.discussion) {
    return { behavior: 'allow' }
  }

  if (kind === 'read' || kind === 'control') return { behavior: 'allow' }

  if (ctx.sessionAllowedTools.includes(def.name)) return { behavior: 'allow' }

  if (ctx.mode === 'acceptEdits' && kind === 'edit') return { behavior: 'allow' }

  return {
    behavior: 'ask',
    reason: `${def.name} 需要你的确认`,
    suggestion: { kind: 'allow-tool', toolName: def.name },
  }
}

function uniquePaths(paths: readonly string[]): string[] {
  return [...new Set(paths)]
}

function describePaths(paths: readonly string[]): string {
  const visible = paths.slice(0, 5)
  const suffix = paths.length > visible.length
    ? `（另有 ${paths.length - visible.length} 项，详见调用参数）`
    : ''
  return `${visible.join('、')}${suffix}`
}
