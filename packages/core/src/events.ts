/**
 * CoreEvent / CoreCommand 协议 —— core 与宿主（Electron Main / 未来的宠物桥）之间的唯一边界。
 *
 * 硬性约束：
 * - 所有类型必须 JSON-safe（可 structuredClone / JSON.stringify），未来跨进程传输不改协议。
 * - 新增事件只允许追加 type，不允许修改已有字段语义（宠物侧会依赖子集）。
 * - 新增事件必须同步更新宿主适配、可见事件契约、恢复投影与对应测试。
 */

import type { TaskPlan } from './tasks/types.ts'
import type {
  ImageAttachment,
  ImageMessageAttachmentInput,
} from './attachments/types.ts'
import type { FileAttachment, FileMessageAttachmentInput } from './attachments/files.ts'
import type { PdfAttachment, PdfMessageAttachmentInput } from './pdf/types.ts'
import type { ModelRequestSettings } from './providers/catalog.ts'
import type { SkillLocator, SkillSummary } from './skills/types.ts'
import type { BtwMode } from './session/btw.ts'
import type { QueuedMessageActionCommand } from './session/types.ts'
import type { ToolFileChange } from './tools/file-changes.ts'
import { unicodeSafeSuffix } from './text.ts'

export type { ToolFileChange } from './tools/file-changes.ts'

/** 工具完整输出由工具日志和模型消息持有；可见时间线只保留有界尾部。 */
export const MAX_VISIBLE_TOOL_OUTPUT_CHARS = 64 * 1024
const OMITTED_TOOL_OUTPUT_PREFIX = '[较早的工具输出已省略]\n'
const VISIBLE_TOOL_BODY_LIMIT = MAX_VISIBLE_TOOL_OUTPUT_CHARS - OMITTED_TOOL_OUTPUT_PREFIX.length

function visibleToolTail(output: string): string {
  // V8 的切片和 + 拼接可能在上下文压缩后继续引用整份工具输出。一次拼出有界的展示文本。
  return [OMITTED_TOOL_OUTPUT_PREFIX, unicodeSafeSuffix(output, VISIBLE_TOOL_BODY_LIMIT)].join('')
}

export function truncateVisibleToolOutput(output: string): string {
  return output.length <= MAX_VISIBLE_TOOL_OUTPUT_CHARS ? output : visibleToolTail(output)
}

/** 追加工具进度时避免先构造无界中间字符串。 */
export function appendVisibleToolOutput(previous: string, next: string): string {
  if (next.length >= VISIBLE_TOOL_BODY_LIMIT) return visibleToolTail(next)
  const omitted = previous.startsWith(OMITTED_TOOL_OUTPUT_PREFIX)
  if (!omitted && previous.length + next.length <= MAX_VISIBLE_TOOL_OUTPUT_CHARS) return previous + next
  const previousBody = omitted ? previous.slice(OMITTED_TOOL_OUTPUT_PREFIX.length) : previous
  return OMITTED_TOOL_OUTPUT_PREFIX
    + unicodeSafeSuffix(previousBody, VISIBLE_TOOL_BODY_LIMIT - next.length)
    + next
}

export function visibleToolResult(result: unknown): string {
  if (typeof result === 'string') return truncateVisibleToolOutput(result)
  try {
    return truncateVisibleToolOutput(JSON.stringify(result) ?? String(result))
  } catch {
    return truncateVisibleToolOutput(String(result))
  }
}

/** 单轮对话的 token 用量与成本统计 */
export interface UsageInfo {
  inputTokens: number
  outputTokens: number
  /** 命中缓存读取的 token 数（provider 支持时） */
  cachedInputTokens: number
  /** 累计估算成本（美元） */
  costUsd: number
}

/** 当前或下一次模型请求的上下文用量，优先使用 Provider usage 校准总量。 */
export interface ContextUsageInfo {
  usedTokens: number
  contextWindow: number
  /** 达到该压力后，在下一次模型请求前自动压缩。 */
  autoCompactThreshold: number
  /** 三项合计为 usedTokens，消息占扣除 System 与工具后的余额。 */
  breakdown: {
    systemPromptTokens: number
    toolTokens: number
    messageTokens: number
  }
  /** 当前请求组成的估算；只传计量，不携带提示词或消息正文。 */
  details: {
    system: { builtIn: number; custom: number; mode: 'off' | 'append' | 'replace' }
    tools: { builtIn: number; mcp: number }
    messages: { agents: number; subagents: number; skills: number; context: number }
  }
}

