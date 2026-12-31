import type { SshSessionWorkspace } from './ssh/session-workspace.ts'
import type { SshWorkspace } from '@whycode/core/ssh'
import { randomUUID } from 'node:crypto'
import type { WorkspaceIO, SkillCatalogService } from '@whycode/core'
import {
  isStepScopedCoreEvent,
  type AgentSession,
  type AgentStatus,
  type ApprovalRequest,
  type ApprovalResponse,
  type BtwTurnContext,
  type BtwTurnResult,
  type ConsensusCoordinator,
  type CoreEvent,
  type ContextUsageInfo,
  type ModelRequestSettings,
  type SessionJournal,
  type TurnInterruptionContext,
  type ManagedWorkspaceBinding,
  type WorkspaceBinding,
  type WorktreeWorkspaceBinding,
  workspaceWorkingDirectory,
} from '@whycode/core'
import type { PermissionMode } from '@whycode/core/permissions'
import type {
  PendingManagedWorkspace,
  PendingWorktreeWorkspace,
  RuntimeWorkspace,
} from '../shared/workspace.ts'
import { sshWorkspaceView } from '../shared/workspace.ts'
import { UserMessageRoutingGate } from './user-message-routing.ts'
import type { RuntimeCommandResult } from '../shared/session.ts'
import type { ConversationHistoryProjection } from './conversation-history.ts'
import { ViewTimeline } from './view-timeline.ts'

export function resolveWorkspaceView(viewId: string, runtimeForId: (id: string) => DesktopSessionRuntime) {
  const [id, key, ...extra] = viewId.split('/')
  if (!id || extra.length) throw new Error('工作区视图无效')
  const runtime = runtimeForId(id)
  const workspace = runtime.workspace
  if (key === undefined) return { runtime, workspace }
  if (workspace.mode !== 'ssh') throw new Error('当前会话不是 SSH 会话')
  return { runtime, workspace: sshWorkspaceView(workspace, key) }
}

export interface DesktopSessionRuntimeOptions {
  runtimeId?: string
  history?: ConversationHistoryProjection
  workspace: RuntimeWorkspace
  modelId: string | null
  modelSettings?: ModelRequestSettings
  permissionMode?: PermissionMode
  emit: (runtime: DesktopSessionRuntime, event: CoreEvent, occurredAt: string) => void
}

interface PendingApproval {
  request: ApprovalRequest
  resolve: (response: ApprovalResponse) => void
}

/**
 * 一个对话的全部易变运行状态。磁盘事实由 SessionJournal 持有，宿主级设置与
 * 共享资源由 Registry/调度器持有；二者不再借用“当前对话”全局变量互相寻址。
 */
export class DesktopSessionRuntime {
  ssh?: SshSessionWorkspace
  workspaceIO?: WorkspaceIO
  skillCatalog?: SkillCatalogService
  workspaceScratch?: import('./session-scratch.ts').SessionScratchPaths
  readonly runtimeId: string
  readonly routingGate = new UserMessageRoutingGate()
  readonly timeline: ViewTimeline
  private currentWorkspace: RuntimeWorkspace
  private registeredSessionId: string | null = null
  journal: SessionJournal | null = null
  session: AgentSession | null = null
  sessionInitialization: Promise<string | null> | null = null
  coordinator: ConsensusCoordinator | null = null
  consensusEnabled = false
  status: AgentStatus = 'idle'
  modelId: string | null
  modelSettings: ModelRequestSettings
  permissionMode: PermissionMode
  contextUsage: ContextUsageInfo | null = null
  private work: { startedAt: number; phase: 'preparing' | 'accepted' } | null = null
  private workOutcome: 'completed' | 'stopped' | 'error' = 'completed'
  private workError: string | undefined
  private forkTurnId: string | null = null
  private btwWorkActive = false
  private readonly emitToHost: DesktopSessionRuntimeOptions['emit']
  private readonly pendingApprovals = new Map<string, PendingApproval>()
  private readonly idleWaiters = new Set<() => void>()
  private attachmentAbort: AbortController | null = null
  private compactionPreparation: AbortController | null = null
  /** 子代理等宿主拥有的异步工作；阻止卸载/删除，但不占用户会话并发名额。 */
  private externalWorkCount = 0
  private disposed = false

  constructor(options: DesktopSessionRuntimeOptions) {
    this.runtimeId = options.runtimeId ?? randomUUID()
    this.currentWorkspace = options.workspace
    this.modelId = options.modelId
    this.modelSettings = options.modelSettings ?? { reasoningEffort: 'default' }
    this.permissionMode = options.permissionMode ?? 'default'
    this.emitToHost = options.emit
    this.timeline = new ViewTimeline((error) => {
      this.emit({
        type: 'error',
        message: `界面历史未能写入会话记录：${
          error instanceof Error ? error.message : String(error)
        }`,
        recoverable: true,
      }, false)
    }, options.history)
  }

