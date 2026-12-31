import type { ModelMessage } from 'ai'
import { z } from 'zod'
import { fileAttachmentsSchema, type FileAttachment } from '../attachments/files.ts'
import { questionReplySchema, type QuestionReply } from '../user-questions.ts'
import { conversationMetadataSchema, latestUserTurnIndex, userTurn } from '../context/user-turn.ts'
import { parseCompactSummaryMessage } from '../prompts/compact.ts'
import {
  consensusPersistedStateSchema,
  type ConsensusPersistedState,
  type ConsensusTaskOutcome,
} from '../consensus/types.ts'
import type { CoreEvent, StopReason } from '../events.ts'
import { turnAbortReasonSchema, type TurnAbortReason } from './interruption.ts'
import {
  taskPlanStateSchema,
  terminalTaskPlanSchema,
  type TerminalTaskPlan,
  type TaskPlanState,
} from '../tasks/types.ts'
import { contextCompactedSchema, viewEventSchema, type RecordedViewEvent, type ViewEvent } from './view-events.ts'
import { sessionModelMessageSchema } from './model-message.ts'
import { validateUserMessageBody } from './user-message-body.ts'
import {
  createImageAttachmentsSchema,
  imageDeliveryModeSchema,
  userImageAttachmentsSchema,
  type ImageAttachment,
  type ImageDeliveryMode,
} from '../attachments/types.ts'
import {
  PDF_VISUAL_MAX_PAGES,
  pdfAttachmentsSchema,
  type PdfAttachment,
} from '../pdf/types.ts'
import {
  REASONING_EFFORT_LEVELS,
  type ModelRequestSettings,
} from '../providers/catalog.ts'
import type { ProjectInstructionsUpdate } from '../instructions/project.ts'
import {
  customSystemPromptSnapshotSchema,
  type CustomSystemPromptSnapshot,
} from '../prompts/custom-system.ts'
import {
  workspaceBindingSchema,
  type WorkspaceBinding,
} from '../workspace/types.ts'
import {
  activatedSkillSchema,
  SKILL_MAX_SELECTIONS_PER_MESSAGE,
  type ActivatedSkill,
} from '../skills/types.ts'
import {
  BTW_MAX_TURNS,
  btwModeSchema,
  btwToolStepSchema,
  btwAssistantTextSchema,
  type BtwConversation,
  type BtwConversationTurn,
  type BtwContinuation,
  type BtwMode,
  type BtwTurnContext,
  type BtwTurnResult,
  type BtwTurnSettlement,
} from './btw.ts'
import { sshEnvironmentSchema, sshServerKeySchema, sshWorkspaceSchema, type SshServer } from '../workspace/ssh.ts'

export const SESSION_SCHEMA_VERSION = 20

const sessionIdSchema = z.string().uuid()
const entryIdSchema = z.string().uuid()
const timestampSchema = z.string().datetime()
const messagesSchema = z.array(sessionModelMessageSchema.and(z.object({ whycode: conversationMetadataSchema.optional() }))
  .refine(message => message.role === 'user' || !(message.whycode?.userTurn || message.whycode?.pdfIds || message.whycode?.auxiliaryImageIds), {
    path: ['whycode'], message: '只有用户消息和宿主生成的附件消息可以携带附件引用',
  })
  .refine(message => !message.whycode?.userTurn || !message.whycode.pdfIds, {
    path: ['whycode', 'pdfIds'], message: '正式输入的 PDF 引用应归入对应回合',
  })
  .refine(message => !message.whycode?.turnInterruption || (message.role === 'user' && !message.whycode.userTurn), {
    path: ['whycode', 'turnInterruption'], message: '只有宿主控制消息可以记录中断边界',
  })
  .refine(message => !message.whycode?.providerUsage || message.role === 'assistant', {
    path: ['whycode', 'providerUsage'], message: '只有模型回复可以记录 Provider 用量',
  })
  .refine(message => !message.whycode?.compactPdfs || (!message.whycode.userTurn && parseCompactSummaryMessage(message) !== null), {
    path: ['whycode', 'compactPdfs'], message: '只有压缩摘要可以携带补充 PDF 引用',
  }))