export * from './user-questions.ts'
import type { PendingQuestion, QuestionReply, QuestionSubmission, UserQuestion } from './user-questions.ts'

/** 忙时输入始终把正文和附件作为一个有序单元传递、恢复和展示。 */
export interface QueuedUserMessage {
  /** 当前 Main 回合已接收、等待步骤结束的插话或提问回答。 */
  deliveryTurnId?: string
  questionIds?: string[]
  id: string
  text: string
  attachments?: ImageAttachment[]
  pdfAttachments?: PdfAttachment[]
  fileAttachments?: FileAttachment[]
  skills?: SkillSummary[]
}

/** Agent 整体状态，宠物接口消费的核心事件 */
export type AgentStatus =
  | 'idle'
  | 'thinking'
  | 'working'
  | 'waiting-approval'
  | 'error'

/** core → 宿主 的事件流 */
export type CoreEvent =
  | { type: 'turn-start'; turnId: string }
  /** 当前模型请求的有限重试；只进入可见时间线，不进入模型消息。 */
  | { type: 'model-request-retry'; retry: number; maxRetries: number; delayMs: number; message: string }
  /** 当前根 turn 的文件净变化；仅为运行态投影，不进入模型历史或 ViewTimeline。 */
  | { type: 'turn-file-changes'; changes: ToolFileChange[] }
  /** 当前 step 的模型消息已提交到稳定会话记录；宿主可据此提交对应可见事件。 */
  | { type: 'step-committed' }
  /** 尚未执行工具的模型流未进入历史；宿主丢弃对应未提交可见事件。 */
  | { type: 'step-discarded' }
  /** 停止或最终失败时仅保留已展示正文；工具、推理、问题和计划仍由随后 discard 撤销。 */
  | { type: 'step-output-retained' }
  /** textBlock 标识本模型步骤内的独立正文，同一正文的多个增量共享序号。 */
  | { type: 'text-delta'; text: string; textBlock?: number }
  | { type: 'thinking-delta'; text: string }
  | { type: 'thinking-end'; durationMs: number }
  | { type: 'tool-start'; toolUseId: string; toolName: string; input: unknown; ssh?: import('./workspace/ssh.ts').SshServerView }
  | { type: 'tool-progress'; toolUseId: string; output: string }
  | {
      type: 'tool-end'
      toolUseId: string
      result: unknown
      isError: boolean
      fileChanges?: ToolFileChange[]
    }
  /** 视觉工具已把图片安全复制进当前会话；元数据随所属稳定 step 可恢复。 */
  | { type: 'image-viewed'; toolUseId: string; attachments: ImageAttachment[] }
  | {
      type: 'approval-request'
      requestId: string
      toolName: string
      input: unknown
      /** 为什么需要审批（权限引擎给出） */
      reason: string
      /** 写文件类工具附带的变更预览（unified diff 文本） */
      diff?: string
      /** 同一模型步骤内共同审批的精确工具调用；单项审批省略。 */
      items?: readonly {
        toolCallId: string
        toolName: string
        input: unknown
        reason: string
        diff?: string
      }[]
      /** 批准时可选择「本会话记住」的建议（无则只能单次批准） */
      suggestion?: { kind: 'add-dir'; dir: string } | { kind: 'allow-tool'; toolName: string }
    }
  | { type: 'turn-end'; turnId: string; usage: UsageInfo; stopReason: StopReason }
  /** Main runtime 准备或开始工作的权威起点；仅用于当前运行中的计时显示。 */
  | { type: 'work-started'; startedAt: number }
  /** 输入尚未被接受时准备失败或取消；只撤销实时计时，不产生历史终点。 */
  | { type: 'work-discarded' }
  /** 整次连续工作结束后的固定时长与终止来源；进入可见时间线以供重启恢复。 */
  | {
      type: 'work-finished'
      durationMs: number
      outcome: 'completed' | 'stopped' | 'error'
      error?: string
      /** 正常完成的 Main 回合，供 Fork 和 BTW 使用。待答回合的 Fork 身份来自 turn-end。 */
      forkTurnId: string | null
      /** 侧对话终点的权威续接投影；普通 Main 工作不携带。 */
      btw?: {
        conversationId: string
        turnIndex: number
        continuationAvailable: boolean
      }
    }
  | { type: 'agent-status'; status: AgentStatus }
  | { type: 'error'; message: string; recoverable: boolean }
  | { type: 'user-question'; question: UserQuestion }
  | { type: 'user-question-resolved'; resolutions: QuestionReply }
  /** 宿主已把空闲输入权威分类为新根消息；仅供当前窗口即时显示，不进入 ViewTimeline。 */
  | {
      type: 'user-message-accepted'
      /** 新宿主提供的稳定根输入身份；旧宿主事件允许省略。 */
      inputId?: string
      text: string
      startsTurn: true
      attachments?: ImageAttachment[]
      pdfAttachments?: PdfAttachment[]
      fileAttachments?: FileAttachment[]
      skills?: SkillSummary[]
    }
  /** 宿主已持久化独立侧对话输入；不进入 Main 消息历史或 turn 边界。 */
  | {
      type: 'btw-message-accepted'
      inputId: string
      text: string
      attachments?: ImageAttachment[]
      btw: { conversationId: string; turnIndex: number; mode: BtwMode }
    }
  /**
   * 用户把最新一条根消息原位改写。该事件只负责实时投影；
   * 重放由 JSONL user-input.replacesTurnId 派生同一事件，避免维护第二份界面状态。
   */
  | {
      type: 'user-message-edited'
      questions?: PendingQuestion[]
      questionReply?: QuestionReply
      previousTurnId: string
      inputId: string
      text: string
      taskPlan: TaskPlan | null
    }
  /** 用户把最新一条 BTW/BBTW 消息原位改写；轮次与侧链身份保持不变。 */
  | {
      type: 'btw-message-edited'
      previousInputId: string
      inputId: string
      text: string
      btw: { conversationId: string; turnIndex: number; mode: BtwMode }
    }
  // --- steering（M2-a）：运行中插话 ---
  | ({ type: 'message-queued' } & QueuedUserMessage)
  | ({ type: 'message-injected'; startsTurn?: boolean } & QueuedUserMessage)
  /** 用户主动丢弃尚未送达的排队消息；只改变队列，不进入对话时间线。 */
  | { type: 'message-dequeued'; id: string }
  /** 所选排队消息已成功取回，交给发起重新编辑的输入框。 */
  | { type: 'queued-message-edit-ready'; item: QueuedUserMessage }
  // --- 检查点（M2-c）---
  /** 写类工具的 before/after 资源清单已持久化；hash 当前承载稳定 checkpointId。 */
  | {
      type: 'checkpoint-created'
      toolUseId: string
      hash: string
      coverage: 'complete' | 'partial'
      warning?: string
    }
  | {
      type: 'checkpoint-restored'
      toolUseId: string
      /** 所属 turn（files-and-chat 回滚时 UI 据此截断到 turn 起点） */
      turnId: string
      scope: 'files' | 'files-and-chat'
      ok: boolean
      error?: string
      /** 本次逆向恢复会同时使这些较新的回滚点失效。 */
      invalidatedToolUseIds?: string[]
      /** 文件+对话回滚后的活动任务计划；省略表示本次未改变任务状态。 */
      taskPlan?: TaskPlan | null
      /** 文件+对话回滚后重新生效的等待问题；null 表示回滚点没有待回答问题。 */
      questions?: PendingQuestion[]
    }
  /** 精确文件检查点建立失败；同一会话只提示一次 */
  | { type: 'checkpoint-disabled'; reason: string }
  // --- 上下文压缩（M2-d）---
  | { type: 'context-compaction'; compactionId: string; status: 'running' | 'stopped' | 'failed'; reason?: string }
  | {
      type: 'context-compacted'
      /** micro = 仅清理旧工具输出；full = 摘要压缩 */
      level: 'micro' | 'full'
      compactionId?: string
      preTokens: number
      postTokens: number
    }
  /** 仅供宿主运行态展示，不进入会话时间线；null 表示模型切换后等待重新估算。 */
  | { type: 'context-usage'; usage: ContextUsageInfo | null }
  /** 当前根任务的活动 Skill 摘要；不进入持久历史，也不包含正文。 */
  | { type: 'active-skills-changed'; skills: SkillSummary[] }
  // --- 多 Agent 协商（M3）---
  /** 协议模式锁定为需评审的模式，B/C 开始工作（main_only 不发） */
  | { type: 'negotiation-started'; taskId: string; mode: 'quick_review' | 'full_consensus' }
  | { type: 'round-started'; taskId: string; round: 2 | 3 }
  | {
      type: 'candidate-submitted'
      agentId: 'Main' | 'B' | 'C'
      candidateId: string
      summary: string
      /** 正式候选的实质分析；main_only 不展开候选。scratch 临时路径不进入 UI 事件。 */
      details?: {
        finalAnswerOrPlan: string
        evidenceRefs?: string[]
        knownRisks?: string[]
      }
    }
  | {
      type: 'vote-cast'
      from: 'Main' | 'B' | 'C'
      target: string
      vote: 'accept' | 'accept_with_minor_edits' | 'reject'
      reason: string
      suggestedChange?: string
    }
  | {
      type: 'negotiation-decided'
      taskId: string
      selectedCandidateIds: string[]
      reason: string
      /** full_consensus 时附带当前对话累计分数 */
      scores?: { Main: number; B: number; C: number }
    }
  | { type: 'execution-started'; taskId: string }
  /** 图片/PDF 轮次只交给 Main；未读取附件的 B/C 不参与表决。 */
  | { type: 'file-transfer-progress'; path: string; percent: number }
  | { type: 'consensus-skipped'; reason: 'image-input' | 'pdf-input' | 'file-input' }
  // --- Main 长任务控制 ---
  | { type: 'task-plan-updated'; plan: TaskPlan }
  /** 共识事务取消/异常时，把任务卡恢复到协商开始前。 */
  | { type: 'task-plan-restored'; plan: TaskPlan | null }
  /** B/C 讨论过程流的包装（UI 按 agentId 归集到折叠卡片） */
  | { type: 'peer-event'; agentId: 'B' | 'C'; event: CoreEvent }

