import { listServersTool } from '../tools/list-servers/index.ts'
import { SshStep, serverInputSchema, type SshAgentWorkspace } from './ssh.ts'
import { loadSshProjectInstructions, projectSshInstructions } from '../instructions/ssh.ts'
import { isServerUpdate } from '../context/ssh-servers.ts'
import { serverViewKey, sshServerView, type SshServer } from '../workspace/ssh.ts'
import { localWorkspaceIO, type WorkspaceIO } from '../workspace/io.ts'
import { compactToolInputErrors, formatToolInputError } from './tool-input-errors.ts'
import { stepCountIs, streamText, tool as aiTool, type LanguageModelUsage, type ModelMessage, type ToolSet } from 'ai'
import { randomUUID } from 'node:crypto'
import { modelMessageText } from '../text.ts'
import type {
  CoreEvent,
  QueuedUserMessage,
  StopReason,
  UsageInfo,
  UserQuestionItem,
} from '../events.ts'
import type { ModelEntry, ProviderConfig } from '../providers/registry.ts'
import type { ModelRequestSettings } from '../providers/catalog.ts'
import { providerOptionsForSelection } from '../providers/model-selection.ts'
import {
  validateToolInput,
  toolBehavior,
  ToolResultError,
  ToolSteering,
  type ToolContext,
  type ToolDefinition,
} from '../tools/tool.ts'
import { BUILTIN_TOOLS } from '../tools/registry.ts'
import { MANAGE_COMMAND_TOOL_NAME, type CommandTools } from '../tools/background-command/index.ts'
import { createRunCommandTool, resolveSshCommand, runCommandTool, RUN_COMMAND_TOOL_NAME } from '../tools/run-command/index.ts'
import type { ToolFileChange } from '../tools/file-changes.ts'
import { buildSystemPrompt, type PromptContext } from '../prompts/system.ts'
import { btwToolNames, createBtwUserMessages } from '../prompts/btw.ts'
import type { CustomSystemPromptSnapshot } from '../prompts/custom-system.ts'
import { currentDateReminder } from '../prompts/current-date.ts'
import { checkToolPermission } from '../permissions/engine.ts'
import {
  CheckpointManager,
  type TurnEditEffects,
  type RestoreCheckpointResult,
} from '../checkpoints/manager.ts'
import type { PreparedCheckpoint } from '../checkpoints/types.ts'
import {
  autoCompactThreshold,
  compactTailBudget,
  estimateContextTokens,
  estimateMessageTokenDelta,
  estimateMessageTokens,
  estimateMessagesTokens,
} from '../context/tokens.ts'
import { attachProviderUsage, reportedOutputTokens, retainedTokenBaseline, usageInstructionsVersion } from '../context/provider-usage.ts'
import {
  contextUsageBreakdown,
  estimateRequestContextOverhead,
  type RequestContextOverhead,
} from '../context/usage.ts'
import { MIN_MICROCOMPACT_SAVINGS, proposeMicrocompaction } from '../context/microcompact.ts'
import { compactMessages, SummaryError, SummaryOutputLimitError, summaryFailureReason, type SummaryDiagnostic } from '../context/compact.ts'
import { findTrailingTurnInputBatchStart } from '../context/compact-boundary.ts'
import {
  latestUserTurnIndex, recentUserPdfIds, userTurn, withUserTurn, projectTurnInterruptions, stripConversationMetadata,
  type ConversationMessage, type ConversationPurpose,
} from '../context/user-turn.ts'
import { RestoredDraftConflictError, type SessionRecorder } from '../session/types.ts'
import {
  applyProjectInstructions,
  findProjectInstructionsMessage,
  loadProjectInstructions,
  projectInstructionsUpdate,
  type ProjectInstructionsSnapshot,
} from '../instructions/project.ts'
import {
  createTurnAbortedMessage,
  turnAbortReason,
  type TurnAbortReason,
  type TurnInterruptionContext,
} from '../session/interruption.ts'
import {
  createUserInputMessage,
  dehydrateImageMessages,
  messagesForModel,
  referencedImageAttachmentIds,
} from '../attachments/messages.ts'
import {
  imageAttachmentSchema,
  type ImageAttachment,
  type ImageDeliveryMode,
} from '../attachments/types.ts'
import { createReadFileTool, readFileTool, READ_FILE_TOOL_NAME } from '../tools/read-file/index.ts'
import { fileReadKind } from '../file-read.ts'
import { ANALYZE_IMAGE_TOOL_NAME, createAnalyzeImageTool } from '../tools/analyze-image/index.ts'
import type { AuxiliaryImageAnalyzer } from '../auxiliary/image-analysis.ts'
import {
  createCaptureScreenshotTool,
  type ScreenshotCaptureHandler,
} from '../tools/capture-screenshot/index.ts'
import { editedQuestionSubmission, type QuestionSubmission } from '../user-questions.ts'
import { createAskUserQuestionTool } from '../tools/ask-user-question/index.ts'
import {
  projectCompactPdfReferences,
  referencedPdfAttachmentIds,
  withPdfAttachmentReferences,
} from '../pdf/messages.ts'
import { pdfAttachmentPath } from '../pdf/storage.ts'
import { pdfAttachmentSchema, type PdfAttachment } from '../pdf/types.ts'
import type { PdfProcessor } from '../pdf/processor.ts'
import { inlineSmallPdfMessages } from '../pdf/inline-messages.ts'
import {
  adaptMessagesForProvider,
  normalizeResponseMessagesForProvider,
} from '../providers/message-adapter.ts'
import { TaskPlanController } from '../tasks/controller.ts'
import {
  emptyModelResponse,
  ModelContextOverflowError,
  ModelRequestError,
  readModelStream,
  withModelRequestRetry,
} from '../providers/model-request.ts'
import { createTaskPlanTool, taskPlanCallTargets } from '../tasks/tools.ts'
import type { TaskPlanState } from '../tasks/types.ts'
import { taskPlanViewBeforeTurn } from '../session/task-plan-view.ts'
import {
  hasPendingUserQuestion, pendingUserQuestions, availableQuestions, withQuestionBatch, applyQuestionSkips, carryPendingQuestions,
} from '../context/question-state.ts'
import {
  createPermissionContext,
  type ApprovalSuggestion,
  type PermissionContext,
  type PermissionMode,
} from '../permissions/types.ts'
import type { McpSessionRuntime, McpStepBinding } from '../mcp/runtime.ts'
import type { McpManagerSnapshot } from '../mcp/manager.ts'
import { carryMcpToolState, withoutMcpToolState } from '../mcp/state.ts'
import { inspectLatestTurnEdit, latestTurnEditContext } from './turn-edit.ts'
import {
  type ActivatedSkill,
  type SkillSummary,
  type PrepareSkillRuntime,
  type SkillRuntimeContext,
} from '../skills/types.ts'
import type { SkillCatalogService } from '../skills/catalog.ts'
import { SkillTurnContext } from '../skills/turn.ts'
import { BrowserTurnContext, type BrowserDriver } from '../tools/browser/index.ts'
import { createSkillTool, SKILL_TOOL_NAME } from '../tools/skill/index.ts'
import { createCommandTaskNotificationMessage } from '../tools/background-command/notification.ts'
import type { CommandTaskTerminalNotification } from '../tools/background-command/types.ts'
import {
  projectSubagentCatalog,
  rebuildSubagentCatalog,
  subagentCatalogUpdate,
  subagentToolNames,
} from '../subagents/context.ts'
import { createSubagentSettlementMessage, isSubagentSettlementText } from '../subagents/notification.ts'
import {
  createSubagentTurnStateMessage,
  hasOutstandingSubagentActivations,
} from '../subagents/turn-context.ts'
import type {
  SubagentDefinitionCatalogSnapshot,
  SubagentDefinitionSnapshot,
  SubagentPermissionSnapshot,
  SubagentSettlementNotification,
  SubagentTurnState,
} from '../subagents/types.ts'
import { subagentTurnStateSchema } from '../subagents/types.ts'
import { AssistantTextGate, sanitizeAssistantControlOutput } from './assistant-output.ts'
import { projectFileReferences } from '../attachments/file-messages.ts'
import type { FileAttachment } from '../attachments/files.ts'
import { createUserInput, queuedUserMessage, type QueuedMessage } from './user-input.ts'
import { TOOL_SKIPPED_ON_STEER, ToolExecutionBatch, toolsForModel, type StepToolSet, type PreparedToolCall, type ToolEndEvent } from './tool-execution.ts'
import { ToolStepAttachments } from './tool-step-attachments.ts'
import { appendOrderedMessages, TOOL_NOT_STARTED } from '../session/tool-execution.ts'
import {
  StepToolApprovalBatcher,
  type ApprovalHandler,
} from './tool-approval.ts'
import type {
  BtwTurnContext,
  BtwTurnResult,
  BtwToolStep,
} from '../session/btw.ts'

export type {
  ApprovalHandler,
  ApprovalRequest,
  ApprovalRequestItem,
  ApprovalResponse,
} from './tool-approval.ts'

const BOUNDED_MAX_STEPS = 40
const FINALIZATION_RESERVE_STEPS = 5
const MAX_COMPACT_FAILURES = 3

interface PreparedRequestContext {
  system: string
  ssh?: SshStep
  reminders: ModelMessage[]
  messages: ModelMessage[]
  projectionDelta: number
  requestProjectionDelta: number
  usedTokens: number
}

interface ToolStepContext {
  ssh?: SshStep
  commandOwner?: CommandTools['owner']
  emit: (event: CoreEvent) => void
  readonly execution?: ToolExecutionBatch | null
  taskPlanTargets?: ReadonlyMap<string, string>
  allowedToolNames?: ReadonlySet<string>
  /** 侧对话保留原有的文本文件读取边界，不创建视觉工具附件。 */
  textOnlyFileReads?: boolean
  subagentDefinitions?: readonly SubagentDefinitionSnapshot[]
  onUserQuestion?: (id: string, items: UserQuestionItem[]) => void
  onTurnEndingTool?: () => void
  onImageAttachments?: ToolStepAttachments['acceptImages']
  onPdfAttachments?: ToolStepAttachments['acceptPdfs']
  onStepDiscard?: ToolContext['onStepDiscard']
}

export interface AgentSessionOptions extends Partial<ModelRequestSettings> {
  ssh?: SshAgentWorkspace
  workspaceIO?: WorkspaceIO
  model: ModelEntry
  providerConfig: ProviderConfig
  promptContext: PromptContext
  /** Main 会话创建时固化的用户 System；B/C 不传入，避免越过独立 Agent 边界。 */
  customSystemPrompt?: CustomSystemPromptSnapshot
  /** 额外注入的工具（M3：SubmitProtocolOutput 等协商工具） */
  extraTools?: ToolDefinition[]
  /** 角色能力白名单；省略时使用完整内置文件工具集。 */
  baseTools?: readonly ToolDefinition[]
  /** 宿主为普通 Main 注入的会话工具；讨论/协议回合物理移除。 */
  mainTools?: ToolDefinition[]
  /** 每个步骤从当前连接取得同一份命令能力，供模型声明和本步校验使用。 */
  getCommandTools?: () => CommandTools
  /** Electron 等宿主注入的桌面采集能力；Core 不依赖具体窗口系统。 */
  captureScreenshot?: ScreenshotCaptureHandler
  browser?: BrowserDriver
  /** 宿主注入的隔离 PDF 处理端口；未提供时 ReadFile 不开放 PDF 读取。 */
  pdfProcessor?: PdfProcessor
  /** 非视觉 Main 可按需调用的独立识图模型；视觉 Main 不装配对应工具。 */
  auxiliaryImageAnalyzer?: AuxiliaryImageAnalyzer
  /** 新用户回合接手同一会话仍在运行的委派，不改变其发起回合。 */
  runningSubagentActivationIds?: () => ReadonlySet<string>
  getSubagentTurnState?: (turnId: string, inherited?: ReadonlySet<string>) => Promise<SubagentTurnState>
  /** 用户请求的 Main 执行阶段按需扫描待交付结果；冷恢复本身不请求模型。 */
  pendingSubagentSettlements?: () => AsyncIterable<SubagentSettlementNotification>
  onSubagentSettlementDelivered?: (notification: SubagentSettlementNotification, turnId: string) => Promise<void>
  /** M4：稳定边界会话记录器；不传则保持纯内存会话 */
  sessionRecorder?: SessionRecorder
  /** Main 会话级 MCP 运行时；讨论/协议回合仍由工具装配边界物理移除。 */
  mcpRuntime?: McpSessionRuntime
  /** 普通 Main 的 Skill 磁盘事实源；讨论/协议回合即使复用 Session 也不会装配。 */
  skillCatalog?: SkillCatalogService
  /** Skill 实际激活时由宿主准备环境；声明只进入本次正文投影。 */
  prepareSkillRuntime?: PrepareSkillRuntime
  /** 普通 Main 请求边界读取定义和工具上限；子代理自身不传入。 */
  loadSubagentCatalog?: (signal?: AbortSignal) => Promise<SubagentDefinitionCatalogSnapshot>
  /** 子代理冷恢复时继承的父权限与已批准规则；角色工具白名单仍可继续收窄。 */
  initialPermission?: SubagentPermissionSnapshot
  /** 默认开启；子代理和协议运行体在构造时物理关闭。 */
  userQuestionsEnabled?: boolean
  /**
   * 宿主级项目副作用调度边界。单个 Agent 内由工具批次屏障保序；桌面宿主
   * 可在此进一步串行同一项目中来自不同会话的 edit/execute 与检查点回滚。
   */
  scheduleProjectMutation?: <T>(
    mutation:
      | { type: 'tool'; name: string; kind: 'edit' | 'execute'; server?: SshServer }
      | { type: 'checkpoint-restore'; toolUseId: string }
      | { type: 'turn-edit'; turnId: string },
    abortSignal: AbortSignal,
    operation: () => Promise<T>,
  ) => Promise<T>
  /** 事件出口（宿主注入） */
  emit: (event: CoreEvent) => void
  /** 一个工作回合结束并交接给下一条排队请求时，宿主切分工作计时。 */
  onQueuedTurnStart?: () => void
  onSummaryDiagnostic?: (details: SummaryDiagnostic & { compactionId: string; modelId: string }) => void
  /** 仅标记主循环请求边界，供宿主区分上下文准备与等待模型输出的耗时。 */
  onModelProgress?: (stage: 'model-request-start' | 'model-first-output', turnId: string | undefined) => void
  /** 审批回调（宿主注入）：返回用户的决定 */
  requestApproval: ApprovalHandler
}

/**
 * 编辑事务已经持久化后的单次交付句柄。宿主可按当前模式选择直接交给 Main，
 * 或先 accept 后交给协商协调器；两条路径共享同一个新根输入身份。
 */
export interface PreparedLatestTurnEdit {
  readonly inputId: string
  readonly text: string
  readonly attachments: readonly ImageAttachment[]
  readonly imageDelivery: ImageDeliveryMode
  readonly fileAttachments: readonly FileAttachment[]
  readonly pdfAttachments: readonly PdfAttachment[]
  readonly skills: readonly ActivatedSkill[]
  accept(): void
  startMain(): Promise<StopReason>
}

export interface BtwTurnLifecycle {
  /** BTW 可见事件不走 Main 的 ViewTimeline；宿主由独立事实统一恢复。 */
  emit: (event: CoreEvent) => void
  onSettled: (result: BtwTurnResult, continuesWithMainWork: boolean) => Promise<void>
}

type ContinuationNotification = CommandTaskTerminalNotification | SubagentSettlementNotification

interface QueuedTaskNotification {
  notification: ContinuationNotification
  message: ModelMessage
  /** 父 transcript 已稳定记录通知后确认交接；崩溃重放据此保持至少一次。 */
  onDelivered?: (turnId: string) => void | Promise<void>
}

interface TurnModelSelection extends ModelRequestSettings {
  model: ModelEntry
  providerConfig: ProviderConfig
  autoCompact: { attemptsLeft: number }
}

interface StepResult {
  hadToolCalls: boolean
  endedByTool: boolean
}