const reasoningEffortSelectionSchema = z.enum(['default', ...REASONING_EFFORT_LEVELS])
const modelSelectionShape = {
  modelId: z.string().min(1),
  reasoningEffort: reasoningEffortSelectionSchema.optional(),
  fastMode: z.boolean().optional(),
}
export const sessionForkOriginSchema = z.object({
  familyId: sessionIdSchema,
  sourceSessionId: sessionIdSchema,
  sourceTurnId: z.string().min(1),
  ordinal: z.number().int().min(2),
  baseTitle: z.string().min(1),
  createdAt: timestampSchema,
})
/** 工具步骤可持久化一批 PDF 页面图；用户输入使用独立上传数量边界。 */
const toolImageAttachmentsSchema = createImageAttachmentsSchema(PDF_VISUAL_MAX_PAGES)

function validateUserInputContent(
  input: {
    text: string
    attachments?: readonly ImageAttachment[]
    fileAttachments?: readonly FileAttachment[]
    imageDelivery?: ImageDeliveryMode
    answerTurnId?: string
    questionReply?: QuestionReply
    startsTurn?: boolean
  },
  ctx: z.RefinementCtx,
): void {
  if (input.answerTurnId && (!input.questionReply || input.startsTurn)) {
    ctx.addIssue({ code: 'custom', path: ['answerTurnId'], message: '只有回合内的提问回答可指定交付回合' })
  }
  validateUserMessageBody(input, ctx)
  const hasImages = Boolean(input.attachments?.length)
  if (hasImages && !input.imageDelivery) {
    ctx.addIssue({
      code: 'custom',
      path: ['imageDelivery'],
      message: '包含图片的输入必须记录图片交付方式',
    })
  }
  if (!hasImages && input.imageDelivery) {
    ctx.addIssue({
      code: 'custom',
      path: ['imageDelivery'],
      message: '没有图片的输入不能记录图片交付方式',
    })
  }
}

const pendingUserInputSchema = z.object({
  id: entryIdSchema,
  text: z.string(),
  attachments: userImageAttachmentsSchema.optional(),
  imageDelivery: imageDeliveryModeSchema.optional(),
  fileAttachments: fileAttachmentsSchema.optional(),
  pdfAttachments: pdfAttachmentsSchema.optional(),
  skills: z.array(activatedSkillSchema).min(1).max(SKILL_MAX_SELECTIONS_PER_MESSAGE).optional(),
  questionReply: questionReplySchema.optional(),
  answerTurnId: z.string().min(1).optional(),
  state: z.enum(['queued', 'restored']),
}).superRefine(validateUserInputContent)

export const queuedMessageActionSchema = z.discriminatedUnion('action', [
  z.strictObject({
    type: z.literal('queued-message-action'), action: z.literal('edit'), id: entryIdSchema,
    replacesRestoredInputIds: z.array(entryIdSchema).optional(),
  }),
  z.strictObject({ type: z.literal('queued-message-action'), action: z.enum(['discard', 'send-now']), id: entryIdSchema }),
])
export type QueuedMessageActionCommand = z.infer<typeof queuedMessageActionSchema>

export class SessionCorruptError extends Error {}

/** 覆盖目标在提交前已失效，此时日志尚未写入，用户可以重新选择。 */
export class RestoredDraftConflictError extends Error {}

const chainedEntrySchema = z.object({
  schemaVersion: z.literal(SESSION_SCHEMA_VERSION),
  sessionId: sessionIdSchema,
  uuid: entryIdSchema,
  parentUuid: entryIdSchema.nullable(),
  timestamp: timestampSchema,
})

const sessionStartSchema = chainedEntrySchema.extend({
  type: z.literal('session-start'),
  parentUuid: z.null(),
  workspace: workspaceBindingSchema,
  ...modelSelectionShape,
  customSystemPrompt: customSystemPromptSnapshotSchema.optional(),
  /** null 表示标题仍由首条用户输入派生；Fork 在创建时固定同族编号标题。 */
  title: z.string().nullable(),
  /** 仅记录来源，不参与运行时所有权；Fork 会话始终是独立事实源。 */
  forkOrigin: sessionForkOriginSchema.nullable(),
})

const turnStartSchema = chainedEntrySchema.extend({
  type: z.literal('turn-start'),
  turnId: z.string().min(1),
  /** 根输入不再是直接父节点时，仍以稳定 ID 原子确认其已经送达。 */
  rootInputId: entryIdSchema.optional(),
})

