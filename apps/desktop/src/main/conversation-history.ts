import { setImmediate } from 'node:timers/promises'
import type { ViewEvent } from '@whycode/core'
import {
  applyViewEventBatch,
  createConversationState,
  type ConversationState,
} from '../shared/conversation-state.ts'

/** 与 Renderer 共用唯一事件投影；仅补算新提交的事件，随运行时一起释放。 */
export class ConversationHistoryProjection {
  private state = createConversationState()
  private count = 0
  private projecting: Promise<void> | null = null

  async update(events: readonly ViewEvent[], timestamps: readonly string[]): Promise<ConversationState> {
    while (this.count < events.length) {
      if (this.projecting) {
        await this.projecting
        continue
      }
      this.projecting = this.project(events, timestamps)
      try {
        await this.projecting
      } finally {
        this.projecting = null
      }
    }
    return this.state
  }

  get eventCount(): number { return this.count }

  private async project(events: readonly ViewEvent[], timestamps: readonly string[]): Promise<void> {
    while (this.count < events.length) {
      // 工具结果更新会扫描历史块，按事件检查耗时才能及时处理会话切换。
      const deadline = performance.now() + 8
      const batch = applyViewEventBatch(
        this.state, events, timestamps, this.count, events.length, () => performance.now() >= deadline,
      )
      this.state = batch.state
      this.count = batch.nextIndex
      if (this.count < events.length) await setImmediate()
    }
  }
}