/** 每次模型请求推进一步。会话在稳定步骤边界处理立即插话，在回合边界调度后续用户请求。 */
export class AgentSession {
  private messages: ModelMessage[] = []
  private queue: QueuedMessage[] = []
  /** 仅显式用户输入恢复自动接续；停止和冷恢复保留队列，但不授权执行。 */
  private queueAutoDrain = false
  private taskNotifications: QueuedTaskNotification[] = []
  private pendingSubagentResults: AsyncIterator<SubagentSettlementNotification> | null = null
  private running = false
  /** 插话在请求和审批期间中止步骤，开始派发工具后只通知批次。 */
  private interruptTarget: (() => void) | null = null
  private options: AgentSessionOptions
  /** 当前 turn 固化的模型配置；运行中切换只影响下一 turn。 */
  private activeModelSelection: TurnModelSelection | null = null
  /** 权限上下文（mode / 额外授权目录 / 会话内记住的工具） */
  private permissions: PermissionContext
  private sshBaseline?: readonly SshServer[]
  private readonly sshPermissions = new Map<string, PermissionContext>()
  private checkpoints: CheckpointManager | null = null
  private checkpointDisabledNotified = false
  /** 回滚是文件与会话的补偿事务；同一会话同一时刻只允许一个事务运行。 */
  private restoringCheckpointToolUseId: string | null = null
  private editingTurn = false
  private readonly idleWaiters = new Set<() => void>()
  /** waiting-subagents 期间的单次事件唤醒；不轮询，也不启动额外 turn。 */
  private runLoopWake: (() => void) | null = null
  /** 根 turn 持有检查点归属与净变化摘要，结束后一起释放。 */
  private activeTurn: {
    id: string
    fromNotification: boolean
    fileChanges: Map<string, ToolFileChange>
    /** 已取出、正在交付的输入不再接受队列操作，正式消息接替前仍参与快照。 */
    delivering: readonly QueuedMessage[]
  } | null = null
  /** 当前操作（turn 或压缩）的中止器，session 自管 */
  private opAbort: AbortController | null = null
  /** 稳定 step 已结束后的持久化窗口不回滚结果，但停止请求会阻止队列自动接续。 */
  private abortRequestedDuringFinalization = false
  private turnInterruptionContext: TurnInterruptionContext | null = null
  /** 手动压缩进行中（此间用户消息排队，压缩后接续） */
  private compacting = false
  /** 仅在当前 turn 内存在，用于请求投影和上下文估算；从不写入 transcript。 */
  private activeSubagentTurnState: SubagentTurnState | null = null
  /** 父 transcript 已提交的终态；manifest 的 delivered 回写失败也不能让 turn 永久等待。 */
  private deliveredSubagentActivations = new Set<string>()
  /** 最近一次真实请求（或空闲态重建）的 System / 工具目录估算。 */
  private contextOverhead: RequestContextOverhead | null = null
  /** 同一配置的各轮共享额度。切换配置时替换对象，运行中的旧请求只更新原额度。 */
  private autoCompact = { attemptsLeft: MAX_COMPACT_FAILURES }
  /** 用户输入与图片工具导入的权威附件元数据；长期消息只保存其稳定引用。 */
  private imageAttachments = new Map<string, ImageAttachment>()
  /** 用户上传 PDF 的权威元数据；ReadFile 只通过此表解析不透明 ID。 */
  private pdfAttachments = new Map<string, PdfAttachment>()
  /** 只有已交付输入和工具结果中的 PDF 可供当前模型读取或压缩重注入。 */
  private activePdfAttachmentIds = new Set<string>()
  /** 持久化失败后本会话降级内存模式，避免每个 step 重复报错 */
  private persistenceFailed = false
  /** 正式协议回合只通过结构化事件展示结果，避免内部候选文本混入最终回答。 */
  private protocolRound = false
  /** 仅 Main 正常执行拥有任务控制；B/C 创建时已经处于 discussion，因此不会获得。 */
  private taskPlan: TaskPlanController | null = null
  private readonly skillTurn: SkillTurnContext
  private readonly browserTurn = new BrowserTurnContext()
  /** 最新一次目录读取；已通知状态始终从有效消息历史派生。 */
  private subagentCatalog: SubagentDefinitionCatalogSnapshot | null = null
  /** 协商事务期间由 Orchestrator 关闭，避免协议内或执行包中途向用户提问。 */
  private userQuestionsEnabled: boolean
  /** 最近一个稳定模型步骤的结束原因，供一次性子代理激活映射可靠终态。 */
  private lastFinishReason: string | null = null
  /** 当前 turn 最近一份正文，包含最终失败/停止时保留的草稿；不回落到历史激活。 */
  private lastTurnAssistantText = ''
  /** 完整共识任务期间由 Coordinator 持有最终 idle，避免 Main 与任务终点之间出现假空闲。 */
  private terminalStatusManaged = false
  /** 独立模型会话的传输身份；恢复沿用会话 ID，内存代理按实例分配。 */
  private readonly transportSessionId: string
  constructor(options: AgentSessionOptions) {
    this.options = {
      ...options,
      promptContext: { ...options.promptContext, subagentsEnabled: Boolean(options.loadSubagentCatalog) },
    }
    this.sshBaseline = options.sessionRecorder?.sshBaseline
    this.transportSessionId = options.sessionRecorder?.sessionId ?? randomUUID()
    this.userQuestionsEnabled = options.userQuestionsEnabled ?? true
    this.skillTurn = new SkillTurnContext(options.skillCatalog, (skills) => {
      this.options.emit({ type: 'active-skills-changed', skills })
    })
    const initialMessages = options.sessionRecorder?.initialMessages ?? []
    this.messages = applyProjectInstructions(
      initialMessages,
      findProjectInstructionsMessage(initialMessages),
    )
    this.addImageAttachments(options.sessionRecorder?.initialImageAttachments ?? [])
    this.addPdfAttachments(options.sessionRecorder?.initialPdfAttachments ?? [])
    this.queue = (options.sessionRecorder?.pendingUserInputs ?? [])
      .filter((input) => input.state === 'queued')
      .map((input) => ({
        id: input.id,
        text: input.text,
        attachments: [...(input.attachments ?? [])],
        imageDelivery: input.attachments?.length ? input.imageDelivery! : 'native',
        pdfAttachments: [...(input.pdfAttachments ?? [])],
        fileAttachments: [...(input.fileAttachments ?? [])],
        skills: [...(input.skills ?? [])].map((skill) => structuredClone(skill)),
        questionReply: input.questionReply,
        persisted: true,
      }))
    this.rebuildActivePdfAttachments()
    this.permissions = createPermissionContext(
      options.promptContext.projectDir,
      options.promptContext.discussion,
      options.promptContext.scratch?.rootDir,
    )
    this.permissions.workspaceIO = options.workspaceIO
    const initial = options.initialPermission
    if (initial) {
      const inherit = (context: PermissionContext, grants: Pick<PermissionContext, 'additionalDirs' | 'sessionAllowedTools'>) => {
        const io = context.workspaceIO ?? localWorkspaceIO
        context.additionalDirs = [...new Set([...context.additionalDirs, ...grants.additionalDirs.map(path => io.path.resolve(path))])]
        context.sessionAllowedTools = [...new Set(grants.sessionAllowedTools)]
      }
      this.permissions.mode = initial.mode
      inherit(this.permissions, initial)
      const ssh = this.sshStep()
      if (ssh && initial.ssh) {
        for (const member of ssh.members) {
          const grants = initial.ssh[serverViewKey(member)]
          if (grants) inherit(this.serverPermission(ssh, member), grants)
        }
      }
    }
    if (!options.promptContext.discussion) {
      this.taskPlan = new TaskPlanController(
        options.sessionRecorder?.initialTaskState,
      )
    }
    // 讨论阶段的会话不做检查点（不写项目，无需快照）
    if (options.sessionRecorder && !options.promptContext.discussion) {
      this.checkpoints = new CheckpointManager({
        sessionDir: options.sessionRecorder.checkpointDirectory,
        sessionId: options.sessionRecorder.sessionId,
        workspaceIO: options.workspaceIO,
        serverIO: options.ssh && (server => {
          const ssh = this.sshStep()!
          const member = ssh.members.find(item => item.target === server.target && item.scratchId === server.scratchId)
          if (!member) throw new Error(`服务器 ${server.label} 已移除，无法回滚文件。`)
          return ssh.workspace.io(member)
        }),
      })
    }
  }

  setPermissionMode(mode: PermissionMode): void {
    this.permissions.mode = mode
    for (const permission of this.sshPermissions.values()) permission.mode = mode
  }

  get permissionMode(): PermissionMode {
    return this.permissions.mode
  }

  get permissionSnapshot(): SubagentPermissionSnapshot {
    const grants = (permission: PermissionContext) => ({
      additionalDirs: [...permission.additionalDirs],
      sessionAllowedTools: [...permission.sessionAllowedTools],
    })
    return {
      mode: this.permissions.mode,
      ...grants(this.permissions),
      ...(this.sshPermissions.size && {
        ssh: Object.fromEntries([...this.sshPermissions].map(([id, permission]) => [id, grants(permission)])),
      }),
    }
  }

  get modelFinishReason(): string | null {
    return this.lastFinishReason
  }

  get latestTurnAssistantText(): string {
    return this.lastTurnAssistantText
  }

  private updateLastTurnAssistantText(messages: readonly ModelMessage[]): void {
    for (let index = messages.length - 1; index >= 0; index--) {
      const message = messages[index]!
      if (message.role !== 'assistant') continue
      const text = modelMessageText(message).trim()
      if (text) {
        this.lastTurnAssistantText = text
        return
      }
    }
  }

  async setModelSelection(
    model: ModelEntry,
    providerConfig: ProviderConfig,
    { reasoningEffort, fastMode = false }: ModelRequestSettings = { reasoningEffort: 'default' },
    usage: 'idle' | 'upcoming-request' = 'idle',
  ): Promise<void> {
    const modelChanged = this.options.model.id !== model.id
    if (modelChanged) await this.assertModelContextCapacity(model)
    // 上次选择可能还在写入，只有 Journal 在写队列内才能判断本次选择是否重复。
    await this.persistRequired(
      recorder => recorder.updateModelSelection(model.id, { reasoningEffort, fastMode }),
      '保存模型选择',
    )
    const effortChanged = (this.options.reasoningEffort ?? 'default') !== reasoningEffort
    if (modelChanged || effortChanged) this.autoCompact = { attemptsLeft: MAX_COMPACT_FAILURES }
    this.options = { ...this.options, model, providerConfig, reasoningEffort, fastMode }
    if (modelChanged) {
      this.contextOverhead = null
      this.options.emit({ type: 'context-usage', usage: null })
    }
    if (usage === 'idle' && !this.activeModelSelection && (modelChanged || !this.contextOverhead)) {
      await this.initializeContextUsage()
    }
  }

  /** 先按当前请求用量校验目标容量，再持久化模型选择。 */
  async assertModelContextCapacity(model: ModelEntry): Promise<void> {
    if (!this.contextOverhead) await this.prepareContextUsage()
    if (this.measureContext().usedTokens >= autoCompactThreshold(model.capabilities)) {
      throw new Error('当前上下文超过目标模型的可用容量，请先在当前模型下压缩后再尝试切换，或新建会话。')
    }
  }

  /** Main 初始化/模型切换时建立可展示估算；计量失败不应影响会话可用性。 */
  async initializeContextUsage(): Promise<void> {
    try {
      await this.prepareContextUsage()
      this.emitContextUsage()
    } catch {
      this.contextOverhead = null
      this.options.emit({ type: 'context-usage', usage: null })
    }
  }

  private sshStep(): SshStep | undefined {
    if (!this.options.ssh) return
    const step = new SshStep(this.options.ssh, this.sshBaseline)
    for (const key of this.sshPermissions.keys()) {
      if (!step.members.some(member => serverViewKey(member) === key)) this.sshPermissions.delete(key)
    }
    return step
  }

  private systemPrompt(ssh?: SshStep) {
    const ctx = this.options.promptContext
    return buildSystemPrompt(ssh?.prompt(ctx) ?? ctx, this.options.customSystemPrompt)
  }

  private serverReminder(ssh: SshStep | undefined, messages: readonly ModelMessage[]) {
    return ssh?.reminder(messages, this.options.customSystemPrompt?.mode === 'replace') ?? null
  }

  private async prepareContextUsage(): Promise<void> {
    // 空闲态也按“下一次普通请求”投影 Skill 目录与 Skill 工具；Fork/恢复不能只算持久消息。
    if (!this.activeModelSelection) await this.prepareSkillTurn([])
    if (!this.activeModelSelection) await this.refreshSubagentCatalog()
    const ssh = this.sshStep()
    const tools = this.buildToolSet(
      new AbortController().signal,
      { emit: this.options.emit, ssh },
      this.options.mcpRuntime?.toolDefinitions(this.messages) ?? [],
    )
    this.contextOverhead = await estimateRequestContextOverhead(
      this.systemPrompt(ssh),
      toolsForModel(tools),
      this.options.customSystemPrompt,
    )
  }

  setAuxiliaryImageAnalyzer(analyzer: AuxiliaryImageAnalyzer | undefined): void {
    if (this.isBusy) throw new Error('Agent 工作中，不能切换辅助识图模型')
    this.options = { ...this.options, auxiliaryImageAnalyzer: analyzer }
  }

  private createLanguageModel() {
    const selection = this.currentModelSelection()
    return selection.model.create(selection.providerConfig, {
      transportSessionId: this.transportSessionId,
    })
  }

  private requestProviderOptions() {
    const selection = this.currentModelSelection()
    return providerOptionsForSelection(selection.model, selection)
  }

  private snapshotModelSelection(): TurnModelSelection {
    return {
      model: this.options.model,
      providerConfig: this.options.providerConfig,
      reasoningEffort: this.options.reasoningEffort ?? 'default',
      fastMode: this.options.fastMode,
      autoCompact: this.autoCompact,
    }
  }

  private currentModelSelection(): TurnModelSelection {
    return this.activeModelSelection ?? this.snapshotModelSelection()
  }

  /** 替换注入的额外工具（M3：每轮协商换入该轮的协议输出工具） */
  setExtraTools(tools: ToolDefinition[]): void {
    this.options = { ...this.options, extraTools: tools }
  }

  setProtocolRound(active: boolean): void {
    this.protocolRound = active
  }

  setUserQuestionsEnabled(enabled: boolean): void {
    this.userQuestionsEnabled = enabled
  }

  setTerminalStatusManaged(managed: boolean): void {
    this.terminalStatusManaged = managed
  }

  /**
   * 切换讨论档（M3）：进入协商讨论阶段时禁写项目、写实验限 scratch；null = 恢复正常执行档。
   * scratch 目录保留在 additionalDirs 中，执行阶段 Main 仍可读取实验产物。
   */
  setDiscussion(discussion: { agentId: 'Main' | 'B' | 'C'; scratchDir: string } | null): void {
    this.options = {
      ...this.options,
      promptContext: { ...this.options.promptContext, discussion: discussion ?? undefined },
    }
    this.sshPermissions.clear()
    this.permissions.discussion = discussion ? { scratchDir: discussion.scratchDir } : undefined
    if (discussion && !this.permissions.additionalDirs.includes(discussion.scratchDir)) {
      this.permissions.additionalDirs.push(discussion.scratchDir)
    }
  }

  get isRunning(): boolean {
    return this.running
  }

  get isBusy(): boolean {
    return this.running || this.compacting || this.restoringCheckpointToolUseId !== null || this.editingTurn
  }

  get inputTurnId(): string | undefined {
    return this.opAbort && !this.protocolRound && !this.options.promptContext.discussion ? this.activeTurn?.id : undefined
  }

  private get pendingInputs(): readonly QueuedMessage[] {
    const delivering = this.activeTurn?.delivering
    return delivering?.length ? [...delivering, ...this.queue] : this.queue
  }

  get immediateInputs(): QueuedUserMessage[] {
    const deliveryTurnId = this.inputTurnId
    if (!deliveryTurnId) return []
    return this.pendingInputs.filter(item => item.urgent).map(item => ({ ...queuedUserMessage(item), deliveryTurnId }))
  }

  get pendingQuestions() { return pendingUserQuestions(this.messages) }

  get availableQuestions() { return availableQuestions(this.pendingQuestions, this.pendingInputs) }

  async skipUserQuestions(ids: string[]): Promise<void> {
    if (this.compacting || this.restoringCheckpointToolUseId || this.editingTurn) throw new Error('会话正在更改历史，请稍后再提交')
    const available = new Set(this.availableQuestions.map(item => item.id))
    if (!ids.length || ids.some(id => !available.delete(id))) throw new Error('提交包含已处理的问题')
    await this.persistRequired(recorder => recorder.recordQuestionSkips(ids), '跳过问题')
    applyQuestionSkips(this.messages, ids)
    this.options.emit({ type: 'user-question-resolved', resolutions: ids.map(id => ({ id, answer: null })) })
  }

  /** 空闲时优先等待用户输入，后台通知不会另启模型回合。 */
  get waitingForUserInput(): boolean {
    return !this.isBusy && this.availableQuestions.length > 0
  }

  get checkpointRestoreToolUseId(): string | null {
    return this.restoringCheckpointToolUseId
  }

  get turnFileChanges(): ToolFileChange[] {
    return [...(this.activeTurn?.fileChanges.values() ?? [])]
  }

  get activeSkills(): SkillSummary[] {
    return this.skillTurn.activeSkills
  }

  get mcpSnapshot(): McpManagerSnapshot | null {
    return this.options.mcpRuntime?.connectionManager().snapshot(true) ?? null
  }

  async changeSshPrimary(catalog: SkillCatalogService) {
    this.skillTurn.changeService(catalog)
    this.subagentCatalog = null
    await this.removeProjectMcpServers()
  }

  async removeProjectMcpServers(): Promise<void> {
    await this.options.mcpRuntime?.removeProjectServers()
  }

  waitUntilIdle(): Promise<void> {
    if (!this.isBusy) return Promise.resolve()
    return new Promise((resolve) => this.idleWaiters.add(resolve))
  }

  async dispose(): Promise<void> {
    await this.options.mcpRuntime?.close()
  }

  /** 协商事务锚点：返回隔离副本，失败/取消时由 Orchestrator 恢复。 */
  captureMessageSnapshot(): ModelMessage[] {
    return structuredClone(this.messages)
  }

  /**
   * 独立侧对话只共享背景与权限，工具步骤和回答不写入 Main messages。
   * 已提交输入即成为侧链轮次；停止只写入中断边界，不替用户结束整条侧链。
   */
  handleBtwMessage(
    context: BtwTurnContext,
    lifecycle: BtwTurnLifecycle,
  ): Promise<StopReason> {
    if (this.isBusy || this.activeTurn) throw new Error('Agent 工作中，不能启动 BTW')
    if (this.options.promptContext.discussion || this.protocolRound) {
      throw new Error('协议或讨论阶段不能启动 BTW')
    }
    const turnModelSelection = this.snapshotModelSelection()
    this.activeModelSelection = turnModelSelection
    this.opAbort = new AbortController()
    this.running = true
    this.lastFinishReason = null
    for (const attachment of [
      ...context.history.flatMap((turn) => turn.attachments),
      ...context.attachments,
    ]) this.imageAttachments.set(attachment.storageName, structuredClone(attachment))
    return this.runBtwTurn(context, lifecycle, this.opAbort.signal)
      .finally(() => {
        if (this.activeModelSelection === turnModelSelection) this.activeModelSelection = null
      })
  }

