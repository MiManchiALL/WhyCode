import {
  isStepScopedCoreEvent,
  pushCoalescedViewEvent,
  toViewEvent,
  type CoreEvent,
  type RecordedViewEvent,
  type ViewEvent,
} from '@whycode/core'

import { applyCoreEvent, type ConversationState } from '../shared/conversation-state.ts'
import { ConversationHistoryProjection } from './conversation-history.ts'

export interface ViewEventWriter {
  readonly initialViewEvents: readonly ViewEvent[]
  readonly initialViewEventTimestamps?: readonly string[]
  recordViewEvents(events: RecordedViewEvent[]): Promise<void>
}

type Channel = 'Main' | 'B' | 'C'

interface PendingStep {
  writer: ViewEventWriter | null
  events: RecordedViewEvent[]
  timestamps: string[]
  order: number[]
}

type BtwStepEnd = Extract<CoreEvent, { type: 'step-committed' | 'step-output-retained' }>

/**
 * 把模型流分成 Main/B/C 三条 step 缓冲：step-committed 写入完整可见步骤，
 * step-output-retained 只保留正文，step-discarded 撤销其余草稿；中断工具批次收尾后仍提交。
 * turn 起点等已稳定事件立即写入。
 */
export class ViewTimeline {
  private readonly onWriteError: (error: unknown) => void
  private readonly history: ConversationHistoryProjection
  private captureSequence = 0
  private readonly pendingWrites = new Set<Promise<void>>()
  private readonly btwSteps: { step: PendingStep; end: BtwStepEnd }[] = []
  private pending: Record<Channel, PendingStep> = {
    Main: { writer: null, events: [], timestamps: [], order: [] },
    B: { writer: null, events: [], timestamps: [], order: [] },
    C: { writer: null, events: [], timestamps: [], order: [] },
  }

  constructor(onWriteError: (error: unknown) => void, history = new ConversationHistoryProjection()) {
    this.history = history
    this.onWriteError = onWriteError
  }

  capture(
    writer: ViewEventWriter | null,
    event: CoreEvent,
    occurredAt = new Date().toISOString(),
  ): void {
    if (!writer) return
    if (event.type === 'peer-event') {
      const channel = event.agentId
      if (event.event.type === 'step-committed') return this.commit(channel)
      if (event.event.type === 'step-output-retained') return this.retainOutput(channel)
      if (event.event.type === 'step-discarded') return this.discard(channel)
      const viewEvent = toViewEvent(event)
      if (viewEvent) this.buffer(channel, writer, viewEvent, occurredAt)
      return
    }
    if (event.type === 'step-committed') return this.commit('Main')
    if (event.type === 'step-output-retained') return this.retainOutput('Main')
    if (event.type === 'step-discarded') return this.discard('Main')
    if (event.type === 'agent-status' && event.status === 'idle') {
      this.discardAll()
      return
    }
    const viewEvent = toViewEvent(event)
    if (!viewEvent) return
    if (isStepScopedCoreEvent(event)) {
      this.buffer('Main', writer, viewEvent, occurredAt)
    } else {
      this.write(writer, [viewEvent])
    }
  }

  /** BTW 整轮结束才写入历史。先封存本步，后续同号正文和撤销只作用于新步骤。 */
  finishBtwStep(end: BtwStepEnd): void {
    this.btwSteps.push({ step: this.pending.Main, end })
    this.discard('Main')
  }

  discardAll(): void {
    this.btwSteps.length = 0
    for (const channel of ['Main', 'B', 'C'] as const) this.discard(channel)
  }

  /** 等待已提交的可见事件写稳；运行中的 step 仍只作为瞬时快照返回。 */
  async snapshot(writer: ViewEventWriter):
  Promise<ViewEvent[]> {
    return (await this.snapshotAt(writer, () => undefined)).events
  }

  async flush(): Promise<void> {
    while (this.pendingWrites.size > 0) {
      await Promise.all([...this.pendingWrites])
    }
  }

  /** 快照等到历史写入和对应的实时事件都完成，再读取游标。 */
  trackWrite(write: Promise<void>): Promise<void> {
    const pending = write.finally(() => this.pendingWrites.delete(pending))
    this.pendingWrites.add(pending)
    return pending
  }