const userInputSchema = chainedEntrySchema.extend({
  type: z.literal('user-input'),
  text: z.string(),
  /** true 时该输入同时是可见时间线中的新回合消息。 */
  startsTurn: z.boolean(),
  /** 图片字节位于会话 attachments/；这里只保存可恢复的元数据。 */
  attachments: userImageAttachmentsSchema.optional(),
  imageDelivery: imageDeliveryModeSchema.optional(),
  fileAttachments: fileAttachmentsSchema.optional(),
  /** PDF 原文件位于会话 attachments/；这里只保存稳定引用元数据。 */
  pdfAttachments: pdfAttachmentsSchema.optional(),
  /** 输入被接受时解析出的完整 Skill 快照；后续磁盘变化不能改写已排队消息语义。 */
  skills: z.array(activatedSkillSchema).min(1).max(SKILL_MAX_SELECTIONS_PER_MESSAGE).optional(),
  /** 重新提交恢复草稿时，与新输入在同一次 append 中原子消费旧输入。 */
  consumesInputIds: z.array(entryIdSchema).min(1).optional(),
  /** 该根输入原位替换的旧回合；只由“中止后编辑”事务写入。 */
  replacesTurnId: z.string().min(1).optional(),
  questionReply: questionReplySchema.optional(),
  answerTurnId: z.string().min(1).optional(),
}).superRefine((input, ctx) => {
  validateUserInputContent(input, ctx)
  if (input.replacesTurnId && !input.startsTurn) {
    ctx.addIssue({ code: 'custom', message: '替换旧回合的输入必须开启新回合' })
  }
  input.attachments?.forEach((attachment, index) => {
    if (attachment.sessionId !== input.sessionId) {
      ctx.addIssue({
        code: 'custom',
        path: ['attachments', index, 'sessionId'],
        message: '附件必须属于当前会话',
      })
    }
  })
  input.pdfAttachments?.forEach((attachment, index) => {
    if (attachment.sessionId !== input.sessionId) {
      ctx.addIssue({
        code: 'custom',
        path: ['pdfAttachments', index, 'sessionId'],
        message: 'PDF 附件必须属于当前会话',
      })
    }
  })
})

const userInputRestoredSchema = chainedEntrySchema.extend({
  type: z.literal('user-input-restored'),
  inputIds: z.array(entryIdSchema).min(1),
})

const userInputDiscardedSchema = chainedEntrySchema.extend({
  type: z.literal('user-input-discarded'),
  inputIds: z.array(entryIdSchema).min(1),
})

const btwInputSchema = chainedEntrySchema.extend({
  type: z.literal('btw-input'),
  conversationId: sessionIdSchema,
  turnIndex: z.number().int().min(1).max(BTW_MAX_TURNS),
  mode: btwModeSchema,
  /** 原位编辑只替换最近一条侧输入，不增加侧链轮次。 */
  replacesInputId: entryIdSchema.optional(),
  text: z.string(),
  attachments: userImageAttachmentsSchema.optional(),
}).superRefine((input, ctx) => {
  validateUserInputContent({
    text: input.text,
    attachments: input.attachments,
    imageDelivery: input.attachments?.length ? 'native' : undefined,
  }, ctx)
  input.attachments?.forEach((attachment, index) => {
    if (attachment.sessionId !== input.sessionId) {
      ctx.addIssue({
        code: 'custom',
        path: ['attachments', index, 'sessionId'],
        message: '附件必须属于当前会话',
      })
    }
  })
})

