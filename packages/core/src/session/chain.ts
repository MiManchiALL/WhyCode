import type { ModelMessage, ToolResultPart } from 'ai'
import { withFileReferences } from '../attachments/file-messages.ts'
import type { FileAttachment } from '../attachments/files.ts'
import { questionsForBatch } from '../user-questions.ts'
import { userTurn, withUserTurn } from '../context/user-turn.ts'
import { keepsConsensusProgress, type ConsensusPersistedState } from '../consensus/types.ts'
import { cloneTaskPlanState, emptyTaskPlanState, type TaskPlanState } from '../tasks/types.ts'
import { availableQuestions, pendingUserQuestions, withQuestionReply, applyQuestionSkips } from '../context/question-state.ts'
import {
  SESSION_SCHEMA_VERSION,
  sessionEntrySchema,
  type LoadedSession,
  type PendingUserInput,
  type SessionEntry,
} from './types.ts'
import type { ViewEvent } from './view-events.ts'
import { responseViewEvents } from './response-view.ts'
import { latestVisibleTaskPlan, taskPlanViewBeforeTurn } from './task-plan-view.ts'
import { appendOrderedMessages, interruptedToolResults } from './tool-execution.ts'
import { createImageUserMessage } from '../attachments/messages.ts'
import type { ImageAttachment, ImageDeliveryMode } from '../attachments/types.ts'
import { referencedPdfAttachmentIds, withPdfAttachmentReferences } from '../pdf/messages.ts'
import type { PdfAttachment } from '../pdf/types.ts'
import type { ReasoningEffortSelection } from '../providers/catalog.ts'
import { skillSummary, type ActivatedSkill } from '../skills/types.ts'
import { parseSkillDocument, skillContentDigest } from '../skills/parser.ts'
import {
  applyProjectInstructions,
  isProjectInstructionsMessage,
  validateProjectInstructionsUpdate,
} from '../instructions/project.ts'
import {
  canContinueBtw,
  type BtwConversation,
  type BtwConversationTurn,
  type BtwTurnContext,
} from './btw.ts'

export class SessionCorruptError extends Error {}

export function parseTranscript(text: string): SessionEntry[] {
  const lines = text.split('\n')
  const lastContentIndex = findLastContentIndex(lines)
  const entries: SessionEntry[] = []

  for (let i = 0; i <= lastContentIndex; i++) {
    const line = lines[i]!.trim()
    if (!line) continue
    let value: unknown
    try {
      value = JSON.parse(line)
    } catch {
      if (i === lastContentIndex) continue
      throw new SessionCorruptError(`会话记录第 ${i + 1} 行损坏`)
    }
    const parsed = sessionEntrySchema.safeParse(value)
    if (!parsed.success) throw new SessionCorruptError(`会话记录第 ${i + 1} 行结构无效`)
    entries.push(parsed.data)
  }
  if (entries.length === 0) throw new SessionCorruptError('会话记录为空或完全损坏')
  return entries
}

export function buildLoadedSession(entries: SessionEntry[]): LoadedSession {
  validateUniqueIds(entries)
  const starts = entries.filter((entry) => entry.type === 'session-start')
  if (starts.length !== 1 || entries[0]?.type !== 'session-start') {
    throw new SessionCorruptError('会话必须且只能以一个 session-start 开始')
  }
  const start = starts[0]!
  if (entries.some((entry) => entry.sessionId !== start.sessionId)) {
    throw new SessionCorruptError('会话记录混入了其他 sessionId')
  }
  validateEntrySemantics(entries)

  const chain = buildActiveChain(entries)
  const pendingUserInputs = collectPendingUserInputs(chain)
  const undeliveredUserInputs = findUndeliveredUserInputs(chain)
  const undeliveredById = new Map(undeliveredUserInputs.map((input) => [input.id, input]))
  const work = findInterruptedWork(chain, undeliveredById)
  const messages = work.interruptedConsensusTaskId
    ? (work.interruptedConsensusBaseMessages ?? [])
    : collectMessages(chain, undeliveredById)
  const consensusState = collectConsensusState(chain)
  const turnStarts = collectTurnStarts(chain, undeliveredById)
  const turnStartConsensusStates = collectTurnStartConsensusStates(
    entries,
    turnStarts.messages.keys(),
  )
  const turnStartSkills = collectTurnStartSkills(entries, turnStarts.messages.keys())
  const taskState = work.interruptedConsensusTaskId
    ? work.interruptedConsensusBaseTaskState ?? emptyTaskPlanState()
    : collectTaskState(chain)
  const viewTimeline = collectViewEvents(entries)
  const viewEvents = viewTimeline.events
  const viewEventTimestamps = viewTimeline.timestamps
  const imageAttachments = collectImageAttachments(entries)
  const pdfAttachments = collectPdfAttachments(entries)
  const btwState = collectBtwState(entries)
  const planEventCount = viewEvents.length
  reconcileTaskPlanView(viewEvents, taskState)
  if (viewEvents.length > planEventCount) viewEventTimestamps.push(chain.at(-1)!.timestamp)
  const pendingQuestions = pendingUserQuestions(messages)
  const visible = new Set<string>()
  for (const entry of viewEvents) {
    if (entry.type !== 'core-event') continue
    const event = entry.event
    if (event.type === 'user-question') for (const question of questionsForBatch(event.question)) visible.add(question.id)
    if (event.type === 'user-question-resolved') for (const reply of event.resolutions) visible.delete(reply.id)
    if (event.type === 'user-message-edited' || (event.type === 'checkpoint-restored' && event.ok && event.scope === 'files-and-chat')) {
      visible.clear()
      for (const question of event.questions ?? []) visible.add(question.id)
      if (event.type === 'user-message-edited') for (const reply of event.questionReply ?? []) visible.delete(reply.id)
    }
  }
  if (visible.size !== pendingQuestions.length || pendingQuestions.some(question => !visible.has(question.id))) {
    viewEvents.push({ type: 'pending-questions', questions: pendingQuestions })
    viewEventTimestamps.push(chain.at(-1)!.timestamp)
  }
  const modelSelection = collectModelSelection(
    chain,
    start.modelId,
    start.reasoningEffort ?? 'default',
  )
  const {
    interruptedTurnId,
    interruptedConsensusTaskId,
    interruptedConsensusBaseMessages,
    interruptedConsensusBaseTurnIds,
  } = work
  const last = chain.at(-1)!
  const status = deriveStatus(
    chain,
    interruptedTurnId,
    interruptedConsensusTaskId,
    undeliveredUserInputs.length > 0,
    pendingQuestions.length > 0,
  )
  const discardedInputIds = new Set(entries.flatMap((entry) =>
    entry.type === 'user-input-discarded' ? entry.inputIds : []))
  const recordedInputs = entries.flatMap((entry) =>
    entry.type === 'user-input' && !discardedInputIds.has(entry.uuid) ? [userInputLabel(entry)] : [])
  const userTextMetadata = sessionUserTextMetadata(messages, recordedInputs)
  const createdAt = start.forkOrigin?.createdAt ?? start.timestamp

  return {
    entries,
    customSystemPrompt: start.customSystemPrompt
      ? structuredClone(start.customSystemPrompt)
      : undefined,
    messages,
    viewEvents,
    viewEventTimestamps,
    imageAttachments,
    fileAttachments: collectFileAttachments(entries),
    pdfAttachments,
    turnStartMessages: turnStarts.messages,
    turnStartTaskStates: turnStarts.taskStates,
    turnStartConsensusStates,
    turnStartSkills,
    leafUuid: last.uuid,
    interruptedTurnId,
    undeliveredUserInputIds: undeliveredUserInputs.map((input) => input.id),
    pendingUserInputs,
    interruptedConsensusTaskId,
    interruptedConsensusBaseMessages,
    interruptedConsensusBaseTaskState: work.interruptedConsensusBaseTaskState,
    interruptedConsensusBaseTurnIds,
    consensusState,
    taskState,
    btwConversation: btwState.conversation,
    interruptedBtw: btwState.pending,
    metadata: {
      schemaVersion: SESSION_SCHEMA_VERSION,
      sessionId: start.sessionId,
      workspace: start.workspace,
      modelId: modelSelection.modelId,
      referencedModelIds: [...new Set(entries.flatMap((entry) =>
        'modelId' in entry ? [entry.modelId] : []))],
      reasoningEffort: modelSelection.reasoningEffort,
      title: start.title ?? userTextMetadata.title,
      lastUserText: userTextMetadata.lastUserText,
      createdAt,
      updatedAt: last.timestamp > createdAt ? last.timestamp : createdAt,
      status,
      hasPendingQuestions: availableQuestions(pendingQuestions, pendingUserInputs).length > 0,
      forkOrigin: start.forkOrigin,
    },
  }
}