  get sessionId(): string | null {
    return this.journal?.sessionId ?? this.registeredSessionId
  }

  registerSession(): void {
    this.registeredSessionId = this.runtimeId
  }

  get workspace(): RuntimeWorkspace {
    return this.journal?.workspace ?? this.currentWorkspace
  }

  bindSshWorkspace(workspace: SshWorkspace) {
    if (this.currentWorkspace.mode !== 'ssh') throw new Error('当前会话不是 SSH 会话')
    this.currentWorkspace = workspace
  }

  get workspaceBinding(): WorkspaceBinding | null {
    const workspace = this.workspace
    return workspace.mode === 'pending-worktree' || workspace.mode === 'pending-managed' ? null : workspace
  }

  get pendingManaged(): PendingManagedWorkspace | null {
    return this.currentWorkspace.mode === 'pending-managed'
      ? this.currentWorkspace
      : null
  }

  get pendingWorktree(): PendingWorktreeWorkspace | null {
    return this.currentWorkspace.mode === 'pending-worktree'
      ? this.currentWorkspace
      : null
  }

  get projectDir(): string | null {
    const binding = this.workspaceBinding
    return binding ? workspaceWorkingDirectory(binding) : null
  }

  get localProjectDir(): string | null {
    return this.workspace.mode === 'ssh' || this.workspace.mode === 'host' ? null : this.projectDir
  }

  bindPendingWorktree(binding: WorktreeWorkspaceBinding): void {
    const pending = this.pendingWorktree
    if (!pending) throw new Error('当前运行时没有待创建的 Worktree')
    if (
      binding.id !== this.runtimeId
      || binding.baseRef !== pending.baseRef
      || binding.baseCommit !== pending.expectedBaseCommit
    ) {
      throw new Error('创建结果与待创建 Worktree 选择不一致')
    }
    this.currentWorkspace = binding
  }

  bindPendingManaged(binding: ManagedWorkspaceBinding): void {
    const pending = this.pendingManaged
    if (!pending) throw new Error('当前运行时没有待创建的默认工作区')
    if (
      binding.id !== this.runtimeId
      || binding.id !== pending.id
      || binding.workingDirectory !== pending.workingDirectory
    ) {
      throw new Error('创建结果与待创建默认工作区不一致')
    }
    this.currentWorkspace = binding
  }

  get checkpointRestoreToolUseId(): string | null {
    return this.session?.checkpointRestoreToolUseId ?? null
  }

  get approval(): ApprovalRequest | null {
    return [...this.pendingApprovals.values()].at(-1)?.request ?? null
  }

  get busy(): boolean {
    return this.userRunBusy || this.externalWorkCount > 0
  }

  get userRunBusy(): boolean {
    return this.executionBusy || this.routingGate.busy
  }

  /**
   * 已进入会话执行生命周期的工作；特意不含输入路由闸门。调用方持有自己的
   * FIFO reservation 时，用它判断这条消息是否真正开启新 turn。
   */
  get executionBusy(): boolean {
    return Boolean(
      this.attachmentPreparationInProgress
      || this.sessionInitialization
      || this.session?.isBusy
      || this.coordinator?.busy,
    )
  }

  get isDisposed(): boolean {
    return this.disposed
  }

  emit(event: CoreEvent, persistView = true): void {
    if (this.disposed) return
    if (event.type === 'message-injected' && event.startsTurn) this.beginWork()
    if (event.type === 'context-usage') {
      this.contextUsage = event.usage ? structuredClone(event.usage) : null
    }
    if (event.type === 'turn-end') {
      this.forkTurnId = event.stopReason === 'completed' ? event.turnId : null
      if (event.stopReason === 'error') this.workOutcome = 'error'
      else if (event.stopReason === 'completed') this.workError = undefined
    }
    if (event.type === 'error') {
      this.forkTurnId = null
      if (this.workStartedAt !== null) this.workError = event.message
    }
    if (event.type === 'agent-status') {
      this.status = event.status
      if (event.status === 'error') {
        this.forkTurnId = null
        this.workOutcome = 'error'
      }
    }
    if (
      event.type === 'agent-status'
      && (event.status === 'idle' || event.status === 'error')
      && !this.btwWorkActive
    ) {
      this.finishWork()
    }
    this.publish(event, persistView)
    this.notifyStateChanged()
  }