const btwResponseSchema = chainedEntrySchema.extend({
  type: z.literal('btw-response'),
  inputId: entryIdSchema,
  conversationId: sessionIdSchema,
  turnIndex: z.number().int().min(1).max(BTW_MAX_TURNS),
  outcome: z.enum(['completed', 'stopped', 'error']),
  assistantText: btwAssistantTextSchema,
  toolSteps: z.array(btwToolStepSchema).optional(),
  reasoningText: z.string(),
  reasoningDurationMs: z.number().nonnegative(),
  durationMs: z.number().nonnegative(),
  interruptionReason: turnAbortReasonSchema.optional(),
  continuationAvailable: z.boolean(),
  error: z.string().min(1).optional(),
}).superRefine((response, ctx) => {
  response.toolSteps?.forEach((step, stepIndex) => {
    step.pdfAttachments?.forEach((attachment, index) => {
      if (attachment.sessionId !== response.sessionId) {
        ctx.addIssue({
          code: 'custom', path: ['toolSteps', stepIndex, 'pdfAttachments', index, 'sessionId'],
          message: 'PDF 附件必须属于当前会话',
        })
      }
    })
  })
  const hasAnswer = typeof response.assistantText === 'string' ? Boolean(response.assistantText.trim())
    : response.assistantText.some(part => part.text.trim())
  if (response.outcome === 'completed' && !hasAnswer) {
    ctx.addIssue({ code: 'custom', path: ['assistantText'], message: '完成的 BTW 必须包含答复' })
  }
  if (response.outcome === 'error' && !response.error) {
    ctx.addIssue({ code: 'custom', path: ['error'], message: '失败的 BTW 必须记录错误' })
  }
  if (response.outcome === 'stopped' && !response.interruptionReason) {
    ctx.addIssue({
      code: 'custom',
      path: ['interruptionReason'],
      message: '停止的 BTW 必须记录中断原因',
    })
  }
  if (response.outcome !== 'stopped' && response.interruptionReason) {
    ctx.addIssue({
      code: 'custom',
      path: ['interruptionReason'],
      message: '只有停止的 BTW 可以记录中断原因',
    })
  }
  if (
    response.continuationAvailable
    && (response.outcome === 'error' || response.turnIndex >= BTW_MAX_TURNS)
  ) {
    ctx.addIssue({
      code: 'custom',
      path: ['continuationAvailable'],
      message: '失败或达到轮次上限的 BTW 不能继续',
    })
  }
})

const questionSkippedSchema = chainedEntrySchema.extend({
  type: z.literal('question-skipped'),
  questionIds: z.array(z.string().min(1)).nonempty(),
})

const modelChangeSchema = chainedEntrySchema.extend({
  type: z.literal('model-change'),
  ...modelSelectionShape,
})

const sshWorkspaceEntrySchema = chainedEntrySchema.extend({
  type: z.literal('ssh-workspace'),
  workspace: sshWorkspaceSchema,
})

const sshScratchEntrySchema = chainedEntrySchema.extend({
  type: z.literal('ssh-scratch'),
  serverKey: sshServerKeySchema,
})

const projectInstructionsSchema = chainedEntrySchema.extend({
  type: z.literal('project-instructions'),
  version: z.string().regex(/^sha256:[a-f0-9]{64}$/).nullable(),
  message: sessionModelMessageSchema.nullable(),
})

const viewEventsEntrySchema = chainedEntrySchema.extend({
  type: z.literal('view-events'),
  events: z.array(viewEventSchema).min(1),
})

const messagesEntrySchema = chainedEntrySchema.extend({
  type: z.literal('messages'),
  turnId: z.string().min(1),
  messages: messagesSchema,
  sshBaseline: sshEnvironmentSchema.optional(),
  /** 本 step 由图片工具导入的会话附件；图片字节仍只位于 attachments/。 */
  attachments: toolImageAttachmentsSchema.optional(),
  /** 本 step 由工具导入的 PDF；原文件仍只位于 attachments/。 */
  pdfAttachments: pdfAttachmentsSchema.optional(),
  /** 与本批消息同一崩溃原子提交的权威任务状态；省略表示未变化。 */
  taskState: taskPlanStateSchema.optional(),
  /** 已关闭计划的最后一次展示随工具结果写入。 */
  terminalPlan: terminalTaskPlanSchema.optional(),
  /** 与本批模型消息同一原子记录确认送达的忙时输入。 */
  deliveredInputIds: z.array(entryIdSchema).min(1).optional(),
  /** 执行入口已写稳；重启时据此区分未执行与结果未知。 */
  startedToolCallId: z.string().min(1).optional(),
}).superRefine((entry, ctx) => {
  if (entry.terminalPlan && entry.taskState?.activePlan !== null) {
    ctx.addIssue({ code: 'custom', path: ['terminalPlan'], message: '计划终态必须与清空的活动状态一起提交' })
  }
  entry.attachments?.forEach((attachment, index) => {
    if (attachment.sessionId !== entry.sessionId) {
      ctx.addIssue({
        code: 'custom',
        path: ['attachments', index, 'sessionId'],
        message: '附件必须属于当前会话',
      })
    }
  })
  entry.pdfAttachments?.forEach((attachment, index) => {
    if (attachment.sessionId !== entry.sessionId) {
      ctx.addIssue({
        code: 'custom',
        path: ['pdfAttachments', index, 'sessionId'],
        message: 'PDF 附件必须属于当前会话',
      })
    }
  })
})

