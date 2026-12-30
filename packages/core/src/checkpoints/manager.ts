import { randomUUID } from 'node:crypto'
import { sshServerView } from '../workspace/ssh.ts'
import { localWorkspaceIO, workspacePathKey, type WorkspaceIO } from '../workspace/io.ts'
import { isUnknownWorkspaceOutcome } from '../workspace/errors.ts'
import type { ToolCheckpointScope } from '../tools/tool.ts'
import { describeFileChange, type ToolFileChange } from '../tools/file-changes.ts'
import {
  captureFileState,
  currentFileMatches,
  readFileStatePreview,
} from './file-history.ts'
import { CheckpointManifestStore } from './manifest-store.ts'
import { ResourceRestoreTransaction } from './restore-transaction.ts'
import {
  CHECKPOINT_MANIFEST_VERSION,
  type CheckpointManifest,
  type CheckpointFilePreview,
  type CheckpointResource,
  type FileState,
  type PreparedCheckpoint,
  type ReadyCheckpoint,
} from './types.ts'

export interface CheckpointManagerOptions {
  workspaceIO?: WorkspaceIO
  serverIO?: (server: NonNullable<CheckpointManifest['server']>) => WorkspaceIO
  sessionDir: string
  sessionId: string
}

export interface RestoreCheckpointResult {
  ok: boolean
  turnId?: string
  invalidatedToolUseIds?: string[]
  error?: string
}

export interface RestoreTransactionHooks {
  commit: () => Promise<void>
  compensate?: () => Promise<void>
}

export interface TurnEditEffects {
  hasFileChanges: boolean
  hasUntrackedEffects: boolean
}

type RestoreCheckpointPlan =
  | {
      available: true
      turnId: string
      manifests: CheckpointManifest[]
    }
  | {
      available: false
      result: RestoreCheckpointResult
    }

function uniquePaths(paths: string[], io: WorkspaceIO): string[] {
  return [...new Map(paths.map((path) => [workspacePathKey(io, path), io.path.resolve(path)])).values()]
}

function sameFileState(left: FileState, right: FileState): boolean {
  return left.kind === right.kind && (
    left.kind === 'missing' || left.contentHash === right.contentHash
  )
}

/**
 * 持久化精确文件检查点。manifest 与 blob 都归属会话目录，切换会话或重启后仍可恢复。
 * 未声明精确资源的写操作只形成安全屏障，不尝试推断或扫描其副作用。
 */
export class CheckpointManager {
  private readonly sessionId: string
  private readonly io: WorkspaceIO
  private readonly serverIO?: CheckpointManagerOptions['serverIO']
  private pathKey = (path: string): string => workspacePathKey(this.io, path)
  private readonly store: CheckpointManifestStore
  private disabledReason: string | null = null

  constructor(options: CheckpointManagerOptions) {
    this.io = options.workspaceIO ?? localWorkspaceIO
    this.serverIO = options.serverIO
    this.sessionId = options.sessionId
    this.store = new CheckpointManifestStore(options.sessionDir)
  }

  private ioFor = ({ server }: Pick<CheckpointManifest, 'server'>) => {
    if (!server && !this.serverIO) return this.io
    if (!server || !this.serverIO) throw new Error('无法确认检查点所属的服务器')
    return this.serverIO(server)
  }

  get disabled(): string | null {
    return this.disabledReason
  }

  async prepare(
    toolUseId: string,
    turnId: string,
    scope: ToolCheckpointScope,
    server?: CheckpointManifest['server'],
  ): Promise<PreparedCheckpoint | null> {
    this.disabledReason = null
    try {
      const previous = await this.store.list()
      const id = randomUUID()
      const io = this.ioFor({ server })
      const resources: CheckpointResource[] = await Promise.all(
        uniquePaths(scope.paths, io).map(async (path) => ({
          kind: 'exact-file' as const,
          path,
          before: await captureFileState(path, this.store.blobDir, io),
        })),
      )
      if (resources.length === 0) {
        this.disabledReason = '工具没有可捕获的文件'
        return null
      }

      await this.store.put({
        version: CHECKPOINT_MANIFEST_VERSION,
        id,
        sessionId: this.sessionId,
        ...(server && { server: { target: server.target, ...sshServerView(server) } }),
        toolUseId,
        turnId,
        sequence: (previous.at(-1)?.sequence ?? 0) + 1,
        createdAt: new Date().toISOString(),
        coverage: 'complete',
        warnings: [],
        status: 'pending',
        resources,
      })
      return { id }
    } catch (error) {
      this.disabledReason = error instanceof Error ? error.message : String(error)
      return null
    }
  }