/** Main → Renderer 与持久化时间线共用的有界工具展示投影。 */
export function compactVisibleCoreEvent(event: CoreEvent): CoreEvent {
  if (event.type === 'tool-progress') {
    return { ...event, output: truncateVisibleToolOutput(event.output) }
  }
  if (event.type === 'tool-end') {
    return { ...event, result: visibleToolResult(event.result) }
  }
  if (event.type === 'peer-event' && event.event.type === 'tool-end') {
    return {
      ...event,
      event: { ...event.event, result: visibleToolResult(event.event.result) },
    }
  }
  return event
}

type CoalescibleCoreEvent =
  | Extract<CoreEvent, { type: 'text-delta' | 'thinking-delta' | 'tool-progress' }>
  | {
      type: 'peer-event'
      agentId: 'B' | 'C'
      event: Extract<CoreEvent, { type: 'text-delta' }>
    }

/**
 * 合并严格相邻、语义等价的流式事件。调用方负责保留事件边界与顺序；
 * 返回 null 表示两项不能合并。该规则同时服务持久化与实时界面，避免两套投影漂移。
 */
export function coalesceAdjacentCoreEvent(
  previous: CoreEvent,
  next: CoreEvent,
): CoalescibleCoreEvent | null {
  if (previous.type === 'text-delta' && next.type === 'text-delta' && previous.textBlock === next.textBlock) {
    return { ...previous, text: previous.text + next.text }
  }
  if (previous.type === 'thinking-delta' && next.type === 'thinking-delta') {
    return { ...previous, text: previous.text + next.text }
  }
  if (
    previous.type === 'tool-progress'
    && next.type === 'tool-progress'
    && previous.toolUseId === next.toolUseId
  ) {
    return { ...previous, output: appendVisibleToolOutput(previous.output, next.output) }
  }
  if (
    previous.type === 'peer-event'
    && next.type === 'peer-event'
    && previous.agentId === next.agentId
    && previous.event.type === 'text-delta'
    && next.event.type === 'text-delta'
    && previous.event.textBlock === next.event.textBlock
  ) {
    return {
      ...previous,
      event: { ...previous.event, text: previous.event.text + next.event.text },
    }
  }
  return null
}

