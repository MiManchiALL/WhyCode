import type { AgentSession, ApprovalHandler } from '../agent/session.ts'
import { createUserInput, queuedUserMessage, type QueuedMessage } from '../agent/user-input.ts'
import { withUserTurn } from '../context/user-turn.ts'
import { serverReferenceText } from '../workspace/ssh.ts'
import type { CoreEvent, CoreEventSink, StopReason } from '../events.ts'
import type { ImageAttachment, ImageDeliveryMode } from '../attachments/types.ts'
import type { FileAttachment } from '../attachments/files.ts'
import type { PdfAttachment } from '../pdf/types.ts'
import type { ModelEntry, ProviderConfig } from '../providers/registry.ts'
import {
  createTurnAbortedMessage,
  type TurnAbortReason,
  type TurnInterruptionContext,
} from '../session/interruption.ts'
import type { ActivatedSkill } from '../skills/types.ts'
import { PeerAgent } from './peer-agent.ts'
import { runProtocolRound } from './run-round.ts'
import { runFullConsensus } from './full-consensus.ts'
import type { QuestionSubmission } from '../user-questions.ts'
import { extractMemorySummary, formatMemories } from './memory.ts'
import {
  buildConversationDigest,
  buildM1Prompt,
  buildMainOnlyExecutionPrompt,
  buildQuickReviewPrompt,
} from './prompts.ts'
import { createConsensusTaskScratch } from './scratch.ts'
import {
  consensusPersistedStateSchema,
  keepsConsensusProgress,
  type AgentMemorySummary,
  type CandidateContent,
  type ConsensusAgentId,
  type ConsensusPersistedState,
  type ConsensusTaskOutcome,
  type ProtocolOutput,
} from './types.ts'

export interface ConsensusAgentSetup {
  model: ModelEntry
  providerConfig: ProviderConfig
}

/** 用户显式要求多 Agent 协商的表述（协议 §1.1 的升级触发词；控制面确定性规则，不依赖模型自觉） */
const EXPLICIT_CONSENSUS_RE =
  /充分讨论|多视角|多角度|互相评价|互相讨论|达成共识|完整共识|共识决策|你们.{0,4}讨论|大家.{0,6}讨论|一起讨论|(?:三|3)\s*(?:个\s*)?(?:agent|模型)|三方(?:协商|讨论|评审)|多个\s*agent|full[_\s-]?consensus/i

/** 硬性风险触发词（协议 §1.1：高风险任务必须 full_consensus；保守收窄，避免误伤日常任务） */
const HARD_RISK_RE = /(数据库|数据)\s*迁移|删库|生产环境|支付|payment/i

/** 用户明确指定多方协商或任务命中硬风险时，由控制面锁定 full_consensus。 */
export function requiresFullConsensus(userText: string): boolean {
  return EXPLICIT_CONSENSUS_RE.test(userText) || HARD_RISK_RE.test(userText)
}

export interface ConsensusCoordinatorOptions {
  /** Main = 用户对话的既有会话（最终执行者，保留完整上下文） */
  mainSession: AgentSession
  projectDir: string
  /** 当前会话的 scratch 根；协商任务只在其 consensus 子树中创建目录。 */
  sessionScratchDir: string
  agents: { B: ConsensusAgentSetup; C: ConsensusAgentSetup }
  osPlatform: NodeJS.Platform
  homeDir?: string
  emit: CoreEventSink
  requestApproval: ApprovalHandler
  /** M4：只恢复上一任务已提交的稳定状态，不恢复 Peer 会话或半截协议。 */
  initialState?: ConsensusPersistedState | null
  onTaskStart?: (
    taskId: string,
    state: ConsensusPersistedState,
    userText: string,
    deliveredInputIds?: readonly string[],
    skills?: readonly ActivatedSkill[],
  ) => Promise<void>
  onTaskEnd?: (
    taskId: string,
    outcome: ConsensusTaskOutcome,
    state: ConsensusPersistedState,
    interruptionReason: TurnAbortReason | null,
  ) => Promise<void>
  /** 用户取回单条输入编辑时，先提交持久状态再发布事件。 */
  onInputsRestored?: (inputIds: readonly string[], replacesRestoredInputIds?: readonly string[]) => Promise<void>
  /** 用户显式丢弃 Coordinator 自持队列时同步更新会话事实源。 */
  onInputsDiscarded?: (inputIds: readonly string[]) => Promise<void>
  /** Main 忙碌期间暂存的正常消息真正开始新任务时，宿主重建独立工作计时。 */
  onQueuedTurnStart?: () => void
}