  private async runBtwTurn(
    context: BtwTurnContext,
    lifecycle: BtwTurnLifecycle,
    abortSignal: AbortSignal,
  ): Promise<StopReason> {
    const startedAt = Date.now()
    this.abortRequestedDuringFinalization = false
    lifecycle.emit({ type: 'agent-status', status: 'working' })
    let result: BtwTurnResult
    try {
      result = {
        ...await this.runBtwModel(context, lifecycle.emit, abortSignal),
        // 模型可能因不可交付输出重试；展示的是整次 BTW 生命周期，而非最后一次请求。
        durationMs: Math.max(0, Date.now() - startedAt),
      }
    } catch (error) {
      const stopped = abortSignal.aborted
      result = {
        outcome: stopped ? 'stopped' : 'error',
        assistantText: '',
        reasoningText: '',
        reasoningDurationMs: 0,
        durationMs: Math.max(0, Date.now() - startedAt),
        ...(stopped ? { interruptionReason: turnAbortReason(abortSignal) } : {}),
        ...(!stopped ? { error: error instanceof Error ? error.message : String(error) } : {}),
      }
      lifecycle.emit({ type: 'step-discarded' })
    }

    if (result.error) lifecycle.emit({ type: 'error', message: result.error, recoverable: true })

    this.opAbort = null
    this.interruptTarget = null
    const continuesWithMainWork = result.outcome === 'completed'
      && !abortSignal.aborted
      && this.hasRunnablePendingMessages()
    try {
      await lifecycle.onSettled(result, continuesWithMainWork)
    } catch (error) {
      this.running = false
      this.pauseQueuedInputs()
      lifecycle.emit({ type: 'agent-status', status: 'error' })
      this.resolveIdleWaiters()
      throw error
    }
    if (continuesWithMainWork && !this.abortRequestedDuringFinalization && this.hasRunnablePendingMessages()) {
      this.running = false
      this.activeModelSelection = null
      return this.startPendingTurn()
    }

    this.running = false
    this.abortRequestedDuringFinalization = false
    this.pauseQueuedInputs()
    lifecycle.emit({ type: 'agent-status', status: result.outcome === 'error' ? 'error' : 'idle' })
    this.resolveIdleWaiters()
    return result.outcome === 'completed'
      ? 'completed'
      : result.outcome === 'stopped'
        ? 'aborted'
        : 'error'
  }

  private async runBtwModel(
    context: BtwTurnContext,
    emit: (event: CoreEvent) => void,
    turnAbortSignal: AbortSignal,
  ): Promise<BtwTurnResult> {
    const baseMessages = this.captureMessageSnapshot()
    const sideMessages = context.history.flatMap((turn): ModelMessage[] => {
      const messages = createBtwUserMessages(turn)
      messages.push(...turn.toolSteps?.flatMap((step) => step.messages) ?? [])
      if (turn.assistantText) {
        messages.push({ role: 'assistant', content: turn.assistantText })
      }
      if (turn.outcome === 'stopped') {
        messages.push(createTurnAbortedMessage(turn.interruptionReason ?? 'user-cancel'))
      }
      return messages
    })
    const requestMessages = [...baseMessages, ...sideMessages, ...createBtwUserMessages(context)]
    const toolSteps: BtwToolStep[] = []
    while (true) {
      try {
        const result = await this.runModelStep(turnAbortSignal, emit, stepAbort =>
          this.runBtwModelAttempt(requestMessages, emit, stepAbort),
        )
        if (result.toolStep) {
          toolSteps.push(result.toolStep)
          requestMessages.push(...result.toolStep.messages)
          emit({ type: 'step-committed' })
          continue
        }
        return { ...result, ...(toolSteps.length ? { toolSteps } : {}) }
      } catch (error) {
        return {
          outcome: turnAbortSignal.aborted ? 'stopped' : 'error',
          assistantText: '', reasoningText: '', reasoningDurationMs: 0, durationMs: 0,
          ...(toolSteps.length ? { toolSteps } : {}),
          ...(turnAbortSignal.aborted
            ? { interruptionReason: turnAbortReason(turnAbortSignal) }
            : { error: error instanceof Error ? error.message : String(error) }),
        }
      }
    }
  }

  private async runBtwModelAttempt(
    messages: ModelMessage[],
    emit: (event: CoreEvent) => void,
    stepAbort: AbortController,
  ): Promise<BtwTurnResult & { toolStep?: BtwToolStep }> {
    const startedAt = Date.now()
    let reasoningText = ''
    let reasoningStartedAt: number | null = null
    let reasoningDurationMs = 0
    const textBlocks: { type: 'text'; text: string }[] = []
    let finishReason: string | null = null
    let hadToolCalls = false
    const toolErrors: string[] = []
    const stepAttachments = new ToolStepAttachments(this.options.sessionRecorder, this.imageAttachments, this.pdfAttachments)
    const discardActions: Array<() => Promise<void>> = []
    let toolExecution: ToolExecutionBatch | null = null
    let stepCommitted = false
    let mcpStep: McpStepBinding | null = null
    try {
      mcpStep = await this.options.mcpRuntime?.beginStep(this.messages, stepAbort.signal) ?? null
      const ssh = this.sshStep()
      const system = this.systemPrompt(ssh)
      const update = this.serverReminder(ssh, messages)
      const tools = this.buildToolSet(
        stepAbort.signal,
        {
          emit, ssh,
          allowedToolNames: btwToolNames(!!ssh?.baseline),
          textOnlyFileReads: true,
          get execution() { return toolExecution },
          onStepDiscard: cleanup => discardActions.push(cleanup),
          onPdfAttachments: (id, attachments) =>
            stepAttachments.acceptPdfs(id, attachments),
        },
        mcpStep?.toolDefinitions() ?? [],
      )
      const modelTools = toolsForModel(tools)
      const requestMessages = await this.messagesForCurrentModel(this.projectActiveContext(update ? [...messages, update] : messages, ssh), modelTools, stepAbort.signal)
      const stream = streamText({
        maxRetries: 0,
        // readModelStream 统一报告错误，避免 SDK 默认日志重复输出请求内容。
        onError: () => {},
        model: this.createLanguageModel(),
        system,
        messages: requestMessages,
        tools: modelTools,
        stopWhen: stepCountIs(1),
        providerOptions: this.requestProviderOptions(),
        abortSignal: stepAbort.signal,
      })
      const textGate = new AssistantTextGate((event) => {
        const block = textBlocks[event.textBlock]
        if (block) block.text += event.text
        else textBlocks.push({ type: 'text', text: event.text })
        emit(event)
      })
      for await (const part of readModelStream(stream.fullStream)) {
        if (part.type === 'reasoning-delta') {
          if (reasoningStartedAt === null) {
            reasoningStartedAt = Date.now()
            emit({ type: 'agent-status', status: 'thinking' })
          }
          reasoningText += part.text
          emit({ type: 'thinking-delta', text: part.text })
        } else if (part.type === 'reasoning-end') {
          if (reasoningStartedAt !== null) {
            reasoningDurationMs += Date.now() - reasoningStartedAt
            reasoningStartedAt = null
            emit({ type: 'thinking-end', durationMs: reasoningDurationMs })
            emit({ type: 'agent-status', status: 'working' })
          }
        } else if (part.type === 'text-delta') {
          textGate.push(part)
        } else if (part.type === 'tool-call' && !part.providerExecuted) {
          hadToolCalls = true
        } else if (part.type === 'finish') {
          finishReason = part.finishReason
        }
      }
      textGate.finish()
      if (reasoningStartedAt !== null) {
        reasoningDurationMs += Date.now() - reasoningStartedAt
        emit({ type: 'thinking-end', durationMs: reasoningDurationMs })
      }
      if (stepAbort.signal.aborted) throw new Error('BTW 已中止')
      const response = await stream.response
      const normalized = normalizeResponseMessagesForProvider(
        compactToolInputErrors(response.messages, await stream.toolCalls),
        this.currentModelSelection().model.protocol,
      )
      const sanitized = sanitizeAssistantControlOutput(normalized)
      if (sanitized.rejected || (!hadToolCalls && !hasDeliverableModelText(sanitized.messages))) {
        throw emptyModelResponse(finishReason)
      }
      const assistantText = textBlocks.length > 1 ? textBlocks : sanitized.messages.map(modelMessageText).join('\n').trim()
      const stepMessages = [...sanitized.messages]
      if (hadToolCalls) {
        toolExecution = new ToolExecutionBatch({
          messages: sanitized.messages, abort: stepAbort,
          emit: (event) => {
            if (event.type === 'tool-end' && event.isError) toolErrors.push(event.toolUseId)
            emit(event)
          },
          recordStart: async () => {},
          recordResult: async (message) => { appendOrderedMessages(stepMessages, [message]) },
        })
        await toolExecution.run(tools)
        if (stepAbort.signal.aborted) throw new Error('BTW 已中止')
      }
      const pdfAttachments = stepAttachments.pdfAttachments
      const toolStep: BtwToolStep | undefined = hadToolCalls ? {
        messages: dehydrateImageMessages([
          ...stepMessages,
          ...(pdfAttachments.length ? [withPdfAttachmentReferences({
            role: 'user', content: '网页工具导入的 PDF 附件。',
          }, pdfAttachments)] : []),
        ]),
        reasoningDurationMs,
        toolErrors,
        ...(pdfAttachments.length ? { pdfAttachments } : {}),
      } : undefined
      if (toolStep) {
        this.addPdfAttachments(pdfAttachments)
        this.rebuildActivePdfAttachments()
        stepCommitted = true
      }
      return {
        outcome: 'completed',
        assistantText,
        ...(toolStep ? { toolStep } : {}),
        reasoningText,
        reasoningDurationMs,
        durationMs: Math.max(0, Date.now() - startedAt),
      }
    } catch (error) {
      if (stepAbort.signal.aborted) {
        if (textBlocks.length) emit({ type: 'step-output-retained' })
        emit({ type: 'step-discarded' })
        return {
          outcome: 'stopped',
          assistantText: textBlocks.length > 1 ? textBlocks : textBlocks[0]?.text ?? '',
          reasoningText: '',
          reasoningDurationMs: 0,
          durationMs: Math.max(0, Date.now() - startedAt),
          interruptionReason: turnAbortReason(stepAbort.signal),
        }
      }
      emit({ type: 'step-discarded' })
      throw error
    } finally {
      mcpStep?.discard()
      if (!stepCommitted) {
        await stepAttachments.discardUncommitted()
        for (const cleanup of discardActions) {
          await cleanup().catch(error => console.warn('临时对话工具资源清理失败', error))
        }
      }
    }
  }

  /** 仅允许在回合结束后恢复，持久化回滚由共识任务终点统一提交。 */
  restoreMessageSnapshot(messages: ModelMessage[]): void {
    if (this.isBusy) throw new Error('Agent 工作中，不能恢复消息快照')
    this.messages = applyProjectInstructions(
      structuredClone(messages),
      findProjectInstructionsMessage(this.messages),
    )
    this.rebuildActivePdfAttachments()
    this.emitContextUsage()
  }

  captureTaskStateSnapshot(): TaskPlanState | null {
    return this.taskPlan?.stateSnapshot ?? null
  }

  restoreTaskStateSnapshot(state: TaskPlanState): void {
    if (this.isBusy) throw new Error('Agent 工作中，不能恢复任务计划')
    this.taskPlan?.restore(state)
  }

  /**
   * 默认输入逐条开启新用户回合；仅立即插话可以进入正在运行的回合。
   */
  handleUserMessage(
    text: string,
    urgent = false,
    imageAttachments: readonly ImageAttachment[] = [],
    persistedInputId?: string,
    pdfAttachments: readonly PdfAttachment[] = [],
    skills: readonly ActivatedSkill[] = [],
    imageDelivery: ImageDeliveryMode = 'native',
    questionReply?: QuestionSubmission,
    fileAttachments: readonly FileAttachment[] = [],
  ): Promise<StopReason> | void {
    const item = createUserInput(
      text, imageAttachments, persistedInputId, pdfAttachments, skills, imageDelivery, fileAttachments,
    )
    item.questionReply = questionReply
    return this.receiveUserInput(item, { urgent })
  }

  /** 把单条排队消息安全退回 Renderer，供用户重新编辑后原子重提。 */
  async restoreQueuedMessage(id: string, replacesRestoredInputIds?: readonly string[]): Promise<boolean> {
    const queued = this.takeQueuedMessage(id)
    if (!queued) return false
    try {
      if (queued.message.persisted) {
        await this.persistRequired(
          (recorder) => recorder.markUserInputsRestored([queued.message.id], replacesRestoredInputIds),
          '恢复排队输入',
        )
      }
    } catch (error) {
      this.putQueuedMessageBack(queued)
      throw error
    }
    this.options.emit({ type: 'queued-message-edit-ready', item: queuedUserMessage(queued.message) })
    return true
  }

  /** 丢弃单条排队消息；先写稳事实源，重启后不得复活。 */
  async discardQueuedMessage(id: string): Promise<boolean> {
    const queued = this.takeQueuedMessage(id)
    if (!queued) return false
    try {
      if (queued.message.persisted) {
        await this.persistRequired(
          (recorder) => recorder.markUserInputsDiscarded([queued.message.id]),
          '丢弃排队输入',
        )
      }
    } catch (error) {
      this.putQueuedMessageBack(queued)
      throw error
    }
    this.options.emit({ type: 'message-dequeued', id: queued.message.id })
    return true
  }

  sendQueuedMessageNow(id: string): boolean | Promise<StopReason> {
    const message = this.queue.find((item) => item.id === id)
    if (!message) return false
    this.queueAutoDrain = true
    if (!this.isBusy) {
      message.urgent = true
      this.options.onQueuedTurnStart?.()
      return this.startPendingTurn()
    }
    this.requestImmediateDelivery(message)
    return true
  }

  private requestImmediateDelivery(message: QueuedMessage): void {
    message.urgent = true
    const deliveryTurnId = this.inputTurnId
    this.options.emit({ type: 'message-queued', ...queuedUserMessage(message), ...(deliveryTurnId && { deliveryTurnId }) })
    // Main 留下的提问可在 BTW 期间回答，等侧问结束再交给 Main。
    if (message.questionReply && !deliveryTurnId) return
    this.wakeRunLoop()
    this.interruptTarget?.()
  }

  /** 宿主生成的后台任务终态：运行中在稳定步骤边界注入，空闲时开启隐藏续轮。 */
  handleTaskNotification(
    notification: CommandTaskTerminalNotification,
  ): Promise<StopReason> | void {
    if (this.options.promptContext.discussion || this.protocolRound) {
      throw new Error('后台任务通知只在 Main 执行阶段可用')
    }
    const item: QueuedTaskNotification = {
      notification: structuredClone(notification),
      message: createCommandTaskNotificationMessage(notification),
    }
    if (this.isBusy || hasPendingUserQuestion(this.messages)) {
      this.taskNotifications.push(item)
      this.wakeRunLoop()
      return
    }
    return this.startTurn([item.message], [], undefined, [], [item], 'notification')
  }

  /** 只唤醒正在运行的父回合；空闲或已停止时由磁盘保留到下一次用户输入。 */
  handleSubagentSettlement(
    notification: SubagentSettlementNotification,
    onDelivered?: (turnId: string) => void | Promise<void>,
  ): void {
    if (this.options.promptContext.discussion || this.protocolRound || this.options.promptContext.subagent) {
      return
    }
    if (!this.running || !this.opAbort || this.opAbort.signal.aborted || this.abortRequestedDuringFinalization) return
    if (this.deliveredSubagentActivations.has(notification.activationId)
      || this.taskNotifications.some(item => 'activationId' in item.notification
        && item.notification.activationId === notification.activationId)) return
    const item: QueuedTaskNotification = {
      notification,
      message: createSubagentSettlementMessage(notification),
      onDelivered: onDelivered ?? (turnId => this.options.onSubagentSettlementDelivered?.(notification, turnId)),
    }
    this.taskNotifications.push(item)
    this.wakeRunLoop()
  }

  /** 父模型追加给运行中子代理的任务指示；不取消当前工具。 */
  async steerSubagent(text: string): Promise<boolean> {
    if (!this.options.promptContext.subagent) throw new Error('只有子代理可以接收父模型指示')
    if (!this.running || !this.opAbort || this.opAbort.signal.aborted) return false
    const recorder = this.options.sessionRecorder
    const item = createUserInput(text, [], recorder ? randomUUID() : undefined, [], [])
    item.urgent = true
    // 先登记写入，再把同一 ID 放入队列。稳定步骤的送达记录在这次写入之后提交。
    const recorded = recorder?.recordUserInputWithId(item.id, text, false)
    this.queue.push(item)
    this.wakeRunLoop()
    try { await recorded }
    catch (error) {
      this.takeQueuedMessage(item.id)
      throw error
    }
    return true
  }

  /** 只读检查最新用户根回合的全部内部 turn，不由 Renderer 推测文件或命令副作用。 */
  async inspectLatestTurnEdit(turnId: string): Promise<TurnEditEffects> {
    return inspectLatestTurnEdit(this.turnEditRecorder(), turnId)
  }

  /** 文件恢复与换根共用项目写锁；对话事实提交前失败会补偿文件，不启动新回答。 */
  async prepareLatestTurnEdit(
    turnId: string,
    text: string,
    restoreFiles = false,
  ): Promise<PreparedLatestTurnEdit> {
    const nextText = text.trim()
    const context = latestTurnEditContext(this.turnEditRecorder(), turnId, this.messages)
    if (!nextText && !context.resources.fileAttachments.length) throw new Error('编辑后的消息不能为空')
    this.editingTurn = true
    try {
      const operation = () => this.commitLatestTurnEdit(turnId, nextText, restoreFiles, context)
      return this.options.scheduleProjectMutation
        ? await this.options.scheduleProjectMutation(
          { type: 'turn-edit', turnId }, new AbortController().signal, operation,
        )
        : await operation()
    } finally {
      this.editingTurn = false
      this.resolveIdleWaiters()
    }
  }

  private async commitLatestTurnEdit(
    turnId: string,
    nextText: string,
    restoreFiles: boolean,
    { recorder, rollbackMessages, rollbackTaskState, skills, resources }: ReturnType<typeof latestTurnEditContext>,
  ): Promise<PreparedLatestTurnEdit> {
    const inputId = crypto.randomUUID()
    const reply = editedQuestionSubmission(pendingUserQuestions(rollbackMessages), resources.questionReply, nextText)
    const commit = () => recorder.recordTurnEditInput(
      turnId, inputId, nextText, rollbackMessages, rollbackTaskState,
      resources.attachments, resources.pdfAttachments, skills, resources.imageDelivery, reply, resources.fileAttachments,
    )
    if (restoreFiles) {
      if (!this.checkpoints) throw new Error('当前会话没有可回滚的文件检查点')
      await this.checkpoints.restoreEditedTurns(resources.turnIds, commit)
    } else {
      await commit()
    }
    this.messages = structuredClone([...recorder.initialMessages])
    this.taskPlan?.restore(recorder.initialTaskState)
    this.rebuildActivePdfAttachments()
    // 原消息的附件不在回滚前缀中；按普通根输入的同一路径重新登记，尤其要让
    // ReadFile 在编辑后的首个模型步骤仍能读取原附件。
    this.addImageAttachments(resources.attachments)
    this.addPdfAttachments(resources.pdfAttachments)
    this.activatePdfAttachments(resources.pdfAttachments)
    this.emitContextUsage()
    const message = createUserInputMessage({
      text: nextText,
      questionReply: reply,
      attachments: resources.attachments,
      imageDelivery: resources.imageDelivery ?? 'native',
      pdfAttachments: resources.pdfAttachments,
      fileAttachments: resources.fileAttachments,
    })
    return this.preparedEditedTurn(
      turnId,
      inputId,
      nextText,
      message,
      resources.attachments,
      resources.imageDelivery ?? 'native',
      resources.pdfAttachments,
      skills,
      resources.fileAttachments,
    )
  }