  /** 运行中的 BTW step 只借用时间线缓冲供切换会话快照使用，不提交为 Main 历史。 */
  emitBtw(event: CoreEvent): void {
    if (event.type === 'step-committed' || event.type === 'step-output-retained') {
      this.timeline.finishBtwStep(event)
    }
    const bufferForSnapshot = isStepScopedCoreEvent(event) || event.type === 'step-discarded'
    this.emit(event, bufferForSnapshot)
  }

  get workStartedAt(): number | null {
    return this.work?.startedAt ?? null
  }

  beginWork(phase: 'preparing' | 'accepted' = 'accepted', startedAt = Date.now()): void {
    if (this.disposed) return
    if (this.work) {
      if (phase === 'accepted') this.work.phase = phase
      return
    }
    this.workOutcome = 'completed'
    this.workError = undefined
    this.forkTurnId = null
    this.work = { startedAt, phase }
    this.publish({ type: 'work-started', startedAt: this.work.startedAt }, false)
  }

  beginBtwWork(): void {
    if (this.btwWorkActive) throw new Error('BTW 工作边界重复启动')
    this.btwWorkActive = true
    this.beginWork()
  }

  beginQueuedTurn(): void {
    this.finishWork()
    this.beginWork()
  }

  finishWork(): void {
    if (this.disposed || !this.work) return
    const { startedAt, phase } = this.work
    const durationMs = Math.max(0, Date.now() - startedAt)
    this.work = null
    const outcome = this.workOutcome
    const error = outcome === 'error' ? this.workError : undefined
    const forkTurnId = outcome === 'completed' ? this.forkTurnId : null
    this.workOutcome = 'completed'
    this.workError = undefined
    this.forkTurnId = null
    if (phase === 'preparing') {
      this.publish({ type: 'work-discarded' }, false)
    } else {
      this.publish({ type: 'work-finished', durationMs, outcome, forkTurnId, ...(error ? { error } : {}) }, true)
    }
  }

  settleBtw(
    journal: SessionJournal,
    context: BtwTurnContext,
    result: BtwTurnResult,
    continuesWithMainWork: boolean,
  ): Promise<void> {
    // Journal 更新历史后还要异步保存元数据，期间读取快照会把同一轮的历史和缓冲叠在一起。
    return this.timeline.trackWrite(journal.recordBtwResponse(context, result).then(({ continuationAvailable }) => {
      this.finishBtwWork(context, {
        durationMs: result.durationMs, outcome: result.outcome, continuesWithMainWork, continuationAvailable,
      })
    }))
  }

  /** BTW 的可见终点由独立 JSONL 事实恢复，不能再写一份 ViewTimeline 副本。 */
  finishBtwWork(
    { conversationId, turnIndex }: Pick<BtwTurnContext, 'conversationId' | 'turnIndex'>,
    result: Pick<BtwTurnResult, 'durationMs' | 'outcome'> & {
      continuesWithMainWork: boolean
      continuationAvailable: boolean
    },
  ): void {
    if (this.disposed || !this.btwWorkActive || this.workStartedAt === null) return
    const { durationMs, outcome, continuesWithMainWork, continuationAvailable } = result
    this.timeline.discardAll()
    if (outcome === 'completed') this.emit({ type: 'step-committed' }, false)
    this.btwWorkActive = false
    this.work = null
    const error = outcome === 'error' ? this.workError : undefined
    this.workOutcome = 'completed'
    this.workError = undefined
    this.forkTurnId = null
    this.publish({
      type: 'work-finished',
      durationMs: Math.max(0, durationMs),
      outcome,
      ...(error ? { error } : {}),
      forkTurnId: null,
      btw: { conversationId, turnIndex, continuationAvailable },
    }, false)
    if (continuesWithMainWork) this.beginWork()
  }

  private publish(event: CoreEvent, persistView: boolean): void {
    const occurredAt = new Date().toISOString()
    if (persistView) this.timeline.capture(this.journal, event, occurredAt)
    this.emitToHost(this, event, occurredAt)
  }

  get attachmentPreparationSignal(): AbortSignal | undefined {
    return this.attachmentAbort?.signal
  }

  get attachmentPreparationInProgress(): boolean {
    return this.attachmentAbort !== null
  }

  beginAttachmentPreparation(): AbortSignal {
    if (this.attachmentPreparationInProgress) {
      throw new Error('上一条附件消息仍在准备')
    }
    this.attachmentAbort = new AbortController()
    return this.attachmentAbort.signal
  }

  endAttachmentPreparation(): void {
    this.attachmentAbort = null
    this.notifyStateChanged()
  }

