/** 两种偏好都可丢弃，本地存储不可用时不影响会话或项目列表。 */
function sidebarPreference(prefix: string) {
  return {
    get(id: string) {
      try { return globalThis.localStorage.getItem(prefix + id) }
      catch { return null }
    },
    set(id: string, value: string | null) {
      try {
        if (value === null) globalThis.localStorage.removeItem(prefix + id)
        else globalThis.localStorage.setItem(prefix + id, value)
      } catch {
        // 当前窗口仍可操作，重启后按默认状态显示。
      }
    },
    prune(retained: ReadonlySet<string>, scope = '') {
      const start = prefix + scope
      try {
        const storage = globalThis.localStorage
        for (let index = storage.length - 1; index >= 0; index--) {
          const key = storage.key(index)
          if (key?.startsWith(start) && !retained.has(key.slice(start.length))) storage.removeItem(key)
        }
      } catch {
        // 清理界面偏好失败不影响快照的展示。
      }
    },
  }
}

export const sidebarCollapsed = sidebarPreference('whycode:sidebar-collapsed:')
// 首次发送沿用草稿 ID。这里只记录选定的组，工具运行目标仍由会话工作区决定。
export const sessionSshGroup = sidebarPreference('whycode:ssh-group:')