/**
 * turn 边界的协商累计状态来自既有 snapshot / consensus task 记录。使用完整审计记录
 * 而不是只看活动链，保证回滚快照保留的 turn 仍能恢复其原始起点状态。
 */
function collectTurnStartConsensusStates(
  entries: readonly SessionEntry[],
  activeTurnIds: Iterable<string>,
): Map<string, ConsensusPersistedState | null> {
  const active = new Set(activeTurnIds)
  const all = new Map<string, ConsensusPersistedState | null>()
  let state: ConsensusPersistedState | null = null
  for (const entry of entries) {
    if (entry.type === 'snapshot') state = structuredClone(entry.consensusState)
    if (entry.type === 'consensus-task-start' || entry.type === 'consensus-task-end') {
      state = structuredClone(entry.state)
    }
    if (entry.type === 'turn-start') all.set(entry.turnId, structuredClone(state))
  }
  return new Map([...all].filter(([turnId]) => active.has(turnId)))
}

function collectImageAttachments(entries: SessionEntry[]): ImageAttachment[] {
  const attachments = new Map<string, { serialized: string; value: ImageAttachment }>()
  for (const entry of entries) {
    const values = entry.type === 'user-input' || entry.type === 'messages' || entry.type === 'btw-input'
      ? entry.attachments ?? []
      : entry.type === 'snapshot'
        ? entry.pendingUserInputs.flatMap((input) => input.attachments ?? [])
        : []
    for (const value of values) {
      const serialized = JSON.stringify(value)
      const previous = attachments.get(value.storageName)
      if (previous && previous.serialized !== serialized) {
        throw new SessionCorruptError(`图片附件元数据冲突：${value.storageName}`)
      }
      if (!previous) attachments.set(value.storageName, { serialized, value })
    }
  }
  return [...attachments.values()].map(({ value }) => value)
}

export function assertFileAttachmentsCompatible(known: ReadonlyMap<string, FileAttachment>, incoming: readonly FileAttachment[]): void {
  for (const file of incoming) {
    const previous = known.get(file.id)
    if (!previous) continue
    const sameSource = file.kind === 'local'
      ? previous.kind === 'local' && previous.path === file.path
      : previous.kind === 'ssh' && previous.sha256 === file.sha256
    if (!sameSource || previous.name !== file.name || previous.byteLength !== file.byteLength) {
      throw new SessionCorruptError(`普通附件元数据冲突：${file.id}`)
    }
  }
}

function collectFileAttachments(entries: readonly SessionEntry[]): FileAttachment[] {
  const files = new Map<string, FileAttachment>()
  for (const entry of entries) {
    if (entry.type !== 'user-input' || !entry.fileAttachments) continue
    assertFileAttachmentsCompatible(files, entry.fileAttachments)
    for (const file of entry.fileAttachments) files.set(file.id, file)
  }
  return [...files.values()]
}

function collectPdfAttachments(entries: SessionEntry[]): PdfAttachment[] {
  const attachments = new Map<string, { serialized: string; value: PdfAttachment }>()
  for (const entry of entries) {
    const values = entry.type === 'user-input' || entry.type === 'messages'
      ? entry.pdfAttachments ?? []
      : entry.type === 'btw-response'
        ? entry.toolSteps?.flatMap((step) => step.pdfAttachments ?? []) ?? []
        : entry.type === 'snapshot'
          ? entry.pendingUserInputs.flatMap((input) => input.pdfAttachments ?? [])
          : []
    for (const value of values) {
      const serialized = JSON.stringify(value)
      const previous = attachments.get(value.storageName)
      if (previous && previous.serialized !== serialized) {
        throw new SessionCorruptError(`PDF 附件元数据冲突：${value.storageName}`)
      }
      if (!previous) attachments.set(value.storageName, { serialized, value })
    }
  }
  return [...attachments.values()].map(({ value }) => value)
}

/**
 * steering 身份随 JSONL 父链重放；送达确认与模型消息同条提交，崩溃只会落在
 * “仍排队”一侧，不会出现模型已消费但事实源仍把它重复恢复的分裂状态。
 */
