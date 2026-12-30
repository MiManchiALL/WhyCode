import {
  MAX_CONCURRENT_SUBAGENTS_PER_PARENT,
  MAX_SUBAGENT_PROMPT_PREVIEW_CHARS,
  SUBAGENT_SCHEMA_VERSION,
  createSubagentTools,
  type AgentSession,
  type CoreEvent,
  type PrepareSkillRuntime,
  type PdfProcessor,
  type ScreenshotCaptureHandler,
  type SessionJournal,
  type SkillCatalogService,
  type SubagentDefinitionCatalogService,
  type SubagentContinueRequest,
  type SubagentEventEnvelope,
  type SubagentLaunchRequest,
  type SubagentLaunchResult,
  type SubagentListEntry,
  type SubagentManifest,
  type SubagentModelSnapshot,
  type SubagentOutcome,
  type SubagentSettlementNotification,
  type SubagentState,
  type SubagentTranscriptSnapshot,
  type SubagentTurnActivation,
  type SubagentTurnState,
  type ToolDefinition,
  type TurnInterruptedSubagent,
} from '@whycode/core'
import type { PermissionMode } from '@whycode/core/permissions'
import type { DesktopSessionRuntime } from './desktop-session-runtime.ts'
import type { HostOperationScheduler } from './host-operation-scheduler.ts'
import type { SessionScratchManager } from './session-scratch.ts'
import { SubagentStorage } from './subagent-storage.ts'
import {
  completedSubagentActivationDurationMs,
  completeSubagentManifest,
  createSubagentActivation,
  markSubagentSettlementDelivered,
  subagentResult,
  interruptedSubagentText,
  subagentListEntry,
  subagentOutcome,
  subagentSettlement,
  subagentSummary,
} from './subagent-record.ts'
import {
  createSubagentAgentSession,
  type ResolvedSubagentModel,
} from './subagent-session-factory.ts'
import { ViewTimeline } from './view-timeline.ts'

interface ActiveActivation {
  parentRuntime: DesktopSessionRuntime
  parentSessionId: string
  parentTurnId: string
  subagentId: string
  ref: string
  activationId: string
  taskDescription: string
  journal: SessionJournal
  timeline: ViewTimeline
  session: AgentSession | null
  ready: Promise<AgentSession | null>
  cancelRequested: boolean
  suppressSettlement: boolean
  terminalReached: boolean
  done: Promise<void>
}

export interface ParentSubagentAbort {
  interruptedSubagents: TurnInterruptedSubagent[]
  done: Promise<void>
}

interface ActivationPreparation {
  parentSessionId: string
  ref?: string
  cancelled: boolean
  done: Promise<void>
  finish: () => void
}

export interface SubagentServiceOptions {
  sessionsRoot: string
  scratch: SessionScratchManager
  definitions: SubagentDefinitionCatalogService
  skills: SkillCatalogService
  webSearchTool: ToolDefinition
  createWebFetch: (journal: SessionJournal) => ToolDefinition
  selectModel: (parent: SubagentModelSnapshot) => SubagentModelSnapshot | null
  resolveModel: (modelId: string) => ResolvedSubagentModel | null
  pdfProcessor: PdfProcessor
  prepareSkillRuntime: PrepareSkillRuntime
  captureScreenshot: (runtime: DesktopSessionRuntime) => ScreenshotCaptureHandler | undefined
  hostOperations: HostOperationScheduler
  onState: (state: SubagentState) => void
  onEvent: (envelope: SubagentEventEnvelope) => void
  onSettlement: (notification: SubagentSettlementNotification) => void
  onParentIdle: (runtime: DesktopSessionRuntime) => void
  onError?: (error: unknown) => void
}

/**
 * Durable ChildSession + ephemeral Activation：磁盘保存独立历史和终态，内存只保存
 * 当前最多 8 个激活。父会话切换不取消；停止、删除和退出通过显式生命周期入口取消。
 */
