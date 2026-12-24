import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createWebFetchTool } from '@whycode/core'
import { createConfiguredWebDocumentFetcher } from './configured.ts'
import { createWebDocumentFetcher, type WebPageFetch } from './network.ts'
import { createWebPageReader } from './reader.ts'

const url = 'https://example.com/document?token=private'
const resolveHost = async () => ({ endpoints: [{ address: '93.184.216.34' }] })
const unexpected = async () => assert.fail('抓取失败后不应处理正文')

function fetchPage(provider: 'builtin' | 'deepseek', fetchImpl: WebPageFetch,
  { signal = new AbortController().signal, timeoutMs }: { signal?: AbortSignal; timeoutMs?: number } = {}) {
  const fetchDocument = createConfiguredWebDocumentFetcher({
    getConfig: () => ({
      providers: {}, webFetch: { provider }, webSearch: { activeProvider: 'deepseek', deepseek: { apiKey: 'test-key' } },
    }),
    resolveHost, fetchImpl, timeoutMs, fetchBuiltin: createWebDocumentFetcher({ fetchImpl, timeoutMs }),
  })
  const tool = createWebFetchTool(createWebPageReader({
    get artifactDirectory(): string { return assert.fail('失败的抓取不应生成副本') },
    fetchDocument, fetchLinkedMarkdown: unexpected, extractDocument: unexpected, importPdfDocument: unexpected,
  }))
  return tool.execute({ url }, { projectDir: '.', additionalDirs: [], abortSignal: signal })
}

