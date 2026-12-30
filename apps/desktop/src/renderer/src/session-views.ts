import { sessionSshGroup } from './sidebar-preferences.ts'
import type { SessionSidebarSnapshot } from '../../shared/projects.ts'
import { ComposerDraftStore, composerDraftKey } from './composer-drafts.ts'
import { ConversationPresentationCache } from './conversation-presentation.ts'
import { RightPanelSessionStore, rightPanelSessionKey } from './right-panel-state.ts'

/** 输入与面板各自管理数据，首次登记、替换和删除共用同一份归属。 */
export class SessionViews {
  readonly drafts = new ComposerDraftStore()
  readonly panels = new RightPanelSessionStore()
  readonly presentations = new ConversationPresentationCache()
  // undefined 表示尚未收到完整侧栏。清理后只有侧栏保留的那份草稿仍可能在随后登记。
  private startupDraftId: string | null | undefined

  private async recover(sessionId: string): Promise<void> {
    // 首次登记使用原草稿 ID，重载后恢复运行时的 ID 可能已改变。
    this.panels.move(rightPanelSessionKey(sessionId, null), sessionId)
    await this.drafts.recover(sessionId)
    if (this.startupDraftId === sessionId) this.startupDraftId = null
  }

  async loadDraft(runtimeId: string, sessionId: string | null): Promise<void> {
    if (sessionId && (this.startupDraftId === undefined || this.startupDraftId === sessionId)) {
      await this.recover(sessionId)
    }
    await this.drafts.load(composerDraftKey(runtimeId, sessionId))
  }

  pruneOnStartup({ sessions, draftRuntimeId }: SessionSidebarSnapshot): Promise<void> | undefined {
    const pending = this.startupDraftId
    if (pending !== undefined) {
      if (!pending) return
      // 后台登记可能没有活动快照。后续侧栏只核对这一份草稿，不再遍历存储。
      if (sessions.some(session => session.sessionId === pending)) return this.recover(pending)
      if (pending !== draftRuntimeId) this.startupDraftId = null
      return
    }
    const retained = new Set(sessions.map(session => session.sessionId))
    this.startupDraftId = draftRuntimeId && !retained.has(draftRuntimeId) ? draftRuntimeId : null
    if (this.startupDraftId) {
      // 侧栏发起后可能已完成登记，同一归属在两种键下都不能当成孤儿。
      retained.add(this.startupDraftId)
      retained.add(composerDraftKey(this.startupDraftId, null))
      retained.add(rightPanelSessionKey(this.startupDraftId, null))
    }
    sessionSshGroup.prune(retained)
    this.panels.prune(retained)
    return this.drafts.prune(retained)
  }

  register(runtimeId: string, sessionId: string): Promise<void> {
    const panelKey = rightPanelSessionKey(runtimeId, null)
    this.panels.move(panelKey, sessionId)
    this.presentations.move(panelKey, sessionId)
    return this.drafts.move(composerDraftKey(runtimeId, null), sessionId)
  }

  delete(owner: { runtimeId: string } | { sessionId: string }): Promise<void> {
    const panelKey = 'sessionId' in owner ? owner.sessionId : rightPanelSessionKey(owner.runtimeId, null)
    sessionSshGroup.set('sessionId' in owner ? owner.sessionId : owner.runtimeId, null)
    this.panels.delete(panelKey)
    this.presentations.delete(panelKey)
    return this.drafts.delete('sessionId' in owner ? owner.sessionId : composerDraftKey(owner.runtimeId, null))
  }
}