export class SubagentService {
  readonly definitions: SubagentDefinitionCatalogService
  private readonly options: SubagentServiceOptions
  private readonly storage: SubagentStorage
  private readonly active = new Map<string, ActiveActivation>()
  private readonly preparations = new Set<ActivationPreparation>()
  private readonly activeCounts = new Map<string, number>()
  private readonly coldTranscriptLoads = new Map<string, Promise<SubagentTranscriptSnapshot>>()
  private stateRevision = 0
  private eventSequence = 0
  private closing = false

  constructor(options: SubagentServiceOptions) {
    this.options = options
    this.storage = new SubagentStorage(options.sessionsRoot, options.pdfProcessor)
    this.definitions = options.definitions
  }

  async initialize(): Promise<void> {
    for await (const manifest of this.storage.allManifests()) {
      let current = manifest
      const last = current.activations.at(-1)!
      if (!last.outcome) {
        const journal = await this.storage.open(current.parentSessionId, current.id)
        const text = interruptedSubagentText(journal.initialViewEvents, last.id)
        await journal.recoverInterruptedWork()
        current = completeSubagentManifest(
          current,
          last.id,
          'aborted',
          subagentResult('aborted', text, '应用退出时子代理尚未完成，原运行已中断。'),
        )
        await this.storage.writeManifest(current)
      }
    }
  }

  createTools(
    parentRuntime: DesktopSessionRuntime,
    parentJournal: SessionJournal,
    projectDir: string,
  ): ToolDefinition[] {
    return createSubagentTools({
      launch: (request) => this.launch(parentRuntime, parentJournal, parentRuntime.projectDir ?? projectDir, request),
      send: (request) => this.send(parentRuntime, parentJournal, parentRuntime.projectDir ?? projectDir, request),
      stop: (subagentId) => this.stop(parentJournal.sessionId, subagentId),
      list: () => this.list(parentJournal.sessionId),
    })
  }

  /** 应用级权限收窄必须同步到正在运行的子代理，不能等下一次冷激活才生效。 */
  setPermissionModeForAll(mode: PermissionMode): void {
    for (const activation of this.active.values()) activation.session?.setPermissionMode(mode)
  }

  async changeSshPrimary(parent: DesktopSessionRuntime, catalog: SkillCatalogService) {
    for (const active of this.active.values()) {
      if (active.parentRuntime === parent) await active.session?.changeSshPrimary(catalog)
    }
  }

  async state(parentSessionId: string): Promise<SubagentState> {
    const manifests = await this.storage.listManifests(parentSessionId)
    return {
      parentSessionId,
      revision: ++this.stateRevision,
      subagents: manifests.map(subagentSummary),
    }
  }

  async list(parentSessionId: string): Promise<SubagentListEntry[]> {
    return (await this.storage.listManifests(parentSessionId)).map(subagentListEntry)
  }

  async *pendingSettlements(parent: SessionJournal): AsyncGenerator<SubagentSettlementNotification> {
    for await (const manifest of this.storage.manifests(parent.sessionId)) {
      for (const activation of manifest.activations) {
        if (!activation.outcome || parent.wasTurnEditedOut(activation.parentTurnId)) continue
        if (activation.settlement === 'pending'
          || (activation.deliveredToTurnId && parent.wasTurnEditedOut(activation.deliveredToTurnId))) {
          yield subagentSettlement(manifest, activation)
        }
      }
    }
  }

  private async send(
    runtime: DesktopSessionRuntime, journal: SessionJournal, projectDir: string,
    request: SubagentContinueRequest,
  ): Promise<SubagentLaunchResult> {
    const active = this.activeByRef(journal.sessionId, request.subagentId)
    if (active) {
      const session = await active.ready
      if (active.cancelRequested) return { ok: false, error: '该子代理正在停止，请在停止后继续' }
      if (session && await session.steerSubagent(request.prompt)) {
        return { ok: true, subagentId: request.subagentId, description: active.taskDescription }
      }
      await active.done
    }
    return this.continue(runtime, journal, projectDir, request)
  }

