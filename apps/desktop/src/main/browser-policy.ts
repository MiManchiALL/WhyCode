import { isBrowserUrl } from '../shared/browser.ts'

export function browserRequestAllowed(value: string, applicationUrl?: string, devTools = false): boolean {
  try {
    const url = new URL(value)
    if (url.protocol === 'devtools:') return devTools && url.hostname === 'devtools' && url.pathname.startsWith('/bundled/')
    if (['about:', 'data:', 'blob:'].includes(url.protocol)) return true
    if (!['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol) || url.username || url.password) return false
    if (!applicationUrl) return true
    const application = new URL(applicationUrl)
    const loopback = (host: string) => ['localhost', '127.0.0.1', '[::1]'].includes(host)
    return url.port !== application.port || (url.hostname !== application.hostname
      && !(loopback(url.hostname) && loopback(application.hostname)))
  } catch { return false }
}

export function browserNavigationAllowed(value: string, applicationUrl?: string): boolean {
  return isBrowserUrl(value) && browserRequestAllowed(value, applicationUrl)
}

export const isolatedBrowserPreferences = {
  nodeIntegration: false, nodeIntegrationInWorker: false, nodeIntegrationInSubFrames: false,
  contextIsolation: true, sandbox: true, webSecurity: true, allowRunningInsecureContent: false,
  webviewTag: false, plugins: false, navigateOnDragDrop: false,
}

/** 普通网页的挂载参数由 Main 固定。弹窗请求交给所属 guest 的 setWindowOpenHandler 审核。 */
export function browserGuestPreferences(preferences: Record<string, unknown>, partition: string): void {
  for (const key of Object.keys(preferences)) delete preferences[key]
  Object.assign(preferences, { partition, disablePopups: false, ...isolatedBrowserPreferences })
}
