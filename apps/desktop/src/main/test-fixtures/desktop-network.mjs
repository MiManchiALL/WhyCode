import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { app } from 'electron'

const directory = process.argv[2]
app.setPath('userData', directory)
const path = join(directory, 'network.json')
const requests = []
let streamingResponse
const data = event => `data: ${JSON.stringify(event)}\n\n`
function serverFor(route) {
  return createServer((req, res) => {
    req.resume()
    const path = new URL(req.url, 'http://localhost').pathname
    requests.push({ route, path, auth: req.headers.authorization, cookie: req.headers.cookie })
    if (path === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: [{ id: 'gpt-6.2-sol' }] }))
    } else if (path === '/v1/responses') {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(data({ type: 'response.output_item.added', output_index: 0, item: { id: 'm', type: 'message' } }))
      res.write(data({ type: 'response.output_text.delta', item_id: 'm', output_index: 0, content_index: 0, delta: route }))
      streamingResponse = res
    } else if (path === '/truncated') {
      res.writeHead(200, { 'content-type': 'text/plain', 'content-length': '100', connection: 'close' })
      res.end('partial')
    } else {
      res.end(route)
    }
  })
}

const origin = serverFor('direct')
const proxy = serverFor('proxy')
app.whenReady().then(async () => {
  const { createDesktopWeb, openDesktopNetwork } = await import('../desktop-network.ts')
  const { discoverCliProxyRoutes } = await import('../cli-proxy-discovery.ts')
  const { resolveModelConnection } = await import('../model-connections.ts')
  const { createWebDocumentFetcher } = await import('../web-page/network.ts')
  await Promise.all([origin, proxy].map(server => {
    server.listen(0, '127.0.0.1')
    return once(server, 'listening')
  }))
  const url = `http://127.0.0.1:${origin.address().port}`
  const connection = { baseURL: `${url}/v1`, apiKey: 'test-key' }
  const network = await openDesktopNetwork(path)
  assert.equal(await network.getFollowSystemProxy(), true)
  // 在测试专属分区提供可观察的代理，整台机器的系统设置由操作者管理。
  const proxySession = network.session
  await proxySession.setProxy({ mode: 'fixed_servers', proxyRules: `127.0.0.1:${proxy.address().port}`, proxyBypassRules: '<-loopback>' })
  assert.equal(await network.gitProxyResolver(url), `PROXY 127.0.0.1:${proxy.address().port}`)
  await network.session.cookies.set({ url, name: 'private', value: 'cookie' })
  const resolved = resolveModelConnection({ providers: { openai: connection } }, 'openai:gpt-6.2-sol', network.fetchModel)
  assert.equal(resolved.ok, true)
  const model = resolved.value.entry.create(resolved.value.providerConfig)
  const prompt = [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }]
  const { stream } = await model.doStream({ prompt })
  const reader = stream.getReader()
  let part
  do { part = await reader.read() } while (!part.done && part.value.type !== 'text-delta')
  assert.equal(part.value.delta, 'proxy')

  const saving = network.setFollowSystemProxy(false)
  assert.equal(await network.getFollowSystemProxy(), false)
  await saving
  assert.equal(network.gitProxyResolver, undefined)
  await discoverCliProxyRoutes(connection, network.fetch)
  streamingResponse.end(data({ type: 'response.completed', response: { usage: { input_tokens: 1, output_tokens: 1 } } }))
  const rest = []
  for (let next = await reader.read(); !next.done; next = await reader.read()) rest.push(next.value.type)
  assert.ok(rest.includes('finish'))
  assert.deepEqual(requests, [
    { route: 'proxy', path: '/v1/responses', auth: 'Bearer test-key', cookie: undefined },
    { route: 'direct', path: '/v1/models', auth: 'Bearer test-key', cookie: undefined },
  ])

  const fetchDocument = createWebDocumentFetcher(createDesktopWeb(() => network.session))
  const signal = new AbortController().signal
  assert.equal((await fetchDocument(url, signal)).text, 'direct')
  await network.setFollowSystemProxy(true)
  // .invalid 只能由测试代理响应，客户端预先解析域名会使请求失败。
  assert.equal((await fetchDocument('http://webfetch.invalid/page', signal)).text, 'proxy')
  const urlToFetch = 'http://webfetch.invalid/truncated'
  await assert.rejects(fetchDocument(urlToFetch, signal), /已收到 HTTP 200，.*(?:中断|不完整|重置)/u)
  await proxySession.closeAllConnections()
  await new Promise(resolve => proxy.close(resolve))
  await assert.rejects(fetchDocument(urlToFetch, signal), /无法连接代理（ERR_PROXY_CONNECTION_FAILED）/u)

  await network.setFollowSystemProxy(false)
  const restored = await openDesktopNetwork(path)
  assert.equal(await restored.getFollowSystemProxy(), false)
  assert.equal(await (await restored.fetch(url)).text(), 'direct')
  const abort = new AbortController()
  const { stream: directStream } = await model.doStream({ prompt, abortSignal: abort.signal })
  assert.equal(requests.at(-1).route, 'direct')
  const closed = once(streamingResponse, 'close')
  abort.abort()
  await closed
  await directStream.cancel()
  await new Promise(resolve => origin.close(resolve))
  await assert.rejects(model.doStream({ prompt }), error => {
    assert.equal(error.isRetryable, true, error.message)
    assert.match(error.message, /net::ERR_CONNECTION_REFUSED/)
    return true
  })
  await restored.setFollowSystemProxy(true)
  const reopened = await openDesktopNetwork(path)
  assert.equal(await reopened.getFollowSystemProxy(), true)
  process.stdout.write('desktop network passed\n')
}).catch(error => {
  process.stderr.write(String(error.stack))
  process.exitCode = 1
}).finally(() => {
  for (const server of [origin, proxy]) {
    server.closeAllConnections()
    server.close()
  }
  app.exit(process.exitCode ?? 0)
})