describe('WebFetch 返回给模型的网络错误', () => {
  it('仅输出 HTTP 状态与本地标准短语，并取消上游错误正文', async () => {
    for (const [status, text] of [
      [401, 'HTTP 401 Unauthorized'], [403, 'HTTP 403 Forbidden'], [404, 'HTTP 404 Not Found'],
      [408, 'HTTP 408 Request Timeout'], [504, 'HTTP 504 Gateway Timeout'], [499, 'HTTP 499'],
    ] as const) {
      let cancelled = false
      const result = await fetchPage('builtin', async () => new Response(new ReadableStream({
        start(controller) { controller.enqueue(new TextEncoder().encode('secret upstream error page')) },
        cancel() { cancelled = true },
      }), { status, statusText: 'Secret reason', headers: { 'retry-after': '30' } }))
      assert.deepEqual(result, { isError: true, data: `${text}，未读取到正文。` })
      assert.equal(cancelled, true)
    }
    const redirect = await fetchPage('builtin', async () => new Response(null, { status: 302 }))
    assert.deepEqual(redirect, { isError: true, data: 'HTTP 302 Found，重定向响应缺少 Location。' })
    const unmodified = await fetchPage('builtin', async () => new Response(null, { status: 304 }))
    assert.deepEqual(unmodified, { isError: true, data: 'HTTP 304 Not Modified，未读取到正文。' })
  })

  it('429 和 503 只返回服务端给出的有效等待时间', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-01-01T00:00:00Z') })
    for (const [status, header, message] of [
      [429, '30', 'HTTP 429 Too Many Requests，服务器要求 30 秒后再试。'],
      [503, 'Thu, 01 Jan 2026 00:01:00 GMT', 'HTTP 503 Service Unavailable，服务器要求 60 秒后再试。'],
      [503, 'Thursday, 01-Jan-26 00:01:00 GMT', 'HTTP 503 Service Unavailable，服务器要求 60 秒后再试。'],
      [503, 'Thu Jan  1 00:01:00 2026', 'HTTP 503 Service Unavailable，服务器要求 60 秒后再试。'],
      [429, 'Wed, 31 Dec 2025 23:59:00 GMT', 'HTTP 429 Too Many Requests，服务器要求 0 秒后再试。'],
      [503, null, 'HTTP 503 Service Unavailable，未读取到正文。'],
      [429, '-2', 'HTTP 429 Too Many Requests，未读取到正文。'],
      [429, 'Tue, 31 Feb 2026 00:01:00 GMT', 'HTTP 429 Too Many Requests，未读取到正文。'],
      [429, '30 seconds (private)', 'HTTP 429 Too Many Requests，未读取到正文。'],
    ] as const) {
      const result = await fetchPage('builtin', async () => new Response(null, {
        status, headers: header === null ? {} : { 'retry-after': header },
      }))
      assert.deepEqual(result, { isError: true, data: message })
    }
  })

  it('只披露已识别的传输原因，底层异常、地址和凭据不会进入工具结果', async () => {
    const refused = Object.assign(new Error('connect 192.0.2.1:443 private'), { code: 'ECONNREFUSED' })
    for (const [error, message] of [
      [new Error('net::ERR_PROXY_CONNECTION_FAILED'), '无法连接代理（ERR_PROXY_CONNECTION_FAILED）。'],
      [new Error('net::ERR_CERT_DATE_INVALID'), '证书验证失败（ERR_CERT_DATE_INVALID）。'],
      [new Error('net::ERR_NAME_NOT_RESOLVED'), '域名解析失败（ERR_NAME_NOT_RESOLVED）。'],
      [new TypeError('fetch failed', { cause: refused }), '连接被拒绝（ECONNREFUSED）。'],
      [new Error('net::ERR_CERT_PRIVATE_TOKEN'), '网络请求失败，未取得 HTTP 状态码。'],
      [new Error(url), '网络请求失败，未取得 HTTP 状态码。'],
    ] as const) {
      const result = await fetchPage('builtin', async () => { throw error })
      assert.deepEqual(result, { isError: true, data: message })
    }
  })

  it('区分抓取服务与目标网站的状态，保留认证、余额、限流与连接故障的原因', async () => {
    for (const [status, message] of [
      [401, 'DeepSeek 抓取服务返回 HTTP 401，API Key 认证失败。'],
      [402, 'DeepSeek 抓取服务返回 HTTP 402，账户余额不足。'],
      [404, 'DeepSeek 抓取服务返回 HTTP 404，未取得目标网页正文。'],
      [429, 'DeepSeek 抓取服务返回 HTTP 429 Too Many Requests，服务器要求 30 秒后再试。'],
    ] as const) {
      const result = await fetchPage('deepseek', async () => new Response('secret service error', {
        status, headers: { 'retry-after': '30' },
      }))
      assert.deepEqual(result, { isError: true, data: message })
    }
    assert.deepEqual(await fetchPage('deepseek', async () => { throw new Error('net::ERR_TUNNEL_CONNECTION_FAILED') }),
      { isError: true, data: '请求 DeepSeek 抓取服务时代理隧道建立失败（ERR_TUNNEL_CONNECTION_FAILED）。' })
  })

  it('正文流中断时保留实际响应状态，主动停止优先', async () => {
    for (const [provider, received] of [['builtin', '已收到'], ['deepseek', 'DeepSeek 抓取服务已返回']] as const) {
      for (const [error, detail] of [
        [new TypeError('terminated', { cause: Object.assign(new Error(url), { code: 'ECONNRESET' }) }), '读取正文时连接被重置'],
        [new Error(url), '正文读取中断'],
      ] as const) {
        const result = await fetchPage(provider, async () => new Response(new ReadableStream({
          start(controller) { controller.enqueue(new TextEncoder().encode('partial')) },
          pull(controller) { controller.error(error) },
        }), { status: 200 }))
        assert.deepEqual(result, { isError: true, data: `${received} HTTP 200，${detail}。` })
      }
      const stop = new AbortController()
      const result = await fetchPage(provider, async () => new Response(new ReadableStream({
        pull(controller) { stop.abort(); controller.error(new Error(url)) },
      })), { signal: stop.signal })
      assert.deepEqual(result, { isError: true, data: '网页读取已取消' })
    }
  })

  it('区分等待响应头超时和读取正文超时', async () => {
    for (const [provider, received, waiting] of [
      ['builtin', '已收到', '网页读取请求超时'],
      ['deepseek', 'DeepSeek 抓取服务已返回', 'DeepSeek 网页抓取请求超时'],
    ] as const) {
      const pending = await fetchPage(provider, (_url, init) => new Promise<Response>((_resolve, reject) => {
        init.signal!.addEventListener('abort', () => reject(init.signal!.reason), { once: true })
      }), { timeoutMs: 20 })
      assert.deepEqual(pending, { isError: true, data: waiting })
      const result = await fetchPage(provider, async (_url, init) => new Response(new ReadableStream({
        start(controller) {
          init.signal!.addEventListener('abort', () => controller.error(init.signal!.reason), { once: true })
        },
      })), { timeoutMs: 20 })
      assert.deepEqual(result, { isError: true, data: `${received} HTTP 200，读取正文超时。` })
    }
  })
})