const turnEndSchema = chainedEntrySchema.extend({
  type: z.literal('turn-end'),
  turnId: z.string().min(1),
  stopReason: z.enum(['completed', 'waiting-user', 'paused', 'aborted', 'max-turns', 'error']),
})

const consensusTaskStartSchema = chainedEntrySchema.extend({
  type: z.literal('consensus-task-start'),
  taskId: z.string().min(1),
  state: consensusPersistedStateSchema,
  baseTaskState: taskPlanStateSchema,
  /** 共识失败/取消后仍需保留的原始请求；随中断标记一起恢复。 */
  userText: z.string().min(1),
  /** 共识任务开始前仍有效的对话回滚锚点；任务内锚点在回滚时必须丢弃。 */
  baseTurnIds: z.array(z.string().min(1)),
  /** 作为本次协商根请求被消费的持久输入。 */
  deliveredInputIds: z.array(entryIdSchema).min(1).optional(),
})

const consensusTaskEndSchema = chainedEntrySchema.extend({
  type: z.literal('consensus-task-end'),
  taskId: z.string().min(1),
  outcome: z.enum(['completed', 'paused', 'max-turns', 'aborted', 'error']),
  state: consensusPersistedStateSchema,
  rollbackMessages: messagesSchema.nullable(),
  /** 本条记录生效后的活动计划；取消/异常时等于任务起点状态。 */
  taskState: taskPlanStateSchema,
})

/** 正式用户消息的身份和位置共同确定压缩后可回退的前缀。 */
export function compactedUserTurnStart(messages: readonly ModelMessage[]) {
  const messageCount = latestUserTurnIndex(messages)
  const root = messages[messageCount]
  return root?.role === 'user' ? { turnId: userTurn(root)!.id, messageCount } : null
}

const snapshotSchema = chainedEntrySchema.extend({
  type: z.literal('snapshot'),
  parentUuid: z.null(),
  reason: z.enum(['compact', 'rollback', 'recovery']),
  compaction: contextCompactedSchema.optional(),
  sshBaseline: sshEnvironmentSchema.optional(),
  activeTurnId: z.string().min(1).nullable(),
  activeConsensusTaskId: z.string().min(1).nullable(),
  activeConsensusBaseMessages: messagesSchema.nullable(),
  activeConsensusBaseTaskState: taskPlanStateSchema.nullable(),
  activeConsensusBaseTurnIds: z.array(z.string().min(1)).nullable(),
  consensusState: consensusPersistedStateSchema.nullable(),
  taskState: taskPlanStateSchema,
  ...modelSelectionShape,
  messages: messagesSchema,
  /** 换根时携带忙时输入；当前 schema 不为开发期旧会话补兼容默认值。 */
  pendingUserInputs: z.array(pendingUserInputSchema),
  /** 每个回合起点引用本快照 messages 的前缀。 */
  turnStarts: z.array(z.object({
    turnId: z.string().min(1),
    messageCount: z.number().int().nonnegative(),
    taskState: taskPlanStateSchema,
  })),
}).superRefine((snapshot, ctx) => {
  if (snapshot.compaction && snapshot.reason !== 'compact') {
    ctx.addIssue({ code: 'custom', path: ['compaction'], message: '只有压缩快照可记录压缩用量' })
  }
  const turnIds = new Set<string>()
  snapshot.turnStarts.forEach((start, index) => {
    if (turnIds.has(start.turnId)) {
      ctx.addIssue({ code: 'custom', path: ['turnStarts', index, 'turnId'], message: '回合边界重复' })
    }
    turnIds.add(start.turnId)
    if (start.messageCount >= snapshot.messages.length) {
      ctx.addIssue({ code: 'custom', path: ['turnStarts', index, 'messageCount'], message: '回合边界超出快照历史' })
    }
  })
  const [start] = snapshot.turnStarts
  if (snapshot.reason === 'compact' && start) {
    const root = compactedUserTurnStart(snapshot.messages)
    if (snapshot.turnStarts.length !== 1 || !root || start.turnId !== root.turnId || start.messageCount !== root.messageCount) {
      ctx.addIssue({ code: 'custom', path: ['turnStarts'], message: '压缩边界必须指向保留的最新正式用户消息' })
    }
  }
  snapshot.pendingUserInputs.forEach((input, inputIndex) => {
    input.attachments?.forEach((attachment, attachmentIndex) => {
      if (attachment.sessionId !== snapshot.sessionId) {
        ctx.addIssue({
          code: 'custom',
          path: ['pendingUserInputs', inputIndex, 'attachments', attachmentIndex, 'sessionId'],
          message: '附件必须属于当前会话',
        })
      }
    })
    input.pdfAttachments?.forEach((attachment, attachmentIndex) => {
      if (attachment.sessionId !== snapshot.sessionId) {
        ctx.addIssue({
          code: 'custom',
          path: ['pendingUserInputs', inputIndex, 'pdfAttachments', attachmentIndex, 'sessionId'],
          message: 'PDF 附件必须属于当前会话',
        })
      }
    })
  })
})