const STEP_SCOPED_CORE_EVENT_TYPES = new Set<CoreEvent['type']>([
  'text-delta',
  'thinking-delta',
  'thinking-end',
  'tool-start',
  'tool-progress',
  'tool-end',
  'image-viewed',
  'checkpoint-created',
  'checkpoint-disabled',
])

/** 这些事件只有在所属模型步骤提交后才能成为稳定可见事实。 */
export function isStepScopedCoreEvent(event: CoreEvent): boolean {
  return STEP_SCOPED_CORE_EVENT_TYPES.has(event.type)
}

export type StopReason =
  | 'completed'
  | 'waiting-user'
  | 'paused'
  | 'aborted'
  | 'max-turns'
  | 'error'

export type CompletedResponse = { type: 'turn-completed'; waitingTurnId?: string }

/** 实时与回放共用同一回复边界。待答回合也能交付正文，但不解锁 BTW。 */
export function completedResponse(turn: { turnId: string; stopReason: StopReason }): CompletedResponse | null {
  if (turn.stopReason === 'waiting-user') return { type: 'turn-completed', waitingTurnId: turn.turnId }
  return turn.stopReason === 'completed' ? { type: 'turn-completed' } : null
}

export function workForkTurnId(
  work: Pick<Extract<CoreEvent, { type: 'work-finished' }>, 'outcome' | 'forkTurnId'>,
  waitingTurnId?: string,
): string | null {
  return work.outcome === 'completed' ? work.forkTurnId ?? waitingTurnId ?? null : null
}