/**
 * 协商协调器（M3-b/c：三种协议模式）。Orchestrator 是控制面代码非 LLM（协议 §4.3）：
 * 只管流程/模式锁定/输入包组装/计分/事件广播，不判断方案质量。
 * Main 讨论档输出 M1（锁定 protocol_mode）→ main_only 直接放行 / quick_review 一轮快评 /
 * full_consensus 三轮完整协商（full-consensus.ts）→ 执行包注入 Main → Main 执行。
 */
export class ConsensusCoordinator {
  private options: ConsensusCoordinatorOptions
  private taskCounter = 0
  private peers: PeerAgent[] = []
  private running = false
  /** B/C 评审期间，显式立即补充的文字只交给 Main 执行。 */
  private pendingTexts: QueuedMessage[] = []
  /** 普通输入逐条等待完整的协商或附件任务结束。 */
  private deferredTaskMessages: QueuedMessage[] = []
  private peerPhase = false
  /** 区分 Main 的 M1 讨论与最终执行，保证 Skill 只进入普通执行工具面。 */
  private executionPhase = false
  private abortReason: TurnAbortReason | null = null
  /** 立即发送可中止当前协商并启动选中输入；用户 Stop 会撤销这次接续。 */
  private continueAfterInterrupt = false
  /** 对话级累计分数（协议 §5.3：跨任务保留，新对话随协调器重建而重置） */
  private sessionScore: Record<ConsensusAgentId, number> = { Main: 0, B: 0, C: 0 }
  /** B/C 跨任务记忆（协议 §10：任务结束只留结构化摘要，下任务注入） */
  private memories: Record<'B' | 'C', AgentMemorySummary[]> = { B: [], C: [] }
  /** 对话内任务脉络（含 main_only；B/C 首轮注入摘要，补齐"刚才那个"类指代） */
  private taskLog: { taskId: string; userText: string; m1Summary: string }[] = []

  constructor(options: ConsensusCoordinatorOptions) {
    this.options = options
    if (options.initialState) this.restoreState(options.initialState)
  }

  get busy(): boolean {
    return this.running
  }

  /** 最新根消息换根后，让同一个空闲协调器回到该消息之前的累计协商状态。 */
  resetPersistedState(state: ConsensusPersistedState | null): void {
    if (this.running || this.options.mainSession.isBusy) {
      throw new Error('协商仍在运行，不能恢复历史状态')
    }
    this.taskCounter = 0
    this.sessionScore = { Main: 0, B: 0, C: 0 }
    this.memories = { B: [], C: [] }
    this.taskLog = []
    this.pendingTexts = []
    this.deferredTaskMessages = []
    this.peers = []
    this.peerPhase = false
    this.executionPhase = false
    this.abortReason = null
    if (state) this.restoreState(state)
  }

