import type { SessionSidebarSnapshot } from '../../shared/projects.ts'
import { ComposerDraftStore, composerDraftKey } from './composer-drafts.ts'
import { ConversationPresentationCache } from './conversation-presentation.ts'
import { RightPanelSessionStore, rightPanelSessionKey } from './right-panel-state.ts'

/** 输入与面板各自管理数据，首次登记、替换和删除共用同一份归属。 */
export class SessionViews {
  readonly drafts = new ComposerDraftStore()
  readonly panels = new RightPanelSessionStore()
  readonly presentations = new ConversationPresentationCache()
  private pruned = false

  async loadDraft(runtimeId: string, sessionId: string | null): Promise<void> {
    const key = composerDraftKey(runtimeId, sessionId)
    // 崩溃重载时活动快照可能先于侧栏到达。首次登记使用原草稿 ID，恢复运行时的 ID 可能已改变。
    if (!this.pruned && sessionId) {
      this.panels.move(rightPanelSessionKey(sessionId, null), sessionId)
      await this.drafts.load(key)
      if (this.drafts.get(key)) return
      await this.drafts.move(composerDraftKey(sessionId, null), sessionId)
    }
    await this.drafts.load(key)
  }

  pruneOnStartup({ sessions, draftRuntimeId }: SessionSidebarSnapshot): Promise<void> | undefined {
    if (this.pruned) return
    this.pruned = true
    const retained = new Set(sessions.map(session => session.sessionId))
    if (draftRuntimeId) {
      retained.add(composerDraftKey(draftRuntimeId, null))
      retained.add(rightPanelSessionKey(draftRuntimeId, null))
    }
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
    this.panels.delete(panelKey)
    this.presentations.delete(panelKey)
    return this.drafts.delete('sessionId' in owner ? owner.sessionId : composerDraftKey(owner.runtimeId, null))
  }
}