function collectPendingUserInputs(chain: SessionEntry[]): PendingUserInput[] {
  const pending = new Map<string, PendingUserInput>()

  for (const entry of chain) {
    if (entry.type === 'snapshot') {
      pending.clear()
      for (const input of entry.pendingUserInputs) {
        if (pending.has(input.id)) {
          throw new SessionCorruptError(`snapshot 包含重复待处理输入：${input.id}`)
        }
        pending.set(input.id, structuredClone(input))
      }
      continue
    }

    if (entry.type === 'user-input') {
      consumeRestoredInputs(pending, entry.consumesInputIds ?? [])
      if (!entry.startsTurn) {
        if (pending.has(entry.uuid)) {
          throw new SessionCorruptError(`待处理输入 ID 重复：${entry.uuid}`)
        }
        pending.set(entry.uuid, {
          id: entry.uuid,
          text: entry.text,
          ...(entry.questionReply ? { questionReply: entry.questionReply } : {}),
          ...(entry.answerTurnId ? { answerTurnId: entry.answerTurnId } : {}),
          ...(entry.attachments?.length ? { attachments: entry.attachments } : {}),
          ...(entry.attachments?.length ? { imageDelivery: entry.imageDelivery } : {}),
          ...(entry.pdfAttachments?.length ? { pdfAttachments: entry.pdfAttachments } : {}),
          ...(entry.fileAttachments?.length ? { fileAttachments: entry.fileAttachments } : {}),
          ...(entry.skills?.length ? { skills: entry.skills } : {}),
          state: 'queued',
        })
      }
      continue
    }

    if (entry.type === 'user-input-restored') {
      for (const inputId of entry.inputIds) {
        const input = pending.get(inputId)
        if (!input || input.state !== 'queued') {
          throw new SessionCorruptError(`只能退回仍在排队的输入：${inputId}`)
        }
        pending.set(inputId, { ...input, state: 'restored' })
      }
      continue
    }

    if (entry.type === 'user-input-discarded') {
      for (const inputId of entry.inputIds) {
        if (!pending.delete(inputId)) throw new SessionCorruptError(`只能丢弃仍待处理的输入：${inputId}`)
      }
      continue
    }

    if (entry.type === 'messages' || entry.type === 'consensus-task-start') {
      deliverQueuedInputs(pending, entry.deliveredInputIds ?? [])
    }
  }

  return [...pending.values()].map((input) => structuredClone(input))
}

function consumeRestoredInputs(
  pending: Map<string, PendingUserInput>,
  inputIds: readonly string[],
): void {
  for (const inputId of inputIds) {
    const input = pending.get(inputId)
    if (!input || input.state !== 'restored') {
      throw new SessionCorruptError(`只能消费已恢复到草稿的输入：${inputId}`)
    }
    pending.delete(inputId)
  }
}

function deliverQueuedInputs(
  pending: Map<string, PendingUserInput>,
  inputIds: readonly string[],
): void {
  for (const inputId of inputIds) {
    const input = pending.get(inputId)
    if (!input || input.state !== 'queued') {
      throw new SessionCorruptError(`只能确认送达仍在排队的输入：${inputId}`)
    }
    pending.delete(inputId)
  }
}

function collectTurnStarts(
  chain: SessionEntry[],
  undeliveredById: ReadonlyMap<string, UndeliveredUserInput>,
): {
  messages: Map<string, ModelMessage[]>
  taskStates: Map<string, TaskPlanState>
} {
  const starts = new Map<string, ModelMessage[]>()
  const taskStates = new Map<string, TaskPlanState>()
  let messages: ModelMessage[] = []
  let taskState = emptyTaskPlanState()
  let activeConsensusBaseMessages: ModelMessage[] | null = null
  let activeConsensusBaseTurnIds: Set<string> | null = null
  const partialTurnIds = new Set(
    [...undeliveredById.values()].flatMap((input) => input.partialTurnId ?? []),
  )
  for (const entry of chain) {
    if (entry.type === 'snapshot') {
      starts.clear()
      taskStates.clear()
      messages = [...entry.messages]
      taskState = cloneTaskPlanState(entry.taskState)
      activeConsensusBaseMessages = entry.activeConsensusBaseMessages
        ? [...entry.activeConsensusBaseMessages]
        : null
      activeConsensusBaseTurnIds = entry.activeConsensusBaseTurnIds
        ? new Set(entry.activeConsensusBaseTurnIds)
        : null
      for (const start of entry.turnStarts) {
        starts.set(start.turnId, messages.slice(0, start.messageCount))
        taskStates.set(start.turnId, cloneTaskPlanState(start.taskState))
      }
    }
    if (entry.type === 'project-instructions') {
      messages = applyProjectInstructions(messages, entry.message)
      if (activeConsensusBaseMessages) {
        activeConsensusBaseMessages = applyProjectInstructions(
          activeConsensusBaseMessages,
          entry.message,
        )
      }
      for (const [turnId, start] of starts) {
        starts.set(turnId, applyProjectInstructions(start, entry.message))
      }
    }
    if (entry.type === 'question-skipped') {
      applyQuestionSkips(messages, entry.questionIds)
    }
    if (entry.type === 'user-input' && undeliveredById.has(entry.uuid)) {
      const message = userInputMessage(
        entry.text, entry.attachments, entry.imageDelivery, entry.pdfAttachments, entry.fileAttachments,
      )
      const input = entry.questionReply ? withQuestionReply(message, entry.questionReply) : message
      messages.push(input)
      activeConsensusBaseMessages?.push(input)
    }
    if (entry.type === 'consensus-task-start') {
      activeConsensusBaseMessages = [
        ...messages,
        withUserTurn({ role: 'user', content: entry.userText }, entry.taskId, true),
      ]
      activeConsensusBaseTurnIds = new Set(entry.baseTurnIds)
    }
    if (entry.type === 'turn-start' && !partialTurnIds.has(entry.turnId)) {
      starts.set(entry.turnId, [...messages])
      taskStates.set(entry.turnId, cloneTaskPlanState(taskState))
    }
    if (entry.type === 'messages') {
      appendOrderedMessages(messages, entry.messages)
      if (entry.taskState) taskState = cloneTaskPlanState(entry.taskState)
    }
    if (entry.type === 'consensus-task-end' && entry.rollbackMessages) {
      messages = consensusRollbackMessages(entry.rollbackMessages, activeConsensusBaseMessages)
      if (activeConsensusBaseTurnIds) {
        retainMapKeys(starts, activeConsensusBaseTurnIds)
        retainMapKeys(taskStates, activeConsensusBaseTurnIds)
      }
    }
    if (entry.type === 'consensus-task-end') {
      taskState = cloneTaskPlanState(entry.taskState)
      activeConsensusBaseMessages = null
      activeConsensusBaseTurnIds = null
    }
  }
  if (activeConsensusBaseTurnIds) {
    retainMapKeys(starts, activeConsensusBaseTurnIds)
    retainMapKeys(taskStates, activeConsensusBaseTurnIds)
  }
  return { messages: starts, taskStates }
}

/**
 * 回滚快照会成为新的活动根，但被保留 turn 的原始 user-input/turn-start 仍在
 * JSONL 审计记录中；因此从完整记录解析精确快照，再只暴露当前活动 turn。
 */