  async compact(prepare: () => Promise<string | null>): Promise<RuntimeCommandResult> {
    if (this.userRunBusy) return { ok: false, error: 'Agent 工作中，请先停止再压缩' }
    if (!this.session && !this.journal) return { ok: false, error: '还没有对话，无需压缩' }
    const reservation = this.routingGate.reserve()
    const preparation = new AbortController()
    this.compactionPreparation = preparation
    const compactionId = randomUUID()
    this.emit({ type: 'agent-status', status: 'working' })
    this.emit({ type: 'context-compaction', compactionId, status: 'running' })
    let compacting: Promise<void>
    try {
      const error = await prepare()
      preparation.signal.throwIfAborted()
      if (error || !this.session) throw new Error(error ?? '会话尚未就绪')
      compacting = this.session.compactNow(compactionId)
    } catch (error) {
      const stopped = preparation.signal.aborted
      this.emit(stopped
        ? { type: 'context-compaction', compactionId, status: 'stopped' }
        : { type: 'context-compaction', compactionId, status: 'failed', reason: '会话准备失败' })
      this.emit({ type: 'agent-status', status: 'idle' })
      return stopped ? { ok: true } : { ok: false, error: error instanceof Error ? error.message : String(error) }
    } finally {
      this.compactionPreparation = null
      reservation.release()
      this.notifyStateChanged()
    }
    // Agent 已同步接手，后续用户输入可以排队，无需等摘要请求返回。
    await compacting
    return { ok: true }
  }

  waitUntilIdle(): Promise<void> {
    if (!this.busy) return Promise.resolve()
    return new Promise((resolve) => this.idleWaiters.add(resolve))
  }

  notifyStateChanged(): void {
    if (this.busy) return
    for (const resolve of this.idleWaiters) resolve()
    this.idleWaiters.clear()
  }

  beginExternalWork(): void {
    if (this.disposed) throw new Error('已释放的会话不能启动新工作')
    this.externalWorkCount++
    this.notifyStateChanged()
  }

  endExternalWork(): void {
    if (this.externalWorkCount <= 0) throw new Error('会话异步工作计数不平衡')
    this.externalWorkCount--
    this.notifyStateChanged()
  }

  requestApproval(request: ApprovalRequest, signal?: AbortSignal): Promise<ApprovalResponse> {
    if (this.disposed || signal?.aborted) return Promise.resolve({ approved: false })
    if (this.permissionMode === 'auto') return Promise.resolve({ approved: true })
    return new Promise((resolve) => {
      const cancel = () => this.respondApproval(request.requestId, { approved: false })
      this.pendingApprovals.set(request.requestId, {
        request: structuredClone(request),
        resolve: (response) => {
          signal?.removeEventListener('abort', cancel)
          resolve(response)
        },
      })
      signal?.addEventListener('abort', cancel, { once: true })
      this.emit({ type: 'approval-request', ...request })
    })
  }

  respondApproval(
    requestId: string,
    response: ApprovalResponse,
  ): boolean {
    const pending = this.pendingApprovals.get(requestId)
    if (!pending) return false
    this.pendingApprovals.delete(requestId)
    pending.resolve(response)
    return true
  }

  rejectApprovals(): void {
    for (const pending of this.pendingApprovals.values()) {
      pending.resolve({ approved: false })
    }
    this.pendingApprovals.clear()
  }

  setPermissionMode(mode: PermissionMode): void {
    this.session?.setPermissionMode(mode)
    this.permissionMode = mode
    if (mode === 'readonly') {
      this.rejectApprovals()
      return
    }
    if (mode === 'auto') {
      for (const pending of this.pendingApprovals.values()) {
        pending.resolve({ approved: true })
      }
      this.pendingApprovals.clear()
    }
  }

  async abort(
    source: 'user' | 'shutdown' = 'user',
    interruption?: TurnInterruptionContext,
  ): Promise<void> {
    if (source === 'user' && this.workStartedAt !== null) this.workOutcome = 'stopped'
    const reason = source === 'user' ? 'user-cancel' : 'process-interruption'
    this.attachmentAbort?.abort(reason)
    this.compactionPreparation?.abort(reason)
    this.rejectApprovals()
    // 首次消息可能仍在准备或持久化；等输入交付边界后，停止才会作用于它的 Agent。
    await this.routingGate.waitUntilDelivered()
    if (source === 'user' && this.workStartedAt !== null) this.workOutcome = 'stopped'
    if (this.coordinator) await this.coordinator.abort(reason, interruption)
    else this.session?.abort(reason, interruption)
  }

  async dispose(): Promise<void> {
    if (this.disposed) return
    if (this.busy) throw new Error('运行中的会话不能直接释放')
    this.disposed = true
    this.rejectApprovals()
    this.idleWaiters.clear()
    this.timeline.discardAll()
    await this.timeline.flush()
    await this.journal?.sealMetadataCache()
    const target = this.session
    this.session = null
    this.coordinator = null
    await target?.dispose()
    this.skillCatalog?.invalidate()
    this.skillCatalog = undefined
  }
}
