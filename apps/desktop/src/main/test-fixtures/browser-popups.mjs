import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { writeFile } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { BaseWindow, nativeImage } from 'electron'

const selector = '[data-browser-slot][aria-hidden="false"]'
const popupClip = (win, child) => win.contentView.children.find(clip => clip.children.some(view => view.webContents === child))

function pageChange(result, field) {
  const line = result.text.split('\n').findLast(line => line.startsWith(`${field}=`))
  assert.ok(line, result.text)
  return JSON.parse(line.slice(field.length + 1))
}

export async function checkBrowserPopups({ directory, workspaceLookups, run, finish, execute, until, agent, guests, win }) {
  const server = createServer((request, response) => {
    if (request.url === '/redirect') {
      response.writeHead(302, { Location: url.replace('127.0.0.1', 'localhost') + 'other' })
      response.end()
      return
    }
    if (request.url === '/other') {
      response.end(`<!doctype html><title>Other</title><script>
        try { opener.document.title } catch (error) { opener.postMessage(error.name, ${JSON.stringify(url)}) }
      </script>`)
      return
    }
    response.end(request.url === '/child'
      ? `<!doctype html><title>Popup</title><body style="background:#bada55">
          <h1>Popup content</h1><button onclick="this.textContent='Clicked'; document.body.style.background='#335577'">Popup action</button>
          <script>window.startup = [window.opener?.launchState, window.initialValue, sessionStorage.getItem('draft')];
            window.opener?.postMessage('ready', location.origin)</script>`
      : `<!doctype html><title>Parent</title><input aria-label="Draft"><button onclick="launch()">Open popup</button>
          <script>window.onmessage = event => { if (event.source === window.child) window.reply = event.data }
          function launch() {
            window.launchState = 'from-opener'
            sessionStorage.setItem('draft', 'copied')
            window.child = window.open('/child', 'Viewer', 'width=500,height=500,toolbar=no')
            child.moveTo(0, 0)
            child.resizeTo(720, 480)
            child.initialValue = 'from-handle'
          }</script>`)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${server.address().port}/`
  const tabFor = async url => execute(`fixture.state().tabs.find(tab=>tab.page.url===${JSON.stringify(url)}).id`)
  try {
    const unselected = await run('popups', 'await browser.tabs()')
    assert.equal(unselected.text, 'completed: tabs\nselected=null')
    const opened = await run('popups', `await browser.open({url:${JSON.stringify(url)}}); await browser.evaluate({expression:'document.querySelector("input").value="parent-draft"'});`)
    assert.equal(opened.isError, false, opened.text)
    const { surfaceId: parentId, ref: parentRef } = agent.pages.current('popups'), parent = guests.get(parentId)
    assert.match(parentRef, /^P[1-9]\d*$/)
    assert.ok(opened.text.split('\n').includes(`selected=${parentRef}`))
    const launched = await run('popups', 'const s=await browser.snapshot(); text(s); await browser.click({ref:s.nodes.find(n=>n.role==="button").ref});')
    assert.equal(launched.isError, false, launched.text)
    assert.match(launched.text, /parent-draft/)
    const reported = pageChange(launched, 'newPages')
    assert.equal(reported.length, 1, '点击结果直接报告新页面')
    const childPage = reported[0], childRef = childPage.id
    assert.match(childRef, /^P[1-9]\d*$/)
    assert.notEqual(childRef, parentRef)
    const childId = agent.pages.list('alpha').find(page => page.ref === childRef).id
    assert.ok(!launched.text.includes(parentId) && !launched.text.includes(childId))
    assert.equal(childPage.url, url + 'child')
    assert.equal(childPage.agent, false, '新页面在模型接管前属于普通标签')
    assert.equal(childPage.selected, false)
    assert.equal(childPage.openerId, parentRef)
    assert.ok(launched.text.split('\n').includes(`selected=${parentRef}`), '弹窗不隐式改变脚本操作目标')
    await until(() => guests.get(childId)?.getURL() === url + 'child', 'child loaded')
    const child = guests.get(childId)
    assert.equal(parent.getURL(), url)
    assert.equal(await parent.executeJavaScript('document.querySelector("input").value'), 'parent-draft')
    await until(() => parent.executeJavaScript('window.reply === "ready"'), 'native popup message')
    assert.deepEqual(await child.executeJavaScript('window.startup'), ['from-opener', 'from-handle', 'copied'])
    assert.equal(await parent.executeJavaScript('child.document.title'), 'Popup')
    assert.equal(await child.executeJavaScript('typeof require + ":" + typeof window.whycode'), 'undefined:undefined')
    await until(() => execute('fixture.state().tabs.length===2'), 'two independently stored tabs')
    const parentTab = await tabFor(url), childTab = await tabFor(url + 'child')
    const cold = await run('popups', `await browser.open({id:${JSON.stringify(childRef)}}); image(await browser.screenshot())`)
    assert.equal(cold.isError, false, cold.text)
    assert.deepEqual([...nativeImage.createFromBuffer(cold.images[0].bytes).toBitmap().subarray(-4)], [85, 218, 186, 255])
    await execute(`fixture.select(${JSON.stringify(childTab)}); fixture.visible(true)`)
    await until(() => agent.pages.list('alpha').find(page => page.id === childId)?.active, 'claimed popup visible')
    await until(() => execute('!!document.querySelector(\'[data-browser-slot][aria-hidden="false"] [aria-label="Agent 正在操作此网页"]\')'), 'popup claim indicator')
    const zoom = win.webContents.getZoomFactor()
    win.setOpacity(0)
    win.showInactive()
    try {
      win.webContents.setZoomFactor(1.25)
      const embedded = () => popupClip(win, child)
      await until(() => embedded()?.getBounds().x === 125, 'claimed popup in zoomed sidebar')
      await execute(`document.querySelector('${selector} .wc-browser-viewport > div').scrollTo(240, 16)`)
      await until(() => {
        const frame = embedded()?.children[0].getBounds()
        return frame?.x === -300 && frame.y === -20
      }, 'native view follows both zoomed scroll offsets')
      const zoomed = await run('popups', 'image(await browser.screenshot())')
      assert.equal(zoomed.isError, false, zoomed.text)
      assert.deepEqual(nativeImage.createFromBuffer(zoomed.images[0].bytes).getSize(), { width: 1280, height: 800 })
      const claimed = await run('popups', 'const s=await browser.snapshot(); await browser.click({ref:s.nodes.find(n=>n.role==="button").ref});')
      assert.equal(claimed.isError, false, claimed.text)
    } finally { win.webContents.setZoomFactor(zoom); win.hide(); win.setOpacity(1) }
    assert.equal(await child.executeJavaScript('document.querySelector("button").textContent'), 'Clicked')
    const sourceRef = JSON.parse(launched.text.split('\n')[0]).nodes.find(node => node.role === 'button').ref
    const wrongPage = await run('popups', `await browser.click({ref:${JSON.stringify(sourceRef)}});`)
    assert.equal(wrongPage.isError, true, '两个页面的首个快照引用也不能相互命中')
    assert.match(wrongPage.text, /元素引用已失效/)
    assert.equal(agent.pages.list('alpha').filter(page => page.agent).length, 2, '同一轮可同时接管两个独立标签')
    await parent.executeJavaScript('document.title="Updated parent"')
    await until(() => execute(`fixture.state().tabs.find(tab=>tab.id===${JSON.stringify(parentTab)}).page.title==="Updated parent"`), 'parent title persisted separately')
    assert.equal(await execute(`fixture.state().tabs.find(tab=>tab.id===${JSON.stringify(childTab)}).page.url`), url + 'child')

    await execute(`fixture.closeId(${JSON.stringify(parentTab)})`)
    await until(() => execute('!!document.querySelector(\'[role="alertdialog"]\')'), 'specific page close confirmation')
    await execute('Array.from(document.querySelectorAll(\'[role="alertdialog"] button\')).find(b=>b.textContent==="停止并继续").click()')
    await until(() => parent.isDestroyed(), 'parent destroyed')
    assert.equal(child.isDestroyed(), false, '关闭 A 不释放 B')
    await execute('fixture.session("beta")')
    await until(() => !agent.pages.list('alpha').some(page => page.active), 'popup session in background')
    const continued = await run('popups', 'text(await browser.snapshot()); image(await browser.screenshot());')
    assert.equal(continued.isError, false, continued.text)
    assert.match(continued.text, /Clicked/)
    assert.deepEqual([...nativeImage.createFromBuffer(continued.images[0].bytes).toBitmap().subarray(-4)], [119, 85, 51, 255])
    assert.equal(win.isVisible(), false, '后台截图不显示应用窗口')
    await execute('fixture.resume("alpha")')
    await until(() => agent.pages.list('alpha').some(page => page.id === childId && page.active), 'resume popup session')
    const closed = await run('popups', `await browser.open({id:${JSON.stringify(parentRef)}});`)
    assert.equal(closed.isError, true)
    assert.match(closed.text, /user_closed/)
    assert.deepEqual(pageChange(continued, 'removedPageIds'), [parentRef])
    assert.equal((await run('popups', 'text(await browser.snapshot());')).isError, false, '访问已关闭的 A 失败后仍可操作 B')

    await child.executeJavaScript('window.open("/child"); null')
    await until(() => agent.pages.list('alpha').length === 2, 'asynchronous popup')
    const later = await run('popups', 'text(await browser.tabs());')
    const newPages = pageChange(later, 'newPages')
    assert.equal(newPages.length, 1)
    assert.equal(newPages[0].openerId, childRef)
    assert.equal(newPages[0].agent, false)
    const unchanged = await run('popups', 'text(await browser.tabs());')
    assert.equal(unchanged.text.split('\n').at(-1), `selected=${childRef}`)
    assert.doesNotMatch(unchanged.text, /^(newPages|removedPageIds)=/m, '没有变化时只报告当前选择')
    await execute('fixture.visible(false)')
    await finish('popups')
    assert.equal(child.isDestroyed(), false)
    assert.equal(agent.pages.list('alpha').length, 2)
    assert.equal(agent.pages.list('alpha').some(page => page.agent), false, '收起侧栏也交还全部标签')

    await execute('fixture.session("alpha")')
    await until(() => child.isDestroyed(), 'released popup')
    await checkVisiblePopup({ url, execute, until, agent, guests, win, tabFor })
    await execute('fixture.session("alpha")')
    const parentFile = path.join(directory, 'popup-local.html'), childFile = path.join(directory, 'popup-child.html')
    await writeFile(parentFile, '<!doctype html><button onclick="window.open(\'popup-child.html\')">Local popup</button>')
    await writeFile(childFile, '<!doctype html><h1>Local child</h1>')
    const priorLookup = workspaceLookups.get('alpha')
    workspaceLookups.set('alpha', () => { throw new Error('普通本机弹窗不能使用会话工作区') })
    try {
      await execute(`fixture.open(${JSON.stringify(pathToFileURL(parentFile).href)})`)
      await until(() => agent.pages.list('alpha').some(page => guests.get(page.id)), 'local source ready')
      const source = guests.get(agent.pages.list('alpha')[0].id)
      await until(() => source.executeJavaScript('!!document.querySelector("button")'), 'local source document')
      await source.executeJavaScript('document.querySelector("button").click()')
      await until(() => agent.pages.list('alpha').length === 2, 'local popup tab')
      const child = agent.pages.list('alpha').find(page => page.openerId)
      await until(() => guests.get(child.id)?.getTitle() === pathToFileURL(childFile).href
        || guests.get(child.id)?.getURL().includes('popup-child.html'), 'local child navigation')
      assert.equal(await guests.get(child.id).executeJavaScript('document.querySelector("h1")?.textContent'), 'Local child', '普通本机弹窗继承本机文件作用域')
    } finally {
      if (priorLookup) workspaceLookups.set('alpha', priorLookup)
      else workspaceLookups.delete('alpha')
    }
  } finally {
    await finish('popups')
    await execute('fixture.session("alpha")')
    await new Promise(resolve => {
      server.close(resolve)
      server.closeAllConnections()
    })
  }
}

async function checkVisiblePopup({ url, execute, until, agent, guests, win, tabFor }) {
  const windows = BaseWindow.getAllWindows().length
  const original = win.getBounds()
  const zoom = win.webContents.getZoomFactor()
  const throttled = win.webContents.getBackgroundThrottling()
  try {
    // 透明、未激活的测试窗口在 Windows 上也需要绘制帧来更新侧栏布局。
    win.webContents.setBackgroundThrottling(false)
    win.setOpacity(0)
    win.showInactive()
    await execute(`fixture.open(${JSON.stringify(url)})`)
    const pages = () => agent.pages.list('alpha')
    await until(() => pages().some(p => guests.get(p.id)?.getURL() === url), 'user source page')
    const parent = guests.get(pages()[0].id)
    await parent.executeJavaScript('document.querySelector("button").click()', true)
    await until(() => parent.executeJavaScript('window.reply === "ready"'), 'user child replied')
    const child = guests.get(pages().find(page => page.openerId).id)
    const embedded = () => popupClip(win, child)
    await until(embedded, 'native child in browser slot')
    assert.deepEqual(win.getBounds(), original, '窗口脚本不能移动或缩放宿主')
    assert.deepEqual(await child.executeJavaScript('window.startup'), ['from-opener', 'from-handle', 'copied'])
    assert.equal(pages().some(page => page.agent), false)
    assert.equal(await execute('!!document.querySelector(\'[aria-label="内置浏览器"] [aria-label="Agent 正在操作此网页"]\')'), false)
    const parentTab = await tabFor(url), childTab = await tabFor(url + 'child')
    await execute(`fixture.select(${JSON.stringify(parentTab)})`)
    await until(() => !embedded(), 'parent in front')
    await execute(`fixture.select(${JSON.stringify(childTab)}); fixture.narrow(360)`)
    await until(() => embedded()?.getBounds().width === 360, 'popup resized with sidebar')
    await until(() => child.executeJavaScript('innerWidth===360 && window.initialValue==="from-handle"'), 'same visible popup')
    await checkPopupZoom({ win, child, execute, until })
    await execute('fixture.visible(false)')
    await until(() => !embedded(), 'collapsed sidebar')
    await execute('fixture.visible(true)')
    await until(embedded, 'reopened sidebar')
    const dragFile = type => execute(`(() => {
      const transfer = new DataTransfer()
      transfer.items.add(new File(['test'], 'fixture.txt'))
      document.querySelector('[data-panel-tab]').dispatchEvent(new DragEvent('${type}', { bubbles: true, cancelable: true, dataTransfer: transfer }))
    })()`)
    await dragFile('dragenter')
    await until(() => !embedded() && execute('!!document.querySelector("[data-attachment-drop]")'), 'attachment overlay above popup')
    await dragFile('dragleave')
    await until(() => embedded() && execute('!document.querySelector("[data-attachment-drop]")'), 'same child restored after drag')
    const heightBeforeFind = await child.executeJavaScript('innerHeight')
    await execute(`document.querySelector('${selector} [aria-label="浏览器操作"]').dispatchEvent(new PointerEvent("pointerdown", {bubbles:true,button:0,pointerType:"mouse"}))`)
    await until(() => !embedded() && execute('!!document.querySelector(\'[role="menu"]\')'), 'popup browser menu')
    await execute(`Array.from(document.querySelectorAll('[role="menuitem"]')).find(item => item.textContent === '在页面中查找').click()`)
    const findInput = `document.querySelector('${selector} [aria-label="在页面中查找"]')`
    await until(() => embedded() && execute(`!!${findInput}`), 'find bar above the same view')
    await until(() => child.executeJavaScript(`innerHeight < ${heightBeforeFind}`), 'popup shrinks below find bar')
    await execute(`(() => {
      const input = ${findInput}
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, 'Popup')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })()`)
    await until(() => execute(`${findInput}.parentElement.textContent.includes('1/2')`), 'first match in popup')
    await execute(`document.querySelector('${selector} [aria-label="下一个匹配"]').click()`)
    await until(() => execute(`${findInput}.parentElement.textContent.includes('2/2')`), 'next match in popup')
    await execute(`document.querySelector('${selector} [aria-label="关闭查找"]').click()`)
    // 查找栏和引用栏可能等高，先等子页恢复原高，避免把查找时的视口误判为引用已就绪。
    await until(() => child.executeJavaScript(`innerHeight === ${heightBeforeFind}`), 'popup restored after closing find bar')
    await checkPopupReference({ win, child, execute, until })
    await parent.executeJavaScript('child.close()')
    await until(() => child.isDestroyed() && pages().length === 1, 'site closed popup')
    await until(() => execute('fixture.state().tabs.length === 1'), 'closed popup removed from tab list')
    assert.equal(await parent.executeJavaScript('child.closed'), true)
    assert.equal(BaseWindow.getAllWindows().length, windows, 'last popup releases drawing host')
    assert.equal(win.isFocused(), false)

    await parent.executeJavaScript(`window.child = window.open("about:blank", "Preview")
      child.document.title = "Inline preview"
      child.document.body.innerHTML = "<h1>Created by parent</h1>"`, true)
    await until(() => pages().some(page => page.active && page.title === 'Inline preview'), 'populated about:blank title')
    assert.equal(await parent.executeJavaScript('child.document.body.textContent'), 'Created by parent')
    const inline = guests.get(pages().find(page => page.openerId).id)
    assert.equal(inline.getURL(), 'about:blank')
    await checkPopupReference({ win, child: inline, execute, until })
    await parent.executeJavaScript('child.close()')
    await until(() => pages().length === 1, 'closed inline preview')

    await parent.executeJavaScript('window.child = window.open("/redirect"); void 0', true)
    await until(() => parent.executeJavaScript('window.reply === "SecurityError"'), 'cross-origin child can message but not read opener DOM')
    const redirected = url.replace('127.0.0.1', 'localhost') + 'other'
    await until(() => pages().some(page => page.active && page.url === redirected && page.title === 'Other'), 'redirected popup metadata')
    await until(() => execute(`fixture.state().tabs.some(t => t.page.url === ${JSON.stringify(redirected)}) &&
      document.querySelector('${selector} [aria-label="网址或搜索"]').value === ${JSON.stringify(redirected)}`), 'redirect in tab and address bar')
    await parent.executeJavaScript('child.close()')
    await until(() => pages().length === 1, 'closed redirected popup')

    const detached = await parent.executeJavaScript('window.open("/child", "_blank", "noopener,nodeIntegration=yes,webviewTag=yes") === null', true)
    assert.equal(detached, true)
    await until(() => pages().some(page => page.openerId && guests.get(page.id)?.getTitle() === 'Popup'), 'noopener tab')
    const separate = guests.get(pages().find(page => page.openerId).id)
    assert.deepEqual(await separate.executeJavaScript('[opener, sessionStorage.getItem("draft"), typeof require, typeof window.whycode]'),
      [null, null, 'undefined', 'undefined'], 'noopener 和宿主隔离不受网页提供的选项影响')
    await execute('window.whycode.clearBrowserData("all")')
    assert.ok(parent.isDestroyed() && separate.isDestroyed(), '全部清理等待普通页和原生弹窗退出')
    assert.equal(BaseWindow.getAllWindows().length, windows)
  } finally {
    win.webContents.setZoomFactor(zoom)
    win.webContents.setBackgroundThrottling(throttled)
    win.hide()
    win.setOpacity(1)
    await execute('fixture.narrow(420)')
  }
}

async function checkPopupZoom({ win, child, execute, until }) {
  const embedded = () => popupClip(win, child)
  for (const [factor, x, width] of [[1.25, 125, 450], [0.8, 80, 288], [1, 100, 360]]) {
    win.webContents.setZoomFactor(factor)
    await until(() => {
      const bounds = embedded()?.getBounds()
      return bounds?.x === x && bounds.width === width
    }, `popup follows host zoom ${factor}`)
    const bounds = embedded().getBounds()
    const top = await execute(`document.querySelector('${selector} .wc-browser-viewport').getBoundingClientRect().top`)
    assert.equal(bounds.y, Math.round(top * factor))
    assert.ok(Math.abs(bounds.y + bounds.height - 700 * factor) <= 1, '网页底边贴合侧栏')
    // 同站点的子页可能继承父页缩放，网页视口与原生窗口的单位不同。
    await until(async () => {
      const viewport = await child.executeJavaScript('innerWidth')
      return Math.abs(viewport * child.getZoomFactor() - width) <= 1
    }, 'same popup fills zoomed slot')
  }
}

async function checkPopupReference({ win, child, execute, until }) {
  const embedded = () => popupClip(win, child)
  await until(embedded, 'popup in front before picking')
  await until(() => execute(`!!document.querySelector('${selector} [aria-label="引用网页元素或区域"]:enabled')`), 'reference available')
  await execute(`document.querySelector('${selector} [aria-label="引用网页元素或区域"]').click()`)
  // 选取工具栏占用网页高度，先等原生视口跟上布局再发送点击。
  await until(async () => {
    const height = await execute(`document.querySelector('${selector} [aria-label="退出引用"]') &&
      document.querySelector('${selector} .wc-browser-viewport').clientHeight`)
    return height && child.executeJavaScript(`!!document.querySelector("html > div") && Math.abs(innerHeight - ${height}) <= 1`)
  }, 'reference picker and viewport ready')
  child.debugger.attach('1.3')
  try {
    for (const type of ['mousePressed', 'mouseReleased']) {
      await child.debugger.sendCommand('Input.dispatchMouseEvent', { type, button: 'left', clickCount: 1, x: 35, y: 38 })
    }
  } finally { child.debugger.detach() }
  await until(() => execute('!!document.querySelector(\'[aria-label="网页批注"]\')'), 'comment editor open',
    () => execute('window.lastFeedback'))
  await until(() => !embedded(), 'reference editor not blocked by native view')
  await until(() => execute(`document.querySelector('${selector} [aria-label="网页内容"]').style.backgroundImage.includes("blob:")`), 'preview under editor')
  await execute('document.querySelector(\'[aria-label="退出引用"]\').click()')
  await until(embedded, 'native child restored after editing')
}