  private turnEditRecorder(): SessionRecorder {
    const recorder = this.options.sessionRecorder
    if (!recorder) throw new Error('当前会话没有可回滚的持久记录')
    if (this.isBusy || this.activeTurn) {
      throw new Error('Agent 尚未空闲，不能编辑最新消息')
    }
    if (
      this.options.promptContext.discussion
      || this.protocolRound
      || this.terminalStatusManaged
    ) {
      throw new Error('协商或评审回合不能使用单回合编辑')
    }
    if (this.persistenceFailed) {
      throw new Error('会话记录写入失败，不能编辑最新消息')
    }
    return recorder
  }

  private preparedEditedTurn(
    previousTurnId: string,
    inputId: string,
    text: string,
    message: ModelMessage,
    attachments: readonly ImageAttachment[],
    imageDelivery: ImageDeliveryMode,
    pdfAttachments: readonly PdfAttachment[],
    skills: readonly ActivatedSkill[],
    fileAttachments: readonly FileAttachment[],
  ): PreparedLatestTurnEdit {
    let accepted = false
    let startedMain = false
    const accept = (): void => {
      if (accepted) return
      accepted = true
      this.options.emit({
        type: 'user-message-edited',
        questions: this.pendingQuestions,
        questionReply: (message as ConversationMessage).whycode?.questionReply,
        previousTurnId,
        inputId,
        text,
        taskPlan: taskPlanViewBeforeTurn(
          this.options.sessionRecorder!.initialViewEvents,
          previousTurnId,
          this.options.sessionRecorder!.initialTaskState,
        ),
      })
    }
    return {
      inputId,
      text,
      attachments: structuredClone([...attachments]),
      imageDelivery,
      pdfAttachments: structuredClone([...pdfAttachments]),
      fileAttachments: structuredClone([...fileAttachments]),
      skills: structuredClone([...skills]),
      accept,
      startMain: () => {
        if (startedMain) throw new Error('编辑后的回合已经启动')
        startedMain = true
        accept()
        return this.startUserTurn(message, [], inputId, skills)
      },
    }
  }

  isQueuedUserInput(id: string): boolean {
    return this.queue.some(input => input.id === id)
      || (this.options.sessionRecorder?.pendingUserInputs.some(input => input.id === id && input.state === 'queued') ?? false)
  }

  /** 协议提示与执行包沿用协商根任务，评审期间的立即文字插话在执行边界交付。 */
  handleExecutionMessage(
    text: string,
    steeringInputs: readonly QueuedMessage[] = [],
    skills: readonly ActivatedSkill[] = [],
    userMessage?: ModelMessage,
  ): Promise<StopReason> | void {
    if (this.isBusy) throw new Error('Main 尚未空闲，不能启动协商执行阶段')
    for (const input of steeringInputs) this.registerInputAttachments(input)
    const notifications = this.drainTaskNotifications()
    const root = userMessage ?? this.messages[latestUserTurnIndex(this.messages)]
    const rootId = root && userTurn(root)?.id
    return this.startTurn(
      [
        ...(userMessage ? [userMessage] : []),
        { role: 'user', content: text },
        ...steeringInputs.map(input => {
          const message = createUserInputMessage(input)
          return rootId ? withUserTurn(message, rootId, false) : message
        }),
        ...notifications.map((item) => item.message),
      ],
      steeringInputs,
      undefined,
      skills,
      notifications,
      'internal',
    )
  }

  private registerInputAttachments(item: QueuedMessage): void {
    if (item.attachments.length) {
      if (!this.options.sessionRecorder) throw new Error('图片消息需要会话级附件存储')
      this.addImageAttachments(item.attachments)
    }
    if (item.pdfAttachments.length) {
      if (!this.options.sessionRecorder) throw new Error('PDF 消息需要会话级附件存储')
      this.addPdfAttachments(item.pdfAttachments)
    }
  }

  receiveUserInput(
    item: QueuedMessage, { urgent = false, alreadyQueued = false }: { urgent?: boolean; alreadyQueued?: boolean },
  ): Promise<StopReason> | void {
    if (item.skills.length && (this.options.promptContext.discussion || this.protocolRound)) {
      throw new Error('Skill 只在 Main 执行阶段可用')
    }
    this.registerInputAttachments(item)
    if (this.isBusy) {
      this.queueAutoDrain = true
      this.queue.push(item)
      if (urgent || item.questionReply) this.requestImmediateDelivery(item)
      else if (!alreadyQueued) this.options.emit({ type: 'message-queued', ...queuedUserMessage(item) })
      return
    }
    const rootInputId = item.persisted && this.options.sessionRecorder?.undeliveredUserInputIds.includes(item.id)
      ? item.id
      : undefined
    const delivered = (alreadyQueued || item.persisted) && !rootInputId ? [item] : []
    if (!delivered.length) this.activatePdfAttachments(item.pdfAttachments)
    // 已提交却随上轮停止的回答，在下一次用户主动开始工作时进入稳定步骤。
    for (const retained of this.queue) if (retained.questionReply) retained.urgent = true
    return this.startUserTurn(createUserInputMessage(item), delivered, rootInputId, item.skills)
  }

  private startUserTurn(
    message: ModelMessage,
    delivered: readonly QueuedMessage[],
    rootInputId: string | undefined,
    skills: readonly ActivatedSkill[],
  ): Promise<StopReason> {
    this.queueAutoDrain = true
    const notifications = this.drainTaskNotifications([message])
    return this.startTurn(
      [message, ...notifications.map((notification) => notification.message)],
      delivered,
      rootInputId,
      skills,
      notifications,
    )
  }

  /** 开启新 turn：中止控制器由 session 自管（含续跑/压缩后接续场景） */
  private startTurn(
    initialMessages: ModelMessage[],
    deliveredInputs: readonly QueuedMessage[] = [],
    rootInputId?: string,
    skills: readonly ActivatedSkill[] = [],
    taskNotifications: readonly QueuedTaskNotification[] = [],
    inputSource: 'user' | 'internal' | 'notification' = 'user',
  ): Promise<StopReason> {
    const turnModelSelection = this.snapshotModelSelection()
    this.activeModelSelection = turnModelSelection
    this.opAbort = new AbortController()
    this.running = true
    this.lastFinishReason = null
    this.lastTurnAssistantText = ''
    return this.runLoop(
      initialMessages,
      this.opAbort.signal,
      deliveredInputs,
      rootInputId,
      skills,
      taskNotifications,
      inputSource,
    ).finally(() => {
      if (this.activeModelSelection === turnModelSelection) {
        this.activeModelSelection = null
      }
    })
  }

  private async prepareSkillTurn(skills: readonly ActivatedSkill[], abortSignal?: AbortSignal): Promise<void> {
    const selection = this.currentModelSelection()
    await this.skillTurn.start({
      skills,
      abortSignal,
      projectDir: this.options.ssh?.current().workingDirectory ?? this.options.promptContext.projectDir,
      contextWindow: selection.model.capabilities.contextWindow,
      enabled: !this.options.promptContext.discussion && !this.protocolRound
        && (!this.options.ssh || this.options.ssh.connected(this.options.ssh.current())),
      onCatalogError: (error) => this.options.emit({
        type: 'error',
        message: `Skill 目录刷新失败：${error instanceof Error ? error.message : String(error)}`,
        recoverable: true,
      }),
    })
  }

  private skillRuntimeContext(abortSignal: AbortSignal, onProgress?: (message: string) => void): SkillRuntimeContext {
    return {
      workspaceIO: this.options.ssh ? this.options.ssh.io(this.options.ssh.current()) : this.options.workspaceIO, abortSignal, onProgress,
      canExecute: !this.options.promptContext.discussion && !this.protocolRound
        && (this.options.baseTools ?? BUILTIN_TOOLS).some(tool => tool.name === 'RunCommand')
        && (!this.options.promptContext.subagent || this.options.promptContext.subagent.toolNames.includes('RunCommand')),
    }
  }

  private async refreshSubagentCatalog(signal?: AbortSignal): Promise<void> {
    const load = this.options.loadSubagentCatalog
    const ssh = this.options.ssh
    const primary = ssh?.current()
    if (ssh && primary && !ssh.connected(primary)) return
    if (!load || this.options.promptContext.discussion || this.options.promptContext.subagent || this.protocolRound) {
      this.subagentCatalog = null
      return
    }
    const snapshot = await load(signal)
    signal?.throwIfAborted()
    if (ssh && primary && (primary.target !== ssh.current().target || !ssh.connected(primary))) return
    const diagnostics = JSON.stringify(snapshot.diagnostics) === JSON.stringify(this.subagentCatalog?.diagnostics)
      ? [] : snapshot.diagnostics
    for (const diagnostic of diagnostics) {
      this.options.emit({
        type: 'error',
        message: `子代理定义不可用：${diagnostic.path}：${diagnostic.message}`,
        recoverable: true,
      })
    }
    this.subagentCatalog = snapshot
  }

  abort(reason: TurnAbortReason = 'user-cancel', context?: TurnInterruptionContext): void {
    this.pauseQueuedInputs()
    if (context?.interruptedSubagents.length && (this.running || this.activeTurn)) {
      this.turnInterruptionContext = {
        interruptedSubagents: context.interruptedSubagents.map((subagent) => ({ ...subagent })),
      }
    }
    if (this.opAbort) this.opAbort.abort(reason)
    else if (this.running) this.abortRequestedDuringFinalization = true
    this.taskNotifications = this.taskNotifications.filter(item => !('activationId' in item.notification))
    this.wakeRunLoop()
  }

  private pauseQueuedInputs(): void {
    this.queueAutoDrain = false
    for (const item of this.queue) item.urgent = false
  }

  /** 协商任务只在执行期间接管队列；空闲后归还 Main，切换模式无需重建输入。 */
  takePendingUserInputs(): QueuedMessage[] {
    if (this.isBusy) throw new Error('Agent 工作中，不能移交排队输入')
    this.queueAutoDrain = false
    return this.queue.splice(0)
  }

  retainPendingUserInputs(inputs: readonly QueuedMessage[]): void {
    if (this.isBusy) throw new Error('Agent 工作中，不能归还排队输入')
    this.queue.push(...inputs)
    const order = new Map(this.options.sessionRecorder?.pendingUserInputs.map((input, index) => [input.id, index]))
    this.queue.sort((a, b) => (order.get(a.id) ?? order.size) - (order.get(b.id) ?? order.size))
    this.pauseQueuedInputs()
  }

  private takeQueuedMessage(id: string): { message: QueuedMessage; index: number } | null {
    const index = this.queue.findIndex((message) => message.id === id)
    if (index < 0) return null
    const [message] = this.queue.splice(index, 1)
    if (!message) return null
    return { message, index }
  }

  private putQueuedMessageBack(queued: { message: QueuedMessage; index: number }): void {
    this.queue.splice(Math.min(queued.index, this.queue.length), 0, queued.message)
  }

  private drainTaskNotifications(extraInputs: readonly ModelMessage[] = []): QueuedTaskNotification[] {
    const start = findTrailingTurnInputBatchStart(this.messages)
    const unconsumed = start === null ? [] : this.messages.slice(start)
    let budget = compactTailBudget(this.currentModelSelection().model.capabilities)
      - estimateMessagesTokens(unconsumed)
      - estimateMessagesTokens(extraInputs)
    const drained: QueuedTaskNotification[] = []
    while (this.taskNotifications.length) {
      const next = this.taskNotifications[0]!
      if ('activationId' in next.notification) {
        // 先完整交付能放下的结果；本批已有消息时把下一份留到模型消费之后。
        if (estimateMessageTokens(next.message) > budget) {
          if (drained.length || unconsumed.some(message => isSubagentSettlementText(modelMessageText(message)))) break
          if (budget < estimateMessageTokens(createSubagentSettlementMessage({ ...next.notification, resultText: '' })) + 64) break
          next.message = createSubagentSettlementMessage(next.notification, budget)
        }
      }
      budget -= estimateMessageTokens(next.message)
      drained.push(this.taskNotifications.shift()!)
    }
    return drained
  }

  private async loadPendingSubagentResults(): Promise<void> {
    // 持久结果按需预取，内存不驻留整个历史的结果正文。
    while (this.pendingSubagentResults && this.taskNotifications.length < 8) {
      const next = await this.pendingSubagentResults.next()
      if (next.done) this.pendingSubagentResults = null
      else this.handleSubagentSettlement(next.value)
      if (this.opAbort?.signal.aborted) break
    }
  }

  private async releaseSubagentResults(): Promise<void> {
    this.taskNotifications = this.taskNotifications.filter(item => !('activationId' in item.notification))
    await this.pendingSubagentResults?.return?.()
    this.pendingSubagentResults = null
    this.deliveredSubagentActivations.clear()
  }

  private hasPendingMessages(): boolean {
    return this.queue.length > 0 || this.taskNotifications.length > 0
  }

  private hasRunnablePendingMessages(): boolean {
    return (this.queueAutoDrain && this.queue.length > 0)
      || (this.taskNotifications.some(item => !('activationId' in item.notification)) && !hasPendingUserQuestion(this.messages))
  }

  private hasMidTurnInput(): boolean {
    return this.taskNotifications.length > 0 || this.queue.some((item) => item.urgent)
  }

  private startPendingTurn(): Promise<StopReason> {
    // 收尾期间收到的立即插话已无法进入上一回合，优先交付该条。
    const index = this.queue.findIndex((item) => item.urgent)
    const [next] = this.queueAutoDrain ? this.queue.splice(Math.max(0, index), 1) : []
    const input = next ? [createUserInputMessage(next)] : []
    const notifications = this.drainTaskNotifications(input)
    return this.startTurn(
      [
        ...input,
        ...notifications.map((item) => item.message),
      ],
      next ? [next] : [],
      undefined,
      next?.skills,
      notifications,
      next ? 'user' : 'notification',
    )
  }

  private resolveIdleWaiters(): void {
    if (this.isBusy) return
    for (const resolve of this.idleWaiters) resolve()
    this.idleWaiters.clear()
  }

  private wakeRunLoop(): void {
    this.runLoopWake?.()
  }

  /** 等待用户插话或内部终态；注册后再次检查，封住检查与订阅之间的竞态。 */
  private waitForRunLoopWake(abortSignal: AbortSignal): Promise<void> {
    if (this.hasMidTurnInput() || abortSignal.aborted) return Promise.resolve()
    if (this.runLoopWake) throw new Error('runLoop 已经在等待唤醒')
    return new Promise((resolve) => {
      let settled = false
      const finish = () => {
        if (settled) return
        settled = true
        abortSignal.removeEventListener('abort', finish)
        if (this.runLoopWake === finish) this.runLoopWake = null
        resolve()
      }
      this.runLoopWake = finish
      abortSignal.addEventListener('abort', finish, { once: true })
      if (this.hasMidTurnInput() || abortSignal.aborted) finish()
    })
  }

  private async subagentTurnState(turnId: string, inherited?: ReadonlySet<string>): Promise<SubagentTurnState | null> {
    const load = this.options.getSubagentTurnState
    if (!load || this.options.promptContext.discussion || this.options.promptContext.subagent) {
      return null
    }
    const state = subagentTurnStateSchema.parse(await load(turnId, inherited))
    if (state.parentTurnId !== turnId) throw new Error('子代理 turn 状态归属不匹配')
    if (state.activations.length === 0) return null
    return {
      ...state,
      activations: state.activations.map((activation) =>
        activation.outcome !== undefined
          && this.deliveredSubagentActivations.has(activation.activationId)
          ? { ...activation, settlement: 'delivered' as const }
          : activation),
    }
  }

  private rememberDeliveredSubagentNotifications(
    notifications: readonly QueuedTaskNotification[],
  ): void {
    for (const item of notifications) {
      const notification = item.notification
      if ('activationId' in notification) {
        this.deliveredSubagentActivations.add(notification.activationId)
      }
    }
  }

  private emitQuestionReplies(messages: readonly ConversationMessage[]): void {
    for (const message of messages) {
      if (message.role === 'user' && message.whycode?.questionReply) {
        this.options.emit({ type: 'user-question-resolved', resolutions: message.whycode.questionReply })
      }
    }
  }

  /** 步骤间注入真实用户消息；其语义由模型结合当前计划状态自行判断。 */
  private async injectQueuedMidTurn(ending = false): Promise<void> {
    const ready = (item: QueuedMessage) => ending ? Boolean(item.questionReply) : item.urgent
    const drained = this.queue.filter(ready)
    if (drained.length) this.queue = this.queue.filter(item => !ready(item))
    const notifications = ending ? [] : this.drainTaskNotifications(drained.map(createUserInputMessage))
    const injected: ModelMessage[] = [
      ...drained.map(item => {
        const message = createUserInputMessage(item)
        const root = this.messages[latestUserTurnIndex(this.messages)]
        return withUserTurn(message, root ? userTurn(root)!.id : this.activeTurn!.id, false)
      }),
      ...notifications.map((item) => item.message),
    ]
    if (injected.length > 0 && this.activeTurn) {
      this.activeTurn.delivering = drained
      try {
        await this.persistRequired(
          (recorder) => recorder.recordStep(
            this.activeTurn!.id,
            injected,
            undefined,
            {
              attachments: drained.flatMap((item) => item.attachments),
              deliveredInputIds: drained.filter((item) => item.persisted).map((item) => item.id),
            },
          ),
          '确认排队输入送达',
        )
      } catch (error) {
        this.activeTurn.delivering = []
        this.queue = [...drained, ...this.queue]
        this.taskNotifications = [...notifications, ...this.taskNotifications]
        throw error
      }
      this.messages.push(...injected)
      this.emitQuestionReplies(injected)
      for (const item of drained) this.activatePdfAttachments(item.pdfAttachments)
      this.rememberDeliveredSubagentNotifications(notifications)
      await this.confirmNotificationsDelivered(notifications, this.activeTurn.id)
      this.skillTurn.add(drained.flatMap((item) => item.skills))
      this.activeTurn.delivering = []
      for (const item of drained) this.options.emit({ type: 'message-injected', ...queuedUserMessage(item) })
    }
  }