export const sessionEntrySchema = z.discriminatedUnion('type', [
  sessionStartSchema,
  questionSkippedSchema,
  userInputSchema,
  userInputRestoredSchema,
  userInputDiscardedSchema,
  btwInputSchema,
  btwResponseSchema,
  modelChangeSchema,
  sshWorkspaceEntrySchema,
  sshScratchEntrySchema,
  projectInstructionsSchema,
  viewEventsEntrySchema,
  turnStartSchema,
  messagesEntrySchema,
  turnEndSchema,
  consensusTaskStartSchema,
  consensusTaskEndSchema,
  snapshotSchema,
])

export type SessionEntry = z.infer<typeof sessionEntrySchema>
export type TurnStart = Extract<SessionEntry, { type: 'snapshot' }>['turnStarts'][number]
export type PendingUserInput = z.infer<typeof pendingUserInputSchema>

export const sessionMetadataSchema = z.object({
  schemaVersion: z.literal(SESSION_SCHEMA_VERSION),
  sessionId: sessionIdSchema,
  workspace: workspaceBindingSchema,
  ...modelSelectionShape,
  /** 从整个 JSONL 派生的型号引用，包含切换前及可 Fork 的历史选择。 */
  referencedModelIds: z.array(z.string().min(1)).min(1),
  reasoningEffort: reasoningEffortSelectionSchema,
  title: z.string(),
  lastUserText: z.string(),
  hasPendingQuestions: z.boolean(),
  createdAt: timestampSchema,
  updatedAt: timestampSchema,
  status: z.enum([
    'idle',
    'running',
    'waiting-user',
    'paused',
    'max-turns',
    'interrupted',
    'error',
  ]),
  forkOrigin: sessionForkOriginSchema.nullable(),
})

export type SessionMetadata = z.infer<typeof sessionMetadataSchema>
export type SessionForkOrigin = z.infer<typeof sessionForkOriginSchema>

interface SessionSummaryBase {
  sessionId: string
  referencedModelIds: string[]
  title: string
  lastUserText: string
  hasPendingQuestions?: boolean
  createdAt: string
  updatedAt: string
}

/**
 * 会话列表的只读摘要。列表可见性不等于可恢复性：旧版本或损坏的合法会话目录
 * 仍必须暴露给宿主，以便用户删除，而不能成为磁盘上的隐形残留。
 */
export type SessionSummary =
  | SessionSummaryBase & ModelRequestSettings & {
      resumable: true
      workspace: WorkspaceBinding
      modelId: string
      status: SessionStatus
      unavailableReason?: never
    }
  | SessionSummaryBase & {
      resumable: false
      /** metadata 无法可信读取时保持 unknown，不能误标成无工作区。 */
      workspace?: WorkspaceBinding
      modelId: string | null
      status: 'unavailable'
      unavailableReason: string
    }