  handleUserMessage(
    text: string,
    urgent = false,
    attachments: readonly ImageAttachment[] = [],
    persistedInputId?: string,
    pdfAttachments: readonly PdfAttachment[] = [],
    skills: readonly ActivatedSkill[] = [],
    imageDelivery?: ImageDeliveryMode,
    questionReply?: QuestionSubmission,
    fileAttachments: readonly FileAttachment[] = [],
  ): Promise<StopReason | void> | void {
    const message = createUserInput(
      text, attachments, persistedInputId, pdfAttachments, skills, imageDelivery, fileAttachments,
    )
    const main = this.options.mainSession
    if (questionReply) {
      message.questionReply = questionReply
      if (this.canSteerMain(message)) return main.receiveUserInput(message, {})
    }
    if (!this.running && !main.isBusy) return this.runTasks(message)
    if (urgent && this.canSteerMain(message)) return main.receiveUserInput(message, { urgent: true })
    if (urgent && this.peerPhase && !attachments.length && !pdfAttachments.length && !fileAttachments.length && !skills.length) {
      this.pendingTexts.push(message)
    } else if (urgent) {
      message.urgent = true
      this.deferredTaskMessages.push(message)
      this.interruptForDeferredInput()
    } else {
      this.deferredTaskMessages.push(message)
    }
    this.options.emit({ type: 'message-queued', ...queuedUserMessage(message) })
    if (!this.running) return this.runTasks()
  }

  private canSteerMain(message: QueuedMessage): boolean {
    return this.options.mainSession.isRunning && !this.peerPhase && (
      this.executionPhase || !this.running
      || (!message.skills.length && !message.attachments.length && !message.pdfAttachments.length && !message.fileAttachments.length)
    )
  }

  async restoreQueuedMessage(id: string, replacesRestoredInputIds?: readonly string[]): Promise<boolean> {
    const queued = this.takeQueuedMessage(id)
    if (!queued) return this.options.mainSession.restoreQueuedMessage(id, replacesRestoredInputIds)
    try {
      if (queued.message.persisted) {
        await this.options.onInputsRestored?.([id], replacesRestoredInputIds)
      }
    } catch (error) {
      this.putQueuedMessageBack(queued)
      throw error
    }
    this.options.emit({ type: 'queued-message-edit-ready', item: queuedUserMessage(queued.message) })
    return true
  }

  async discardQueuedMessage(id: string): Promise<boolean> {
    const queued = this.takeQueuedMessage(id)
    if (!queued) return this.options.mainSession.discardQueuedMessage(id)
    try {
      if (queued.message.persisted) {
        await this.options.onInputsDiscarded?.([id])
      }
    } catch (error) {
      this.putQueuedMessageBack(queued)
      throw error
    }
    this.options.emit({ type: 'message-dequeued', id: queued.message.id })
    return true
  }

  sendQueuedMessageNow(id: string): boolean | Promise<StopReason> {
    if (!this.running && !this.options.mainSession.isBusy) {
      if (!this.options.mainSession.isQueuedUserInput(id)) return false
      return this.runTasks(undefined, id)
    }
    const queued = this.takeQueuedMessage(id)
    if (!queued) return this.options.mainSession.sendQueuedMessageNow(id)
    const message = queued.message
    if (this.canSteerMain(message)) {
      try {
        this.options.mainSession.receiveUserInput(message, { urgent: true, alreadyQueued: true })
      } catch (error) {
        this.putQueuedMessageBack(queued)
        throw error
      }
      return true
    }
    message.urgent = true
    this.deferredTaskMessages.push(message)
    this.interruptForDeferredInput()
    return true
  }

