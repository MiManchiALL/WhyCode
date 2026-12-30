import type { WebContents } from 'electron'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import { browserDisplayUrl } from '../shared/browser.ts'
import { browserInputFunction, focusedBrowserElement } from './browser-input.ts'
import { browserKeyStroke, dispatchBrowserKey } from './browser-keyboard.ts'
import { BrowserStability } from './browser-stability.ts'
import { browserHasVisibleContent, browserNodeGeometry, type BrowserNodeGeometry } from './browser-visibility.ts'

interface AxNode {
  ignored?: boolean; backendDOMNodeId?: number; role?: { value?: string }; name?: { value?: string }
  value?: { value?: unknown }; description?: { value?: string }; properties?: { name: string; value: { value?: unknown } }[]
}
interface BrowserObservation {
  document: 'ready' | 'loading'
  content: 'visible' | 'timed_out'
  settle?: 'timed_out'
}
const snapshotSchema = z.object({
  offset: z.number().int().min(0).default(0), limit: z.number().int().min(1).max(200).default(100),
  format: z.literal('text').optional(), selector: z.string().trim().min(1, 'CSS 选择器不能为空').max(1000).optional(),
})
const refSchema = z.object({ ref: z.string().max(80) })
const fillSchema = refSchema.extend({ value: z.string().max(100_000) })
const dialogSchema = z.object({ type: z.enum(['alert', 'confirm', 'prompt', 'beforeunload']),
  message: z.string().transform(text => text.slice(0, 2000)) })

/** 使用 Chromium 的可访问性树与输入协议；节点引用仅属于当前文档和最近一次观察。 */
export class BrowserAutomation {
  private readonly refs = new Map<string, number>()
  private revision = 0
  private readonly originalZoom: number
  readonly guest: WebContents
  private initialized = false
  private pendingDialog: z.infer<typeof dialogSchema> | null = null
  private stability?: BrowserStability
  private readonly pageEvent = (_event: unknown, method: string, params: unknown) => {
    if (method === 'Page.javascriptDialogOpening') this.pendingDialog = dialogSchema.parse(params)
    if (method === 'Page.javascriptDialogClosed') this.pendingDialog = null
    if (method.startsWith('Network.')) this.stability?.track(method, params)
  }
  private readonly invalidate = () => { this.revision++; this.refs.clear() }
  private readonly detached = () => { this.initialized = false; this.pendingDialog = null; this.stability = undefined; this.invalidate() }

  constructor(guest: WebContents) {
    this.guest = guest
    this.originalZoom = guest.getZoomFactor()
    guest.on('did-navigate', this.invalidate)
    guest.on('did-navigate-in-page', this.invalidate)
    guest.debugger.on('detach', this.detached)
    guest.debugger.on('message', this.pageEvent)
  }