  private async stop(parentSessionId: string, subagentId: string): Promise<SubagentLaunchResult> {
    const active = this.activeByRef(parentSessionId, subagentId)
    const preparation = this.preparationByRef(parentSessionId, subagentId)
    if (preparation) preparation.cancelled = true
    if (active && !active.terminalReached) {
      active.cancelRequested = true
      active.session?.abort()
    }
    await preparation?.done
    await active?.done
    const description = active?.taskDescription
      ?? (await this.storage.manifestByRef(parentSessionId, subagentId)).taskDescription
    return { ok: true, subagentId, description }
  }

  async attachmentDirectory(parentSessionId: string, subagentId: string): Promise<string> {
    return this.storage.attachmentDirectory(parentSessionId, subagentId)
  }

  runningActivationIds(parentSessionId: string): ReadonlySet<string> {
    const ids = new Set<string>()
    for (const active of this.active.values()) {
      if (active.parentSessionId === parentSessionId && this.canDeliver(active)) ids.add(active.activationId)
    }
    return ids
  }

  private canDeliver(active: ActiveActivation): boolean {
    return !this.closing && !active.suppressSettlement
      && active.parentRuntime.journal?.wasTurnEditedOut(active.parentTurnId) === false
  }

  /** 本轮新建和接手的激活共用一个状态投影，结果及交付状态仍取自 manifest。 */
  async turnState(
    parentSessionId: string, parentTurnId: string, inherited?: ReadonlySet<string>,
  ): Promise<SubagentTurnState> {
    const entries: { startedAt: string; value: SubagentTurnActivation }[] = []
    for await (const manifest of this.storage.manifests(parentSessionId)) {
      for (const activation of manifest.activations) {
        if (activation.parentTurnId !== parentTurnId && !inherited?.has(activation.id)) continue
        entries.push({
          startedAt: activation.startedAt,
          value: {
            subagentId: manifest.ref,
            activationId: activation.id,
            description: manifest.taskDescription,
            ...(activation.outcome ? { outcome: activation.outcome } : {}),
            ...(activation.settlement ? { settlement: activation.settlement } : {}),
          },
        })
      }
    }
    const activations = entries
      .sort((left, right) => left.startedAt.localeCompare(right.startedAt))
      .map((item) => item.value)
    return { parentTurnId, activations }
  }

  async transcript(
    parentSessionId: string,
    subagentId: string,
  ): Promise<SubagentTranscriptSnapshot> {
    const live = this.ownedActivation(parentSessionId, subagentId)
    if (live) return this.loadTranscript(parentSessionId, subagentId, live)

    const key = `${parentSessionId}:${subagentId}`
    const existing = this.coldTranscriptLoads.get(key)
    if (existing) return existing
    let pending!: Promise<SubagentTranscriptSnapshot>
    pending = this.loadTranscript(parentSessionId, subagentId, null)
      .finally(() => {
        if (this.coldTranscriptLoads.get(key) === pending) {
          this.coldTranscriptLoads.delete(key)
        }
      })
    this.coldTranscriptLoads.set(key, pending)
    return pending
  }

  private async loadTranscript(
    parentSessionId: string,
    subagentId: string,
    knownLive: ActiveActivation | null,
  ): Promise<SubagentTranscriptSnapshot> {
    const manifest = await this.storage.readManifest(parentSessionId, subagentId)
    const beforeOpen = knownLive ?? this.ownedActivation(parentSessionId, subagentId)
    const opened = beforeOpen?.journal ?? await this.storage.open(parentSessionId, subagentId)
    const live = beforeOpen ?? this.ownedActivation(parentSessionId, subagentId)
    const journal = live?.journal ?? opened
    const timeline = live
      ? await live.timeline.snapshotAt(journal, () => this.eventSequence)
      : {
          committedEventCount: journal.initialViewEvents.length,
          events: journal.initialViewEvents.map((event) => structuredClone(event)),
          eventTimestamps: [...journal.initialViewEventTimestamps],
          boundary: this.eventSequence,
        }
    return {
      subagent: subagentSummary(manifest),
      viewEvents: timeline.events,
      committedEventCount: timeline.committedEventCount,
      viewEventTimestamps: timeline.eventTimestamps,
      eventSequence: timeline.boundary,
    }
  }