  private async runTasks(first?: QueuedMessage, selectedId?: string): Promise<StopReason> {
    const { mainSession, emit } = this.options
    this.running = true
    this.abortReason = null
    let result: StopReason = 'completed'
    try {
      if (!first && mainSession.isBusy) await mainSession.waitUntilIdle()
      this.deferredTaskMessages.unshift(...mainSession.takePendingUserInputs())
      mainSession.setTerminalStatusManaged(true)
      if (this.abortReason && !this.continueAfterInterrupt) return 'aborted'
      const selectedIndex = selectedId ? this.deferredTaskMessages.findIndex(input => input.id === selectedId) : 0
      let next = first ?? this.deferredTaskMessages.splice(selectedIndex, 1)[0]
      while (next) {
        this.abortReason = null
        this.continueAfterInterrupt = false
        const queued = next !== first || (next.persisted && mainSession.isQueuedUserInput(next.id))
        if (queued) this.options.onQueuedTurnStart?.()
        if (next.questionReply || next.attachments.length || next.pdfAttachments.length || next.fileAttachments.length) {
          this.executionPhase = true
          if (!next.questionReply) emit({ type: 'consensus-skipped', reason: next.fileAttachments.length ? 'file-input' : next.pdfAttachments.length ? 'pdf-input' : 'image-input' })
          result = await mainSession.receiveUserInput(next, { alreadyQueued: queued }) ?? 'error'
          this.executionPhase = false
        } else {
          result = await this.runTask(next, queued)
        }
        if (this.abortReason && !this.continueAfterInterrupt) break
        if (result !== 'completed' && !this.continueAfterInterrupt) break
        this.deferredTaskMessages.push(...mainSession.takePendingUserInputs())
        const urgentIndex = this.deferredTaskMessages.findIndex(input => input.urgent)
        next = this.deferredTaskMessages.splice(Math.max(0, urgentIndex), 1)[0]
      }
      return result
    } catch (error) {
      result = 'error'
      throw error
    } finally {
      mainSession.retainPendingUserInputs([...this.pendingTexts, ...this.deferredTaskMessages])
      this.pendingTexts = []
      this.deferredTaskMessages = []
      mainSession.setTerminalStatusManaged(false)
      this.executionPhase = false
      this.running = false
      emit({ type: 'agent-status', status: result === 'error' ? 'error' : 'idle' })
    }
  }

  /** 取消整个协商（含 B/C）；未送达输入在任务退出后归还 Main 保留。 */
  abort(reason: TurnAbortReason = 'user-cancel', context?: TurnInterruptionContext): void {
    this.continueAfterInterrupt = false
    this.abortReason ??= reason
    for (const peer of this.peers) peer.abort(this.abortReason)
    this.options.mainSession.abort(this.abortReason, context)
  }

