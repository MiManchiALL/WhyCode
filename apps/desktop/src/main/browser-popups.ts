import { BaseWindow, View, WebContentsView, type BrowserWindow, type BrowserWindowConstructorOptions, type WebContents } from 'electron'
import { BROWSER_VIEWPORT } from '../shared/browser-agent.ts'
import type { BrowserPopupLayout } from '../shared/browser.ts'

interface Popup {
  clip: View
  view: WebContentsView
  bounds: BrowserPopupLayout | null
}

/** Chromium 弹窗保留原生 WebContents。可见时嵌入侧栏，后台仍有可绘制的合成表面。 */
export class BrowserPopups {
  private readonly pages = new Map<WebContents, Popup>()
  private background?: BaseWindow

  constructor(private readonly owner: BrowserWindow) {
    const refresh = () => {
      for (const page of this.pages.values()) if (page.bounds) this.place(page)
    }
    owner.on('show', refresh)
    owner.on('hide', refresh)
    owner.on('minimize', refresh)
    owner.on('restore', refresh)
  }

  create(options: BrowserWindowConstructorOptions): WebContents {
    // 必须接收 Electron 创建的同一个子页，否则 opener、同步属性写入和消息端口都会丢失。
    const view = new WebContentsView(options)
    const guest = view.webContents
    // 只用从未显示过的宿主。Windows 上显示后再隐藏的原生窗口可能停止提交帧。
    this.background ??= new BaseWindow({ ...BROWSER_VIEWPORT, frame: false, show: false, focusable: false, skipTaskbar: true })
    const clip = new View()
    clip.addChildView(view)
    const page = { clip, view, bounds: null }
    this.pages.set(guest, page)
    this.place(page)
    guest.on('content-bounds-updated', event => event.preventDefault())
    guest.once('destroyed', () => {
      this.pages.delete(guest)
      if (!this.owner.isDestroyed()) this.owner.contentView.removeChildView(clip)
      this.background?.contentView.removeChildView(clip)
      if (!this.pages.size) {
        this.background?.destroy()
        this.background = undefined
      }
    })
    return guest
  }

  layout(guest: WebContents, bounds: BrowserPopupLayout | null): void {
    const page = this.pages.get(guest)
    if (!page) return
    page.bounds = bounds
    this.place(page)
  }

  private place({ clip, view, bounds }: Popup): void {
    const visible = bounds && !bounds.covered && this.owner.isVisible() && !this.owner.isMinimized()
    const host = visible ? this.owner : this.background!
    if (!host.contentView.children.includes(clip)) host.contentView.addChildView(clip)
    const { x, y, width, height } = bounds && visible ? bounds : { x: 0, y: 0, ...BROWSER_VIEWPORT }
    clip.setBounds({ x, y, width, height })
    view.setBounds(bounds ? { x: -bounds.scrollLeft, y: -bounds.scrollTop, width: bounds.contentWidth, height: bounds.contentHeight }
      : { x: 0, y: 0, ...BROWSER_VIEWPORT })
  }
}