  /** 记录未跟踪副作用边界；跨边界只允许带 after 冲突检测的“仅文件”恢复。 */
  async recordBarrier(toolUseId: string, turnId: string, warning: string): Promise<PreparedCheckpoint> {
    const previous = await this.store.list()
    const id = randomUUID()
    await this.store.put({
      version: CHECKPOINT_MANIFEST_VERSION,
      id,
      sessionId: this.sessionId,
      toolUseId,
      turnId,
      sequence: (previous.at(-1)?.sequence ?? 0) + 1,
      createdAt: new Date().toISOString(),
      coverage: 'none',
      warnings: [warning],
      status: 'ready',
      resources: [],
    })
    return { id }
  }

  /** 执行前被撤回时仅移除本次准备的清单。文件内容可能由其它检查点共享。 */
  discardUnstarted(prepared: PreparedCheckpoint): Promise<void> {
    return this.store.remove(prepared.id)
  }

  /** 工具结束后补齐 after 状态；没有实际文件变化时不生成可见回滚点。 */
  async finalize(prepared: PreparedCheckpoint): Promise<CheckpointManifest | null> {
    try {
      const manifest = await this.store.get(prepared.id)
      if (!manifest || manifest.status !== 'pending') return null
      const resources: CheckpointResource[] = []
      for (const resource of manifest.resources) {
        const after = await captureFileState(resource.path, this.store.blobDir, this.ioFor(manifest))
        if (!sameFileState(resource.before, after)) resources.push({ ...resource, after })
      }
      if (resources.length === 0) {
        await this.store.remove(manifest.id)
        return null
      }
      const ready: CheckpointManifest = { ...manifest, resources, status: 'ready' }
      if (ready.resources.some((resource) => !resource.after)) {
        throw new Error('检查点 after 状态不完整')
      }
      await this.store.put(ready)
      return ready
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      this.disabledReason = reason
      const pending = await this.store.get(prepared.id).catch(() => null)
      if (pending?.status === 'pending') {
        await this.store.put({
          ...pending,
          coverage: 'none',
          warnings: [...pending.warnings, `检查点收尾失败：${reason}`],
          status: 'ready',
          resources: [],
        }).catch(() => {})
      }
      return null
    }
  }

  /** 只重算本次落盘路径；基线复用同一 turn 首次修改前的 blob，不累加编辑次数。 */
  async turnFileChanges(manifest: CheckpointManifest): Promise<Map<string, ToolFileChange | null>> {
    const manifests = (await this.store.list()).filter(previous =>
      previous.server?.target === manifest.server?.target && previous.server?.scratchId === manifest.server?.scratchId
      && previous.turnId === manifest.turnId && previous.sequence <= manifest.sequence
      && previous.status === 'ready' && previous.coverage === 'complete')
    return this.compareFileChanges(manifests, new Set(manifest.resources.map(resource => this.pathKey(resource.path))))
  }

  /** 按可见工具的检查点读取历史净差异，不访问当前工作区，也不扫描其它会话。 */
  async fileChanges(checkpointIds: readonly string[]): Promise<ToolFileChange[]> {
    return [...(await this.compareFileChanges(await this.fileChangeManifests(checkpointIds))).values()]
      .filter(change => change !== null)
  }

  private async fileChangeManifests(checkpointIds: readonly string[]): Promise<CheckpointManifest[]> {
    const manifests: CheckpointManifest[] = []
    for (const id of new Set(checkpointIds)) {
      const manifest = await this.store.get(id)
      if (!manifest || manifest.status === 'pending' || manifest.coverage !== 'complete') {
        throw new Error('该回答的文件检查点不可用')
      }
      manifests.push(manifest)
    }
    manifests.sort((left, right) => left.sequence - right.sequence)
    return manifests
  }

  private async compareFileChanges(manifests: readonly CheckpointManifest[], paths?: ReadonlySet<string>): Promise<Map<string, ToolFileChange | null>> {
    const changes = new Map<string, ToolFileChange | null>()
    const groups = new Map<string, CheckpointManifest[]>()
    for (const manifest of manifests) {
      const key = JSON.stringify([manifest.server?.target, manifest.server?.scratchId])
      const group = groups.get(key)
      if (group) group.push(manifest)
      else groups.set(key, [manifest])
    }
    for (const [owner, group] of groups) {
      const server = group[0]!.server
      const checkpointIds = server && !paths ? group.map(item => item.id) : undefined
      for (const [path, change] of await this.compareFiles(group, paths)) {
        if (change && server) {
          change.ssh = sshServerView(server)
          if (checkpointIds) change.checkpointIds = checkpointIds
        }
        changes.set(server ? JSON.stringify([owner, path]) : path, change)
      }
    }
    return changes
  }