  private async runTask(input: QueuedMessage, queued: boolean): Promise<ConsensusTaskOutcome> {
    const { skills } = input
    const userText = serverReferenceText(input.text)
    const { mainSession, emit } = this.options
    emit({ type: 'agent-status', status: 'working' })
    mainSession.setUserQuestionsEnabled(false)
    const taskId = `task-${++this.taskCounter}`
    const userMessage = withUserTurn({ role: 'user', content: userText }, taskId, true)
    const startState = this.snapshotState()
    const startMessages = mainSession.captureMessageSnapshot()
    const interruptedBaseMessages = [
      ...startMessages,
      userMessage,
    ]
    const startTaskState = mainSession.captureTaskStateSnapshot()
    let outcome: ConsensusTaskOutcome = 'error'
    let taskBoundaryStarted = false
    let taskPlanRolledBack = false
    try {
      taskBoundaryStarted = await this.persistTaskStart(
        taskId,
        startState,
        userText,
        queued && input.persisted ? [input.id] : [],
        skills,
      )
      if (!taskBoundaryStarted) {
        if (queued) this.deferredTaskMessages.unshift(input)
        return outcome
      }
      if (queued) emit({ type: 'message-injected', ...queuedUserMessage(input), startsTurn: true })
      if (this.abortReason) {
        outcome = 'aborted'
        return outcome
      }
      const scratch = await createConsensusTaskScratch(
        this.options.sessionScratchDir,
        taskId,
      )
      if (this.abortReason) {
        outcome = 'aborted'
        return outcome
      }

      // 第一步：Main 讨论档输出 M1 + protocol_mode（协议 §1.1：模式只出现在首个 M1）
      const forceFullConsensus = requiresFullConsensus(userText)
      mainSession.setDiscussion({ agentId: 'Main', scratchDir: scratch.agentDirs.Main })
      const m1Result = await runProtocolRound(
        mainSession,
        buildM1Prompt(userText, forceFullConsensus),
        {
          agentId: 'Main',
          round: 1,
          kind: 'full',
          mustVote: [],
          existingCandidateIds: [],
          requireProtocolMode: true,
          forcedProtocolMode: forceFullConsensus ? 'full_consensus' : undefined,
        },
        userMessage,
      )
      if (this.abortReason) {
        outcome = 'aborted'
        return outcome
      }
      if (!m1Result.ok) {
        emit({ type: 'error', message: `协商失败（Main 未产出 M1）：${m1Result.error}`, recoverable: true })
        return outcome
      }
      const m1 = m1Result.output
      // 协议 §1.1：用户显式要求多视角/共识、或命中硬性风险词时，Orchestrator 强制升级 full_consensus（只升不降）
      const mode = forceFullConsensus ? 'full_consensus' : (m1.protocolMode ?? 'main_only')
      emit({
        type: 'candidate-submitted',
        agentId: 'Main',
        candidateId: 'M1',
        summary: m1.candidate?.summary ?? '',
        // main_only 随后会交付完整答案；仅在真正进入 B/C 评审时展开 M1，避免重复展示。
        details: mode !== 'main_only' && m1.candidate
          ? {
              finalAnswerOrPlan: m1.candidate.finalAnswerOrPlan,
              evidenceRefs: m1.candidate.evidenceRefs,
              knownRisks: m1.candidate.knownRisks,
            }
          : undefined,
      })
      // 任务脉络：摘要给本任务的 B/C（不含本任务），随后登记本任务（main_only 也登记）
      const digest = buildConversationDigest(this.taskLog)
      this.taskLog.push({ taskId, userText, m1Summary: m1.candidate?.summary ?? '' })

      // main_only：无需评审，恢复执行档直接放行（协议 §6.1，行为与单 Agent 一致）
      if (mode === 'main_only') {
        this.restoreExecution()
        emit({ type: 'execution-started', taskId })
        this.executionPhase = true
        const stopReason = await mainSession.handleExecutionMessage(
          buildMainOnlyExecutionPrompt(userText, m1.candidate), this.pendingTexts.splice(0), skills,
        )
        outcome = this.executionOutcome(stopReason)
        return outcome
      }

      // 需评审的模式：B/C 开始工作，全局状态由协调器接管
      emit({ type: 'negotiation-started', taskId, mode })
      emit({ type: 'agent-status', status: 'working' })
      this.peerPhase = true

      let packageText: string | null
      if (mode === 'full_consensus') {
        const result = await runFullConsensus({
          emit,
          mainSession,
          makePeer: (agentId) => this.makePeer(agentId, scratch.agentDirs[agentId]),
          taskId,
          userText,
          m1,
          memoryOf: (agentId) => digest + formatMemories(this.memories[agentId]),
          sessionScore: this.sessionScore,
          isAborted: () => this.abortReason !== null,
        })
        packageText = result?.packageText ?? null
        if (result) this.saveMemories(taskId, [...result.outputs.values()])
      } else {
        packageText = await this.runQuickReview(userText, m1.candidate, taskId, scratch.agentDirs, digest)
      }
      this.peerPhase = false
      if (this.abortReason || packageText === null) {
        outcome = this.abortReason ? 'aborted' : 'error'
        return outcome
      }

      // 执行阶段：被选中候选与支持票一次性注入 Main（协议 §15.2），恢复执行档
      this.restoreExecution()
      emit({ type: 'execution-started', taskId })
      this.executionPhase = true
      const stopReason = await mainSession.handleExecutionMessage(
        packageText, this.pendingTexts.splice(0), skills,
      )
      outcome = this.executionOutcome(stopReason)
    } catch (error) {
      emit({
        type: 'error',
        message: `协商流程异常：${error instanceof Error ? error.message : String(error)}`,
        recoverable: true,
      })
    } finally {
      const interruptionReason = outcome === 'aborted' ? this.abortReason ?? 'process-interruption' : null
      if (!keepsConsensusProgress(outcome)) {
        this.restoreState(startState)
        const rollbackMessages = [
          ...interruptedBaseMessages,
          createTurnAbortedMessage(
            interruptionReason ?? 'consensus-failure',
          ),
        ]
        mainSession.restoreMessageSnapshot(rollbackMessages)
        if (startTaskState) mainSession.restoreTaskStateSnapshot(startTaskState)
        taskPlanRolledBack = true
      }
      if (taskPlanRolledBack) {
        emit({ type: 'task-plan-restored', plan: startTaskState?.activePlan ?? null })
      }
      this.restoreExecution()
      mainSession.setUserQuestionsEnabled(true)
      this.peers = []
      this.peerPhase = false
      this.executionPhase = false
      if (taskBoundaryStarted) {
        await this.persistTaskEnd(taskId, outcome, this.snapshotState(), interruptionReason)
      }
    }
    return outcome
  }

