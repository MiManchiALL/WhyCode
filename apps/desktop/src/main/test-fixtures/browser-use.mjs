import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import path from 'node:path'
import { mkdir, writeFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import { app, BrowserWindow, nativeImage, protocol, webContents } from 'electron'
import { BrowserGuests } from '../browser-guests.ts'
import { BrowserAgent } from '../browser-agent.ts'
import { checkBrowserObservation } from './browser-observation.mjs'
import { checkBrowserPageEndings } from './browser-page-endings.mjs'
import { checkBrowserReadiness } from './browser-readiness.mjs'
import { checkBrowserDomReadiness } from './browser-dom-readiness.mjs'
import { checkBrowserStability } from './browser-stability.mjs'
import { checkBrowserLoadErrors } from './browser-load-errors.mjs'
import { checkBrowserNavigationInterruption } from './browser-navigation-interruption.mjs'
import { checkBrowserTabIndicators } from './browser-tab-indicators.mjs'
import { checkBrowserCertificates } from './browser-certificates.mjs'
import { checkBrowserPopups } from './browser-popups.mjs'
import { checkBrowserDialogs } from './browser-dialogs.mjs'
import { checkBrowserKeyboard } from './browser-keyboard.mjs'

const directory = process.env.WHYCODE_BROWSER_TEST_DIR
const scenario = process.argv.at(-1)
const scenarios = { navigation: checkNavigation, popups: checkPopups, lifecycle: checkLifecycle }
assert.ok(Object.hasOwn(scenarios, scenario), '需要指定网页测试场景')
app.setPath('userData', path.join(directory, `profile-${scenario}`))
protocol.registerSchemesAsPrivileged([{ scheme: 'whycode-browser-file', privileges: { standard: true, secure: true, supportFetchAPI: true } }])
const timeout = setTimeout(() => { process.stderr.write(`Browser ${scenario} exceeded its 80 second deadline\n`); app.exit(1) }, 80_000)
const server = createServer((_request, response) => response.end(`<!doctype html><html><head><meta charset="utf-8"><title>Browser fixture</title></head><body style="background:#bada55">
  <label>Username <input aria-label="Username" value=""></label>
  <button onclick="
    document.querySelector('output').textContent = ++window.count;
    document.body.style.background = window.count === 1 ? 'rgb(100,150,200)' : 'rgb(200,150,100)';
  ">Increment</button><output>0</output>
  <span onclick="document.body.dataset.palette='chosen'">🎨</span>
  <script>window.count=0;</script></body></html>`))
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const url = `http://127.0.0.1:${server.address().port}/`
const delay = () => new Promise(resolve => setTimeout(resolve, 30))
async function until(predicate, label, diagnostics) {
  for (let count = 0; count < 300; count++) { if (await predicate()) return; await delay() }
  throw new Error(`等待失败: ${label}${diagnostics ? `\n${JSON.stringify(await diagnostics())}` : ''}`)
}
app.whenReady().then(async () => {
  const guests = new BrowserGuests('http://localhost:43123')
  const agent = new BrowserAgent(guests)
  const workspaceLookups = new Map()
  guests.register(async runtimeId => {
    if (runtimeId === 'file-unavailable') throw new Error('工作区连接不可用')
    return workspaceLookups.get(runtimeId)?.()
  })
  agent.pages.register()
  const win = new BrowserWindow({ show: false,
    webPreferences: { preload: path.join(directory, 'preload.cjs'), webviewTag: true, sandbox: true, contextIsolation: true } })
  // Windows 会按桌面工作区裁小初始窗口。在挂载网页前设置实际内容区，后续只调整侧栏高度。
  win.setContentSize(1400, 1400)
  guests.bind(win)
  const rendererFailures = []
  win.webContents.on('console-message', event => { if (event.level === 'error') rendererFailures.push(event.message) })
  win.webContents.on('render-process-gone', (_event, details) => rendererFailures.push(`renderer gone: ${JSON.stringify(details)}`))
  const execute = code => win.webContents.executeJavaScript(code)
  const run = (turnId, code, signal = new AbortController().signal, onProgress) => agent.forRuntime('alpha').execute(code, { turnId, toolCallId: turnId, abortSignal: signal, onProgress })
  const finish = turnId => agent.forRuntime('alpha').finishTurn(turnId)
  await win.loadFile(path.join(directory, 'index.html'))
  await until(() => execute('!!window.fixture'), 'fixture')
  win.setOpacity(0)
  win.setSkipTaskbar(true)
  win.showInactive()
  await scenarios[scenario]({ win, run, finish, execute, agent, guests, workspaceLookups })
  assert.deepEqual(rendererFailures, [], '网页操作不得产生未捕获异常或宿主崩溃')
  win.destroy()
  clearTimeout(timeout)
  server.close()
  process.stdout.write(`browser ${scenario} passed\n`)
  app.exit(0)
}).catch(error => { process.stderr.write(`${error.stack}\n`); server.close(); app.exit(1) })

async function checkSshFiles({ agent, workspaceLookups, coldFile, finish, guests }) {
  const lookups = []
  const secondId = crypto.randomUUID()
  for (const key of ['initial', secondId]) workspaceLookups.set('alpha/' + key, () => { lookups.push(key) })
  const context = {
    turnId: 'ssh-files', toolCallId: 'ssh-files', abortSignal: new AbortController().signal,
    sshFileServer(label) {
      if (label !== 'rank0' && label !== 'rank1') throw new Error('缺少服务器')
      return { label, workingDirectory: '/project', ...(label === 'rank1' && { scratchId: secondId }) }
    },
  }
  const fileUrl = JSON.stringify(pathToFileURL(coldFile).href)
  const driver = agent.forRuntime('alpha')
  const result = await driver.execute(`
    await browser.open({ url: ${fileUrl}, server: "rank0" })
    await browser.open({ url: ${fileUrl}, server: "rank1" })
    text(await browser.tabs())
  `, context)
  assert.equal(result.isError, false, result.text)
  assert.deepEqual(lookups, ['initial', secondId])
  assert.deepEqual(agent.pages.toolPages('alpha').map(item => item.server), ['rank0', 'rank1'])
  const invalid = await driver.execute(`await browser.open({ url: ${fileUrl} })`, context)
  assert.equal(invalid.isError, true)
  assert.deepEqual(lookups, ['initial', secondId])
  const firstB = agent.pages.surface(agent.pages.current(context.turnId))
  const another = JSON.stringify(pathToFileURL(coldFile).href + '?other')
  await driver.execute(`await browser.open({ url: ${another}, server: "rank0" })`, context)
  await agent.pages.releaseServer('alpha', context.sshFileServer('rank0'))
  assert.deepEqual(agent.pages.toolPages('alpha').map(item => item.server), ['rank1'])
  const reopened = await driver.execute(`await browser.open({ url: ${another}, server: "rank1" })`, context)
  assert.equal(reopened.isError, false, reopened.text)
  const turn = agent.pages.current(context.turnId)
  const value = agent.pages.surface(turn)
  await finish(context.turnId)
  agent.pages.action(turn.owner, { type: 'user', runtimeId: 'alpha', page: { ...firstB.page, url } })
  assert.equal(firstB.page.ssh, undefined)
  assert.ok(!firstB.page.workspaceFile)
  await guests.get(value.id).loadURL(url)
  await until(() => value.page.url === url, '远端文件页签导航到普通网站')
  assert.equal(value.page.ssh, undefined)
  assert.ok(!value.page.workspaceFile)
  await agent.pages.releaseServer('alpha', context.sshFileServer('rank1'))
  assert.equal(agent.pages.list('alpha').length, 2)
}

async function checkNavigation({ win, run, finish, execute, agent, guests, workspaceLookups }) {
  const coldFile = path.join(directory, 'cold.html')
  await writeFile(coldFile, '<!doctype html><title>Cold file</title><body style="background:#bada55"><button>Ready</button>')
  const cold = await run('cold', `await browser.open({url:${JSON.stringify(pathToFileURL(coldFile).href)}}); text(await browser.snapshot()); image(await browser.screenshot());`)
  assert.equal(cold.isError, false, cold.text)
  assert.equal(win.isVisible(), true)
  assert.equal(win.isFocused(), false, '截图不激活宿主窗口')
  await finish('cold')
  await until(() => execute('fixture.display().tabs.length===1'), 'never viewed tab retained')
  assert.equal(await execute('fixture.state().tabs.length'), 1, '未查看的后台网页也保存标签')
  assert.equal(win.webContents.getBackgroundThrottling(), true, '隐藏 Agent 页结束后恢复宿主节流')
  win.hide()
  win.setOpacity(1)
  await execute('fixture.session("alpha")')
  await checkSshFiles({ agent, workspaceLookups, coldFile, finish, guests })
  await execute('fixture.session("alpha")')
  await checkBrowserReadiness({ directory, run, finish, agent, guests })
  await execute('fixture.session("alpha")')
  await checkBrowserDomReadiness({ run, finish, agent, guests, until })
  await execute('fixture.session("alpha")')
  await checkBrowserStability({ run, finish, agent, guests })
  await execute('fixture.session("alpha")')
  await checkBrowserNavigationInterruption({ directory, run, finish, execute, until, agent, guests })
  await execute('fixture.session("alpha")')
  await checkBrowserLoadErrors({ run, finish, execute, until, agent, guests, workspaceLookups })
  await execute('fixture.session("alpha")')
  await checkBrowserKeyboard({ run, finish, agent, guests, until })
  await execute('fixture.session("alpha")')
  await checkBrowserTabIndicators({ run, finish, execute, until, agent, guests, url, win })
  await execute('fixture.session("alpha")')
  await until(() => execute('fixture.state().tabs.length===0'), 'clear cold descriptor')
}

async function checkPopups({ win, run, finish, execute, agent, guests, workspaceLookups }) {
  // 用户页布局需要绘制帧：显示以同步原生可见性，期间不因并发测试窗口遮挡而节流。
  assert.equal(win.webContents.getBackgroundThrottling(), true)
  win.webContents.setBackgroundThrottling(false)
  try { await checkBrowserCertificates({ directory, execute, until, agent, guests, run, finish, win }) }
  finally { win.webContents.setBackgroundThrottling(true); win.hide(); win.setOpacity(1) }
  await execute('fixture.session("alpha")')
  await checkBrowserPopups({ directory, workspaceLookups, run, finish, execute, until, agent, guests, win })
}

async function checkLifecycle({ win, run, finish, execute, agent, guests }) {
  await execute(`fixture.open(${JSON.stringify(url)})`)
  await until(() => agent.pages.list('alpha').some(page => guests.get(page.id)?.getURL() === url), 'user page')
  const original = agent.pages.list('alpha')[0]
  const originalGuest = guests.get(original.id)
  originalGuest.setZoomFactor(1.5)
  await originalGuest.executeJavaScript('document.querySelector("input").value="user-draft"')
  const first = await run('one', `await browser.open({url:${JSON.stringify(url)}}); text(await browser.evaluate({expression:'document.querySelector("input").value'}));`)
  assert.equal(first.isError, false, first.text)
  assert.match(first.text, /user-draft/)
  assert.equal(agent.pages.current('one').surfaceId, original.id, '优先接管已有用户 DOM')
  await until(() => originalGuest.executeJavaScript('innerWidth===1280 && innerHeight===800'), 'fixed viewport')
  const foreground = await run('one', `await browser.evaluate({expression:'document.body.style.background = "rgb(60,80,120)"'}); image(await browser.screenshot());`)
  assert.equal(foreground.isError, false, foreground.text)
  const foregroundPixel = nativeImage.createFromBuffer(foreground.images[0].bytes).toBitmap().subarray(-4, -1)
  assert.deepEqual([...foregroundPixel], [120, 80, 60], '窗口隐藏前已绘制接管后的新画面')
  win.hide()
  win.setOpacity(1)
  const changed = await run('one', `const s=await browser.snapshot(); await browser.fill({ref:s.nodes.find(n=>n.role==='textbox').ref,value:'agent-draft'}); await browser.click({ref:s.nodes.find(n=>n.role==='button').ref}); image(await browser.screenshot());`)
  assert.equal(changed.isError, false, changed.text)
  assert.deepEqual(changed.text.split('\n'), [
    'completed: snapshot → fill → click → screenshot',
    `网页观察 ${original.ref} snapshot document=ready content=visible`,
    `网页观察 ${original.ref} screenshot document=ready content=visible`,
    `selected=${original.ref}`,
  ], '未打印的快照和截图都要报告观察结果')
  assert.equal(changed.images.length, 1)
  assert.deepEqual(nativeImage.createFromBuffer(changed.images[0].bytes).getSize(), { width: 1280, height: 800 })
  const changedBitmap = nativeImage.createFromBuffer(changed.images[0].bytes).toBitmap()
  assert.deepEqual([...changedBitmap.subarray(-4, -1)], [200, 150, 100], '截图包含本次点击后的画面')
  assert.equal(await originalGuest.executeJavaScript('document.querySelector("input").value'), 'agent-draft')
  assert.equal(await originalGuest.executeJavaScript('document.querySelector("output").textContent'), '1')
  const keyboard = await run('one', 'const s=await browser.snapshot(); await browser.click({ref:s.nodes.find(n=>n.role==="textbox").ref}); await browser.press({key:"Control+A"}); await browser.type({text:"typed"});')
  assert.equal(keyboard.isError, false, keyboard.text)
  assert.equal(await originalGuest.executeJavaScript('document.querySelector("input").value'), 'typed')
  const textClick = await run('one', 'const s=await browser.snapshot(); text(s.nodes.filter(n=>n.role==="generic"&&!n.name)); await browser.click({ref:s.nodes.find(n=>n.role==="StaticText"&&n.name==="🎨").ref});')
  assert.equal(textClick.isError, false, textClick.text)
  assert.ok(textClick.text.startsWith('[]'), '快照省略无名称的布局容器')
  assert.equal(await originalGuest.executeJavaScript('document.body.dataset.palette'), 'chosen', '文字引用点击其所属真实元素')
  await checkBrowserObservation(run, originalGuest)
  win.setOpacity(0)
  win.showInactive()
  await execute('fixture.tall(true)')
  await until(() => originalGuest.executeJavaScript('innerHeight>1000'), 'tall viewport fills panel')
  const layout = await execute(`(() => {
    const view = document.querySelector('[aria-label="Agent 浏览器"] webview')
    const { height, bottom } = view.getBoundingClientRect()
    return { height, panelHeight: view.parentElement.getBoundingClientRect().height, bottom, hostHeight: innerHeight }
  })()`)
  assert.equal(layout.height, layout.panelHeight, '网页填满容器，不留底部白条')
  assert.ok(layout.bottom <= layout.hostHeight, `高视口底边 ${layout.bottom} 超出宿主内容高度 ${layout.hostHeight}`)
  await originalGuest.executeJavaScript(`document.body.insertAdjacentHTML('beforeend','<div id="bottom-marker" style="position:fixed;bottom:0;left:0;right:0;height:10px;background:rgb(255,0,255)"></div>')`)
  const tall = await run('one', 'text(await browser.snapshot()); image(await browser.screenshot());')
  assert.equal(tall.isError, false, tall.text)
  const tallSize = nativeImage.createFromBuffer(tall.images[0].bytes).getSize()
  assert.equal(tallSize.height, await originalGuest.executeJavaScript('innerHeight'), '截图保持真实视口高度')
  const tallBitmap = nativeImage.createFromBuffer(tall.images[0].bytes).toBitmap()
  const bottomPixel = ((tallSize.height - 5) * tallSize.width + 100) * 4
  assert.deepEqual([...tallBitmap.subarray(bottomPixel, bottomPixel + 3)], [255, 0, 255], '完整捕获高视口底部，不拉伸旧画面')
  await originalGuest.executeJavaScript('document.getElementById("bottom-marker").remove()')
  await execute('fixture.tall(false)')
  await until(() => originalGuest.executeJavaScript('innerHeight===800'), 'default viewport')
  assert.equal(win.isFocused(), false, '高视口捕获不抢焦点')
  win.hide()
  win.setOpacity(1)
  const invalidWait = await run('one', 'await browser.wait({timeoutMs:5});')
  assert.match(invalidWait.text, /ref、text 或 expression/)
  const invalidExpression = await run('one', 'await browser.evaluate(() => document.title);')
  assert.match(invalidExpression.text, /不能传入函数/)
  assert.equal(win.isVisible(), false, '浏览器操作不显示宿主窗口')
  await execute('fixture.narrow()')
  await until(() => execute('document.querySelector("[aria-label=\'Agent 浏览器\']").getBoundingClientRect().width===300'), 'narrow viewport')
  assert.ok(await execute(`(() => {const toolbar=document.querySelector('[aria-label="Agent 浏览器"]').firstElementChild;return toolbar.scrollWidth<=toolbar.clientWidth})()`), '窄栏工具条不溢出')
  if (process.env.WHYCODE_BROWSER_REVIEW_DIR) {
    await mkdir(process.env.WHYCODE_BROWSER_REVIEW_DIR, { recursive: true })
    await writeFile(path.join(process.env.WHYCODE_BROWSER_REVIEW_DIR, 'agent.png'), changed.images[0].bytes)
    await writeFile(path.join(process.env.WHYCODE_BROWSER_REVIEW_DIR, 'narrow.png'), (await win.webContents.capturePage()).toPNG())
  }
  assert.equal(await execute(`!!document.querySelector('[aria-label="切换到我的网页"]')`), false)
  const originalTab = await execute('fixture.state().activeTabId')
  await execute(`fixture.reference(${JSON.stringify(url)}, ${JSON.stringify(originalTab)})`)
  await until(() => execute('!!document.querySelector(\'[aria-label="退出引用"]\')'), 'reference existing controlled page without navigating')
  assert.equal(agent.pages.current('one').surfaceId, original.id)
  assert.equal(await execute('!!document.querySelector(\'[role="alertdialog"]\')'), false, '查看和引用原页面不停止 Agent')
  await execute('document.querySelector(\'[aria-label="退出引用"]\').click()')
  await execute(`fixture.open(${JSON.stringify(url)})`)
  await until(() => agent.pages.list('alpha').length === 2, 'independent user page')
  const personal = agent.pages.list('alpha').find(page => !page.agent)
  await until(() => guests.get(personal.id)?.getURL() === url, 'user page load')
  assert.equal(await guests.get(personal.id).executeJavaScript('document.querySelector("input").value'), '')
  const personalTab = await execute('fixture.state().activeTabId')
  assert.equal(await execute('fixture.state().tabs.length'), 2, '同网址用户页与 Agent 页使用独立标签')
  assert.equal(originalGuest.getURL(), url)
  const navigate = guests.navigate.bind(guests)
  let continueReferenceNavigation
  guests.navigate = (...args) => {
    guests.navigate = navigate
    return new Promise((resolve, reject) => {
      continueReferenceNavigation = () => navigate(...args).then(resolve, reject)
    })
  }
  await execute('fixture.file()')
  await execute(`fixture.reference(${JSON.stringify(url + "second")}, ${JSON.stringify(personalTab)})`)
  await until(() => !!continueReferenceNavigation, 'reference navigation requested')
  await execute(`fixture.flush(() => document.querySelector('[aria-label="内置浏览器"] webview').dispatchEvent(new Event('page-title-updated')))`)
  assert.equal(await execute('fixture.state().tabs.some(tab => tab.page.referenceRequest)'), true, '旧文档的迟到事件不能提前消费引用请求')
  assert.equal(await execute('!!document.querySelector(\'[aria-label="退出引用"]\')'), false, '导航完成前不在旧页面开启引用')
  await continueReferenceNavigation()
  await until(() => execute('!!document.querySelector(\'[aria-label="退出引用"]\')'), 'file reference enters personal page')
  assert.equal(guests.get(personal.id).getURL(), url + 'second', '引用绑定导航后的用户文档')
  await until(() => execute('!fixture.state().tabs.some(tab => tab.page.referenceRequest)'), 'reference request consumed after readiness')
  assert.equal(await execute('fixture.state().tabs.length'), 3, '保留文件标签及两个独立浏览器标签')
  await execute(`fixture.reference("http://127.0.0.1:1/", ${JSON.stringify(personalTab)})`)
  await until(() => execute('Array.from(document.querySelectorAll(\'[aria-label="内置浏览器"] button\')).some(button => button.textContent === "重新加载")'), 'failed reference navigation')
  await until(() => execute('!!document.querySelector(\'[aria-label="内置浏览器"] [aria-label="刷新网页"]\')'), 'failed navigation settles loading')
  assert.equal(await execute('!!document.querySelector(\'[aria-label="退出引用"]\')'), false, '加载失败不在旧文档开启引用')
  assert.equal(await execute('fixture.state().tabs.some(tab => tab.page.referenceRequest)'), true, '失败不消耗引用请求')
  await execute(`fixture.reference(${JSON.stringify(url + 'recovered')}, ${JSON.stringify(personalTab)})`)
  await until(() => execute('!!document.querySelector(\'[aria-label="退出引用"]\')'), 'reference recovers after failed navigation')
  assert.equal(guests.get(personal.id).getURL(), url + 'recovered')
  assert.equal(originalGuest.getURL(), url, '用户导航与引用不影响 Agent 文档')
  assert.ok(!originalGuest.isDestroyed())
  await execute('fixture.close()')
  await until(() => !guests.get(personal.id), 'close personal view')
  assert.equal(agent.pages.signal(agent.pages.current('one')).aborted, false, '关闭用户界面不停止 Agent')
  await execute('fixture.session("beta")')
  await until(() => execute(`fixture.state().tabs.length === 0 && !!document.querySelector('[inert] [aria-label="Agent 浏览器"] webview')`), 'Agent page in background session')
  assert.ok(!originalGuest.isDestroyed())
  const background = await run('one', 'const s=await browser.snapshot(); await browser.click({ref:s.nodes.find(n=>n.role===\'button\').ref}); image(await browser.screenshot());')
  assert.equal(background.isError, false, background.text)
  assert.equal(await originalGuest.executeJavaScript('document.querySelector("output").textContent'), '2')
  const backgroundBitmap = nativeImage.createFromBuffer(background.images[0].bytes).toBitmap()
  assert.deepEqual([...backgroundBitmap.subarray(-4, -1)], [100, 150, 200], '后台截图包含第二次点击后的画面')
  assert.equal(win.isVisible(), false, '后台截图保持宿主窗口隐藏')
  const other = await agent.forRuntime('beta').execute(`await browser.open({url:${JSON.stringify(url)}})`, {
    turnId: 'other', toolCallId: 'other', abortSignal: new AbortController().signal,
  })
  assert.equal(other.isError, false, other.text)
  await finish('one')
  assert.equal(originalGuest.isDestroyed(), true, '隐藏 Agent 页面 Turn 结束销毁')
  assert.equal(win.webContents.getBackgroundThrottling(), false, '另一个会话仍在使用浏览器时不提前恢复节流')
  await agent.forRuntime('beta').finishTurn('other')
  assert.equal(win.webContents.getBackgroundThrottling(), true)

  await execute('fixture.session("alpha")')
  await execute(`fixture.open(${JSON.stringify(url)})`)
  await until(() => agent.pages.list('alpha').some(page => guests.get(page.id)?.getURL() === url), 'handoff user')
  const handoff = agent.pages.list('alpha')[0]
  const handoffGuest = guests.get(handoff.id)
  handoffGuest.setZoomFactor(1.5)
  assert.equal((await run('two', 'await browser.open(); await browser.evaluate({expression:\'document.querySelector("input").value="preserved"\'});')).isError, false)
  await until(() => execute('!!document.querySelector(\'[aria-label="Agent 正在操作此网页"]\')'), 'agent switch')
  await finish('two')
  assert.equal(win.webContents.getBackgroundThrottling(), true, '网页交还用户后恢复宿主节流')
  assert.equal(handoffGuest.isDestroyed(), false, '用户观看中的网页原样交还')
  assert.equal(await handoffGuest.executeJavaScript('document.querySelector("input").value'), 'preserved')
  assert.ok(Math.abs(handoffGuest.getZoomFactor() - 1.5) < 0.001, '交还时恢复用户缩放')
  await until(() => execute('!document.querySelector(\'[aria-label="Agent 正在操作此网页"]\')'), 'switch removed')
  assert.equal((await run('three', 'await browser.open(); text(await browser.evaluate({expression:\'document.querySelector("input").value\'}));')).text.includes('preserved'), true)
  let waiting
  const waitStarted = new Promise(resolve => { waiting = resolve })
  const pending = run('three', 'text(await browser.snapshot()); await browser.wait({text:"never appears",timeoutMs:10000}); await browser.click({ref:"unreachable"});',
    undefined, message => { if (message === '浏览器：wait') waiting() })
  await waitStarted
  await execute('fixture.close()')
  await until(() => execute('!!document.querySelector(\'[role="alertdialog"]\')'), 'close confirmation')
  await execute(`Array.from(document.querySelectorAll('[role="alertdialog"] button')).find(b=>b.textContent==='停止并继续').click()`)
  const stopped = await pending
  assert.equal(stopped.isError, true, stopped.text)
  assert.match(stopped.text, /user_closed/)
  assert.match(stopped.text, /completed/)
  assert.match(stopped.text, /uncertain/)
  assert.equal(win.webContents.getBackgroundThrottling(), true, '用户关闭时立即释放绘制活动')
  assert.doesNotMatch(stopped.text, /"operation":"click"/)
  assert.equal((await run('three', `await browser.open({url:${JSON.stringify(url)}})`)).isError, true, '用户关闭后同 Turn 不自动重建')
  await finish('three')
  await until(() => agent.pages.list('alpha').length === 0, 'all pages closed')
  await execute('fixture.visible(false)')
  const hidden = await run('four', `await browser.open({url:${JSON.stringify(url)}}); image(await browser.screenshot());`)
  assert.equal(hidden.isError, false, hidden.text)
  assert.equal(await execute('fixture.state().open'), false, '后台打开不展开侧栏')
  assert.ok(hidden.images[0].bytes.length > 1000)
  const bitmap = nativeImage.createFromBuffer(hidden.images[0].bytes).toBitmap()
  const corner = (799 * 1280 + 1279) * 4
  assert.deepEqual([...bitmap.subarray(corner, corner + 3)], [85, 218, 186], '新后台页面截图包含真实内容')
  const file = path.join(directory, 'local.html')
  await writeFile(file, '<!doctype html><title>Local page</title><h1>Local content</h1>')
  const navigation = await run('four', `const s=await browser.snapshot(); await browser.navigate({url:${JSON.stringify(pathToFileURL(file).href)}}); text(await browser.evaluate({expression:'document.querySelector("h1").textContent'})); await browser.click({ref:s.nodes.find(n=>n.role==='button').ref});`)
  assert.equal(navigation.isError, true)
  assert.match(navigation.text, /Local content/)
  assert.match(navigation.text, /元素引用已失效/)
  assert.equal(agent.pages.surface(agent.pages.current('four')).page.workspaceFile, true)
  await until(() => execute(`fixture.display().tabs.some(tab=>tab.page.url===${JSON.stringify(pathToFileURL(file).href)} && tab.page.workspaceFile)`), 'hidden navigation updates temporary tab')
  assert.equal(await execute('fixture.state().tabs.some(tab=>tab.page.kind==="browser")'), true, '未查看的导航也保存浏览器标签')
  await finish('four')
  assert.equal(agent.pages.list('alpha').length, 1)
  assert.equal(agent.pages.list('alpha')[0].agent, false, '未查看的网页交还用户')
  // 接入前的原生弹窗可激活测试窗口，放在截图不抢焦点的检查之后。
  await execute('fixture.session("alpha")')
  await checkBrowserDialogs({ run, finish, agent, guests, until })
  await execute('fixture.session("alpha")')
  await checkBrowserPageEndings({ run, finish, execute, until, agent, guests, url })
  for (let index = 0; index < 16; index++) {
    await execute('fixture.session("alpha")')
    const turnId = `switch-${index}`
    const opened = await run(turnId, `await browser.open({url:${JSON.stringify(url)}}); ${index % 2 ? 'image(await browser.screenshot());' : ''}`)
    assert.equal(opened.isError, false, opened.text)
    await execute('fixture.visible(true)')
    await until(() => agent.pages.list('alpha').some(page => page.active), 'stress page shown')
    const guest = guests.get(agent.pages.current(turnId).surfaceId)
    if (index === 0) await guest.executeJavaScript('onbeforeunload=()=>"keep page"; null')
    const navigation = guest.loadURL(url + `?cycle=${index}`).catch(() => {})
    await execute('fixture.session("")')
    await until(() => !agent.pages.list('alpha').some(page => page.active), 'stress loading transition')
    await finish(turnId)
    assert.equal(guest.isDestroyed(), true, 'Turn 完成前等待物理网页释放')
    await navigation
    await execute('fixture.session("beta")')
    await until(() => execute('document.querySelectorAll("webview").length===0'), 'stress removal')
    assert.equal(webContents.getAllWebContents().filter(contents => contents.getType() === 'webview').length, 0, '切换后不遗留原生网页')
  }
  await execute('fixture.session("alpha")')
  assert.equal((await run('reload', `await browser.open({url:${JSON.stringify(url)}}); image(await browser.screenshot());`)).isError, false)
  const beforeReload = guests.get(agent.pages.current('reload').surfaceId)
  await win.loadFile(path.join(directory, 'index.html'))
  await until(() => execute('!!window.fixture'), 'host reloaded')
  assert.equal(beforeReload.isDestroyed(), true, '宿主重载释放旧网页')
  await finish('reload')
  assert.equal((await run('five', `await browser.open({url:${JSON.stringify(url)}})`)).isError, false)
  const inspecting = guests.get(agent.pages.current('five').surfaceId)
  inspecting.openDevTools({ mode: 'right', activate: false })
  await until(() => inspecting.isDevToolsOpened(), 'inspector opened')
  await execute('window.whycode.clearBrowserData("all")')
  assert.equal(win.webContents.getBackgroundThrottling(), true, '全部清理释放绘制活动')
  assert.equal(agent.pages.list('alpha').length, 0, '全部清理释放 Agent 网页')
  assert.equal((await run('five', `await browser.open({url:${JSON.stringify(url)}})`)).isError, true, '清理后旧 Turn 不能恢复写入')
  await finish('five')
}