  private async compareFiles(manifests: readonly CheckpointManifest[], paths?: ReadonlySet<string>) {
    const resources = fileChangeResources(manifests, this.io, paths)
    const changes = new Map<string, ToolFileChange | null>()
    for (const [key, resource] of resources) {
      changes.set(key, null)
      if (!resource.after || sameFileState(resource.before, resource.after)) continue
      const [left, right] = await Promise.all([
        readFileStatePreview(resource.before, this.store.blobDir),
        readFileStatePreview(resource.after, this.store.blobDir),
      ])
      if (left.kind === 'unavailable' || right.kind === 'unavailable') continue
      changes.set(key, describeFileChange(resource.path,
        left.kind === 'text' ? left.content : '', right.kind === 'text' ? right.content : ''))
    }
    return changes
  }

  async restore(
    toolUseId: string,
    scope: 'files' | 'files-and-chat',
    hooks?: RestoreTransactionHooks,
  ): Promise<RestoreCheckpointResult> {
    const plan = await this.planRestore(toolUseId, scope)
    if (!plan.available) return plan.result

    return this.restorePlan(plan, hooks)
  }

  async turnEditEffects(turnIds: readonly string[]): Promise<TurnEditEffects> {
    const manifests = await this.readyTurnManifests(turnIds)
    return {
      hasFileChanges: manifests.some(item => item.coverage === 'complete' && item.resources.length > 0),
      hasUntrackedEffects: manifests.some(item => item.coverage !== 'complete'),
    }
  }

  /** 编辑替换的是整个用户根回合；仅恢复其明确跟踪的文件，不撤销命令副作用。 */
  async restoreEditedTurns(turnIds: readonly string[], commit: () => Promise<void>): Promise<void> {
    const manifests = (await this.readyTurnManifests(turnIds))
      .filter(item => item.coverage === 'complete' && item.resources.length > 0)
    if (!manifests.length) throw new Error('本轮已没有可回滚的文件改动，请取消勾选后重试')
    const result = await this.restorePlan({
      available: true, turnId: turnIds[0]!, manifests,
    }, { commit })
    if (!result.ok) throw new Error(result.error)
  }

  private async readyTurnManifests(turnIds: readonly string[]): Promise<CheckpointManifest[]> {
    const ids = new Set(turnIds)
    return (await this.store.list()).filter(item => item.status === 'ready' && ids.has(item.turnId))
  }

  private async restorePlan(
    plan: Extract<RestoreCheckpointPlan, { available: true }>,
    hooks?: RestoreTransactionHooks,
  ): Promise<RestoreCheckpointResult> {
    const transaction = new ResourceRestoreTransaction({
      manifests: plan.manifests,
      blobDir: this.store.blobDir,
      ioFor: this.ioFor,
    })
    let hookStarted = false
    try {
      await transaction.apply()
      // 所有可失败的文件与检查点写入都先完成，最后才提交对话事实源。
      for (const manifest of plan.manifests) {
        await this.store.put({ ...manifest, status: 'invalidated' })
      }
      if (hooks) {
        hookStarted = true
        await hooks.commit()
      }
    } catch (error) {
      const compensationErrors: unknown[] = []
      if (isUnknownWorkspaceOutcome(error)) return { ok: false, turnId: plan.turnId, error: error.message }
      if (hookStarted && hooks?.compensate) {
        await hooks.compensate().catch((compensation) => compensationErrors.push(compensation))
      }
      await transaction.compensate()
        .catch((compensation) => compensationErrors.push(compensation))
      for (const manifest of plan.manifests) {
        await this.store.put(manifest).catch((compensation) => compensationErrors.push(compensation))
      }
      const detail = error instanceof Error ? error.message : String(error)
      return {
        ok: false,
        turnId: plan.turnId,
        error: compensationErrors.length > 0
          ? `${detail}；安全补偿也失败：${compensationErrors.map((item) => item instanceof Error ? item.message : String(item)).join('；')}`
          : detail,
      }
    }

    return {
      ok: true,
      turnId: plan.turnId,
      invalidatedToolUseIds: plan.manifests.map((item) => item.toolUseId),
    }
  }