  /** quick_review：B、C 并行快评 → 执行包（协议 §1.2；不更新 session_score） */
  private async runQuickReview(
    userText: string,
    m1: CandidateContent | null,
    taskId: string,
    agentDirs: Record<ConsensusAgentId, string>,
    digest: string,
  ): Promise<string | null> {
    const { emit } = this.options
    const spec = {
      round: 1 as const,
      kind: 'quick' as const,
      mustVote: ['M1'],
      existingCandidateIds: ['M1'],
      requireProtocolMode: false,
    }
    const run = async (agentId: 'B' | 'C') => {
      const peer = this.makePeer(agentId, agentDirs[agentId])
      const result = await peer.runRound(
        buildQuickReviewPrompt(agentId, userText, m1, digest + formatMemories(this.memories[agentId])),
        { ...spec, agentId },
      )
      return { agentId, result }
    }
    const reviews = await Promise.all([run('B'), run('C')])
    if (this.abortReason) return null
    this.saveMemories(
      taskId,
      reviews.filter((r) => r.result.ok).map((r) => (r.result as { ok: true; output: ProtocolOutput }).output),
    )

    for (const r of reviews) {
      if (r.result.ok) {
        const vote = r.result.output.votes[0]!
        emit({
          type: 'vote-cast',
          from: r.agentId,
          target: vote.target,
          vote: vote.vote,
          reason: vote.reason,
          suggestedChange: vote.suggestedChange,
        })
      }
    }

    // accept 与 accept_with_minor_edits 都算接受；invalid 视为未接受（Main 终判兜底）
    const bothAccept = reviews.every(
      (r) => r.result.ok && r.result.output.votes[0]!.vote !== 'reject',
    )
    emit({
      type: 'negotiation-decided',
      taskId,
      selectedCandidateIds: ['M1'],
      reason: bothAccept ? 'B/C 均接受 M1，Main 评估意见后执行' : '评审存在异议，由 Main 终判后执行',
    })

    const lines = [
      bothAccept ? '[协商结果 · execution_allowed]' : '[协商结果 · 需要你终判]',
      bothAccept
        ? 'B/C 均接受你的 M1。请客观评估以下评审意见（minor 修改建议可采纳、部分采纳或拒绝），然后执行最终方案。'
        : 'B/C 快评未全部接受 M1。请自行判断是否采纳以下意见（可采纳、部分采纳或不采纳），形成最终方案并执行。',
      '',
    ]
    for (const r of reviews) {
      if (!r.result.ok) {
        lines.push(`- Agent ${r.agentId}：未能给出有效评审（${r.result.error}）`)
        continue
      }
      const v = r.result.output.votes[0]!
      lines.push(`- Agent ${r.agentId}：${v.vote} —— ${v.reason}`)
      if (v.suggestedChange) lines.push(`  建议修改：${v.suggestedChange}`)
    }
    lines.push('', '你已恢复正常执行权限，现在开始执行。')
    return lines.join('\n')
  }

  /** 任务结束：从 B/C 本任务的协议输出提取记忆（协议 §10：随后 Peer 会话即被丢弃） */
  private saveMemories(taskId: string, outputs: ProtocolOutput[]): void {
    for (const agentId of ['B', 'C'] as const) {
      const own = outputs.filter((o) => o.agentId === agentId)
      if (own.length > 0) {
        this.memories[agentId].push(extractMemorySummary(agentId, taskId, own))
      }
    }
  }