  /**
   * 在同一同步边界取得时间线与宿主事件游标。游标必须在事件副本完成后读取，
   * 否则两者之间到达的事件可能既不在快照中，又被 Renderer 当成旧事件丢弃。
   */
  async snapshotAt<T>(
    writer: ViewEventWriter,
    readBoundary: () => T,
  ): Promise<{ events: ViewEvent[]; eventTimestamps: string[]; committedEventCount: number; boundary: T }> {
    // 等待期间可能又提交新的稳定事件；必须排空到同一同步边界，事件序号才能
    // 与快照形成无缺口的接续点。
    await this.flush()
    const pending = this.pendingSnapshot(writer)
    const committed = writer.initialViewEvents
    return {
      events: [...committed.map((event) => structuredClone(event)), ...pending.events],
      eventTimestamps: [
        ...(writer.initialViewEventTimestamps ?? committed.map(() => '')),
        ...pending.eventTimestamps,
      ],
      committedEventCount: committed.length,
      boundary: readBoundary(),
    }
  }

  async conversationAt<T>(
    writer: ViewEventWriter,
    readBoundary: () => T,
  ): Promise<{ state: ConversationState; boundary: T }> {
    let state: ConversationState
    do {
      await this.flush()
      state = await this.history.update(writer.initialViewEvents, writer.initialViewEventTimestamps ?? [])
    } while (this.pendingWrites.size > 0 || this.history.eventCount < writer.initialViewEvents.length)
    for (const { step, end } of this.btwSteps) {
      if (step.writer !== writer) continue
      state = applyBufferedEvents(state, step.events, step.timestamps)
      state = applyCoreEvent(state, end)
    }
    const pending = this.pendingSnapshot(writer)
    state = applyBufferedEvents(state, pending.events, pending.eventTimestamps)
    return { state, boundary: readBoundary() }
  }

  private pendingSnapshot(writer: ViewEventWriter): { events: ViewEvent[]; eventTimestamps: string[] } {
    const pending = (['Main', 'B', 'C'] as const)
      .flatMap((channel) => {
        const step = this.pending[channel]
        if (step.writer !== writer) return []
        return step.events.map((event, index) => ({
          event,
          timestamp: step.timestamps[index] ?? '',
          order: step.order[index] ?? Number.MAX_SAFE_INTEGER,
        }))
      })
      .sort((left, right) => left.order - right.order)
    return {
      events: pending.map(({ event }) => structuredClone(event)),
      eventTimestamps: pending.map(({ timestamp }) => timestamp),
    }
  }

  private buffer(
    channel: Channel,
    writer: ViewEventWriter,
    event: RecordedViewEvent,
    occurredAt: string,
  ): void {
    const pending = this.pending[channel]
    if (pending.writer && pending.writer !== writer) {
      pending.events = []
      pending.timestamps = []
      pending.order = []
    }
    pending.writer = writer
    const previousLength = pending.events.length
    pushCoalescedViewEvent(pending.events, event)
    if (pending.events.length > previousLength) {
      pending.timestamps.push(occurredAt)
      pending.order.push(++this.captureSequence)
    } else if (pending.timestamps.length > 0) {
      pending.timestamps[pending.timestamps.length - 1] = occurredAt
    }
  }

  private commit(channel: Channel): void {
    const pending = this.pending[channel]
    if (pending.writer && pending.events.length > 0) {
      this.write(pending.writer, pending.events.splice(0))
    }
    pending.writer = null
    pending.timestamps = []
    pending.order = []
  }

  private retainOutput(channel: Channel): void {
    const pending = this.pending[channel]
    const output = pending.events.filter((event) =>
      event.type === 'core-event'
      && (
        event.event.type === 'text-delta'
        || (event.event.type === 'peer-event' && event.event.event.type === 'text-delta')
      ))
    if (pending.writer && output.length > 0) this.write(pending.writer, output)
    this.discard(channel)
  }

  private discard(channel: Channel): void {
    this.pending[channel] = { writer: null, events: [], timestamps: [], order: [] }
  }

  private write(writer: ViewEventWriter, events: RecordedViewEvent[]): void {
    void this.trackWrite(writer.recordViewEvents(events).catch(this.onWriteError))
  }
}

function applyBufferedEvents(state: ConversationState, events: ViewEvent[], timestamps: string[]): ConversationState {
  for (const [index, entry] of events.entries()) {
    if (entry.type === 'core-event') state = applyCoreEvent(state, entry.event, timestamps[index])
  }
  return state
}