  /** 在展示二次确认前只读验证恢复范围与文件冲突；实际恢复时仍会再次校验。 */
  async checkRestore(
    toolUseId: string,
    scope: 'files' | 'files-and-chat',
  ): Promise<RestoreCheckpointResult> {
    const plan = await this.planRestore(toolUseId, scope)
    if (!plan.available) return plan.result
    try {
      await new ResourceRestoreTransaction({
        manifests: plan.manifests,
        blobDir: this.store.blobDir,
        ioFor: this.ioFor,
      }).validate()
      return {
        ok: true,
        turnId: plan.turnId,
        invalidatedToolUseIds: plan.manifests.map((item) => item.toolUseId),
      }
    } catch (error) {
      return {
        ok: false,
        turnId: plan.turnId,
        error: error instanceof Error ? error.message : String(error),
      }
    }
  }

  private async planRestore(
    toolUseId: string,
    scope: 'files' | 'files-and-chat',
  ): Promise<RestoreCheckpointPlan> {
    const ready = (await this.store.list()).filter((item) => item.status === 'ready')
    const selected = ready.find((item) => item.toolUseId === toolUseId)
    if (!selected || selected.coverage !== 'complete') {
      return {
        available: false,
        result: { ok: false, error: '该操作没有可用的精确文件检查点' },
      }
    }
    const target = scope === 'files-and-chat'
      ? (ready.find((item) => item.turnId === selected.turnId) ?? selected)
      : selected
    const range = ready.filter((item) => item.sequence >= target.sequence)
    if (scope === 'files-and-chat' && range.some((item) => item.coverage !== 'complete')) {
      return {
        available: false,
        result: {
          ok: false,
          turnId: selected.turnId,
          error: '这段范围包含命令或其他未跟踪写操作；只能回滚专用文件工具跟踪的文件，不能同时截断对话',
        },
      }
    }
    return {
      available: true,
      turnId: selected.turnId,
      manifests: range.filter((item) => item.coverage === 'complete'),
    }
  }

  async getReady(toolUseId: string): Promise<ReadyCheckpoint | null> {
    const manifest = (await this.store.list()).find(
      (item) => item.status === 'ready' && item.coverage === 'complete' && item.toolUseId === toolUseId,
    )
    return manifest
      ? { id: manifest.id, toolUseId: manifest.toolUseId, turnId: manifest.turnId }
      : null
  }

  /** 按单次工具或所选检查点的首尾快照读取精确路径，失效回滚点仍可用于历史展示。 */
  async filePreview(target: string | readonly string[], path: string): Promise<CheckpointFilePreview | null> {
    const resource = typeof target === 'string'
      ? (await this.filePreviewResource(target, path))?.resource
      : fileChangeResources(await this.fileChangeManifests(target), this.io, new Set([this.pathKey(path)])).get(this.pathKey(path))
    if (!resource?.after) return null
    const [before, after] = await Promise.all([
      readFileStatePreview(resource.before, this.store.blobDir),
      readFileStatePreview(resource.after, this.store.blobDir),
    ])
    return { path: resource.path, before, after }
  }

  /** 判断该工具操作后的稳定快照是否就是当前路径状态；只分块计算摘要，不返回正文。 */
  async filePreviewMatchesCurrent(toolUseId: string, path: string): Promise<boolean | null> {
    const result = await this.filePreviewResource(toolUseId, path)
    if (!result?.resource.after) return null
    return currentFileMatches(result.resource.after, this.ioFor(result.manifest))
  }

  private async filePreviewResource(
    toolUseId: string,
    path: string,
  ) {
    const manifest = (await this.store.list()).find(
      (item) => item.status !== 'pending'
        && item.coverage === 'complete'
        && item.toolUseId === toolUseId,
    )
    const resource = manifest?.resources.find((item) => this.pathKey(item.path) === this.pathKey(path))
    return manifest && resource ? { manifest, resource } : null
  }
}

function fileChangeResources(manifests: readonly CheckpointManifest[], io: WorkspaceIO, paths?: ReadonlySet<string>): Map<string, CheckpointResource> {
  const resources = new Map<string, CheckpointResource>()
  for (const manifest of manifests) {
    for (const resource of manifest.resources) {
      const key = workspacePathKey(io, resource.path)
      if (paths && !paths.has(key)) continue
      resources.set(key, { ...resource, before: resources.get(key)?.before ?? resource.before })
    }
  }
  return resources
}