/** 宿主 → core 的命令 */
export type CoreCommand =
  | {
      type: 'user-message'
      text: string
      /** 默认排队等待独立回合。true 表示中断当前步骤并在收尾后交付这条输入。 */
      urgent?: boolean
      /** 有序图片来源；剪贴板 Base64 在主进程落盘后不得持久化。 */
      attachments?: ImageMessageAttachmentInput[]
      /** PDF 只跨 IPC 传路径或已恢复的附件 ID，不允许 inline Base64。 */
      pdfAttachments?: PdfMessageAttachmentInput[]
      fileAttachments?: FileMessageAttachmentInput[]
      /** 重新提交取回编辑的草稿时原子消费的旧输入；只能引用当前会话事实源。 */
      restoredInputIds?: string[]
      /** Renderer 只提交目录中的精确 locator；主进程在落盘前解析为不可变 Skill 快照。 */
      skills?: SkillLocator[]
    }
  /** 对已经写稳、尚未送达的排队消息执行就地操作。 */
  | QueuedMessageActionCommand
  | { type: 'resolve-user-question'; resolutions: QuestionSubmission }
  | {
      type: 'btw-message'
      mode: BtwMode
      text: string
      /** BTW 只允许当前模型原生读取图片；PDF 与 Skill 不属于该输入协议。 */
      attachments?: ImageMessageAttachmentInput[]
    }
  | {
      type: 'approval-response'
      requestId: string
      approved: boolean
      /** true = 采纳审批建议（本会话记住目录/工具） */
      remember?: boolean
    }
  | { type: 'abort' }
  /** 用户只停止所属会话中的一个后台任务，不中断当前模型步骤。 */
  | { type: 'stop-background-task'; taskId: string }
  | { type: 'set-model'; modelId: string }
  | { type: 'set-model-settings'; modelId: string; settings: ModelRequestSettings }
  | { type: 'set-permission-mode'; mode: 'readonly' | 'default' | 'acceptEdits' | 'auto' }
  | { type: 'inspect-user-message-edit'; turnId: string }
  /** 原位改写最新一条用户消息，丢弃其原回答并从同一 Main/BTW 位置重新执行。 */
  | {
      type: 'edit-user-message'
      target:
        | { kind: 'main'; turnId: string; restoreFiles?: boolean }
        | { kind: 'btw'; inputId: string }
      text: string
    }
  /** 二次确认前只读校验检查点与目标文件，绝不执行恢复。 */
  | { type: 'check-checkpoint-restore'; toolUseId: string; scope: 'files' | 'files-and-chat' }
  /** 回滚到某写操作执行前的快照（仅空闲时） */
  | { type: 'restore-checkpoint'; toolUseId: string; scope: 'files' | 'files-and-chat' }
  /** 手动触发上下文压缩（仅空闲时） */
  | { type: 'compact' }
  /** 开关多 Agent 协商（B/C 必须已选择可用的统一模型连接）。 */
  | { type: 'set-consensus'; enabled: boolean }

/** 事件回调签名：宿主注入给 core 的事件出口 */
export type CoreEventSink = (event: CoreEvent) => void