function collectTurnStartSkills(
  entries: readonly SessionEntry[],
  activeTurnIds: Iterable<string>,
): Map<string, ActivatedSkill[]> {
  const active = new Set(activeTurnIds)
  const entriesById = new Map(entries.map((entry) => [entry.uuid, entry]))
  const inputs = new Map(entries.flatMap((entry) =>
    entry.type === 'user-input' ? [[entry.uuid, entry] as const] : []))
  const initialBatches = new Map(entries.flatMap((entry) =>
    entry.type === 'messages' && entry.parentUuid
      ? [[entry.parentUuid, entry] as const]
      : []))
  const skills = new Map<string, ActivatedSkill[]>()
  for (const entry of entries) {
    if (entry.type !== 'turn-start' || !active.has(entry.turnId)) continue
    const inputIds: string[] = []
    const rootInputId = entry.rootInputId
      ?? consensusRootInputId(entry.parentUuid, entriesById)
    if (rootInputId) inputIds.push(rootInputId)
    const initialBatch = initialBatches.get(entry.uuid)
    if (initialBatch?.turnId === entry.turnId) {
      inputIds.push(...(initialBatch.deliveredInputIds ?? []))
    }
    const snapshots = new Map<string, ActivatedSkill>()
    for (const inputId of inputIds) {
      for (const skill of inputs.get(inputId)?.skills ?? []) {
        snapshots.set(skill.id, structuredClone(skill))
      }
    }
    skills.set(entry.turnId, [...snapshots.values()])
  }
  for (const turnId of active) {
    if (!skills.has(turnId)) skills.set(turnId, [])
  }
  return skills
}

/** 最终 Main turn 位于共识事务内部时，从事务起点追溯原始根输入。 */
function consensusRootInputId(
  parentUuid: string | null,
  entriesById: ReadonlyMap<string, SessionEntry>,
): string | undefined {
  let cursor = parentUuid
  const visited = new Set<string>()
  while (cursor && !visited.has(cursor)) {
    visited.add(cursor)
    const entry = entriesById.get(cursor)
    if (!entry) return undefined
    if (entry.type === 'consensus-task-end') return undefined
    if (entry.type === 'consensus-task-start') {
      const delivered = entry.deliveredInputIds?.[0]
      return delivered ?? nearestRootUserInput(entry.parentUuid, entriesById)
    }
    cursor = entry.parentUuid
  }
  return undefined
}

function nearestRootUserInput(
  parentUuid: string | null,
  entriesById: ReadonlyMap<string, SessionEntry>,
): string | undefined {
  let cursor = parentUuid
  const visited = new Set<string>()
  while (cursor && !visited.has(cursor)) {
    visited.add(cursor)
    const entry = entriesById.get(cursor)
    if (!entry) return undefined
    if (entry.type === 'user-input' && entry.startsTurn) return entry.uuid
    cursor = entry.parentUuid
  }
  return undefined
}

/** 可见时间线不随模型压缩换根；对话回滚由时间线中的 checkpoint-restored 事件重放。 */
function collectViewEvents(entries: SessionEntry[]): {
  events: ViewEvent[]
  timestamps: string[]
} {
  const events: ViewEvent[] = []
  const timestamps: string[] = []
  // 冷恢复时，只有开始记录的摘要已随原进程停止。保留它在执行过程中的位置。
  let runningCompaction: { index: number; id: string } | null = null
  const stopUnfinishedCompaction = () => {
    if (runningCompaction !== null) {
      events[runningCompaction.index] = { type: 'core-event', event: {
        type: 'context-compaction', compactionId: runningCompaction.id, status: 'stopped',
      } }
    }
  }
  const push = (event: ViewEvent, timestamp: string): void => {
    if (event.type === 'core-event') {
      const core = event.event
      if (core.type === 'context-compaction') {
        if (core.status === 'running') stopUnfinishedCompaction()
        runningCompaction = core.status === 'running' ? { index: events.length, id: core.compactionId } : null
      } else if (core.type === 'context-compacted' && core.level === 'full') {
        runningCompaction = null
      }
    }
    events.push(event)
    timestamps.push(timestamp)
  }
  const entriesById = new Map(entries.map((entry) => [entry.uuid, entry]))
  const inputs = new Map<string, Extract<SessionEntry, { type: 'user-input' }>>()
  const visibleInputIds = new Set(entries.flatMap((entry) =>
    entry.type === 'view-events'
      ? entry.events.flatMap((event) =>
          event.type === 'user-message' && event.inputId ? [event.inputId] : [])
      : []))

  for (const entry of entries) {
    for (const event of responseViewEvents(entry)) push(event, entry.timestamp)
    if (entry.type === 'btw-input') {
      push({
        type: 'user-message',
        inputId: entry.uuid,
        text: entry.text,
        startsTurn: false,
        ...(entry.attachments?.length ? { attachments: entry.attachments } : {}),
        btw: {
          conversationId: entry.conversationId,
          turnIndex: entry.turnIndex,
          mode: entry.mode,
        },
      }, entry.timestamp)
      if (entry.replacesInputId) {
        push({
          type: 'core-event',
          event: {
            type: 'btw-message-edited',
            previousInputId: entry.replacesInputId,
            inputId: entry.uuid,
            text: entry.text,
            btw: {
              conversationId: entry.conversationId,
              turnIndex: entry.turnIndex,
              mode: entry.mode,
            },
          },
        }, entry.timestamp)
      }
      continue
    }
    if (entry.type === 'user-input') inputs.set(entry.uuid, entry)
    if (entry.type === 'user-input' && entry.startsTurn) {
      push({
        type: 'user-message',
        inputId: entry.uuid,
        text: entry.text,
        startsTurn: true,
        ...(entry.attachments?.length ? { attachments: entry.attachments } : {}),
        ...(entry.pdfAttachments?.length ? { pdfAttachments: entry.pdfAttachments } : {}),
        ...(entry.fileAttachments?.length ? { fileAttachments: entry.fileAttachments } : {}),
        ...(entry.skills?.length ? { skills: entry.skills.map(skillSummary) } : {}),
      }, entry.timestamp)
      if (entry.replacesTurnId) {
        const parent = entry.parentUuid ? entriesById.get(entry.parentUuid) : undefined
        if (parent?.type !== 'snapshot' || parent.reason !== 'rollback') {
          throw new SessionCorruptError('编辑输入必须直接跟随回滚快照')
        }
        const questions = pendingUserQuestions(parent.messages)
        push({
          type: 'core-event',
          event: {
            type: 'user-message-edited',
            previousTurnId: entry.replacesTurnId,
            ...(questions.length ? { questions } : {}),
            ...(entry.questionReply ? { questionReply: entry.questionReply } : {}),
            inputId: entry.uuid,
            text: entry.text,
            taskPlan: taskPlanViewBeforeTurn(events, entry.replacesTurnId, parent.taskState),
          },
        }, entry.timestamp)
      }
    }
    if (entry.type === 'messages' || entry.type === 'consensus-task-start') {
      const delivered = entry.deliveredInputIds ?? []
      if (!delivered.length) continue
      const firstTagged = entry.type === 'messages' ? entry.messages.find(message => userTurn(message)) : undefined
      const firstTurn = firstTagged ? userTurn(firstTagged) : undefined
      const startsTurn = entry.type === 'consensus-task-start' || (firstTurn?.startsTurn === true && firstTurn.id === entry.turnId)
      for (const [index, inputId] of delivered.entries()) {
        if (visibleInputIds.has(inputId)) continue
        const input = inputs.get(inputId)
        if (!input || input.startsTurn) continue
        push({
          type: 'user-message',
          inputId,
          text: input.text,
          startsTurn: startsTurn && index === 0,
          ...(input.attachments?.length ? { attachments: input.attachments } : {}),
          ...(input.fileAttachments?.length ? { fileAttachments: input.fileAttachments } : {}),
          ...(input.pdfAttachments?.length ? { pdfAttachments: input.pdfAttachments } : {}),
          ...(input.skills?.length ? { skills: input.skills.map(skillSummary) } : {}),
        }, entry.timestamp)
        visibleInputIds.add(inputId)
      }
    }
  }
  stopUnfinishedCompaction()
  return { events, timestamps }
}

