import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { test } from 'node:test'
import type { WebContents } from 'electron'
import { BrowserAutomation } from './browser-automation.ts'
import { BrowserStability } from './browser-stability.ts'
import { browserHasVisibleContent } from './browser-visibility.ts'

function automation(commands: string[] = []) {
  // Node 测试只替代观察用到的 Electron 宿主接口，真实页面行为由 webview 集成测试覆盖。
  const guest = Object.assign(new EventEmitter(), {
    getZoomFactor: () => 1, isDestroyed: () => false,
    debugger: Object.assign(new EventEmitter(), {
      isAttached: () => true,
      async sendCommand(method: string) {
        commands.push(method)
        if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main' } } }
      },
    }),
  })
  return new BrowserAutomation(guest as WebContents)
}

const noNavigation = async () => assert.fail('当前文档未变，不应重新等待文档就绪')

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}

test('观察等待空文档的异步内容，已有内容立即进入绘制边界', async t => {
  for (const initiallyVisible of [false, true]) await t.test(String(initiallyVisible), async t => {
    const page = automation(), checked = deferred(), painted = deferred()
    let visible = initiallyVisible, complete = false
    t.mock.method(page, 'evaluate', async ({ expression }: { expression: string }) => {
      if (expression === browserHasVisibleContent) { checked.resolve(); return visible }
      if (expression === 'document.readyState') return 'complete'
      await painted.promise
    })
    const pending = page.observe(new AbortController().signal, noNavigation).then(result => { complete = true; return result })
    await checked.promise
    assert.equal(complete, false, '不能把空文档或尚未绘制的 DOM 当作最终观察')
    visible = true
    painted.resolve()
    assert.deepEqual(await pending, { document: 'ready', content: 'visible' })
    assert.equal(complete, true)
  })
})

test('合法空白页有等待上限，仍然允许捕获真实空白', async t => {
  t.mock.timers.enable({ apis: ['Date'] })
  const page = automation()
  let contentChecks = 0
  t.mock.method(page, 'evaluate', async ({ expression }: { expression: string }) => {
    if (expression === browserHasVisibleContent) { contentChecks++; t.mock.timers.tick(3000); return false }
    if (expression === 'document.readyState') return 'interactive'
    return null
  })
  assert.deepEqual(await page.observe(new AbortController().signal, noNavigation), { document: 'ready', content: 'timed_out' })
  assert.equal(contentChecks, 1, '等待预算耗尽后不反复尝试或伪造失败')
})

test('可见内容不代表文档已完成解析', async t => {
  const page = automation()
  t.mock.method(page, 'evaluate', async ({ expression }: { expression: string }) => {
    if (expression === browserHasVisibleContent) return true
    if (expression === 'document.readyState') return 'loading'
    return null
  })
  assert.deepEqual(await page.observe(new AbortController().signal, noNavigation), { document: 'loading', content: 'visible' })
})

test('空白页等待可取消，取消后不继续读取或截图', async t => {
  const page = automation(), checked = deferred(), controller = new AbortController()
  let reads = 0
  t.mock.method(page, 'evaluate', async () => { reads++; checked.resolve(); return false })
  const pending = page.observe(controller.signal, noNavigation)
  await checked.promise
  controller.abort()
  await assert.rejects(pending, { name: 'AbortError' })
  assert.equal(reads, 1)
})

test('观察过程的页面错误向调用方传播', async t => {
  const page = automation(), failure = new Error('网页已关闭')
  t.mock.method(page, 'evaluate', async () => { throw failure })
  await assert.rejects(page.observe(new AbortController().signal, noNavigation), error => error === failure)
})

test('连续操作只在首次观察等待更新，与可见内容共用三秒预算', async t => {
  t.mock.timers.enable({ apis: ['Date'] })
  const commands: string[] = []
  const page = automation(commands), signal = new AbortController().signal
  let observing = false, contentChecks = 0
  t.mock.method(page, 'evaluate', async ({ expression }: { expression: string }) => {
    if (expression === browserHasVisibleContent) { contentChecks++; return contentChecks > 1 }
    if (expression === 'document.readyState') return 'complete'
    if (observing && !contentChecks) t.mock.timers.tick(3000)
    return false
  })
  await page.perform('fill', async () => {}, signal)
  await page.perform('press', async () => {}, signal)
  observing = true
  assert.deepEqual(await page.observe(signal, noNavigation), { document: 'ready', content: 'timed_out', settle: 'timed_out' })
  assert.equal(contentChecks, 1)
  assert.deepEqual(await page.observe(signal, noNavigation), { document: 'ready', content: 'visible' })
  assert.deepEqual(commands.filter(method => method.startsWith('Network.')), ['Network.enable', 'Network.disable'])
})

test('文档未切换时保留 DOM 检查错误', async () => {
  const failure = new Error('调试连接已中断')
  const stability = new BrowserStability('main')
  await assert.rejects(stability.wait(Date.now() + 3000, new AbortController().signal, async () => {
    throw failure
  }, noNavigation), error => error === failure)
})

test('短请求在一次 DOM 检查中完成或失败后，重新确认稳定性', async () => {
  const stability = new BrowserStability('main')
  let checks = 0
  const settled = await stability.wait(Date.now() + 3000, new AbortController().signal, async () => {
    if (++checks === 1) {
      stability.track('Network.requestWillBeSent', { type: 'Fetch', requestId: 'short' })
      stability.track('Network.loadingFinished', { requestId: 'short' })
      stability.track('Network.requestWillBeSent', { type: 'XHR', requestId: 'failed' })
      stability.track('Network.loadingFailed', { requestId: 'failed' })
    }
    return true
  }, noNavigation)
  assert.equal(settled, true)
  assert.equal(checks, 2)
})

test('等待只跟踪主文档与数据请求，取消后不再检查 DOM', async () => {
  const stability = new BrowserStability('main')
  for (const type of ['Document', 'Image', 'Font', 'WebSocket', 'EventSource']) {
    stability.track('Network.requestWillBeSent', { type, frameId: 'child', requestId: type })
  }
  const controller = new AbortController()
  assert.equal(await stability.wait(Date.now() + 3000, controller.signal, async () => true, noNavigation), true)
  stability.track('Network.requestWillBeSent', { type: 'Document', frameId: 'main', requestId: 'navigation' })
  const pending = stability.wait(Date.now() + 3000, controller.signal, async () => assert.fail('仍在导航'), noNavigation)
  controller.abort()
  await assert.rejects(pending, { name: 'AbortError' })
})
