import type { WebContents } from 'electron'
import { browserDisplayUrl, browserLoadErrorMessage, isBrowserUrl, type BrowserCommand, type BrowserEventPayload } from '../shared/browser.ts'
import type { BrowserNavigation } from './browser-navigation.ts'
import type { BrowserCertificatePage } from './browser-certificates.ts'
import type { BrowserPopups } from './browser-popups.ts'

interface BrowserControls {
  popups?: BrowserPopups
  navigation: BrowserNavigation
  certificates: BrowserCertificatePage
  send: (event: BrowserEventPayload) => void
  update: (url: string, title: string) => void
}

/** webview 和原生弹窗的工具栏共用 WebContents 事件与操作。 */
export function bindBrowserControls(guest: WebContents, { popups, navigation, certificates, send, update }: BrowserControls) {
  let firstDocument = !popups
  const progress = (committed = false) => {
    const raw = guest.getURL(), url = browserDisplayUrl(raw)
    if (!isBrowserUrl(url) || firstDocument && !committed) return
    const history = guest.navigationHistory
    if (firstDocument) {
      // 普通网页挂载时的租约空白页不属于浏览历史。
      history.clear()
      firstDocument = false
    }
    if (navigation.hasCommittedDocument) {
      const title = guest.getTitle()
      const label = title === raw ? (url === 'about:blank' ? '' : url) : title
      update(url, label.slice(0, 256))
    }
    send({ type: 'progress', committed, page: { url,
      loading: guest.isLoading(), back: history.canGoBack(), forward: history.canGoForward(), zoom: guest.getZoomFactor() } })
  }
  guest.on('did-start-navigation', event => {
    if (event.isMainFrame) send({ type: 'navigating', url: browserDisplayUrl(event.url) })
  })
  guest.on('did-navigate', () => progress(true))
  guest.on('did-navigate-in-page', (_event, _url, mainFrame) => { if (mainFrame) progress(true) })
  guest.on('page-title-updated', () => progress())
  guest.on('did-stop-loading', () => progress())
  guest.on('did-fail-load', (_event, code, description, url, mainFrame) => {
    if (mainFrame && code !== -3) send({ type: 'failed', url: browserDisplayUrl(url), error: browserLoadErrorMessage(code, description, url) })
  })
  guest.on('found-in-page', (_event, result) => send({ type: 'match', current: result.activeMatchOrdinal, total: result.matches }))

  return (command: BrowserCommand) => {
    switch (command.type) {
      case 'sync': {
        // 弹出页可能在工具栏挂载前就已跳转或遇到证书错误。
        if (popups && navigation.error) {
          const certificate = certificates.pending
          if (certificate) send({ type: 'certificate', certificate })
          send({ type: 'failed', url: certificate?.url ?? browserDisplayUrl(guest.getURL()), error: navigation.error.message })
        } else progress(navigation.hasCommittedDocument)
        break
      }
      case 'layout': popups?.layout(guest, command.bounds); break
      case 'back': if (guest.navigationHistory.canGoBack()) guest.navigationHistory.goBack(); break
      case 'forward': if (guest.navigationHistory.canGoForward()) guest.navigationHistory.goForward(); break
      case 'stop': guest.stop(); break
      case 'reload': guest.reload(); break
      case 'reload-clean': guest.reloadIgnoringCache(); break
      case 'inspect': guest.openDevTools(); break
      case 'focus': guest.focus(); break
      case 'zoom': guest.setZoomFactor(command.factor); progress(); break
      case 'find':
        // Electron 的 findNext 为 true 时开始新查找，沿用已有匹配时传 false。
        if (command.text) guest.findInPage(command.text, { forward: command.forward, findNext: !command.next })
        else guest.stopFindInPage('clearSelection')
        break
    }
  }
}