interface CollectedPendingBtw {
  input: Extract<SessionEntry, { type: 'btw-input' }>
  history: BtwConversationTurn[]
  invalidated: boolean
}

function collectBtwState(entries: readonly SessionEntry[]): {
  conversation: BtwConversation | null
  pending: { context: BtwTurnContext; invalidated: boolean } | null
} {
  let conversation: BtwConversation | null = null
  let pending: CollectedPendingBtw | null = null

  for (const entry of entries) {
    if (entry.type === 'snapshot' && entry.reason === 'rollback') {
      conversation = null
      pending = null
      continue
    }
    if (entry.type === 'user-input') {
      conversation = null
      if (pending) pending.invalidated = true
      continue
    }
    if (entry.type === 'btw-input') {
      if (pending) throw new SessionCorruptError('BTW 输入缺少终态')
      let history: BtwConversationTurn[] | null = null
      if (entry.replacesInputId) {
        const latest = conversation?.turns.at(-1)
        if (
          conversation
          && latest?.inputId === entry.replacesInputId
          && latest.conversationId === entry.conversationId
          && latest.turnIndex === entry.turnIndex
          && latest.mode === entry.mode
        ) history = structuredClone(conversation.turns.slice(0, -1))
      } else if (entry.mode === 'btw' && entry.turnIndex === 1) {
        history = []
      } else if (
        entry.mode === 'bbtw'
        && canContinueBtw(conversation)
        && conversation.conversationId === entry.conversationId
        && conversation.turns.length + 1 === entry.turnIndex
      ) {
        history = structuredClone(conversation.turns)
      }
      if (history === null) {
        throw new SessionCorruptError('BBTW 续接边界无效')
      }
      pending = { input: entry, history, invalidated: false }
      conversation = null
      continue
    }
    if (entry.type !== 'btw-response') continue
    const currentPending = pending as CollectedPendingBtw | null
    const input = currentPending?.input
    if (
      !currentPending
      || !input
      || input.uuid !== entry.inputId
      || input.conversationId !== entry.conversationId
      || input.turnIndex !== entry.turnIndex
    ) throw new SessionCorruptError('BTW 结果引用了无效输入')
    const turn: BtwConversationTurn = {
      inputId: input.uuid,
      conversationId: input.conversationId,
      turnIndex: input.turnIndex,
      mode: input.mode,
      text: input.text,
      attachments: structuredClone(input.attachments ?? []),
      outcome: entry.outcome,
      assistantText: Array.isArray(entry.assistantText) ? structuredClone(entry.assistantText) : entry.assistantText,
      ...(entry.toolSteps ? { toolSteps: structuredClone(entry.toolSteps) } : {}),
      ...(entry.interruptionReason
        ? { interruptionReason: entry.interruptionReason }
        : {}),
      ...(entry.error ? { error: entry.error } : {}),
    }
    const nextConversation: BtwConversation | null = currentPending.invalidated
      ? null
      : {
          conversationId: input.conversationId,
          turns: [...currentPending.history, turn],
        }
    if (entry.continuationAvailable !== canContinueBtw(nextConversation)) {
      throw new SessionCorruptError('BTW 续接状态与终态不一致')
    }
    conversation = nextConversation
    pending = null
  }
  return {
    conversation: conversation ? structuredClone(conversation) : null,
    pending: pending
      ? {
          context: {
            inputId: pending.input.uuid,
            conversationId: pending.input.conversationId,
            turnIndex: pending.input.turnIndex,
            mode: pending.input.mode,
            text: pending.input.text,
            attachments: structuredClone(pending.input.attachments ?? []),
            history: structuredClone(pending.history),
            ...(pending.input.replacesInputId
              ? { replacesInputId: pending.input.replacesInputId }
              : {}),
          },
          invalidated: pending.invalidated,
        }
      : null,
  }
}

interface UndeliveredUserInput {
  id: string
  text: string
  attachments: ImageAttachment[]
  imageDelivery?: ImageDeliveryMode
  fileAttachments: FileAttachment[]
  pdfAttachments: PdfAttachment[]
  partialTurnId: string | null
}

/** 根用户输入进入正式回合的完整 messages 批次或共识起点后才算已交付。 */
function findUndeliveredUserInputs(chain: SessionEntry[]): UndeliveredUserInput[] {
  const childByParent = new Map<string, SessionEntry>()
  const deliveredRootInputIds = new Set(chain.flatMap((entry) =>
    entry.type === 'turn-start' && entry.rootInputId ? [entry.rootInputId] : []))
  for (const entry of chain) {
    if (entry.parentUuid) childByParent.set(entry.parentUuid, entry)
  }

  return chain.flatMap((entry): UndeliveredUserInput[] => {
    if (entry.type !== 'user-input' || !entry.startsTurn) return []
    if (deliveredRootInputIds.has(entry.uuid)) return []
    const delivery = nextSemanticChild(entry.uuid, childByParent)
    if (delivery?.type === 'consensus-task-start') return []
    if (delivery?.type === 'turn-start') {
      const batch = nextSemanticChild(delivery.uuid, childByParent)
      if (batch?.type === 'messages' && batch.turnId === delivery.turnId) return []
      return [{
        id: entry.uuid,
        text: entry.text,
        attachments: entry.attachments ?? [],
        ...(entry.attachments?.length ? { imageDelivery: entry.imageDelivery } : {}),
        fileAttachments: entry.fileAttachments ?? [],
        pdfAttachments: entry.pdfAttachments ?? [],
        partialTurnId: delivery.turnId,
      }]
    }
    return [{
      id: entry.uuid,
      text: entry.text,
      attachments: entry.attachments ?? [],
      ...(entry.attachments?.length ? { imageDelivery: entry.imageDelivery } : {}),
      fileAttachments: entry.fileAttachments ?? [],
      pdfAttachments: entry.pdfAttachments ?? [],
      partialTurnId: null,
    }]
  })
}