  /** 创建受限讨论 Agent：过程流包进 peer-event，审批请求带身份前缀防 requestId 撞车 */
  private makePeer(agentId: 'B' | 'C', scratchDir: string): PeerAgent {
    const { emit, requestApproval } = this.options
    const peer = new PeerAgent({
      agentId,
      ...this.options.agents[agentId],
      projectDir: this.options.projectDir,
      scratchDir,
      osPlatform: this.options.osPlatform,
      homeDir: this.options.homeDir,
      emit: (event: CoreEvent) => emit({ type: 'peer-event', agentId, event }),
      requestApproval: (req, signal) =>
        requestApproval({
          ...req,
          requestId: `${agentId}-${req.requestId}`,
          reason: `[Agent ${agentId}] ${req.reason}`,
        }, signal),
    })
    this.peers.push(peer)
    return peer
  }

  private takeQueuedMessage(id: string): {
    message: QueuedMessage
    queue: 'pending' | 'deferred'
    index: number
  } | null {
    const queues = [
      ['pending', this.pendingTexts],
      ['deferred', this.deferredTaskMessages],
    ] as const
    for (const [queue, messages] of queues) {
      const index = messages.findIndex((message) => message.id === id)
      if (index < 0) continue
      const [message] = messages.splice(index, 1)
      return message ? { message, queue, index } : null
    }
    return null
  }

  private putQueuedMessageBack(queued: {
    message: QueuedMessage
    queue: 'pending' | 'deferred'
    index: number
  }): void {
    const messages = queued.queue === 'pending' ? this.pendingTexts : this.deferredTaskMessages
    messages.splice(Math.min(queued.index, messages.length), 0, queued.message)
  }

  private interruptForDeferredInput(): void {
    this.continueAfterInterrupt = true
    this.abortReason ??= 'user-cancel'
    for (const peer of this.peers) peer.abort(this.abortReason)
    this.options.mainSession.abort(this.abortReason)
  }

  private restoreExecution(): void {
    this.options.mainSession.setDiscussion(null)
    this.options.mainSession.setExtraTools([])
  }

  private executionOutcome(stopReason: StopReason | void): ConsensusTaskOutcome {
    if (this.abortReason || stopReason === 'aborted') return 'aborted'
    if (stopReason === 'max-turns') return 'max-turns'
    if (stopReason === 'paused') return 'paused'
    return stopReason === 'completed' ? 'completed' : 'error'
  }

  private snapshotState(): ConsensusPersistedState {
    return consensusPersistedStateSchema.parse({
      taskCounter: this.taskCounter,
      sessionScore: this.sessionScore,
      memories: this.memories,
      taskLog: this.taskLog,
    })
  }

  private restoreState(state: ConsensusPersistedState): void {
    const parsed = consensusPersistedStateSchema.parse(state)
    this.taskCounter = parsed.taskCounter
    this.sessionScore = parsed.sessionScore
    this.memories = parsed.memories
    this.taskLog = parsed.taskLog
  }

  private async persistTaskStart(
    taskId: string,
    state: ConsensusPersistedState,
    userText: string,
    deliveredInputIds: readonly string[],
    skills: readonly ActivatedSkill[],
  ): Promise<boolean> {
    try {
      await this.options.onTaskStart?.(taskId, state, userText, deliveredInputIds, skills)
      return true
    } catch (error) {
      this.reportPersistenceError('起点', error)
      return false
    }
  }

  private async persistTaskEnd(
    taskId: string,
    outcome: ConsensusTaskOutcome,
    state: ConsensusPersistedState,
    interruptionReason: TurnAbortReason | null,
  ): Promise<void> {
    try {
      await this.options.onTaskEnd?.(taskId, outcome, state, interruptionReason)
    } catch (error) {
      this.reportPersistenceError('终点', error)
      throw error
    }
  }

  private reportPersistenceError(boundary: string, error: unknown): void {
    this.options.emit({
      type: 'error',
      message: `共识任务${boundary}未能写入会话记录：${error instanceof Error ? error.message : String(error)}`,
      recoverable: true,
    })
  }
}