  async prepare(signal?: AbortSignal, dialogOnly = false): Promise<void> {
    signal?.throwIfAborted()
    if (this.guest.isDestroyed()) throw new Error('网页已关闭')
    if (!this.guest.debugger.isAttached()) {
      this.pendingDialog = null
      this.guest.debugger.attach('1.3')
      await this.guest.debugger.sendCommand('Page.enable')
      signal?.throwIfAborted()
    }
    // 弹窗响应不依赖焦点模拟或网页脚本，关闭后再完成输入设置。
    if (dialogOnly || this.pendingDialog) return
    if (this.guest.getZoomFactor() !== 1) this.guest.setZoomFactor(1)
    if (!this.initialized) {
      // 只模拟网页内的焦点；隐藏页输入不激活宿主窗口或抢占用户的系统焦点。
      await this.guest.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true })
      signal?.throwIfAborted()
      await this.guest.debugger.sendCommand('Page.setInterceptFileChooserDialog', { enabled: true, cancel: true })
      this.initialized = true
    }
    signal?.throwIfAborted()
  }

  async command(method: string, args: Record<string, unknown> = {}, signal?: AbortSignal): Promise<any> {
    await this.prepare(signal)
    return this.guest.debugger.sendCommand(method, args)
  }

  async perform<T>(name: string, operation: () => Promise<T>, signal: AbortSignal): Promise<T> {
    let fileChooser = false
    let rejectDialog: (error: Error) => void
    const interrupted = new Promise<never>((_resolve, reject) => { rejectDialog = reject })
    const observe = (_event: unknown, method: string) => {
      if (method === 'Page.fileChooserOpened') fileChooser = true
      if (method === 'Page.javascriptDialogOpening') rejectDialog(this.dialogError())
    }
    this.guest.debugger.on('message', observe)
    try {
      return await Promise.race([interrupted, (async () => {
        await this.prepare(signal)
        if (this.pendingDialog) throw this.dialogError()
        if (!this.stability && ['navigate', 'click', 'fill', 'type', 'press', 'scroll'].includes(name)) {
          const { frameTree } = await this.command('Page.getFrameTree', {}, signal)
          await this.command('Network.enable', { maxTotalBufferSize: 0, maxResourceBufferSize: 0, maxPostDataSize: 0 }, signal)
          this.stability = new BrowserStability(frameTree.frame.id)
        }
        const result = await operation()
        // 输入确认早于 Chromium 的文件框通知；同一页面提交新帧后再结束操作观察。
        await this.evaluate({ expression: 'new Promise(resolve => requestAnimationFrame(() => resolve(null)))' }, signal)
        if (fileChooser) throw new Error('该操作打开了文件选择器，已取消选择。Browser 暂不支持上传文件；请重新观察并确认目标控件。')
        return result
      })()])
    } finally { this.guest.debugger.removeListener('message', observe) }
  }

  private dialogError(): Error {
    return new Error(`javascript_dialog_open: ${JSON.stringify(this.pendingDialog)}。请先用 browser.dialog() 查看并处理弹窗，再继续操作；触发弹窗的动作可能已经执行。`)
  }

  async dialog(input: unknown, signal: AbortSignal): Promise<unknown> {
    const { accept } = z.object({ accept: z.boolean().optional() }).strict().parse(input ?? {})
    await this.prepare(signal, true)
    const dialog = this.pendingDialog
    if (accept === undefined) return { dialog }
    if (!dialog) throw new Error('当前网页没有待处理的 JavaScript 弹窗')
    await this.command('Page.handleJavaScriptDialog', { accept }, signal)
    return { handled: true, type: dialog.type, accepted: accept }
  }

  async viewport(signal: AbortSignal): Promise<{ width: number; height: number }> {
    return await this.evaluate({ expression: '({width: innerWidth, height: innerHeight})' }, signal) as { width: number; height: number }
  }

  async observe(signal: AbortSignal, waitForDocument: () => Promise<unknown>): Promise<BrowserObservation> {
    // 页面可能合法为空；预算耗尽后保留真实空白，不制造内容或把读操作判为失败。
    const deadline = Date.now() + 3000
    let settled = true
    if (this.stability) {
      try { settled = await this.stability.wait(deadline, signal, expression => this.evaluate({ expression }, signal), waitForDocument) }
      finally {
        this.stability = undefined
        // 观察结束后无需继续接收网络事件，尤其是远程桌面的 WebSocket 帧。
        if (!this.guest.isDestroyed() && this.guest.debugger.isAttached()) await this.guest.debugger.sendCommand('Network.disable')
      }
    }
    let visible = false
    while (!(visible = !!await this.evaluate({ expression: browserHasVisibleContent }, signal))) {
      if (Date.now() >= deadline) break
      await delay(Math.max(1, Math.min(100, deadline - Date.now())), undefined, { signal })
    }
    // DOM 已可见仍不等于画面已提交；同一步操作后的截图也经过这一绘制边界。
    await this.evaluate({ expression: 'new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(null))))' }, signal)
    return { document: await this.evaluate({ expression: 'document.readyState' }, signal) === 'loading' ? 'loading' : 'ready',
      content: visible ? 'visible' : 'timed_out', ...(!settled && { settle: 'timed_out' }) }
  }

  async snapshot(input: unknown, observation: BrowserObservation, signal: AbortSignal) {
    const options = snapshotSchema.parse(input ?? {})
    const { offset, format, selector } = options
    const { items, total } = await this.snapshotNodes(options, signal)
    const snapshot = { url: browserDisplayUrl(this.guest.getURL()), title: this.guest.getTitle(), loading: this.guest.isLoading(),
      viewport: await this.viewport(signal), ...(selector && { selector }), nodes: items, total,
      ...(offset + items.length < total ? { nextOffset: offset + items.length } : {}), observation }
    if (format !== 'text') return snapshot

    const { nodes, ...metadata } = snapshot
    const lines = [JSON.stringify(metadata)]
    if (nodes.length) lines.push('bounds=[x,y,width,height] point=[x,y] (viewport CSS px)')
    for (const { ref, role, name, tag, bounds, point, ...properties } of nodes) {
      const fields = [`[${ref}]`, role, JSON.stringify(name), `tag=${tag}`]
      for (const [key, value] of Object.entries(properties)) {
        if (value !== undefined) fields.push(`${key}=${JSON.stringify(value)}`)
      }
      fields.push(`bounds=[${bounds.x},${bounds.y},${bounds.width},${bounds.height}]`, `point=[${point.x},${point.y}]`)
      lines.push(fields.join(' '))
    }
    return lines.join('\n')
  }

  private async snapshotNodes({ offset, limit, selector }: z.infer<typeof snapshotSchema>, signal: AbortSignal) {
    this.invalidate()
    await this.command('Runtime.releaseObjectGroup', { objectGroup: 'whycode-browser' }, signal)
    // AX 父子关系可能受 aria-owns 改写。只查询一次 DOM 根节点，与候选节点在同一隔离环境中检查归属。
    const { objectId: rootId, executionContextId } = selector
      ? await this.evaluateIsolated(`document.querySelector(${JSON.stringify(selector)})`, signal, { objectGroup: 'whycode-browser' })
      : {}
    if (selector && !rootId) throw new Error('CSS 选择器未匹配到元素，请检查选择器或等待目标出现')
    const args = rootId ? [{ value: false }, { objectId: rootId }] : []
    const { nodes } = await this.command('Accessibility.getFullAXTree', {}, signal) as { nodes: AxNode[] }
    const candidates = nodes.filter(node => node.backendDOMNodeId && !node.ignored && !['InlineTextBox', 'RootWebArea'].includes(node.role?.value ?? '')
      && (node.role?.value !== 'generic' || node.name?.value || node.value?.value
        || node.properties?.some(property => property.name === 'focusable' && property.value.value === true)))
    const visible: { node: AxNode; geometry: BrowserNodeGeometry }[] = []
    // 有界并发查询实际布局；AX 中离屏、被裁切或遮挡的节点不进入当前观察。
    for (let start = 0; start < candidates.length; start += 16) {
      signal.throwIfAborted()
      const batch = await Promise.all(candidates.slice(start, start + 16).map(async node => {
        try {
          const objectId = await this.resolveNode(node.backendDOMNodeId!, signal, executionContextId)
          const geometry = await this.call(objectId, browserNodeGeometry, args, signal) as BrowserNodeGeometry | null
          return geometry ? { node, geometry } : null
        } catch (error) {
          if (/No node with given id|Could not find node|元素已移除/.test(String(error))) return null
          throw error
        }
      }))
      for (const item of batch) if (item) visible.push(item)
    }
    let length = 0
    const items = []
    for (const { node, geometry } of visible.slice(offset, offset + limit)) {
      const ref = `e${this.guest.id}-${this.revision}-${this.refs.size + 1}`
      const state = Object.fromEntries((node.properties ?? [])
        .filter(property => ['disabled', 'checked', 'selected', 'expanded', 'required', 'focused', 'readonly'].includes(property.name))
        .map(property => [property.name, property.value.value]))
      const item = { ref, role: node.role?.value, name: node.name?.value?.slice(0, 1000),
        ...(node.description?.value ? { description: node.description.value.slice(0, 1000) } : {}),
        value: typeof node.value?.value === 'string' ? node.value.value.slice(0, 1000) : node.value?.value, ...state, ...geometry }
      length += JSON.stringify(item).length
      if (length > 40_000) break
      this.refs.set(ref, node.backendDOMNodeId!)
      items.push(item)
    }
    return { items, total: visible.length }
  }

  async click(input: unknown, signal: AbortSignal): Promise<void> {
    if (!input || typeof input !== 'object' || !('ref' in input)) {
      const { x, y } = z.object({ x: z.number().min(0), y: z.number().min(0) }).parse(input)
      const viewport = await this.viewport(signal)
      if (x >= viewport.width || y >= viewport.height) throw new Error(`坐标超出当前网页视口 ${viewport.width}×${viewport.height}；请按最新截图定位`)
      await this.clickAt(x, y, signal)
      return
    }
    const { ref } = refSchema.parse(input)
    const objectId = await this.resolve(ref, signal)
    const geometry = await this.call(objectId, browserNodeGeometry, [{ value: true }], signal) as BrowserNodeGeometry | null
    if (!geometry) throw new Error('元素不在可见视口内或被遮挡，尚未点击；请重新观察页面')
    signal.throwIfAborted()
    await this.clickAt(geometry.point.x, geometry.point.y, signal)
  }

  async fill(input: unknown, signal: AbortSignal): Promise<void> {
    const { ref, value } = fillSchema.parse(input)
    const objectId = await this.resolve(ref, signal)
    await this.call(objectId, browserInputFunction, [{ value }, { value: true }], signal)
  }

  async type(input: unknown, signal: AbortSignal): Promise<unknown> {
    const { text, mode } = z.object({ text: z.string().max(100_000), mode: z.enum(['text', 'keys']).default('text') })
      .refine(value => value.mode !== 'keys' || value.text.length <= 10_000, '按键输入最多 10000 字符').parse(input)
    if (mode === 'keys') {
      const keys = Array.from(text.replace(/\r\n/g, '\n'), char => browserKeyStroke(char === '\n' || char === '\r' ? 'Enter' : char === '\t' ? 'Tab' : char))
      for (const key of keys) await dispatchBrowserKey(this.guest, key, signal)
      return
    }
    return this.evaluate({ expression: `(${browserInputFunction}).call(${focusedBrowserElement}, ${JSON.stringify(text)}, false)` }, signal)
  }

  async press(input: unknown, signal: AbortSignal): Promise<void> {
    const { key } = z.object({ key: z.string().max(40) }).parse(input)
    await dispatchBrowserKey(this.guest, browserKeyStroke(key), signal)
  }

  async scroll(input: unknown, signal: AbortSignal): Promise<void> {
    const { x, y, ref } = z.object({ x: z.number().min(-10000).max(10000).default(0),
      y: z.number().min(-10000).max(10000).default(600), ref: z.string().max(80).optional() }).parse(input ?? {})
    const viewport = await this.viewport(signal)
    let point = { x: viewport.width / 2, y: viewport.height / 2 }
    if (ref) {
      const objectId = await this.resolve(ref, signal)
      const geometry = await this.call(objectId, browserNodeGeometry, [], signal) as BrowserNodeGeometry | null
      if (!geometry) throw new Error('滚动目标不在可见视口内或被遮挡，请重新观察页面')
      point = geometry.point
    }
    await this.command('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point }, signal)
    await this.command('Input.dispatchMouseEvent', { type: 'mouseWheel', ...point, deltaX: x, deltaY: y }, signal)
  }

  async evaluate(input: unknown, signal: AbortSignal): Promise<unknown> {
    const { expression } = z.object({ expression: z.string().max(20_000) },
      { error: 'browser.evaluate 需要 {expression: "JavaScript 表达式"}，不能传入函数' }).parse(input)
    return this.evaluateExpression(expression, signal)
  }

  private async evaluateExpression(expression: string, signal: AbortSignal,
    options = { awaitPromise: true, timeout: 10_000 }): Promise<unknown> {
    const { value = null } = await this.evaluateIsolated(expression, signal, { returnByValue: true, ...options })
    if (JSON.stringify(value).length > 60_000) throw new Error('网页结果过长，请缩小查询范围')
    return value
  }

  private async evaluateIsolated(expression: string, signal: AbortSignal,
    options: { returnByValue: true; awaitPromise: boolean; timeout: number } | { objectGroup: string }
  ): Promise<{ executionContextId: number; objectId?: string; value?: unknown }> {
    const { frameTree } = await this.command('Page.getFrameTree', {}, signal)
    const { executionContextId } = await this.command('Page.createIsolatedWorld', { frameId: frameTree.frame.id, worldName: 'whycode-browser' }, signal)
    const response = await this.command('Runtime.evaluate', { expression, contextId: executionContextId, ...options }, signal)
    if (response.exceptionDetails) throw new Error(response.exceptionDetails.exception?.description ?? response.exceptionDetails.text)
    return { executionContextId, objectId: response.result.objectId, value: response.result.value }
  }

  async wait(input: unknown, signal: AbortSignal): Promise<unknown> {
    const options = z.object({ ref: z.string().min(1).max(80).optional(), text: z.string().min(1).max(1000).optional(),
      expression: z.string().min(1).max(20_000).optional(),
      timeoutMs: z.number().int().min(1).max(10_000).default(5000) })
      .refine(v => [v.ref, v.text, v.expression].filter(value => value !== undefined).length === 1,
        'browser.wait 必须提供 ref、text 或 expression 其中一个条件；timeoutMs 是期限，不是固定延时').parse(input)
    const deadline = Date.now() + options.timeoutMs
    do {
      signal.throwIfAborted()
      if (options.ref) {
        const objectId = await this.resolve(options.ref, signal)
        if (await this.call(objectId, browserNodeGeometry, [], signal)) return { visible: true }
      } else {
        const expression = options.expression ?? `document.body.innerText.includes(${JSON.stringify(options.text)})`
        const matched = await this.evaluateExpression(expression, signal,
          { awaitPromise: false, timeout: Math.max(1, deadline - Date.now()) })
        if (typeof matched !== 'boolean') throw new Error('browser.wait 的 expression 必须返回布尔值')
        if (matched) return options.expression === undefined ? { found: true } : { matched: true }
      }
      await delay(Math.max(1, Math.min(100, deadline - Date.now())), undefined, { signal })
    } while (Date.now() < deadline)
    throw new Error('等待网页条件超时')
  }

  close(): void {
    this.pendingDialog = null
    this.stability = undefined
    if (this.guest.isDestroyed()) return
    this.guest.removeListener('did-navigate', this.invalidate)
    this.guest.removeListener('did-navigate-in-page', this.invalidate)
    this.guest.debugger.removeListener('detach', this.detached)
    this.guest.debugger.removeListener('message', this.pageEvent)
    if (this.guest.debugger.isAttached()) this.guest.debugger.detach()
    this.guest.setZoomFactor(this.originalZoom)
  }

  private async resolve(ref: string, signal: AbortSignal): Promise<string> {
    const backendNodeId = this.refs.get(ref)
    if (!backendNodeId) throw new Error('元素引用已失效，请先 browser.snapshot()')
    return this.resolveNode(backendNodeId, signal)
  }
  private async resolveNode(backendNodeId: number, signal: AbortSignal, executionContextId?: number): Promise<string> {
    const { object } = await this.command('DOM.resolveNode', { backendNodeId, objectGroup: 'whycode-browser', executionContextId }, signal)
    if (!object?.objectId) throw new Error('元素已移除，请重新观察')
    return object.objectId
  }
  private async clickAt(x: number, y: number, signal: AbortSignal): Promise<void> {
    await this.command('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 }, signal)
    await this.command('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 }, signal)
  }
  private async call(objectId: string, functionDeclaration: string,
    args: ({ value: unknown } | { objectId: string })[], signal: AbortSignal): Promise<unknown> {
    const response = await this.command('Runtime.callFunctionOn', { objectId, functionDeclaration,
      arguments: args, returnByValue: true }, signal)
    if (response.exceptionDetails) throw new Error(response.exceptionDetails.exception?.description ?? response.exceptionDetails.text)
    return response.result?.value
  }
}