function findLastContentIndex(lines: string[]): number {
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i]!.trim()) return i
  }
  return -1
}

function validateUniqueIds(entries: SessionEntry[]): void {
  const ids = new Set<string>()
  for (const entry of entries) {
    if (ids.has(entry.uuid)) throw new SessionCorruptError(`会话记录包含重复 UUID：${entry.uuid}`)
    ids.add(entry.uuid)
  }
}

function validateEntrySemantics(entries: SessionEntry[]): void {
  const entriesById = new Map(entries.map((entry) => [entry.uuid, entry]))
  const entryIndexes = new Map(entries.map((entry, index) => [entry.uuid, index]))
  const turnIndexes = new Map(entries.flatMap((entry, index) =>
    entry.type === 'turn-start' ? [[entry.turnId, index] as const] : []))
  const validatedSkills = new Set<string>()
  for (const entry of entries) {
    if (entry.type === 'snapshot') {
      const hasTask = entry.activeConsensusTaskId !== null
      const hasBase = entry.activeConsensusBaseMessages !== null
      const hasBaseTurnIds = entry.activeConsensusBaseTurnIds !== null
      if (
        hasTask !== hasBase
        || hasTask !== hasBaseTurnIds
        || (hasTask && entry.consensusState === null)
      ) {
        throw new SessionCorruptError('snapshot 的活动共识边界不完整')
      }
      for (const start of entry.turnStarts) {
        if (
          (turnIndexes.get(start.turnId) ?? Number.MAX_SAFE_INTEGER)
          >= entryIndexes.get(entry.uuid)!
        ) throw new SessionCorruptError('snapshot 引用了无效的回合边界')
      }
    }
    if (entry.type === 'consensus-task-end') {
      const shouldRollback = !keepsConsensusProgress(entry.outcome)
      if (shouldRollback !== (entry.rollbackMessages !== null)) {
        throw new SessionCorruptError('共识任务终点的回滚语义无效')
      }
    }
    if (
      entry.type === 'project-instructions'
      && !validateProjectInstructionsUpdate({
        version: entry.version,
        message: entry.message,
      })
    ) {
      throw new SessionCorruptError('项目指令版本与消息内容不匹配')
    }
    if (entry.type === 'user-input' && entry.replacesTurnId) {
      validateEditInputReference(
        entry,
        entry.replacesTurnId,
        entriesById,
        entryIndexes,
        turnIndexes,
      )
    }
    if (entry.type === 'user-input') {
      validateSkillSnapshots(entry.skills ?? [], validatedSkills)
    }
    if (entry.type === 'snapshot') {
      for (const input of entry.pendingUserInputs) {
        validateSkillSnapshots(input.skills ?? [], validatedSkills)
      }
    }
    if (entry.type === 'turn-start' && entry.rootInputId) {
      validateTurnRootReference(entry, entry.rootInputId, entriesById, entryIndexes)
    }
  }
}

function validateSkillSnapshots(
  skills: readonly ActivatedSkill[],
  validated: Set<string>,
): void {
  for (const skill of skills) {
    if (skillContentDigest(skill.content) !== skill.digest) {
      throw new SessionCorruptError('Skill 快照正文摘要不匹配')
    }
    const key = [
      skill.id,
      skill.scope,
      skill.digest,
      skill.path,
      skill.rootPath,
      skill.name,
      skill.description,
    ].join('\0')
    if (validated.has(key)) continue
    let parsed: ActivatedSkill
    try {
      parsed = parseSkillDocument({
        path: skill.path,
        scope: skill.scope,
        content: skill.content,
      })
    } catch {
      throw new SessionCorruptError('Skill 快照正文或元数据无效')
    }
    if (
      parsed.id !== skill.id
      || parsed.path !== skill.path
      || parsed.rootPath !== skill.rootPath
      || parsed.name !== skill.name
      || parsed.description !== skill.description
      || parsed.digest !== skill.digest
    ) {
      throw new SessionCorruptError('Skill 快照身份与正文不一致')
    }
    validated.add(key)
  }
}

function validateEditInputReference(
  entry: Extract<SessionEntry, { type: 'user-input' }>,
  replacesTurnId: string,
  entriesById: ReadonlyMap<string, SessionEntry>,
  entryIndexes: ReadonlyMap<string, number>,
  turnIndexes: ReadonlyMap<string, number>,
): void {
  const parent = entry.parentUuid ? entriesById.get(entry.parentUuid) : undefined
  if (parent?.type !== 'snapshot' || parent.reason !== 'rollback') {
    throw new SessionCorruptError('编辑输入必须直接跟随回滚快照')
  }
  if (
    (turnIndexes.get(replacesTurnId) ?? Number.MAX_SAFE_INTEGER)
    >= (entryIndexes.get(entry.uuid) ?? -1)
  ) {
    throw new SessionCorruptError('编辑输入引用了无效的旧回合')
  }
}

function validateTurnRootReference(
  entry: Extract<SessionEntry, { type: 'turn-start' }>,
  rootInputId: string,
  entriesById: ReadonlyMap<string, SessionEntry>,
  entryIndexes: ReadonlyMap<string, number>,
): void {
  const rootInput = entriesById.get(rootInputId)
  if (
    rootInput?.type !== 'user-input'
    || !rootInput.startsTurn
    || (entryIndexes.get(rootInput.uuid) ?? Number.MAX_SAFE_INTEGER)
      >= (entryIndexes.get(entry.uuid) ?? -1)
    || !entryHasAncestor(entry, rootInput.uuid, entriesById)
  ) {
    throw new SessionCorruptError('turn-start 引用了无效的根输入')
  }
}

function entryHasAncestor(
  entry: SessionEntry,
  ancestorId: string,
  entriesById: ReadonlyMap<string, SessionEntry>,
): boolean {
  let parentId = entry.parentUuid
  const seen = new Set<string>()
  while (parentId) {
    if (parentId === ancestorId) return true
    if (seen.has(parentId)) return false
    seen.add(parentId)
    parentId = entriesById.get(parentId)?.parentUuid ?? null
  }
  return false
}

