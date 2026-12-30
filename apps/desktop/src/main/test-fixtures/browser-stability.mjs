import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { nativeImage } from 'electron'

/** 旧内容保持可见，模拟同一文档先改路由、再取数据和分批渲染。 */
export async function checkBrowserStability({ run, finish, agent, guests }) {
  const earlier = Promise.withResolvers()
  const server = createServer((request, response) => {
    response.setHeader('Cache-Control', 'no-store')
    if (request.url === '/failed') { response.destroy(); return }
    if (request.url === '/earlier') { earlier.resolve(); return }
    if (request.url === '/pending') return
    if (request.url === '/events') {
      response.setHeader('Content-Type', 'text/event-stream')
      response.write('data: ready\n\n')
      return
    }
    if (request.url === '/data') {
      setTimeout(() => response.end('Invoice row'), 450)
      return
    }
    response.setHeader('Content-Type', 'text/html; charset=utf-8')
    response.end(`<!doctype html><title>Chat</title>
      <button id="balance">Balance</button><main><textarea aria-label="Chat"></textarea></main>
      <input aria-label="Search"><button id="noop">Focus</button><button id="hold">Hold</button>
      <script>
        const main = document.querySelector('main')
        document.querySelector('#balance').onclick = async () => {
          history.pushState({}, '', '/user/token')
          fetch('/events')
          const text = await fetch('/data').then(r => r.text())
          main.textContent = 'Usage details'
          let step = 0
          const render = setInterval(() => {
            if (++step < 4) { main.setAttribute('aria-busy', String(step % 2 === 1)); return }
            clearInterval(render)
            main.append(text)
          }, 65)
        }
        document.querySelector('input').oninput = () => {
          const request = new XMLHttpRequest()
          request.onload = () => document.body.style.background = '#336699'
          request.open('GET', '/data')
          request.send()
        }
        document.querySelector('#hold').onclick = () => fetch('/pending')
        setInterval(() => document.body.classList.toggle('spinner'), 40)
      </script>`)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${server.address().port}`
  const step = async code => {
    const result = await run('stability', code)
    assert.equal(result.isError, false, result.text)
    return result
  }
  try {
    const first = await step(`await browser.open({url:${JSON.stringify(url)}}); text(await browser.snapshot());`)
    const { surfaceId, ref } = agent.pages.current('stability')
    const guest = guests.get(surfaceId)
    await guest.executeJavaScript('void fetch("/earlier")')
    await earlier.promise
    const button = JSON.parse(first.text.split('\n')[0]).nodes.find(node => node.role === 'button' && node.name === 'Balance')
    const bill = await step(`await browser.click({ref:${JSON.stringify(button.ref)}}); text(await browser.snapshot({format:"text",selector:"main"}));`)
    assert.equal(JSON.parse(bill.text.split('\n')[0]).url, url + '/user/token')
    assert.match(bill.text, /Invoice row/)
    assert.doesNotMatch(bill.text, /textarea|Balance|timed_out/, '局部观察也等待更新，操作前的请求、事件流和样式变化不阻塞观察')

    const refs = 'const s=await browser.snapshot(); const ref=name=>s.nodes.find(n=>n.name===name).ref;'
    await step(`${refs} await browser.fill({ref:ref("Search"),value:"term"}); await browser.click({ref:ref("Focus")});`)
    const image = await step('image(await browser.screenshot());')
    assert.doesNotMatch(image.text, /timed_out/)
    assert.deepEqual([...nativeImage.createFromBuffer(image.images[0].bytes).toBitmap().subarray(-4)], [153, 102, 51, 255],
      '跨脚本的首张截图等待连续操作中第一个动作启动的 XHR')

    const held = await step(`${refs} await browser.click({ref:ref("Hold")});
      await browser.open({url:${JSON.stringify(url + '/other')}}); text(await browser.snapshot({selector:"main"}));
      await browser.open({id:${JSON.stringify(ref)}}); text(await browser.snapshot()); text(await browser.snapshot());`)
    const [other, slow, next] = held.text.split('\n').map(line => line.startsWith('{') ? JSON.parse(line) : null)
    assert.deepEqual(other.observation, { document: 'ready', content: 'visible' }, '另一页不受前页请求影响')
    assert.deepEqual(slow.observation, { document: 'ready', content: 'visible', settle: 'timed_out' })
    assert.ok(slow.nodes.some(node => node.name?.includes('Invoice row')))
    assert.deepEqual(next.observation, { document: 'ready', content: 'visible' })
    assert.equal(held.text.match(/content=visible settle=timed_out/g)?.length, 1, '连续观察只等待一次')

    // 新文档在静默等待期间提交时，应观察新文档，不重放点击。
    await guest.executeJavaScript(`document.querySelector('#noop').onclick = () => {
      sessionStorage.clicks = Number(sessionStorage.clicks || 0) + 1
      setTimeout(() => location.href='/next', 90)
    }; void 0`)
    const navigated = await step(`${refs} await browser.click({ref:ref("Focus")}); text(await browser.snapshot());`)
    assert.equal(JSON.parse(navigated.text.split('\n')[0]).url, url + '/next')
    assert.doesNotMatch(navigated.text, /Invoice row|timed_out/)
    assert.equal(await guest.executeJavaScript('sessionStorage.clicks'), '1')

    await guest.executeJavaScript(`document.querySelector('#noop').onclick = () => {
      setTimeout(() => location.href='/failed', 90)
    }; void 0`)
    const failed = await run('stability', `${refs} await browser.click({ref:ref("Focus")}); image(await browser.screenshot());`)
    assert.equal(failed.isError, true, failed.text)
    assert.match(failed.text, /ERR_EMPTY_RESPONSE/)
    assert.equal(failed.images.length, 0)
  } finally {
    await finish('stability')
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  }
}