  async markSettlementDelivered(notification: SubagentSettlementNotification, turnId: string): Promise<void> {
    let manifest: SubagentManifest
    try {
      manifest = await this.storage.readManifest(
        notification.parentSessionId,
        notification.childSessionId,
      )
    } catch {
      return
    }
    const activation = manifest.activations.find((item) => item.id === notification.activationId)
    if (!activation) return
    const updated = markSubagentSettlementDelivered(manifest, activation.id, turnId)
    if (updated !== manifest) await this.storage.writeManifest(updated)
  }

  beginParentAbort(parentSessionId: string): ParentSubagentAbort {
    const preparations = [...this.preparations].filter(
      (preparation) => preparation.parentSessionId === parentSessionId,
    )
    for (const preparation of preparations) preparation.cancelled = true
    const targets = [...this.active.values()].filter(
      (activation) => activation.parentSessionId === parentSessionId,
    )
    const interrupted = targets.filter(
      (activation) => !activation.terminalReached && !activation.cancelRequested,
    )
    if (targets.length > 0) targets[0]!.parentRuntime.rejectApprovals()
    for (const activation of targets) activation.suppressSettlement = true
    for (const activation of interrupted) {
      activation.cancelRequested = true
      activation.session?.abort()
    }
    return {
      interruptedSubagents: interrupted.map((activation) => ({
        subagentId: activation.ref,
        description: activation.taskDescription,
      })),
      done: Promise.all([
        ...preparations.map((preparation) => preparation.done),
        ...targets.map((activation) => activation.done),
      ]).then(() => undefined),
    }
  }

  async close(): Promise<void> {
    if (this.closing) return
    this.closing = true
    const preparations = [...this.preparations]
    for (const preparation of preparations) preparation.cancelled = true
    const targets = [...this.active.values()]
    for (const runtime of new Set(targets.map((activation) => activation.parentRuntime))) {
      runtime.rejectApprovals()
    }
    for (const activation of targets) {
      activation.cancelRequested = true
      activation.session?.abort('process-interruption')
    }
    await Promise.all([
      ...preparations.map((preparation) => preparation.done),
      ...targets.map((activation) => activation.done),
    ])
  }

  private async launch(
    parentRuntime: DesktopSessionRuntime,
    parentJournal: SessionJournal,
    projectDir: string,
    request: SubagentLaunchRequest,
  ): Promise<SubagentLaunchResult> {
    if (!this.reserve(parentJournal.sessionId)) {
      return {
        ok: false,
        error: `当前会话并行运行的子代理已达到上限（${MAX_CONCURRENT_SUBAGENTS_PER_PARENT} 个）`,
      }
    }
    const preparation = this.beginPreparation(parentJournal.sessionId)
    let journal: SessionJournal | null = null
    try {
      this.assertPreparation(preparation, parentRuntime, parentJournal)
      const parentModelId = parentRuntime.modelId
      if (!parentModelId) throw new Error('父会话没有可继承的模型')
      const model = this.options.selectModel({
        modelId: parentModelId,
        ...parentRuntime.modelSettings,
      })
      if (!model) throw new Error('子代理模型连接不可用')
      journal = await this.storage.create(parentJournal.sessionId, {
        workspace: parentJournal.metadataSnapshot.workspace,
        ...model,
      })
      preparation.ref = await parentJournal.nextSubagentId()
      this.assertPreparation(preparation, parentRuntime, parentJournal)
      const now = new Date().toISOString()
      const activation = createSubagentActivation(
        request,
        1,
        now,
        MAX_SUBAGENT_PROMPT_PREVIEW_CHARS,
      )
      const permission = parentRuntime.session?.permissionSnapshot
      if (!permission) throw new Error('父会话权限上下文尚未建立')
      const manifest: SubagentManifest = {
        schemaVersion: SUBAGENT_SCHEMA_VERSION,
        id: journal.sessionId,
        ref: preparation.ref,
        parentSessionId: parentJournal.sessionId,
        createdByTurnId: request.parentTurnId,
        createdByToolCallId: request.parentToolCallId,
        taskDescription: request.taskDescription,
        definition: structuredClone(request.definition),
        ...model,
        permission,
        createdAt: now,
        updatedAt: now,
        activations: [activation],
      }
      await this.storage.writeManifest(manifest)
      this.assertPreparation(preparation, parentRuntime, parentJournal)
      await this.options.scratch.ensureSubagent(parentJournal.sessionId, journal.sessionId)
      this.assertPreparation(preparation, parentRuntime, parentJournal)
      this.startActivation(parentRuntime, projectDir, manifest, journal, request.prompt)
      await this.publishState(parentJournal.sessionId)
      return {
        ok: true,
        subagentId: manifest.ref,
        description: request.taskDescription,
      }
    } catch (error) {
      if (journal) {
        await this.storage.remove(parentJournal.sessionId, journal.sessionId).catch(() => {})
      }
      this.release(parentJournal.sessionId)
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    } finally {
      this.finishPreparation(preparation)
    }
  }