function buildActiveChain(entries: SessionEntry[]): SessionEntry[] {
  const byId = new Map(entries.map((entry) => [entry.uuid, entry]))
  const chain: SessionEntry[] = []
  const seen = new Set<string>()
  let current: SessionEntry | undefined = entries.at(-1)

  while (current) {
    if (seen.has(current.uuid)) throw new SessionCorruptError(`会话父链存在循环：${current.uuid}`)
    seen.add(current.uuid)
    chain.push(current)
    if (current.parentUuid === null) break
    current = byId.get(current.parentUuid)
    if (!current) throw new SessionCorruptError('会话父链指向不存在的记录')
  }
  chain.reverse()
  const root = chain[0]
  if (root?.type !== 'session-start' && root?.type !== 'snapshot') {
    throw new SessionCorruptError('活动父链必须从 session-start 或 snapshot 开始')
  }
  return chain
}

function collectMessages(
  chain: SessionEntry[],
  undeliveredById: ReadonlyMap<string, UndeliveredUserInput>,
): ModelMessage[] {
  let messages: ModelMessage[] = []
  const startedTools = new Set<string>()
  const toolPdfs = new Map<ToolResultPart, PdfAttachment[]>()
  let activeConsensusBaseMessages: ModelMessage[] | null = null
  for (const entry of chain) {
    if (entry.type === 'snapshot') {
      messages = [...entry.messages]
      startedTools.clear()
      toolPdfs.clear()
      activeConsensusBaseMessages = entry.activeConsensusBaseMessages
        ? [...entry.activeConsensusBaseMessages]
        : null
    }
    if (entry.type === 'project-instructions') {
      messages = applyProjectInstructions(messages, entry.message)
      if (activeConsensusBaseMessages) {
        activeConsensusBaseMessages = applyProjectInstructions(
          activeConsensusBaseMessages,
          entry.message,
        )
      }
    }
    if (entry.type === 'question-skipped') {
      applyQuestionSkips(messages, entry.questionIds)
    }
    if (entry.type === 'user-input' && undeliveredById.has(entry.uuid)) {
      const message = userInputMessage(
        entry.text, entry.attachments, entry.imageDelivery, entry.pdfAttachments, entry.fileAttachments,
      )
      const input = entry.questionReply ? withQuestionReply(message, entry.questionReply) : message
      messages.push(input)
      activeConsensusBaseMessages?.push(input)
    }
    if (entry.type === 'consensus-task-start') {
      activeConsensusBaseMessages = [
        ...messages,
        withUserTurn({ role: 'user', content: entry.userText }, entry.taskId, true),
      ]
    }
    if (entry.type === 'messages') {
      for (const message of entry.messages) {
        if (!Array.isArray(message.content)) continue
        for (const part of message.content) {
          if (part.type === 'tool-call' || part.type === 'tool-result') startedTools.delete(part.toolCallId)
        }
      }
      if (entry.startedToolCallId) startedTools.add(entry.startedToolCallId)
      if (entry.pdfAttachments?.length) {
        for (const message of entry.messages) {
          if (message.role !== 'tool') continue
          for (const part of message.content) {
            if (part.type === 'tool-result') toolPdfs.set(part, entry.pdfAttachments)
          }
        }
      }
      appendOrderedMessages(messages, entry.messages)
    }
    if (entry.type === 'consensus-task-end' && entry.rollbackMessages) {
      messages = consensusRollbackMessages(entry.rollbackMessages, activeConsensusBaseMessages)
    }
    if (entry.type === 'consensus-task-end') activeConsensusBaseMessages = null
  }
  appendOrderedMessages(messages, interruptedToolResults(messages, startedTools))
  // 工具结果与 PDF 元数据已写稳后，进程可能尚未来得及提交批次末尾的 user 引用。
  // 从同一活动链中的附件事实恢复，并放在配齐的工具结果之后，保持协议相邻性。
  const referencedPdfs = referencedPdfAttachmentIds(messages)
  const activeResults = new Set(messages.flatMap((message) => message.role === 'tool' ? message.content : []))
  const missingPdfs = [...new Map([...toolPdfs]
    .flatMap(([result, attachments]) => activeResults.has(result) ? attachments : [])
    .filter((attachment) => !referencedPdfs.has(attachment.id))
    .map((attachment) => [attachment.id, attachment])).values()]
  if (missingPdfs.length) messages.push({
    role: 'user', content: withPdfAttachmentReferences('前述工具已保存的 PDF 附件。', missingPdfs),
  })
  return messages
}

function collectConsensusState(chain: SessionEntry[]): LoadedSession['consensusState'] {
  let state: LoadedSession['consensusState'] = null
  for (const entry of chain) {
    if (entry.type === 'snapshot') state = entry.consensusState
    if (entry.type === 'consensus-task-start' || entry.type === 'consensus-task-end') {
      state = entry.state
    }
  }
  return state
}

function collectTaskState(chain: SessionEntry[]): TaskPlanState {
  let state = emptyTaskPlanState()
  for (const entry of chain) {
    if (entry.type === 'snapshot') state = cloneTaskPlanState(entry.taskState)
    if (entry.type === 'messages' && entry.taskState) {
      state = cloneTaskPlanState(entry.taskState)
    }
    if (entry.type === 'consensus-task-end') state = cloneTaskPlanState(entry.taskState)
  }
  return state
}

function reconcileTaskPlanView(
  viewEvents: ViewEvent[],
  taskState: TaskPlanState,
): void {
  const visible = latestVisibleTaskPlan(viewEvents)
  const active = taskState.activePlan
  if (active) {
    if (visible?.status === 'active' && visible.id === active.id && visible.revision === active.revision) {
      return
    }
    viewEvents.push({
      type: 'core-event',
      event: { type: 'task-plan-restored', plan: structuredClone(active) },
    })
    return
  }
  if (!visible || visible.status !== 'active') return
  viewEvents.push({
    type: 'core-event',
    event: { type: 'task-plan-restored', plan: null },
  })
}

function collectModelSelection(
  chain: SessionEntry[],
  initialModelId: string,
  initialReasoningEffort: ReasoningEffortSelection,
): { modelId: string; reasoningEffort: ReasoningEffortSelection } {
  let modelId = initialModelId
  let reasoningEffort = initialReasoningEffort
  for (const entry of chain) {
    if (entry.type === 'snapshot' || entry.type === 'model-change') {
      modelId = entry.modelId
      reasoningEffort = entry.reasoningEffort ?? 'default'
    }
  }
  return { modelId, reasoningEffort }
}