export interface SessionCreateInput extends Partial<ModelRequestSettings> {
  /** 宿主在准备工作区前登记的稳定身份；省略时由 Store 分配。 */
  sessionId?: string
  workspace: WorkspaceBinding
  modelId: string
  customSystemPrompt?: CustomSystemPromptSnapshot
}

export interface LoadedSession {
  metadata: SessionMetadata
  customSystemPrompt: CustomSystemPromptSnapshot | undefined
  messages: ModelMessage[]
  viewEvents: ViewEvent[]
  /** 与 viewEvents 严格同序；由已有 JSONL entry 时间派生，不增加会话 schema 字段。 */
  viewEventTimestamps: string[]
  /** 用户输入与图片工具在该会话中持久化的全部附件元数据。 */
  imageAttachments: ImageAttachment[]
  fileAttachments: FileAttachment[]
  /** 用户输入与工具在该会话中持久化的全部 PDF 元数据。 */
  pdfAttachments: PdfAttachment[]
  /** 与快照共用起点，只在读取指定回合时展开消息前缀。 */
  turnStarts: Map<string, TurnStart>
  /** 每个活动 turn 开始前的协商累计状态；由既有 JSONL 边界派生。 */
  turnStartConsensusStates: Map<string, ConsensusPersistedState | null>
  /** 活动 turn 对应根输入的完整 Skill 快照；供最新根消息编辑时精确复用。 */
  turnStartSkills: Map<string, ActivatedSkill[]>
  entries: SessionEntry[]
  leafUuid: string
  interruptedTurnId: string | null
  /** 已展示但尚未进入完整 turn/messages 或共识起点的根用户输入。 */
  undeliveredUserInputIds: string[]
  /** 未送达的排队输入；仅用户取回编辑的输入处于 restored 状态。 */
  pendingUserInputs: PendingUserInput[]
  interruptedConsensusTaskId: string | null
  interruptedConsensusBaseMessages: ModelMessage[] | null
  interruptedConsensusBaseTaskState: TaskPlanState | null
  interruptedConsensusBaseTurnIds: string[] | null
  consensusState: ConsensusPersistedState | null
  taskState: TaskPlanState
  /** 最近一条侧链；即使达到上限或失败也保留，以支持最新消息原位编辑。 */
  btwConversation: BtwConversation | null
  /** 进程退出时没有终态的侧输入；恢复入口会先补写 stopped 终态。 */
  interruptedBtw: { context: BtwTurnContext; invalidated: boolean } | null
}