  private async continue(
    parentRuntime: DesktopSessionRuntime,
    parentJournal: SessionJournal,
    projectDir: string,
    request: SubagentContinueRequest,
  ): Promise<SubagentLaunchResult> {
    if (this.activeByRef(parentJournal.sessionId, request.subagentId)
      || this.preparationByRef(parentJournal.sessionId, request.subagentId)) {
      return { ok: false, error: '该子代理仍在运行，不能并发继续' }
    }
    if (!this.reserve(parentJournal.sessionId)) {
      return {
        ok: false,
        error: `当前会话并行运行的子代理已达到上限（${MAX_CONCURRENT_SUBAGENTS_PER_PARENT} 个）`,
      }
    }
    const preparation = this.beginPreparation(parentJournal.sessionId, request.subagentId)
    let previousManifest: SubagentManifest | null = null
    try {
      this.assertPreparation(preparation, parentRuntime, parentJournal)
      let manifest = await this.storage.manifestByRef(parentJournal.sessionId, request.subagentId)
      previousManifest = manifest
      this.assertPreparation(preparation, parentRuntime, parentJournal)
      const last = manifest.activations.at(-1)!
      if (!last.outcome) throw new Error('该子代理仍在运行，不能并发继续')
      const journal = await this.storage.open(parentJournal.sessionId, manifest.id)
      await journal.recoverInterruptedWork()
      this.assertPreparation(preparation, parentRuntime, parentJournal)
      const now = new Date().toISOString()
      const activation = createSubagentActivation(
        request,
        last.sequence + 1,
        now,
        MAX_SUBAGENT_PROMPT_PREVIEW_CHARS,
      )
      manifest = {
        ...manifest,
        updatedAt: now,
        activations: [...manifest.activations, activation],
      }
      await this.storage.writeManifest(manifest)
      this.assertPreparation(preparation, parentRuntime, parentJournal)
      await this.options.scratch.ensureSubagent(parentJournal.sessionId, manifest.id)
      this.assertPreparation(preparation, parentRuntime, parentJournal)
      this.startActivation(parentRuntime, projectDir, manifest, journal, request.prompt)
      await this.publishState(parentJournal.sessionId)
      return {
        ok: true,
        subagentId: request.subagentId,
        description: manifest.taskDescription,
      }
    } catch (error) {
      if (previousManifest) {
        await this.storage.writeManifest(previousManifest).catch((rollbackError) => {
          this.report(rollbackError)
        })
      }
      this.release(parentJournal.sessionId)
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    } finally {
      this.finishPreparation(preparation)
    }
  }

  private startActivation(
    parentRuntime: DesktopSessionRuntime,
    projectDir: string,
    manifest: SubagentManifest,
    journal: SessionJournal,
    prompt: string,
  ): void {
    if (this.active.has(manifest.id)) throw new Error('该子代理激活已经存在')
    const activation = manifest.activations.at(-1)!
    const timeline = new ViewTimeline((error) => this.report(error))
    let resolveDone!: () => void
    let resolveReady!: (session: AgentSession | null) => void
    const ready = new Promise<AgentSession | null>(resolve => { resolveReady = resolve })
    const done = new Promise<void>((resolve) => { resolveDone = resolve })
    const active: ActiveActivation = {
      parentRuntime,
      parentSessionId: manifest.parentSessionId,
      parentTurnId: activation.parentTurnId,
      subagentId: manifest.id,
      ref: manifest.ref,
      activationId: activation.id,
      taskDescription: manifest.taskDescription,
      journal,
      timeline,
      session: null,
      ready,
      cancelRequested: false,
      suppressSettlement: false,
      terminalReached: false,
      done,
    }
    this.active.set(manifest.id, active)
    parentRuntime.beginExternalWork()
    void this.runActivation(active, projectDir, manifest, prompt, resolveReady)
      .catch((error) => this.report(error))
      .finally(() => resolveDone())
  }