  /** 当前 turn 只消费立即插话和内部通知，普通排队请求留到回合结束。 */
  private async runLoop(
    initialMessages: ModelMessage[],
    abortSignal: AbortSignal,
    deliveredInputs: readonly QueuedMessage[] = [],
    rootInputId?: string,
    skills: readonly ActivatedSkill[] = [],
    initialTaskNotifications: readonly QueuedTaskNotification[] = [],
    inputSource: 'user' | 'internal' | 'notification' = 'user',
  ): Promise<StopReason> {
    const { emit } = this.options
    this.abortRequestedDuringFinalization = false
    this.turnInterruptionContext = null
    this.activeSubagentTurnState = null
    this.deliveredSubagentActivations.clear()
    // 只在用户请求及其协商执行阶段接手。固定激活 ID，避免子代理结束后、结果交付前退出等待。
    const resumeSubagents = inputSource !== 'notification' && !this.protocolRound
      && !this.options.promptContext.discussion && !this.options.promptContext.subagent
    const inheritedActivations = resumeSubagents ? this.options.runningSubagentActivationIds?.() : undefined
    this.pendingSubagentResults = resumeSubagents
      ? this.options.pendingSubagentSettlements?.()[Symbol.asyncIterator]() ?? null
      : null
    const turnId = crypto.randomUUID()
    const initialMessageCount = this.messages.length
    if (inputSource === 'user') {
      const notificationMessages = new Set(initialTaskNotifications.map(item => item.message))
      let startsUserTurn = true
      initialMessages = initialMessages.map(message => {
        if (message.role !== 'user' || notificationMessages.has(message)) return message
        const tagged = withUserTurn(message, turnId, startsUserTurn)
        startsUserTurn = false
        return tagged
      })
      if (rootInputId && this.options.promptContext.subagent && this.queue.length) {
        // 显式继续子代理时，之前已接受但未送达的指示按原顺序置于新要求之前。
        const retained = this.queue.splice(0)
        const previous = this.messages[latestUserTurnIndex(this.messages)]
        const previousId = previous && userTurn(previous)?.id
        initialMessages = [
          ...retained.map(input => withUserTurn(createUserInputMessage(input), previousId ?? turnId, false)),
          ...initialMessages,
        ]
        deliveredInputs = [...retained, ...deliveredInputs]
      }
    }
    // 先写稳回合和输入，再读取工作区；准备失败也必须有可恢复、可编辑的终态。
    this.activeTurn = {
      id: turnId, fromNotification: inputSource === 'notification', fileChanges: new Map(), delivering: deliveredInputs,
    }
    this.messages.push(...initialMessages)
    try {
      await this.persistRequired(
        (recorder) => recorder.recordTurnStart(
          turnId,
          initialMessages,
          deliveredInputs.filter((input) => input.persisted).map((input) => input.id),
          rootInputId,
          skills,
        ),
        '提交回合起点',
      )
    } catch (error) {
      this.messages.length = initialMessageCount
      this.rebuildActivePdfAttachments()
      if (deliveredInputs.length > 0) this.queue = [...deliveredInputs, ...this.queue]
      if (initialTaskNotifications.length > 0) {
        this.taskNotifications = [...initialTaskNotifications, ...this.taskNotifications]
      }
      this.activeTurn = null
      this.opAbort = null
      this.running = false
      this.pauseQueuedInputs()
      this.activeSubagentTurnState = null
      await this.releaseSubagentResults()
      this.skillTurn.finish()
      this.emitContextUsage()
      this.abortRequestedDuringFinalization = false
      this.turnInterruptionContext = null
      emit({
        type: 'error',
        message: error instanceof Error ? error.message : String(error),
        recoverable: true,
      })
      if (!this.terminalStatusManaged) emit({ type: 'agent-status', status: 'error' })
      this.resolveIdleWaiters()
      return 'error'
    }
    this.emitQuestionReplies(initialMessages)
    for (const item of deliveredInputs) this.activatePdfAttachments(item.pdfAttachments)
    this.rememberDeliveredSubagentNotifications(initialTaskNotifications)
    await this.confirmNotificationsDelivered(initialTaskNotifications, turnId)
    this.activeTurn.delivering = []
    for (const [index, item] of deliveredInputs.entries()) {
      emit({ type: 'message-injected', ...queuedUserMessage(item), startsTurn: inputSource === 'user' && !rootInputId && index === 0 })
    }

    emit({ type: 'turn-start', turnId })
    emit({ type: 'agent-status', status: 'working' })

    let stopReason: StopReason = 'completed'
    let endedByTool = false
    const maxSteps = this.options.promptContext.discussion || this.protocolRound
      ? BOUNDED_MAX_STEPS
      : null
    const usage: UsageInfo = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, costUsd: 0 }

    try {
      let steps = 0
      let finishedNaturally = false
      while (maxSteps === null || steps < maxSteps) {
        abortSignal.throwIfAborted()
        await this.refreshWorkspaceContext(abortSignal, steps === 0 ? skills : undefined)
        abortSignal.throwIfAborted()
        await this.skillTurn.prepare(this.options.prepareSkillRuntime, this.skillRuntimeContext(abortSignal))
        await this.loadPendingSubagentResults()
        if (this.hasMidTurnInput()) {
          await this.injectQueuedMidTurn()
          await this.skillTurn.prepare(this.options.prepareSkillRuntime, this.skillRuntimeContext(abortSignal))
        }
        const subagentState = await this.subagentTurnState(turnId, inheritedActivations)
        this.activeSubagentTurnState = subagentState
        steps++
        if (maxSteps !== null && steps === maxSteps - FINALIZATION_RESERVE_STEPS) {
          await this.injectStepLimitReminder()
        }
        const step = await this.runOneStep(usage, abortSignal)
        if (step.endedByTool) {
          if (abortSignal.aborted) this.abortRequestedDuringFinalization = true
          endedByTool = true
          stopReason = 'completed'
          break
        }
        // 在本步工具结果收齐后、下一次模型请求前处理待注入消息，见 docs/sessions/input.md。
        if (abortSignal.aborted && this.hasPendingMessages()) {
          if (
            !step.hadToolCalls
            && !hasOutstandingSubagentActivations(subagentState)
          ) {
            this.abortRequestedDuringFinalization = true
            stopReason = 'completed'
            finishedNaturally = true
          } else {
            stopReason = 'aborted'
          }
          break
        }
        await this.loadPendingSubagentResults()
        if (this.hasMidTurnInput()) {
          await this.injectQueuedMidTurn()
          continue // 有新消息注入时，即使模型没调工具也要续一步来回应
        }
        if (abortSignal.aborted && step.hadToolCalls) {
          stopReason = 'aborted'
          break
        }
        if (!step.hadToolCalls) {
          if (abortSignal.aborted) {
            stopReason = 'aborted'
            break
          }
          const latestSubagentState = await this.subagentTurnState(turnId, inheritedActivations)
          this.activeSubagentTurnState = latestSubagentState
          if (hasOutstandingSubagentActivations(latestSubagentState)) {
            await this.waitForRunLoopWake(abortSignal)
            if (abortSignal.aborted) {
              stopReason = 'aborted'
              break
            }
            continue
          }
          if (!this.protocolRound && !this.options.promptContext.discussion && hasPendingUserQuestion(this.messages)) {
            stopReason = 'waiting-user'
            break
          }
          finishedNaturally = true
          break
        }
      }
      if (
        stopReason === 'completed' &&
        maxSteps !== null &&
        steps >= maxSteps &&
        !endedByTool &&
        !finishedNaturally
      ) {
        stopReason = 'max-turns'
        emit({
          type: 'error',
          message: `当前协商回合已达到 ${maxSteps} 步安全上限，可能尚未完成。`,
          recoverable: true,
        })
      }
    } catch (error) {
      if (abortSignal.aborted) {
        stopReason = 'aborted'
      } else {
        stopReason = 'error'
        emit({
          type: 'error',
          message: error instanceof Error ? error.message : String(error),
          recoverable: true,
        })
      }
    }

    // 循环已产生稳定终态；后续短暂持久化窗口不再接受“停止”去回滚已提交 step。
    this.opAbort = null
    // 已收下的提问回答在工具全部退出后记入原回合。停止或失败时只提交输入，不再启动模型请求。
    if ((stopReason === 'aborted' || stopReason === 'error') && !this.persistenceFailed && this.queue.some(item => item.questionReply)) {
      try { await this.injectQueuedMidTurn(true) }
      catch (error) {
        emit({ type: 'error', message: error instanceof Error ? error.message : String(error), recoverable: true })
      }
    }
    if (stopReason === 'aborted') {
      const interruptionReason = turnAbortReason(abortSignal)
      const marker = createTurnAbortedMessage(interruptionReason, this.turnInterruptionContext ?? undefined)
      this.messages.push(marker)
      await this.persist(recorder => recorder.recordStep(turnId, [marker]))
    }
    try { await this.options.browser?.finishTurn(turnId) }
    catch (error) {
      emit({ type: 'error', message: `浏览器收尾失败：${error instanceof Error ? error.message : String(error)}`, recoverable: true })
      if (stopReason !== 'aborted') stopReason = 'error'
    }
    finally { this.browserTurn.finish() }
    await this.persist((recorder) => recorder.recordTurnEnd(turnId, stopReason))
    this.activeTurn = null
    this.opAbort = null
    this.activeSubagentTurnState = null
    await this.releaseSubagentResults()
    this.turnInterruptionContext = null
    this.skillTurn.finish()

    this.emitContextUsage()
    emit({ type: 'turn-end', turnId, usage, stopReason })

    // 收尾持久化窗口进入的消息也必须有确定归宿；普通 Main 作为新 turn 接续。
    if (
      this.hasRunnablePendingMessages()
      && (stopReason === 'completed' || (stopReason === 'waiting-user' && this.queue.some(item => item.questionReply && item.urgent)))
      && !this.protocolRound
      && !this.terminalStatusManaged
      && !this.abortRequestedDuringFinalization
      && !this.persistenceFailed
    ) {
      if (this.queueAutoDrain && this.queue.length > 0) this.options.onQueuedTurnStart?.()
      return this.startPendingTurn()
    }