export interface SessionRecorder {
  readonly sshBaseline?: readonly SshServer[]
  readonly sessionId: string
  readonly customSystemPrompt: CustomSystemPromptSnapshot | undefined
  readonly checkpointDirectory: string
  readonly attachmentDirectory: string
  readonly initialMessages: readonly ModelMessage[]
  readonly initialViewEvents: readonly ViewEvent[]
  readonly initialViewEventTimestamps: readonly string[]
  readonly initialImageAttachments: readonly ImageAttachment[]
  readonly initialFileAttachments: readonly FileAttachment[]
  readonly initialPdfAttachments: readonly PdfAttachment[]
  readonly interruptedTurnId: string | null
  readonly undeliveredUserInputIds: readonly string[]
  readonly pendingUserInputs: readonly PendingUserInput[]
  readonly interruptedConsensusTaskId: string | null
  readonly initialConsensusState: ConsensusPersistedState | null
  readonly initialTaskState: TaskPlanState
  readonly btwContinuation: BtwContinuation | null
  /** 最近一条仍可编辑的侧链轮次；达到上限或失败后也保留。 */
  readonly latestBtwTurn: BtwConversationTurn | null
  /** 返回当前活动历史中该回合之前的消息，已移除的回合返回 null。 */
  messagesBeforeTurn(turnId: string): ModelMessage[] | null
  /** undefined = turn 已不在活动父链；null = turn 起点没有活动计划。 */
  taskStateBeforeTurn(turnId: string): TaskPlanState | undefined
  /** undefined = turn 已不在活动父链；null = turn 前尚无协商累计状态。 */
  consensusStateBeforeTurn(turnId: string): ConsensusPersistedState | null | undefined
  /** null = turn 已不在活动父链；空数组 = 根输入没有选择 Skill。 */
  skillsForTurn(turnId: string): ActivatedSkill[] | null
  recordUserInput(
    text: string,
    startsTurn: boolean,
    attachments?: readonly ImageAttachment[],
    pdfAttachments?: readonly PdfAttachment[],
    skills?: readonly ActivatedSkill[],
    imageDelivery?: ImageDeliveryMode,
    fileAttachments?: readonly FileAttachment[],
  ): Promise<void>
  /** Main 预先分配 ID，使落盘记录与运行时 steering 使用同一身份。 */
  recordUserInputWithId(
    inputId: string,
    text: string,
    startsTurn: boolean,
    attachments?: readonly ImageAttachment[],
    consumesInputIds?: readonly string[],
    pdfAttachments?: readonly PdfAttachment[],
    skills?: readonly ActivatedSkill[],
    imageDelivery?: ImageDeliveryMode,
    questionReply?: QuestionReply,
    answerTurnId?: string,
    fileAttachments?: readonly FileAttachment[],
  ): Promise<void>
  recordBtwInput(
    mode: BtwMode,
    text: string,
    attachments?: readonly ImageAttachment[],
  ): Promise<BtwTurnContext>
  recordBtwEditInput(inputId: string, text: string): Promise<BtwTurnContext>
  recordBtwResponse(
    context: BtwTurnContext,
    result: BtwTurnResult,
  ): Promise<BtwTurnSettlement>
  /**
   * 把回滚换根与编辑后的新根输入作为一次 flush 提交；旧 JSONL 分支保留审计，
   * 活动模型历史从 rollbackMessages 继续。
   */
  recordTurnEditInput(
    previousTurnId: string,
    inputId: string,
    text: string,
    rollbackMessages: ModelMessage[],
    rollbackTaskState: TaskPlanState,
    attachments?: readonly ImageAttachment[],
    pdfAttachments?: readonly PdfAttachment[],
    skills?: readonly ActivatedSkill[],
    imageDelivery?: ImageDeliveryMode,
    questionReply?: QuestionReply,
    fileAttachments?: readonly FileAttachment[],
  ): Promise<void>
  recordQuestionSkips(ids: string[]): Promise<void>
  recordViewEvents(events: RecordedViewEvent[]): Promise<void>
  recordTurnStart(
    turnId: string,
    messages: ModelMessage[],
    deliveredInputIds?: readonly string[],
    rootInputId?: string,
    skills?: readonly ActivatedSkill[],
  ): Promise<void>
  recordProjectInstructions(update: ProjectInstructionsUpdate): Promise<void>
  recordStep(
    turnId: string,
    messages: ModelMessage[],
    taskState?: TaskPlanState,
    resources?: {
      attachments?: readonly ImageAttachment[]
      pdfAttachments?: readonly PdfAttachment[]
      deliveredInputIds?: readonly string[]
      sshBaseline?: readonly SshServer[]
      startedToolCallId?: string
      terminalPlan?: TerminalTaskPlan
    },
  ): Promise<void>
  recordTurnEnd(turnId: string, stopReason: StopReason): Promise<void>
  recordSnapshot(
    reason: 'compact' | 'rollback',
    messages: ModelMessage[],
    activeTurnId?: string,
    taskState?: TaskPlanState,
    compaction?: Extract<CoreEvent, { type: 'context-compacted' }>,
    sshBaseline?: readonly SshServer[],
  ): Promise<void>
  recordConsensusTaskStart(
    taskId: string,
    state: ConsensusPersistedState,
    userText: string,
    deliveredInputIds?: readonly string[],
    skills?: readonly ActivatedSkill[],
  ): Promise<void>
  markUserInputsRestored(inputIds: readonly string[], replacesRestoredInputIds?: readonly string[]): Promise<void>
  markUserInputsDiscarded(inputIds: readonly string[]): Promise<void>
  recordConsensusTaskEnd(
    taskId: string,
    outcome: ConsensusTaskOutcome,
    state: ConsensusPersistedState,
    interruptionReason: TurnAbortReason | null,
  ): Promise<void>
  updateModelSelection(modelId: string, settings: ModelRequestSettings): Promise<void>
}

export type SessionStatus = SessionMetadata['status']