function findInterruptedWork(
  chain: SessionEntry[],
  undeliveredById: ReadonlyMap<string, UndeliveredUserInput>,
): {
  interruptedTurnId: string | null
  interruptedConsensusTaskId: string | null
  interruptedConsensusBaseMessages: ModelMessage[] | null
  interruptedConsensusBaseTaskState: TaskPlanState | null
  interruptedConsensusBaseTurnIds: string[] | null
} {
  let interruptedTurnId: string | null = null
  let interruptedConsensusTaskId: string | null = null
  let interruptedConsensusBaseMessages: ModelMessage[] | null = null
  let interruptedConsensusBaseTaskState: TaskPlanState | null = null
  let interruptedConsensusBaseTurnIds: string[] | null = null
  let visibleMessages: ModelMessage[] = []
  for (const entry of chain) {
    if (entry.type === 'snapshot') {
      visibleMessages = [...entry.messages]
      interruptedTurnId = entry.activeTurnId
      interruptedConsensusTaskId = entry.activeConsensusTaskId
      // 重放是纯读取：后续遇到未交付输入时会向工作副本 push，绝不能污染已解析快照。
      interruptedConsensusBaseMessages = entry.activeConsensusBaseMessages
        ? [...entry.activeConsensusBaseMessages]
        : null
      interruptedConsensusBaseTaskState = structuredClone(entry.activeConsensusBaseTaskState)
      interruptedConsensusBaseTurnIds = structuredClone(entry.activeConsensusBaseTurnIds)
    }
    if (entry.type === 'project-instructions') {
      visibleMessages = applyProjectInstructions(visibleMessages, entry.message)
      if (interruptedConsensusBaseMessages) {
        interruptedConsensusBaseMessages = applyProjectInstructions(
          interruptedConsensusBaseMessages,
          entry.message,
        )
      }
    }
    if (entry.type === 'question-skipped') {
      applyQuestionSkips(visibleMessages, entry.questionIds)
    }
    if (entry.type === 'user-input' && undeliveredById.has(entry.uuid)) {
      const message = userInputMessage(
        entry.text, entry.attachments, entry.imageDelivery, entry.pdfAttachments, entry.fileAttachments,
      )
      const input = entry.questionReply ? withQuestionReply(message, entry.questionReply) : message
      visibleMessages.push(input)
      interruptedConsensusBaseMessages?.push(input)
    }
    if (entry.type === 'messages') {
      visibleMessages.push(...entry.messages)
    }
    if (entry.type === 'turn-start') {
      interruptedTurnId = entry.turnId
    }
    if (entry.type === 'turn-end' && entry.turnId === interruptedTurnId) {
      interruptedTurnId = null
    }
    if (entry.type === 'consensus-task-start') {
      interruptedConsensusTaskId = entry.taskId
      interruptedConsensusBaseMessages = [
        ...visibleMessages,
        withUserTurn({ role: 'user', content: entry.userText }, entry.taskId, true),
      ]
      interruptedConsensusBaseTaskState = cloneTaskPlanState(entry.baseTaskState)
      interruptedConsensusBaseTurnIds = [...entry.baseTurnIds]
    }
    if (entry.type === 'consensus-task-end' && entry.taskId === interruptedConsensusTaskId) {
      if (entry.rollbackMessages) {
        visibleMessages = consensusRollbackMessages(
          entry.rollbackMessages,
          interruptedConsensusBaseMessages,
        )
      }
      interruptedConsensusTaskId = null
      interruptedConsensusBaseMessages = null
      interruptedConsensusBaseTaskState = null
      interruptedConsensusBaseTurnIds = null
    }
  }
  return {
    interruptedTurnId,
    interruptedConsensusTaskId,
    interruptedConsensusBaseMessages,
    interruptedConsensusBaseTaskState,
    interruptedConsensusBaseTurnIds,
  }
}

function userInputMessage(
  text: string,
  attachments: readonly ImageAttachment[] | undefined,
  imageDelivery: ImageDeliveryMode | undefined,
  pdfAttachments: readonly PdfAttachment[] | undefined,
  fileAttachments: readonly FileAttachment[] | undefined,
): ModelMessage {
  const content = withPdfAttachmentReferences(text, pdfAttachments ?? [])
  return withFileReferences(attachments?.length
    ? createImageUserMessage(content, attachments, imageDelivery!)
    : { role: 'user', content }, fileAttachments)
}

function consensusRollbackMessages(
  persistedMessages: ModelMessage[],
  effectiveBaseMessages: ModelMessage[] | null,
): ModelMessage[] {
  if (!effectiveBaseMessages || persistedMessages.length === 0) return [...persistedMessages]
  return [...effectiveBaseMessages, persistedMessages.at(-1)!]
}

function retainMapKeys<T>(map: Map<string, T>, allowedKeys: ReadonlySet<string>): void {
  for (const key of map.keys()) {
    if (!allowedKeys.has(key)) map.delete(key)
  }
}

function deriveStatus(
  chain: SessionEntry[],
  interruptedTurnId: string | null,
  interruptedConsensusTaskId: string | null,
  hasUndeliveredUserInput: boolean,
  hasPendingUserQuestion: boolean,
): 'idle' | 'waiting-user' | 'paused' | 'max-turns' | 'interrupted' | 'error' {
  if (
    interruptedTurnId
    || interruptedConsensusTaskId
    || hasUndeliveredUserInput
  ) {
    return 'interrupted'
  }
  if (hasPendingUserQuestion) return 'waiting-user'
  const lastEnd = [...chain]
    .reverse()
    .find((entry) => entry.type === 'turn-end' || entry.type === 'consensus-task-end')
  if (lastEnd?.type === 'turn-end') {
    if (lastEnd.stopReason === 'error') return 'error'
    if (lastEnd.stopReason === 'paused') return 'paused'
    return lastEnd.stopReason === 'max-turns' ? 'max-turns' : 'idle'
  }
  if (lastEnd?.type === 'consensus-task-end') {
    if (lastEnd.outcome === 'error') return 'error'
    if (lastEnd.outcome === 'paused') return 'paused'
    return lastEnd.outcome === 'max-turns' ? 'max-turns' : 'idle'
  }
  return 'idle'
}

export function userInputLabel(input: { text: string; fileAttachments?: readonly FileAttachment[] }): string {
  return input.text || input.fileAttachments?.map(file => file.name).join('、') || ''
}

export function sessionUserTextMetadata(messages: readonly ModelMessage[], recordedInputs: readonly string[] = []) {
  const texts = recordedInputs.length ? recordedInputs : messages.flatMap(userText)
  return { title: clipSessionText(texts[0] ?? ''), lastUserText: clipSessionText(texts.at(-1) ?? '') }
}

function userText(message: ModelMessage): string[] {
  if (message.role !== 'user' || isProjectInstructionsMessage(message)) return []
  if (typeof message.content === 'string') return [message.content]
  return message.content.flatMap((part) => (part.type === 'text' ? [part.text] : []))
}

function nextSemanticChild(
  parentUuid: string,
  childByParent: ReadonlyMap<string, SessionEntry>,
): SessionEntry | undefined {
  let child = childByParent.get(parentUuid)
  while (child?.type === 'project-instructions') {
    child = childByParent.get(child.uuid)
  }
  return child
}

export function clipSessionText(text: string): string {
  const flat = text.replaceAll(/\s+/g, ' ').trim()
  return flat.length > 120 ? `${flat.slice(0, 120)}…` : flat
}