    if (
      this.activeModelSelection
      && this.options.model.id !== this.activeModelSelection.model.id
    ) {
      this.activeModelSelection = null
      await this.initializeContextUsage()
    }
    this.running = false
    this.abortRequestedDuringFinalization = false
    // 协商队列由协调器接管，移交前保留收尾期间收到的立即发送优先级。
    if (!this.terminalStatusManaged) {
      this.pauseQueuedInputs()
      emit({ type: 'agent-status', status: stopReason === 'error' ? 'error' : 'idle' })
    }
    this.resolveIdleWaiters()
    return stopReason
  }

  private async confirmNotificationsDelivered(
    notifications: readonly QueuedTaskNotification[],
    turnId: string,
  ): Promise<void> {
    for (const notification of notifications) {
      try {
        await notification.onDelivered?.(turnId)
      } catch (error) {
        this.options.emit({
          type: 'error',
          message: `内部任务终态交接确认失败：${error instanceof Error ? error.message : String(error)}`,
          recoverable: true,
        })
      }
    }
  }

  /** 给模型预留收尾窗口，避免一直扩展探索直到安全上限才突然停止。 */
  private async injectStepLimitReminder(): Promise<void> {
    const reminder: ModelMessage = {
      role: 'user',
      content: [
        '<system-reminder>',
        `当前协商回合还剩 ${FINALIZATION_RESERVE_STEPS + 1} 次模型请求即达到安全上限。`,
        '请停止扩展性探索，只做必要收尾；能完成时立即给出完整结论，协议阶段则立即提交正式协议输出。',
        '</system-reminder>',
      ].join('\n'),
    }
    this.messages.push(reminder)
    if (this.activeTurn) {
      await this.persist((recorder) => recorder.recordStep(this.activeTurn!.id, [reminder]))
    }
  }

  async compactNow(startedCompactionId?: string): Promise<void> {
    const { emit } = this.options
    if (this.isBusy || this.messages.length < 2) {
      const reason = this.isBusy ? 'Agent 工作中，请先停止再压缩' : '对话太短，无需压缩'
      if (startedCompactionId) {
        emit({ type: 'context-compaction', compactionId: startedCompactionId, status: 'failed', reason })
        if (!this.isBusy) emit({ type: 'agent-status', status: 'idle' })
      } else emit({ type: 'error', message: reason, recoverable: true })
      return
    }
    this.compacting = true
    this.activeModelSelection = this.snapshotModelSelection()
    this.opAbort = new AbortController()
    const signal = this.opAbort.signal
    const compactionId = startedCompactionId ?? randomUUID()
    let completed = false
    let reason = '当前没有可压缩的对话历史'
    if (!startedCompactionId) {
      emit({ type: 'agent-status', status: 'working' })
      emit({ type: 'context-compaction', compactionId, status: 'running' })
    }
    try {
      const preTokens = this.measureContext().usedTokens
      await this.commitProjectInstructions(await this.readProjectInstructions(signal))
      const currentTools = (ssh?: SshStep) => toolsForModel(this.buildToolSet(signal, { emit, ssh },
        this.options.mcpRuntime?.toolDefinitions(this.messages) ?? []))
      completed = await this.runFullCompaction('manual', signal, currentTools(this.sshStep()), async (messages) => {
        const ssh = this.options.ssh && new SshStep(this.options.ssh, this.sshBaseline, true)
        if (ssh) {
          this.contextOverhead = await estimateRequestContextOverhead(this.systemPrompt(ssh), currentTools(ssh), this.options.customSystemPrompt)
        }
        const context = this.measureContext(messages, undefined, ssh)
        await this.commitCompaction(messages, signal, {
          type: 'context-compacted', level: 'full', compactionId, preTokens, postTokens: context.usedTokens,
        }, ssh?.baseline)
        this.emitContextUsage(context)
        return true
      }, compactionId) ?? false
    } catch (error) {
      if (error instanceof SummaryError || error instanceof ModelRequestError) {
        reason = summaryFailureReason(error)
      } else {
        reason = '无法准备或保存压缩记录'
        if (!signal.aborted) emit({
          type: 'error', message: `压缩失败：${error instanceof Error ? error.message : String(error)}`, recoverable: true,
        })
      }
    } finally {
      const modelChanged = this.options.model.id !== this.activeModelSelection.model.id
      this.activeModelSelection = null
      if (modelChanged) await this.initializeContextUsage()
    }
    if (!completed) emit(signal.aborted
      ? { type: 'context-compaction', compactionId, status: 'stopped' }
      : { type: 'context-compaction', compactionId, status: 'failed', reason })
    this.compacting = false
    this.opAbort = null

    // 仅接续用户在本次操作期间明确提交的工作；旧的暂停队列不会因压缩而启动。
    if (!signal.aborted && completed && this.hasRunnablePendingMessages()) {
      await this.startPendingTurn()
      return
    }
    this.pauseQueuedInputs()
    emit({ type: 'agent-status', status: 'idle' })
    this.resolveIdleWaiters()
  }

  /** 以最终请求的计量检查压缩；供应商明确超限时允许绕过估算阈值。 */
  private async compactIfNeeded(
    prepared: PreparedRequestContext,
    abortSignal: AbortSignal,
    force: boolean,
    tools: ToolSet | undefined,
    refreshSshTools: (ssh: SshStep) => ToolSet | undefined,
  ): Promise<PreparedRequestContext> {
    const { model, autoCompact } = this.currentModelSelection()
    const threshold = autoCompactThreshold(model.capabilities)
    const activeContextTokens = this.skillTurn.injectedContextTokenEstimate() + this.browserTurn.tokenEstimate()
    if (activeContextTokens >= threshold) {
      throw new Error(
        `当前活动指引（Skill、Browser）约 ${activeContextTokens} tokens，超过该模型单次任务的上下文预算；请减少 Skill 内容或选择上下文更大的模型`,
      )
    }
    if (!force && (prepared.usedTokens < threshold || autoCompact.attemptsLeft === 0)) {
      return prepared
    }

    const tryMicrocompact = async (keepRecentTokens: number) => {
      const messages = proposeMicrocompaction(this.messages, keepRecentTokens)
      if (!messages) return null
      const candidate = await this.prepareRequestContext(abortSignal, tools, prepared.ssh, messages)
      // 历史改写会撤销部分用量基线，前后都按同一口径估算实际发送的消息。
      const savings = -estimateMessageTokenDelta(prepared.messages, candidate.messages)
      if (savings < MIN_MICROCOMPACT_SAVINGS) return null
      return this.commitAutoCompaction('micro', prepared, candidate, abortSignal, messages)
    }
    const micro = await tryMicrocompact(compactTailBudget(model.capabilities))
    if (micro && micro.usedTokens < threshold) {
      autoCompact.attemptsLeft = MAX_COMPACT_FAILURES
      return micro
    }

    const request = micro ?? prepared
    const compacted = await this.runFullCompaction('auto', abortSignal, tools, async (messages, id) => {
      // 摘要生成期间也能增删成员。新的前缀、工具 schema 和执行范围必须来自同一份选择。
      const ssh = this.options.ssh && new SshStep(this.options.ssh, this.sshBaseline, true)
      const candidate = await this.prepareRequestContext(abortSignal, ssh ? refreshSshTools(ssh) : tools, ssh, messages)
      if (estimateMessageTokenDelta(request.messages, candidate.messages) >= 0) {
        throw new Error('压缩后的原始用户输入、保留尾部与必要上下文仍无法缩小请求；请减少附件或选择更大的上下文')
      }
      return this.commitAutoCompaction('full', request, candidate, abortSignal, messages, id)
    })
    if (compacted) return compacted
    // 只有供应商已经拒绝请求且保留尾部无法缩小时，才允许剪短近期工具结果。
    if (force && !micro) {
      const recovered = await tryMicrocompact(0)
      if (recovered) {
        autoCompact.attemptsLeft = MAX_COMPACT_FAILURES
        return recovered
      }
    }
    this.recordAutoCompactFailure(autoCompact)
    return request
  }

  private async runFullCompaction<T>(
    mode: 'auto' | 'manual', abortSignal: AbortSignal, tools: ToolSet | undefined,
    commit: (messages: ModelMessage[], compactionId: string) => Promise<T>,
    compactionId: string = randomUUID(),
  ): Promise<T | null> {
    const { emit } = this.options
    let inProgress = false
    let committing = false
    const { model, autoCompact } = this.currentModelSelection()
    try {
      const result = await compactMessages({
        model: this.createLanguageModel(), messages: this.messages, capabilities: model.capabilities,
        abortSignal, mode, tools,
        taskContext: this.taskPlan?.compactContext(),
        pdfAttachments: this.sessionPdfAttachments(),
        prepareMessagesForModel: messages => this.messagesForCurrentModel(this.projectModelInputs(messages, 'ordinary'), tools, abortSignal),
        providerOptions: this.requestProviderOptions(),
        onSummaryRequest: () => {
          if (mode === 'manual' || inProgress) return
          inProgress = true
          emit({ type: 'context-compaction', compactionId, status: 'running' })
        },
        onDiagnostic: details => this.options.onSummaryDiagnostic?.({ ...details, compactionId, modelId: model.id }),
        onRetry: retry => emit({ type: 'model-request-retry', ...retry }),
      })
      if (!result.summaryText) return null
      committing = true
      const value = await commit(await this.prepareCompactedMessages(result.messages, abortSignal), compactionId)
      autoCompact.attemptsLeft = MAX_COMPACT_FAILURES
      return value
    } catch (error) {
      if (!abortSignal.aborted && error instanceof SummaryOutputLimitError) {
        autoCompact.attemptsLeft = 0
      }
      if (mode === 'manual') throw error
      if (abortSignal.aborted) {
        if (inProgress) emit({ type: 'context-compaction', compactionId, status: 'stopped' })
        throw error
      }
      emit({
        type: 'context-compaction', compactionId, status: 'failed',
        reason: committing ? '无法应用压缩结果' : summaryFailureReason(error),
      })
      // 摘要失败仍可使用原请求。候选校验或快照提交失败必须中止。
      if (committing) throw error
      return null
    }
  }

  /** 重建权威上下文，快照提交后才替换活动历史。 */
  private async prepareCompactedMessages(
    compacted: ModelMessage[],
    abortSignal: AbortSignal,
  ): Promise<ModelMessage[]> {
    const project = await this.refreshWorkspaceContext(abortSignal, undefined, true)
    abortSignal.throwIfAborted()
    const messages = applyProjectInstructions(
      carryMcpToolState(this.messages, compacted), project?.message ?? null,
    )
    return rebuildSubagentCatalog(messages.filter(message => !isServerUpdate(message)), this.subagentCatalog, !!this.sshStep()?.baseline)
  }

  private async commitAutoCompaction(
    level: 'micro' | 'full',
    previous: PreparedRequestContext,
    request: PreparedRequestContext,
    abortSignal: AbortSignal,
    messages: ModelMessage[],
    compactionId?: string,
  ): Promise<PreparedRequestContext> {
    await this.commitCompaction(messages, abortSignal, {
      type: 'context-compacted', level, compactionId, preTokens: previous.usedTokens, postTokens: request.usedTokens,
    }, level === 'full' ? request.ssh?.baseline : undefined)
    this.emitContextUsage(request)
    return request
  }

  private async commitCompaction(
    messages: ModelMessage[], abortSignal: AbortSignal, event: Extract<CoreEvent, { type: 'context-compacted' }>,
    sshBaseline?: readonly SshServer[],
  ): Promise<void> {
    abortSignal.throwIfAborted()
    await this.persistRequired((recorder) =>
      recorder.recordSnapshot('compact', messages, this.activeTurn?.id, this.taskPlan?.stateSnapshot, event, sshBaseline),
      '保存上下文压缩',
    )
    if (sshBaseline) this.sshBaseline = sshBaseline
    carryPendingQuestions(messages, this.messages)
    this.messages = messages
    this.rebuildActivePdfAttachments()
    this.options.emit(event)
  }

  private recordAutoCompactFailure(autoCompact: TurnModelSelection['autoCompact']): void {
    if (autoCompact.attemptsLeft === 0) return
    autoCompact.attemptsLeft--
    if (autoCompact.attemptsLeft !== 0) return
    this.options.emit({
      type: 'error',
      message: '自动压缩连续失败，已暂停自动重试。可手动压缩或切换模型。',
      recoverable: true,
    })
  }

  private measureContext(
    history = this.messages,
    request?: { projected: ModelMessage[]; messages: ModelMessage[] },
    ssh?: SshStep,
  ) {
    const projected = request?.projected ?? this.projectMainContext(history, 'idle', ssh ?? this.sshStep())
    const baseline = retainedTokenBaseline(history, this.currentModelSelection().model.id)
    const fallbackOverheadTokens = this.contextOverhead
      ? this.contextOverhead.systemPromptTokens + this.contextOverhead.toolTokens
      : 0
    const rawEstimate = estimateContextTokens(history, baseline, fallbackOverheadTokens)
    const projectionDelta = estimateMessageTokenDelta(history, projected)
    // 图片、PDF 和协议适配只补计相对逻辑投影的差额，避免重复计量活动 Skill 等正文。
    const requestProjectionDelta = request
      ? projectionDelta + estimateMessageTokenDelta(projected, request.messages)
      : projectionDelta
    const baselineProjection = request ? baseline?.requestProjectionDelta : baseline?.projectionDelta
    const usedTokens = Math.max(
      0,
      rawEstimate + requestProjectionDelta - (baselineProjection ?? 0)
        + (baseline ? fallbackOverheadTokens - baseline.overheadTokens : 0),
    )
    return { messages: request?.messages ?? projected, usedTokens, projectionDelta, requestProjectionDelta }
  }

  private projectModelInputs(messages: readonly ModelMessage[], purpose: ConversationPurpose, ssh = this.sshStep()): ModelMessage[] {
    const projected = ssh?.baseline
      ? projectSshInstructions(messages, ssh.baseline.map(member => ssh.workspace.scratch(member).workingDir)) : messages
    const files = projectFileReferences(projected, this.options.promptContext.scratch?.workingDir, ssh && (key => {
      const member = ssh.members.find(server => serverViewKey(server) === key)
      return member && { server: ssh.baseline ? member.label : undefined, scratch: ssh.workspace.scratch(member).workingDir }
    }))
    return projectTurnInterruptions(files, purpose)
  }

  private projectActiveContext(messages: readonly ModelMessage[], ssh?: SshStep): ModelMessage[] {
    const history = withoutMcpToolState(projectSubagentCatalog(messages))
    const withPdfs = this.pdfAttachments.size ? projectCompactPdfReferences(history, this.pdfAttachments.values()) : history
    return this.projectModelInputs(this.browserTurn.project(this.skillTurn.project(withPdfs)),
      this.activeTurn?.fromNotification ? 'notification' : 'ordinary', ssh)
  }

  private projectMainContext(messages: readonly ModelMessage[], mode: 'idle' | 'request', ssh?: SshStep): ModelMessage[] {
    const servers = mode === 'idle' ? this.serverReminder(ssh, messages) : null
    // 正式请求已把目录更新纳入待提交的提醒。
    const catalogReminder = mode === 'idle' && this.subagentCatalog
      ? subagentCatalogUpdate(messages, this.subagentCatalog, !!ssh?.baseline) : null
    const subagentMessage = this.activeSubagentTurnState
      ? createSubagentTurnStateMessage(this.activeSubagentTurnState) : null
    if (!catalogReminder && !subagentMessage && !servers) return this.projectActiveContext(messages, ssh)
    return this.projectActiveContext([
      ...messages,
      ...(servers ? [servers] : []),
      ...(catalogReminder ? [catalogReminder] : []),
      ...(subagentMessage ? [subagentMessage] : []),
    ], ssh)
  }

  private async prepareRequestContext(
    abortSignal: AbortSignal, tools: ToolSet | undefined, ssh: SshStep | undefined, history = this.messages,
  ): Promise<PreparedRequestContext> {
    abortSignal.throwIfAborted()
    const system = this.systemPrompt(ssh)
    this.contextOverhead = await estimateRequestContextOverhead(system, tools, this.options.customSystemPrompt)
    const subagentCatalogReminder = this.subagentCatalog
      ? subagentCatalogUpdate(history, this.subagentCatalog, !!ssh?.baseline) : null
    const planReminder = this.taskPlan && !this.protocolRound && !this.options.promptContext.discussion
      ? this.taskPlan.progressReminder(history) : null
    const reminders = [this.serverReminder(ssh, history), subagentCatalogReminder, currentDateReminder(history, new Date()), planReminder]
      .filter((message): message is ModelMessage => message !== null)
    const persistentMessages = [...history, ...reminders]
    const projected = this.projectMainContext(persistentMessages, 'request', ssh)
    const messages = await this.messagesForCurrentModel(projected, tools, abortSignal)
    abortSignal.throwIfAborted()
    return { system, ssh, reminders, ...this.measureContext(persistentMessages, { projected, messages }) }
  }

  private emitContextUsage(context?: Pick<PreparedRequestContext, 'messages' | 'usedTokens'>): void {
    if (
      this.activeModelSelection
      && this.options.model.id !== this.activeModelSelection.model.id
    ) {
      this.options.emit({ type: 'context-usage', usage: null })
      return
    }
    if (!this.contextOverhead) {
      this.options.emit({ type: 'context-usage', usage: null })
      return
    }
    const { usedTokens, messages } = context ?? this.measureContext()
    const capabilities = this.currentModelSelection().model.capabilities
    this.options.emit({
      type: 'context-usage',
      usage: {
        usedTokens,
        contextWindow: capabilities.contextWindow,
        autoCompactThreshold: autoCompactThreshold(capabilities),
        ...contextUsageBreakdown(usedTokens, this.contextOverhead, messages),
      },
    })
  }

  private async messagesForCurrentModel(
    modelMessages: ModelMessage[],
    tools: ToolSet | undefined,
    signal: AbortSignal,
  ): Promise<ModelMessage[]> {
    const model = this.currentModelSelection().model
    const supportsImages = model.capabilities.supportsImageInput
    const withPdfPages = supportsImages
      && this.options.pdfProcessor
      && this.options.sessionRecorder
      ? await inlineSmallPdfMessages(
          modelMessages,
          [...this.pdfAttachments.values()],
          this.options.sessionRecorder.attachmentDirectory,
          this.options.pdfProcessor,
          signal,
          recentUserPdfIds(this.messages),
          this.imageAttachments,
        )
      : modelMessages
    const withImages = await messagesForModel(
      stripConversationMetadata(withPdfPages),
      supportsImages,
      this.options.sessionRecorder?.attachmentDirectory,
      this.sessionImageAttachments(),
      signal,
      Boolean(tools?.[ANALYZE_IMAGE_TOOL_NAME]),
    )
    return adaptMessagesForProvider(withImages, model.protocol)
  }

  private sessionImageAttachments(): ImageAttachment[] {
    return [...this.imageAttachments.values()]
  }

  private sessionPdfAttachments(): PdfAttachment[] {
    return [...this.pdfAttachments.values()].filter((attachment) =>
      this.activePdfAttachmentIds.has(attachment.id))
  }

  private pdfPageImage(pdf: PdfAttachment, pageNumber: number): ImageAttachment | null {
    for (const image of this.imageAttachments.values()) {
      if (
        image.source?.kind === 'pdf-page'
        && image.source.pdfAttachmentId === pdf.id
        && image.source.pdfSha256 === pdf.sha256
        && image.source.pageNumber === pageNumber
      ) return image
    }
    return null
  }

  /** 未提交的模型响应可复用已提交上下文重试，不重放工具。 */
  private async runOneStep(
    usage: UsageInfo,
    turnAbortSignal: AbortSignal,
  ): Promise<StepResult> {
    const { emit } = this.options
    let uncommittedStepFailed = false
    let failedOutput = ''
    let contextRecoveryUsed = false
    const discardFailedStep = (retainOutput: boolean) => {
      if (!uncommittedStepFailed) return
      if (retainOutput) {
        if (failedOutput.trim()) this.lastTurnAssistantText = failedOutput.trim()
        emit({ type: 'step-output-retained' })
      }
      failedOutput = ''
      emit({ type: 'step-discarded' })
      uncommittedStepFailed = false
    }
    try {
      return await this.runModelStep(turnAbortSignal, (event) => {
        discardFailedStep(false)
        emit(event)
      }, async (stepAbort) => {
        const attempt = (recovery?: { error: ModelContextOverflowError; onRetry: () => void }) =>
          this.runOneStepAttempt(
            usage, stepAbort, (text) => {
              uncommittedStepFailed = true
              failedOutput = text
            }, recovery,
          )
        try {
          return await attempt()
        } catch (error) {
          if (contextRecoveryUsed || stepAbort.signal.aborted
            || !(error instanceof ModelContextOverflowError)) throw error
          contextRecoveryUsed = true
          return attempt({ error, onRetry: () => {
            discardFailedStep(false)
            emit({ type: 'model-request-retry', retry: 1, maxRetries: 1, delayMs: 0,
              message: '模型上下文超限，已压缩后重试' })
          } })
        }
      })
    } catch (error) {
      // 重试决定落定后才撤销展示；最终失败或停止保留正文，立即插话仍撤回草稿。
      discardFailedStep(error !== 'interrupt')
      if (error !== 'interrupt') throw error
      // 插话撤销草稿期间按下停止，不能把未提交的步骤当作自然结束。
      turnAbortSignal.throwIfAborted()
      return { hadToolCalls: false, endedByTool: false }
    }
  }

  /** 主动停止始终中止整个步骤，包括已经开始执行的工具。 */
  private async runModelStep<T>(
    turnSignal: AbortSignal,
    emit: (event: CoreEvent) => void,
    attempt: (abort: AbortController) => Promise<T>,
  ): Promise<T> {
    const stepAbort = new AbortController()
    const onTurnAbort = () => stepAbort.abort(turnSignal.reason)
    turnSignal.addEventListener('abort', onTurnAbort, { once: true })
    if (turnSignal.aborted) onTurnAbort()
    this.interruptTarget = () => stepAbort.abort('interrupt')
    try {
      return await withModelRequestRetry(
        () => attempt(stepAbort), stepAbort.signal,
        (retry) => emit({ type: 'model-request-retry', ...retry }),
      )
    } catch (error) {
      if (stepAbort.signal.aborted) throw stepAbort.signal.reason
      throw error
    } finally {
      turnSignal.removeEventListener('abort', onTurnAbort)
      this.interruptTarget = null
    }
  }

  /** 单次模型调用 + 步内工具执行；控制面工具可在成功后终止 turn。 */
  private async runOneStepAttempt(
    usage: UsageInfo,
    stepAbort: AbortController,
    onUncommittedFailure: (text: string) => void,
    recovery?: { error: ModelContextOverflowError; onRetry: () => void },
  ): Promise<StepResult> {
    if (this.options.sessionRecorder && this.persistenceFailed) {
      throw new Error('会话持久化已不可用；为避免重复执行，当前模型步骤未启动')
    }
    const { emit } = this.options

    let endedByTool = false
    const asked = new Map<string, UserQuestionItem[]>()
    const stepAttachments = new ToolStepAttachments(this.options.sessionRecorder, this.imageAttachments, this.pdfAttachments)
    let toolExecution: ToolExecutionBatch | null = null
    let mcpStep: McpStepBinding | null = null
    const textBlocks: string[] = []
    const textGate = new AssistantTextGate((event) => {
      textBlocks[event.textBlock] = (textBlocks[event.textBlock] ?? '') + event.text
      if (!this.protocolRound) emit(event)
    })
    try {
      stepAbort.signal.throwIfAborted()
      mcpStep = await this.options.mcpRuntime?.beginStep(
        this.messages,
        stepAbort.signal,
      ) ?? null
      const ssh = this.sshStep()
      const toolContext: ToolStepContext = {
        emit, ssh,
        get execution() { return toolExecution },
        onUserQuestion: (id, items) => { asked.set(id, items) },
        onTurnEndingTool: () => { endedByTool = true },
        onImageAttachments: (id, attachments, transform, isPdf) =>
          stepAttachments.acceptImages(id, attachments, transform, isPdf),
        onPdfAttachments: (id, attachments) => stepAttachments.acceptPdfs(id, attachments),
      }
      const buildTools = () => this.buildToolSet(stepAbort.signal, toolContext, mcpStep?.toolDefinitions() ?? [])
      let requestTools = buildTools()
      let modelTools = toolsForModel(requestTools)
      const prepared = await this.prepareRequestContext(stepAbort.signal, modelTools, ssh)
      this.emitContextUsage(prepared)
      const request = await this.compactIfNeeded(
        prepared, stepAbort.signal, Boolean(recovery), modelTools, current => {
          toolContext.ssh = current
          requestTools = buildTools()
          modelTools = toolsForModel(requestTools)
          return modelTools
        },
      )
      if (recovery) {
        if (estimateMessageTokenDelta(prepared.messages, request.messages) >= 0) {
          throw new ModelRequestError(
            `模型上下文超限，自动压缩未能缩小请求；请减少本次输入、附件或工具，或切换更大上下文的模型。${recovery.error.message}`,
            false, undefined, { cause: recovery.error },
          )
        }
        recovery.onRetry()
      }
      stepAbort.signal.throwIfAborted()
      toolContext.subagentDefinitions = this.subagentCatalog?.definitions
      const { system: requestSystemPrompt, reminders: requestReminders, messages: requestMessages } = request
      const requestOverhead = this.contextOverhead!
      const sshBaseline = !this.sshBaseline ? request.ssh?.baseline : undefined
      const turnId = this.activeTurn?.id
      this.options.onModelProgress?.('model-request-start', turnId)
      const result = streamText({
        maxRetries: 0,
        onError: () => {},
        model: this.createLanguageModel(),
        system: requestSystemPrompt,
        messages: requestMessages,
        tools: modelTools,
        stopWhen: stepCountIs(1),
        providerOptions: this.requestProviderOptions(),
        abortSignal: stepAbort.signal,
      })

      let hadToolCalls = false
      let thinkingStartedAt: number | null = null
      let stepUsage: LanguageModelUsage | undefined
      let finishReason: string | null = null
      let waitingForOutput = true
      for await (const part of readModelStream(result.fullStream)) {
        if (waitingForOutput && (part.type === 'reasoning-delta' || part.type === 'text-delta' || part.type === 'tool-input-start' || part.type === 'tool-call')) {
          waitingForOutput = false
          this.options.onModelProgress?.('model-first-output', turnId)
        }
        switch (part.type) {
          case 'reasoning-delta': {
            if (thinkingStartedAt === null) {
              thinkingStartedAt = Date.now()
              emit({ type: 'agent-status', status: 'thinking' })
            }
            emit({ type: 'thinking-delta', text: part.text })
            break
          }
          case 'reasoning-end': {
            if (thinkingStartedAt !== null) {
              emit({ type: 'thinking-end', durationMs: Date.now() - thinkingStartedAt })
              emit({ type: 'agent-status', status: 'working' })
              thinkingStartedAt = null
            }
            break
          }
          case 'text-delta':
            textGate.push(part)
            break
          case 'tool-call':
            if (part.providerExecuted === true) break
            hadToolCalls = true
            break
          case 'finish-step':
            stepUsage = part.usage
            break
          case 'finish':
            finishReason = part.finishReason
            usage.inputTokens += part.totalUsage.inputTokens ?? 0
            usage.outputTokens += part.totalUsage.outputTokens ?? 0
            usage.cachedInputTokens += part.totalUsage.inputTokenDetails.cacheReadTokens ?? 0
            break
          default:
            break
        }
      }
      textGate.finish()

      if (thinkingStartedAt !== null) {
        emit({ type: 'thinking-end', durationMs: Date.now() - thinkingStartedAt })
      }

      // 此时工具尚未执行；不完整模型响应可以丢弃，完整调用必须先写稳再派发。
      if (stepAbort.signal.aborted) throw new Error('step aborted before commit')
      const response = await result.response
      if (stepAbort.signal.aborted) throw new Error('step aborted before commit')
      const { model } = this.currentModelSelection()
      const normalizedResponseMessages = normalizeResponseMessagesForProvider(
        compactToolInputErrors(response.messages, await result.toolCalls),
        model.protocol,
      )
      const sanitizedResponse = sanitizeAssistantControlOutput(normalizedResponseMessages)
      const canonicalResponseMessages = sanitizedResponse.messages
      if (
        !hadToolCalls
        && (sanitizedResponse.rejected || !hasDeliverableModelText(canonicalResponseMessages))
      ) {
        throw emptyModelResponse(finishReason)
      }
      if (stepUsage?.inputTokens !== undefined && stepUsage.inputTokens > 0) {
        attachProviderUsage(canonicalResponseMessages, {
          modelId: model.id,
          instructionsVersion: usageInstructionsVersion(this.messages),
          inputTokens: stepUsage.inputTokens,
          outputTokens: reportedOutputTokens(stepUsage, model.protocol),
          overheadTokens: requestOverhead.systemPromptTokens + requestOverhead.toolTokens,
          projectionDelta: request.projectionDelta,
          requestProjectionDelta: request.requestProjectionDelta,
        })
      }
      if (hadToolCalls) {
        const head = dehydrateImageMessages([
          ...requestReminders,
          ...canonicalResponseMessages,
        ])
        await this.persistRequired(
          (recorder) => recorder.recordStep(this.activeTurn!.id, head, undefined, { sshBaseline }),
          '保存工具调用',
        )
        if (sshBaseline) this.sshBaseline = sshBaseline
        appendOrderedMessages(this.messages, head)
        this.updateLastTurnAssistantText(canonicalResponseMessages)
        if (this.taskPlan) {
          toolContext.taskPlanTargets = taskPlanCallTargets(canonicalResponseMessages, this.taskPlan.activePlanId)
        }
        toolExecution = new ToolExecutionBatch({
          messages: canonicalResponseMessages,
          abort: stepAbort,
          emit,
          recordStart: (startedToolCallId) => this.persistRequired(
            (recorder) => recorder.recordStep(this.activeTurn!.id, [], undefined, { startedToolCallId }),
            '登记工具执行',
          ),
          recordResult: async (message, event) => {
            const { messages, attachments, pdfAttachments } = stepAttachments.forTool(event.toolUseId, message)
            if (event.isError) this.taskPlan?.discardUpdate()
            const planUpdate = this.taskPlan?.pendingUpdate
            const items = asked.get(event.toolUseId)
            const question = items && !event.isError ? { id: event.toolUseId, questions: items } : undefined
            if (question) messages[0] = withQuestionBatch(messages[0]!, question)
            this.assertImageAttachmentsCompatible(attachments)
            this.assertPdfAttachmentsCompatible(pdfAttachments)
            await this.persistRequired(
              (recorder) => recorder.recordStep(
                this.activeTurn!.id, messages, planUpdate?.state,
                { attachments, pdfAttachments, terminalPlan: planUpdate?.plan.status === 'active' ? undefined : planUpdate?.plan },
              ),
              '保存工具结果',
            )
            if (planUpdate) this.taskPlan?.commitUpdate()
            appendOrderedMessages(this.messages, messages)
            this.addImageAttachments(attachments)
            this.addPdfAttachments(pdfAttachments)
            this.activatePdfAttachments(pdfAttachments)
            if (question) emit({ type: 'user-question', question })
            if (planUpdate) {
              emit({ type: 'task-plan-updated', plan: planUpdate.plan })
            }
          },
        })
        await toolExecution.run(requestTools, () => {
          const steering = new ToolSteering()
          this.interruptTarget = () => steering.request()
          return steering
        })
        if (stepAbort.signal.aborted) endedByTool = false
      }
      const mcpCommitMessages = mcpStep?.messagesOnCommit() ?? []
      const committedMessages = dehydrateImageMessages([
        ...(!toolExecution ? requestReminders : []),
        ...(!toolExecution ? canonicalResponseMessages : []),
        ...stepAttachments.pdfReferences(),
        ...mcpCommitMessages,
      ])
      // 工具调用、执行入口与结果已分别写稳。只有额外消息需要在步骤封口前提交。
      if (committedMessages.length) {
        await this.persistRequired(
          (recorder) => recorder.recordStep(this.activeTurn!.id, committedMessages, undefined, !toolExecution ? { sshBaseline } : undefined),
          '提交模型步骤',
        )
        if (sshBaseline) this.sshBaseline = sshBaseline
        this.messages.push(...committedMessages)
      }
      this.updateLastTurnAssistantText(canonicalResponseMessages)
      emit({ type: 'step-committed' })
      this.lastFinishReason = finishReason
      this.emitContextUsage()
      return { hadToolCalls, endedByTool }
    } catch (error) {
      mcpStep?.discard()
      await stepAttachments.discardUncommitted()
      this.taskPlan?.discardUpdate()
      if (toolExecution) emit({ type: 'step-committed' })
      else {
        textGate.finish()
        onUncommittedFailure(textBlocks.join('\n\n'))
      }
      throw error
    }
  }

  /** 包装当前角色可用的完整工具集；权限档位只在调用边界判定，不改变模型工具目录。 */
  private buildToolSet(
    abortSignal: AbortSignal,
    context: ToolStepContext,
    mcpTools: readonly ToolDefinition[],
  ): StepToolSet | undefined {
    const model = this.currentModelSelection().model
    const extraTools = this.options.extraTools ?? []
    const allowMainTools = !this.options.promptContext.discussion && !this.protocolRound
    const taskTool = this.taskPlan && allowMainTools
      ? createTaskPlanTool(this.taskPlan, id => context.taskPlanTargets?.get(id))
      : undefined
    const questionTools: ToolDefinition[] = this.userQuestionsEnabled && allowMainTools
      ? [createAskUserQuestionTool((id, items) => context.onUserQuestion?.(id, items))]
      : []
    const commands = allowMainTools ? this.options.getCommandTools?.() : undefined
    context.commandOwner = commands?.owner
    const skillCatalog = this.skillTurn.catalogSnapshot
    const skillTools: ToolDefinition[] = skillCatalog && skillCatalog.entries.length > 0 && allowMainTools
      ? [createSkillTool(skillCatalog, (skill, ctx) => this.skillTurn.activate(
          skill, this.options.prepareSkillRuntime, this.skillRuntimeContext(ctx.abortSignal, ctx.onProgress),
        ))]
      : []
    const controlTools: ToolDefinition[] = [
      ...extraTools,
      ...(taskTool ? [taskTool] : []),
      ...questionTools,
      ...skillTools,
      ...(commands ? [commands.manageCommand] : []),
      ...(allowMainTools ? this.options.mainTools ?? [] : []),
      ...(allowMainTools ? mcpTools : []),
      ...(this.options.browser && this.options.sessionRecorder && allowMainTools
        ? [this.browserTurn.tool({ driver: this.options.browser,
            attachmentDirectory: this.options.sessionRecorder.attachmentDirectory,
            sessionId: this.options.sessionRecorder.sessionId, supportsImages: model.capabilities.supportsImageInput })]
        : []),
    ]
    const recorder = this.options.sessionRecorder
    const canReadMedia = !!recorder && allowMainTools
    const image = canReadMedia && model.capabilities.supportsImageInput
      ? { attachmentDirectory: recorder.attachmentDirectory, sessionId: recorder.sessionId }
      : undefined
    const fileReader = createReadFileTool({
      image,
      pdf: canReadMedia && this.options.pdfProcessor ? {
        attachmentDirectory: recorder.attachmentDirectory,
        sessionId: recorder.sessionId,
        processor: this.options.pdfProcessor,
        supportsVisual: model.capabilities.supportsImageInput,
        resolveAttachment: ref => {
          for (const attachment of this.pdfAttachments.values()) {
            if (attachment.ref === ref && this.activePdfAttachmentIds.has(attachment.id)) {
              return { attachment, path: pdfAttachmentPath(recorder.attachmentDirectory, attachment.storageName) }
            }
          }
          return null
        },
        resolvePageImage: (pdf, pageNumber) => this.pdfPageImage(pdf, pageNumber),
      } : undefined,
    })
    const defs: ToolDefinition[] = [
      ...(this.options.baseTools ?? BUILTIN_TOOLS).map(def => {
        if (def === readFileTool) return fileReader
        if (def === runCommandTool) return commands?.runCommand ?? createRunCommandTool({ workspaceIO: this.options.workspaceIO, ssh: !!context.ssh })
        return def
      }),
      ...(image && this.options.captureScreenshot ? [createCaptureScreenshotTool({
        ...image,
        capture: this.options.captureScreenshot,
        supportsOriginalDetail: model.capabilities.supportsOriginalImageDetail === true,
      })] : []),
      ...this.buildAuxiliaryImageTools(),
      ...controlTools,
      ...(context.ssh?.baseline ? [listServersTool(context.ssh.workspace)] : []),
    ]
    const subagentTools = this.options.promptContext.subagent?.toolNames
    const allowed = subagentTools && subagentToolNames(subagentTools, !!context.ssh?.baseline)
    const availableDefs = allowed ? defs.filter(def => allowed.includes(def.name)) : defs
    return this.wrapToolDefinitions(availableDefs, abortSignal, context)
  }

  private wrapToolDefinitions(
    defs: readonly ToolDefinition[],
    abortSignal: AbortSignal,
    context: ToolStepContext,
  ): StepToolSet | undefined {
    const { emit, allowedToolNames } = context
    const model = this.currentModelSelection().model
    const { ssh } = context
    if (defs.length === 0) return undefined
    const approvalBatcher = new StepToolApprovalBatcher({
      permissions: () => this.permissions,
      setStatus: (status) => emit({ type: 'agent-status', status }),
      requestApproval: this.options.requestApproval,
      applySuggestion: (suggestion, permissions) => this.applySuggestion(suggestion, permissions),
    })
    const toolSet: StepToolSet = {}
    for (const def of defs) {
      const routed = ssh?.routes(def)
      const finishTool = (toolCallId: string, result: string, isError: boolean, fileChanges?: ToolFileChange[]): Promise<string> => {
        const event: ToolEndEvent = {
          type: 'tool-end', toolUseId: toolCallId, result, isError,
          ...(fileChanges?.length ? { fileChanges } : {}),
        }
        if (context.execution) return context.execution.finish(event)
        emit(event)
        return Promise.resolve(result)
      }
      const prepareTool = async (
        input: unknown,
        toolCallId: string,
      ): Promise<PreparedToolCall> => {
        if (allowedToolNames && !allowedToolNames.has(def.name)) {
          const msg = `临时对话不允许使用 ${def.name}，未执行。请使用允许的只读工具或依据已有上下文回答。`
          return { isReadOnly: false, execute: () => finishTool(toolCallId, msg, true) }
        }
        if (abortSignal.aborted) return { isReadOnly: false, execute: () => finishTool(toolCallId, TOOL_NOT_STARTED, true) }
        let server: SshServer | undefined
        if (routed && ssh) {
          const resolved = ssh.resolve(def, input)
          input = resolved.input
          server = resolved.server
        }
        const parsed = await validateToolInput(def, input)
        if (!parsed.success) {
          const msg = formatToolInputError(parsed.error, input)
          return { isReadOnly: false, execute: () => finishTool(toolCallId, msg, true) }
        }
        if (server && ssh) {
          try {
            await ssh.workspace.prepare(server, abortSignal)
            if (def.name === RUN_COMMAND_TOOL_NAME) {
              parsed.value = resolveSshCommand(parsed.value, ssh.workspace.io(server))
            }
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            return { isReadOnly: false, execute: () => finishTool(toolCallId, message, true) }
          }
        }
        // Skill 目录与配套资源始终属于本步主服务器，无需为读取资源准备临时目录。
        if (ssh && def.name === SKILL_TOOL_NAME) server = ssh.members[0]
        if (ssh && def.name === MANAGE_COMMAND_TOOL_NAME && parsed.value.taskId && ['write', 'close'].includes(parsed.value.action)) {
          const owner = await context.commandOwner?.(parsed.value.taskId)
          server = ssh.members.find(item => item.target === owner?.target)
          if (!server) throw new Error('该后台任务所属的服务器不在当前会话中')
        }
        const permissions = server && ssh ? this.serverPermission(ssh, server) : this.permissions
        const scratch = server && ssh ? ssh.workspace.scratch(server) : this.options.promptContext.scratch
        let toolCtx: ToolContext = {
          server: ssh?.baseline ? server?.label : undefined,
          sshOwner: server && { target: server.target, label: server.label },
          sshFileServer: ssh && (name => sshServerView(ssh.member(name))),
          workspaceIO: permissions.workspaceIO,
          projectDir: permissions.projectDir,
          scratchDirectory: scratch?.workingDir,
          additionalDirs: permissions.additionalDirs,
          abortSignal,
          ...(this.activeTurn ? { turnId: this.activeTurn.id } : {}),
          toolCallId,
          subagentDefinitions: context.subagentDefinitions,
        }
        if (context.textOnlyFileReads && def.name === READ_FILE_TOOL_NAME
          && fileReadKind((parsed.value as { path: string }).path) !== 'text') {
          const msg = '侧对话的 ReadFile 只支持读取文本文件'
          return { isReadOnly: false, execute: () => finishTool(toolCallId, msg, true) }
        }

        const behavior = toolBehavior(def, parsed.value)

        // 审批只准备当前精确输入，批准先后不能改变批次调度器保留的调用顺序。
        const authorization = await approvalBatcher.authorize(
          def,
          parsed.value,
          toolCtx,
          toolCallId,
          permissions,
        )
        if (!authorization.approved) {
          const msg = abortSignal.aborted ? `${TOOL_NOT_STARTED}\n${authorization.message}` : authorization.message
          return { isReadOnly: false, execute: () => finishTool(toolCallId, msg, true) }
        }
        if (authorization.approvedPaths.length > 0) {
          // 用户批准的是这组完整输入：路径只扩展当前调用，是否持久化仍由 remember 决定。
          toolCtx = {
            ...toolCtx,
            additionalDirs: [
              ...toolCtx.additionalDirs,
              ...authorization.approvedPaths.map((path) =>
                (toolCtx.workspaceIO ?? localWorkspaceIO).path.resolve(toolCtx.projectDir, path),
              ),
            ],
          }
        }

        const executeAuthorized = async (steering?: ToolSteering, memberSignal?: AbortSignal): Promise<string> => {
          if (memberSignal) toolCtx = { ...toolCtx, abortSignal: AbortSignal.any([abortSignal, memberSignal]) }
          if (toolCtx.abortSignal.aborted) return finishTool(toolCallId, TOOL_NOT_STARTED, true)
          // 批准与真正开始执行之间仍可能切档；只重查不可被批准覆盖的硬拒绝。
          const currentPermission = await checkToolPermission(def, parsed.value, permissions)
          if (currentPermission.behavior === 'deny') {
            return finishTool(toolCallId, `操作被拒绝：${currentPermission.reason}`, true)
          }

          // 只有工具显式声明资源边界才建立检查点；权限路径不能替代回滚覆盖契约。
          let preparedCheckpoint: PreparedCheckpoint | null = null
          let barrier: PreparedCheckpoint | undefined
          if (
            (behavior.kind === 'edit' || behavior.kind === 'execute') &&
            this.checkpoints &&
            this.activeTurn &&
            !permissions.discussion
          ) {
            const turnId = this.activeTurn.id
            let reason = `${def.name} 未声明可回滚资源范围`
            if (def.checkpointScope) {
              try {
                const checkpointScope = await def.checkpointScope(parsed.value, toolCtx)
                preparedCheckpoint = await this.checkpoints.prepare(toolCallId, turnId, checkpointScope, server)
                if (!preparedCheckpoint) reason = this.checkpoints.disabled ?? `${def.name} 未建立检查点`
              } catch (error) {
                reason = error instanceof Error ? error.message : String(error)
              }
              if (!preparedCheckpoint && !this.checkpointDisabledNotified) {
                this.checkpointDisabledNotified = true
                emit({ type: 'checkpoint-disabled', reason })
              }
            }
            if (!preparedCheckpoint) barrier = await this.checkpoints.recordBarrier(toolCallId, turnId, reason)
          }

          const finalizeCheckpoint = async (): Promise<void> => {
            if (!preparedCheckpoint || !this.checkpoints) return
            const ready = await this.checkpoints.finalize(preparedCheckpoint)
            if (ready) {
              emit({
                type: 'checkpoint-created',
                toolUseId: toolCallId,
                hash: ready.id,
                coverage: 'complete',
              })
              const turn = this.activeTurn
              if (turn?.id === ready.turnId) {
                try {
                  for (const [path, change] of await this.checkpoints.turnFileChanges(ready)) {
                    if (change) turn.fileChanges.set(path, change)
                    else turn.fileChanges.delete(path)
                  }
                } catch {
                  // 统计不可用不能撤销已完成的写入，也不能继续展示过期的精确数字。
                  turn.fileChanges.clear()
                }
                emit({ type: 'turn-file-changes', changes: this.turnFileChanges })
              }
            } else if (this.checkpoints.disabled && !this.checkpointDisabledNotified) {
              this.checkpointDisabledNotified = true
              emit({ type: 'checkpoint-disabled', reason: this.checkpoints.disabled })
            }
          }

          let canStart = false
          try {
            if (!toolCtx.abortSignal.aborted && !steering?.signal.aborted) {
              await context.execution?.recordStart(toolCallId)
              canStart = !toolCtx.abortSignal.aborted && !steering?.signal.aborted
            }
          } finally {
            const prepared = preparedCheckpoint ?? barrier
            if (!canStart && prepared) await this.checkpoints?.discardUnstarted(prepared)
          }
          if (!canStart) return finishTool(toolCallId, toolCtx.abortSignal.aborted ? TOOL_NOT_STARTED : TOOL_SKIPPED_ON_STEER, true)
          context.execution?.markStarted(toolCallId)
          try {
            let result = await def.execute(parsed.value, {
              ...toolCtx,
              steering,
              onStepDiscard: context.onStepDiscard,
              onProgress: (output) =>
                emit({ type: 'tool-progress', toolUseId: toolCallId, output }),
            })
            if (result.pdfAttachments?.length) {
              const error = context.onPdfAttachments
                ? await context.onPdfAttachments(toolCallId, result.pdfAttachments)
                : '当前工具步骤无法接收 PDF 附件'
              if (error) result = { data: error, isError: true }
            }
            let viewedAttachments: readonly ImageAttachment[] = []
            if (result.attachments?.length) {
              const isPdf = def.name === READ_FILE_TOOL_NAME
                && fileReadKind((parsed.value as { path: string }).path) === 'pdf'
              const error = context.onImageAttachments
                ? await context.onImageAttachments(toolCallId, result.attachments, result.imageTransform, isPdf)
                : '当前工具步骤无法接收图片附件'
              if (error) result = { data: error, isError: true }
              else if (!result.isError && !isPdf) {
                viewedAttachments = result.attachments
              }
            }
            await finalizeCheckpoint()
            if (viewedAttachments.length > 0) {
              emit({
                type: 'image-viewed',
                toolUseId: toolCallId,
                attachments: [...viewedAttachments],
              })
            }
            if (def.name === SKILL_TOOL_NAME) {
              this.skillTurn.recordToolResult(toolCallId, parsed.value, !result.isError)
            }
            if (def.endsTurnOnSuccess && !result.isError) {
              context.onTurnEndingTool?.()
            }
            return finishTool(toolCallId, result.data, result.isError, result.fileChanges ? [...result.fileChanges] : undefined)
          } catch (error) {
            await finalizeCheckpoint()
            const msg = error instanceof ToolResultError ? error.message
              : `工具执行出错：${error instanceof Error ? error.message : String(error)}`
            if (def.name === SKILL_TOOL_NAME) {
              this.skillTurn.recordToolResult(toolCallId, parsed.value, false)
            }
            return finishTool(toolCallId, msg, true)
          }
        }

        return {
          isReadOnly: behavior.isReadOnly,
          execute: (steering) => {
            const execute = () => server && ssh
              ? ssh.workspace.run(server, signal => executeAuthorized(steering, signal))
              : executeAuthorized(steering)
            if ((behavior.kind !== 'edit' && behavior.kind !== 'execute') || !this.options.scheduleProjectMutation) {
              return execute()
            }
            // 插话可以取消排队等锁，拿到锁后工具只响应真正的停止。
            return this.options.scheduleProjectMutation(
              { type: 'tool', name: def.name, kind: behavior.kind, server },
              steering ? AbortSignal.any([abortSignal, steering.signal]) : abortSignal,
              execute,
            )
          },
        }
      }
      toolSet[def.name] = {
        prepare: prepareTool,
        sshView: routed && ssh ? input => ssh.view(input) : undefined,
        definition: aiTool({
          description: def.prompt,
          inputSchema: routed && ssh?.baseline ? serverInputSchema(def) : def.inputSchema,
          // Responses 默认 strict 会补造可选参数；运行时 schema 才是输入权威。
          ...(model.protocol === 'openai-responses' ? { strict: false } : {}),
        }),
      }
    }
    return toolSet
  }

  private buildAuxiliaryImageTools(): ToolDefinition[] {
    const analyzer = this.options.auxiliaryImageAnalyzer
    const recorder = this.options.sessionRecorder
    const model = this.currentModelSelection().model
    if (
      model.capabilities.supportsImageInput
      || !analyzer
      || !recorder
      || this.options.promptContext.discussion
      || this.protocolRound
    ) return []

    const attachments = this.sessionImageAttachments()
    const activeIds = referencedImageAttachmentIds(this.messages, attachments)
    const activeAttachments = new Map(
      attachments
        .filter((attachment) => activeIds.has(attachment.id))
        .map((attachment) => [attachment.ref, attachment]),
    )
    return [createAnalyzeImageTool({
      analyzer,
      attachmentDirectory: recorder.attachmentDirectory,
      resolveAttachment: (attachmentId) =>
        activeAttachments.get(attachmentId) ?? null,
    })]
  }

  /** 二次确认前只读校验恢复范围；实际执行仍会重新检查，避免确认期间状态变化。 */
  async checkCheckpointRestore(
    toolUseId: string,
    scope: 'files' | 'files-and-chat',
  ): Promise<RestoreCheckpointResult> {
    if (!this.checkpoints) return { ok: false, error: '该操作没有可用快照' }
    if (this.running || this.compacting || this.editingTurn) {
      return { ok: false, error: 'Agent 工作中，请先停止' }
    }
    if (this.restoringCheckpointToolUseId) {
      return { ok: false, error: '已有回滚操作正在进行，请等待完成' }
    }
    const record = await this.checkpoints.getReady(toolUseId)
    if (!record) return { ok: false, error: '该操作没有可用快照' }
    if (scope === 'files-and-chat') {
      const recorder = this.options.sessionRecorder
      if (
        recorder?.messagesBeforeTurn(record.turnId) === null
        || recorder?.taskStateBeforeTurn(record.turnId) === undefined
      ) {
        return {
          ok: false,
          turnId: record.turnId,
          error: '该轮早于上下文压缩或当前活动历史，只能回滚文件（选「仅文件」）',
        }
      }
    }
    return this.checkpoints.checkRestore(toolUseId, scope)
  }

  /** 回滚到某写操作执行前（仅空闲时）；files-and-chat = 整个 turn「从没发生过」 */
  async restoreCheckpoint(
    toolUseId: string,
    scope: 'files' | 'files-and-chat',
  ): Promise<void> {
    if (!this.checkpoints) {
      this.emitCheckpointRestored({
        type: 'checkpoint-restored', toolUseId, turnId: '', scope, ok: false,
        error: '该操作没有可用快照',
      })
      return
    }
    if (this.running || this.compacting || this.editingTurn) {
      this.emitCheckpointRestored({
        type: 'checkpoint-restored', toolUseId, turnId: '', scope, ok: false,
        error: 'Agent 工作中，请先停止',
      })
      return
    }
    // Renderer 会立即禁用按钮；这里仍做核心层单飞，防 IPC 重复提交或其它宿主并发调用。
    if (this.restoringCheckpointToolUseId) return
    this.restoringCheckpointToolUseId = toolUseId
    try {
      const operation = () => this.restoreCheckpointUnshared(toolUseId, scope)
      if (this.options.scheduleProjectMutation) {
        await this.options.scheduleProjectMutation(
          { type: 'checkpoint-restore', toolUseId },
          new AbortController().signal,
          operation,
        )
      } else {
        await operation()
      }
    } finally {
      this.restoringCheckpointToolUseId = null
      if (this.hasRunnablePendingMessages()) {
        await this.startPendingTurn()
      }
      this.resolveIdleWaiters()
    }
  }

  private async restoreCheckpointUnshared(
    toolUseId: string,
    scope: 'files' | 'files-and-chat',
  ): Promise<void> {
    const record = await this.checkpoints!.getReady(toolUseId)
    if (!record) {
      this.emitCheckpointRestored({
        type: 'checkpoint-restored', toolUseId, turnId: '', scope, ok: false,
        error: '该操作没有可用快照',
      })
      return
    }
    const recorder = this.options.sessionRecorder
    const rollbackMessages = scope === 'files-and-chat'
      ? recorder?.messagesBeforeTurn(record.turnId) ?? null
      : null
    const rollbackTaskState = scope === 'files-and-chat'
      ? recorder?.taskStateBeforeTurn(record.turnId)
      : undefined
    if (
      scope === 'files-and-chat'
      && (rollbackMessages === null || rollbackTaskState === undefined)
    ) {
      this.emitCheckpointRestored({
        type: 'checkpoint-restored',
        toolUseId,
        turnId: record.turnId,
        scope,
        ok: false,
        error: '该轮早于上下文压缩或当前活动历史，只能回滚文件（选「仅文件」）',
      })
      return
    }
    const originalMessages = structuredClone(this.messages)
    const originalTaskState = this.taskPlan?.stateSnapshot
    const rollbackQuestion = rollbackMessages === null
      ? undefined
      : pendingUserQuestions(rollbackMessages)
    const result = await this.checkpoints!.restore(
      toolUseId,
      scope,
      rollbackMessages !== null && recorder ? {
        commit: async () => {
          await recorder.recordSnapshot('rollback', rollbackMessages, undefined, rollbackTaskState)
          this.messages = structuredClone(rollbackMessages)
          this.rebuildActivePdfAttachments()
          this.taskPlan?.restore(rollbackTaskState!)
        },
        compensate: async () => {
          await recorder.recordSnapshot('rollback', originalMessages, undefined, originalTaskState)
          this.messages = structuredClone(originalMessages)
          this.rebuildActivePdfAttachments()
          if (originalTaskState) this.taskPlan?.restore(originalTaskState)
        },
      } : undefined,
    )
    this.emitCheckpointRestored({
      type: 'checkpoint-restored',
      toolUseId,
      turnId: result.turnId ?? record.turnId,
      scope,
      ok: result.ok,
      error: result.error,
      invalidatedToolUseIds: result.invalidatedToolUseIds,
      ...(result.ok && scope === 'files-and-chat'
        ? { taskPlan: rollbackTaskState?.activePlan ?? null, questions: rollbackQuestion ?? [] }
        : {}),
    })
    if (result.ok && scope === 'files-and-chat') this.emitContextUsage()
  }

  private emitCheckpointRestored(
    event: Extract<CoreEvent, { type: 'checkpoint-restored' }>,
  ): void {
    this.restoringCheckpointToolUseId = null
    this.options.emit(event)
  }

  private addImageAttachments(values: readonly ImageAttachment[]): void {
    this.assertImageAttachmentsCompatible(values)
    for (const value of values) {
      const attachment = imageAttachmentSchema.parse(value)
      this.imageAttachments.set(attachment.storageName, attachment)
    }
  }

  private assertImageAttachmentsCompatible(values: readonly ImageAttachment[]): void {
    for (const value of values) {
      const attachment = imageAttachmentSchema.parse(value)
      if (
        this.options.sessionRecorder
        && attachment.sessionId !== this.options.sessionRecorder.sessionId
      ) {
        throw new Error('图片附件不属于当前会话')
      }
      const previous = this.imageAttachments.get(attachment.storageName)
      if (previous && JSON.stringify(previous) !== JSON.stringify(attachment)) {
        throw new Error(`同一图片附件存在冲突元数据：${attachment.storageName}`)
      }
    }
  }

  private addPdfAttachments(values: readonly PdfAttachment[]): void {
    this.assertPdfAttachmentsCompatible(values)
    for (const value of values) {
      const attachment = pdfAttachmentSchema.parse(value)
      this.pdfAttachments.set(attachment.storageName, attachment)
    }
  }

  private activatePdfAttachments(attachments: readonly PdfAttachment[]): void {
    for (const attachment of attachments) this.activePdfAttachmentIds.add(attachment.id)
  }

  private assertPdfAttachmentsCompatible(values: readonly PdfAttachment[]): void {
    for (const value of values) {
      const attachment = pdfAttachmentSchema.parse(value)
      if (
        this.options.sessionRecorder
        && attachment.sessionId !== this.options.sessionRecorder.sessionId
      ) {
        throw new Error('PDF 附件不属于当前会话')
      }
      const previous = this.pdfAttachments.get(attachment.storageName)
      if (previous && JSON.stringify(previous) !== JSON.stringify(attachment)) {
        throw new Error(`同一 PDF 附件存在冲突元数据：${attachment.storageName}`)
      }
    }
  }

  private rebuildActivePdfAttachments(): void {
    this.activePdfAttachmentIds = referencedPdfAttachmentIds(this.messages)
  }

  private readProjectInstructions(signal: AbortSignal, compact = false): Promise<ProjectInstructionsSnapshot | null> {
    const ssh = this.sshStep()
    if (ssh) {
      const servers = ssh.members.map(server => ({
        ...server, scratch: ssh.workspace.scratch(server).workingDir,
        connected: () => ssh.workspace.connected(server), io: ssh.workspace.io(server),
      }))
      return loadSshProjectInstructions(servers, this.messages, signal, !!ssh.baseline && !compact)
    }
    return loadProjectInstructions({
      signal,
      workspaceIO: this.options.workspaceIO,
      homeDir: this.options.promptContext.homeDir,
      projectDir: this.options.promptContext.projectDir,
    }).catch((error: unknown) => {
      throw new Error(`无法读取项目指令：${error instanceof Error ? error.message : String(error)}`, { cause: error })
    })
  }

  private async commitProjectInstructions(snapshot: ProjectInstructionsSnapshot | null): Promise<void> {
    const update = projectInstructionsUpdate(this.messages, snapshot)
    if (update) {
      await this.persistRequired(recorder => recorder.recordProjectInstructions(update), '提交项目指令')
    }
    const message = update ? update.message : findProjectInstructionsMessage(this.messages)
    const next = applyProjectInstructions(this.messages, message)
    const changed = next.length !== this.messages.length
      || next.some((entry, index) => entry !== this.messages[index])
    if (!changed) return
    this.messages = next
    this.emitContextUsage()
  }

  private async refreshWorkspaceContext(signal: AbortSignal, initialSkills?: readonly ActivatedSkill[], compact = false) {
    // 首步同时读取三类配置。全部结束后再提交指令和计量上下文，失败也不能留下跨回合的写入。
    const [skills, project, subagents] = await Promise.allSettled([
      initialSkills && this.prepareSkillTurn(initialSkills, signal),
      this.readProjectInstructions(signal, compact),
      this.refreshSubagentCatalog(signal),
    ])
    signal.throwIfAborted()
    if (skills.status === 'rejected') throw skills.reason
    if (project.status === 'rejected') throw project.reason
    if (!compact || !this.sshBaseline) await this.commitProjectInstructions(project.value)
    if (subagents.status === 'rejected') throw subagents.reason
    return project.value
  }

  private serverPermission(step: SshStep, server: SshServer) {
    const id = serverViewKey(server)
    const existing = this.sshPermissions.get(id)
    if (existing) return existing
    const scratch = step.workspace.scratch(server)
    const discussion = this.permissions.discussion && { scratchDir: scratch.workingDir }
    const permissions = createPermissionContext(server.workingDirectory, discussion, scratch.rootDir)
    permissions.mode = this.permissions.mode
    permissions.workspaceIO = step.workspace.io(server)
    this.sshPermissions.set(id, permissions)
    return permissions
  }

  /** 采纳审批建议（仅对该成员生效，不落盘） */
  private applySuggestion(suggestion: ApprovalSuggestion, permissions: PermissionContext): void {
    if (suggestion.kind === 'add-dir') {
      if (!permissions.additionalDirs.includes(suggestion.dir)) permissions.additionalDirs.push(suggestion.dir)
    } else if (!permissions.sessionAllowedTools.includes(suggestion.toolName)) {
      permissions.sessionAllowedTools.push(suggestion.toolName)
    }
  }

  /** 持久化是可靠性增强而非 Agent 可用性的单点：失败一次后明确告警并降级内存模式 */
  private async persist(action: (recorder: SessionRecorder) => Promise<void>): Promise<void> {
    const recorder = this.options.sessionRecorder
    if (!recorder || this.persistenceFailed) return
    try {
      await action(recorder)
    } catch (error) {
      this.persistenceFailed = true
      this.options.emit({
        type: 'error',
        message: `会话持久化失败，已降级为内存模式：${error instanceof Error ? error.message : String(error)}`,
        recoverable: true,
      })
    }
  }

  /** 用户输入送达与稳定 step 不能降级成内存提交，否则崩溃后会重复执行。 */
  private async persistRequired(
    action: (recorder: SessionRecorder) => Promise<void>,
    boundary: string,
  ): Promise<void> {
    const recorder = this.options.sessionRecorder
    if (!recorder) return
    if (this.persistenceFailed) {
      throw new Error(`会话持久化已不可用，无法安全${boundary}`)
    }
    try {
      await action(recorder)
    } catch (error) {
      if (error instanceof RestoredDraftConflictError) throw error
      this.persistenceFailed = true
      throw new Error(
        `会话持久化失败，已停止${boundary}以避免重复执行：${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      )
    }
  }
}


function hasDeliverableModelText(messages: ModelMessage[]): boolean {
  const text = messages.map(modelMessageText).join('\n').trim()
  if (!text) return false

  // Antigravity 等工具协议偶尔会作为普通文本泄漏。整条响应只有协议封装时，
  // 它既不是结构化工具调用，也不是面向用户的答复，不能作为自然完成提交。
  return !/^out:default_api:[A-Za-z_][A-Za-z0-9_.-]*\s*\{[\s\S]*\}$/u.test(text)
}