  private async runActivation(
    active: ActiveActivation,
    projectDir: string,
    initialManifest: SubagentManifest,
    prompt: string,
    resolveReady: (session: AgentSession | null) => void,
  ): Promise<void> {
    let outcome: SubagentOutcome = 'error'
    let resultText = ''
    let errorMessage: string | undefined
    let session: AgentSession | null = null
    try {
      session = await createSubagentAgentSession({
        parentRuntime: active.parentRuntime,
        projectDir,
        manifest: initialManifest,
        journal: active.journal,
        scratch: this.options.scratch,
        skills: this.options.skills,
        webSearchTool: this.options.webSearchTool,
        createWebFetch: this.options.createWebFetch,
        resolveModel: this.options.resolveModel,
        pdfProcessor: this.options.pdfProcessor,
        prepareSkillRuntime: this.options.prepareSkillRuntime,
        captureScreenshot: this.options.captureScreenshot(active.parentRuntime),
        hostOperations: this.options.hostOperations,
        emit: (event) => {
          if (event.type === 'error') errorMessage = event.message
          this.emitChildEvent(active, event)
        },
      })
      active.session = session
      if (active.cancelRequested) throw new Error('本次子代理运行已停止。')
      const inputId = active.activationId
      await active.journal.recordUserInputWithId(inputId, prompt, true)
      if (active.cancelRequested) throw new Error('本次子代理运行已停止。')
      this.broadcastChildEvent(active, {
        type: 'user-message-accepted',
        inputId,
        text: prompt,
        startsTurn: true,
      })
      const handling = session.handleUserMessage(prompt, false, [], inputId)
      resolveReady(session)
      const stopReason = handling ? await handling : 'error'
      resultText = session.latestTurnAssistantText
      outcome = subagentOutcome(stopReason, session.modelFinishReason)
      // 正常结束或取消时不附带此前的告警。
      if (stopReason !== 'error') errorMessage = undefined
    } catch (error) {
      outcome = active.cancelRequested ? 'aborted' : 'error'
      resultText = session?.latestTurnAssistantText ?? ''
      errorMessage = error instanceof Error ? error.message : String(error)
    } finally {
      resolveReady(null)
      active.session = null
      active.terminalReached = true
      resultText = subagentResult(outcome, resultText, errorMessage)
      const manifest = await this.finishActivation(
        initialManifest.parentSessionId,
        initialManifest.id,
        active.activationId,
        outcome,
        resultText,
        session?.permissionSnapshot,
      ).catch((error) => {
        this.report(error)
        return null
      })
      const terminalActivation = manifest?.activations.find(
        (item) => item.id === active.activationId,
      )
      if (terminalActivation) {
        this.emitChildEvent(active, {
          type: 'work-finished',
          durationMs: completedSubagentActivationDurationMs(terminalActivation),
          outcome: outcome === 'error' ? 'error' : outcome === 'completed' ? 'completed' : 'stopped',
          ...(outcome === 'error' && errorMessage ? { error: errorMessage } : {}),
          forkTurnId: null,
        }, terminalActivation.endedAt)
      }
      await active.timeline.flush().catch((error) => this.report(error))
      await session?.dispose().catch((error) => this.report(error))
      this.release(active.parentSessionId)
      active.parentRuntime.endExternalWork()
      try {
        this.options.onParentIdle(active.parentRuntime)
      } catch (error) {
        this.report(error)
      }
      await this.publishState(active.parentSessionId)
      if (manifest && terminalActivation && this.canDeliver(active)) {
        try {
          this.options.onSettlement(subagentSettlement(manifest, terminalActivation))
        } catch (error) {
          this.report(error)
        }
      }
      this.active.delete(active.subagentId)
    }
  }

  private async finishActivation(
    parentSessionId: string,
    subagentId: string,
    activationId: string,
    outcome: SubagentOutcome,
    resultText: string,
    permission: AgentSession['permissionSnapshot'] | undefined,
  ): Promise<SubagentManifest> {
    const manifest = await this.storage.readManifest(parentSessionId, subagentId)
    const terminal = completeSubagentManifest(manifest, activationId, outcome, resultText)
    const next = permission ? { ...terminal, permission } : terminal
    await this.storage.writeManifest(next)
    return next
  }

  private emitChildEvent(
    active: ActiveActivation,
    event: CoreEvent,
    occurredAt = new Date().toISOString(),
  ): void {
    active.timeline.capture(active.journal, event, occurredAt)
    this.options.onEvent({
      parentSessionId: active.parentSessionId,
      subagentId: active.subagentId,
      sequence: ++this.eventSequence,
      occurredAt,
      event,
    })
  }

  private broadcastChildEvent(active: ActiveActivation, event: CoreEvent): void {
    this.options.onEvent({
      parentSessionId: active.parentSessionId,
      subagentId: active.subagentId,
      sequence: ++this.eventSequence,
      occurredAt: new Date().toISOString(),
      event,
    })
  }

  private async publishState(parentSessionId: string): Promise<void> {
    try {
      this.options.onState(await this.state(parentSessionId))
    } catch (error) {
      this.report(error)
    }
  }

  private ownedActivation(
    parentSessionId: string,
    subagentId: string,
  ): ActiveActivation | null {
    const active = this.active.get(subagentId)
    return active?.parentSessionId === parentSessionId ? active : null
  }

  private assertAvailable(
    runtime: DesktopSessionRuntime,
    journal: SessionJournal,
  ): void {
    if (this.closing) throw new Error('WhyCode 正在退出，不能启动子代理')
    if (runtime.isDisposed || runtime.journal !== journal || !runtime.session) {
      throw new Error('父会话运行时已变化，不能启动子代理')
    }
  }

  private assertPreparation(
    preparation: ActivationPreparation,
    runtime: DesktopSessionRuntime,
    journal: SessionJournal,
  ): void {
    if (preparation.cancelled) throw new Error('子代理启动已取消')
    this.assertAvailable(runtime, journal)
  }

  private beginPreparation(
    parentSessionId: string,
    ref?: string,
  ): ActivationPreparation {
    let finish!: () => void
    const done = new Promise<void>((resolve) => { finish = resolve })
    const preparation: ActivationPreparation = {
      parentSessionId,
      ...(ref ? { ref } : {}),
      cancelled: false,
      done,
      finish,
    }
    this.preparations.add(preparation)
    return preparation
  }

  private finishPreparation(preparation: ActivationPreparation): void {
    if (!this.preparations.delete(preparation)) return
    preparation.finish()
  }

  private activeByRef(parentSessionId: string, ref: string) {
    for (const active of this.active.values()) {
      if (active.parentSessionId === parentSessionId && active.ref === ref) return active
    }
  }

  private preparationByRef(parentSessionId: string, ref: string) {
    return [...this.preparations].find(item => item.parentSessionId === parentSessionId && item.ref === ref)
  }

  private reserve(parentSessionId: string): boolean {
    if (this.closing) return false
    const count = this.activeCounts.get(parentSessionId) ?? 0
    if (count >= MAX_CONCURRENT_SUBAGENTS_PER_PARENT) return false
    this.activeCounts.set(parentSessionId, count + 1)
    return true
  }

  private release(parentSessionId: string): void {
    const count = this.activeCounts.get(parentSessionId) ?? 0
    if (count <= 1) this.activeCounts.delete(parentSessionId)
    else this.activeCounts.set(parentSessionId, count - 1)
  }

  private report(error: unknown): void {
    try {
      this.options.onError?.(error)
    } catch {}
  }
}
