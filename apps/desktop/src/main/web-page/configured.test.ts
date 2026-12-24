import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { createWebFetchTool, WebPageError } from '@whycode/core'
import type { WhycodeConfig } from '../config.ts'
import { createConfiguredWebDocumentFetcher } from './configured.ts'
import { createWebPageReader } from './reader.ts'
import { extractWebPage } from './extract.ts'
import { WEB_DOCUMENT_MAX_BYTES, type WebDocument } from './network.ts'

const signal = new AbortController().signal
const resolveHost = async () => ({ endpoints: [{ address: '93.184.216.34' }] })
const configured: WhycodeConfig = {
  providers: { deepseek: { apiKey: 'model-key', baseURL: 'https://model.example.com' } },
  webSearch: { activeProvider: 'perplexity', deepseek: { apiKey: 'web-key' }, perplexity: { apiKey: 'search-key' } },
  webFetch: { provider: 'deepseek' },
}
const unusedBuiltin = async (): Promise<WebDocument> => assert.fail('不应调用内置抓取')

describe('配置化网页抓取', () => {
  it('默认为内置，每次请求使用当前配置且搜索选择相互独立', async () => {
    let config: WhycodeConfig | null = null
    const calls: string[] = []
    const fetchDocument = createConfiguredWebDocumentFetcher({
      getConfig: () => config,
      resolveHost,
      fetchBuiltin: async (url) => {
        calls.push('builtin')
        return { kind: 'text', requestedUrl: url, finalUrl: url, contentType: 'text/plain', text: 'built in' }
      },
      fetchImpl: async (url, init) => {
        calls.push(url)
        assert.equal(new Headers(init.headers).get('authorization'), 'Bearer web-key')
        assert.equal(init.redirect, 'error')
        assert.deepEqual(JSON.parse(String(init.body)), { url: 'https://example.com/page' })
        return Response.json({ title: ' Page  title ', content: '# Heading\n\nEvidence' })
      },
    })
    assert.equal((await fetchDocument('https://example.com/page', signal)).kind, 'text')
    config = configured
    const document = await fetchDocument('https://example.com/page#heading', signal)
    assert.deepEqual(document, {
      kind: 'text', requestedUrl: 'https://example.com/page', finalUrl: 'https://example.com/page',
      contentType: 'text/markdown', title: 'Page title', text: '# Heading\n\nEvidence',
    })
    assert.deepEqual(calls, ['builtin', 'https://api.deepseek.com/v1/tools/fetch'])
  })

  it('DeepSeek 长正文保留标题和尾部，副本查找不重复请求服务', async t => {
    const artifactDirectory = await mkdtemp(join(tmpdir(), 'whycode-deepseek-pages-'))
    t.after(() => rm(artifactDirectory, { recursive: true, force: true }))
    let calls = 0
    const reader = createWebPageReader({
      artifactDirectory,
      fetchLinkedMarkdown: async () => assert.fail('DeepSeek 已返回 Markdown'),
      fetchDocument: createConfiguredWebDocumentFetcher({
        getConfig: () => configured, resolveHost, fetchBuiltin: unusedBuiltin,
        fetchImpl: async () => {
          calls++
          return Response.json({ title: '文档', content: '# Document\n\nfirst\nneedle\nlast\n' + 'x'.repeat(300_000) + '\ntail' })
        },
      }),
      extractDocument: async (document) => extractWebPage(document),
      importPdfDocument: async () => assert.fail('Markdown 不应导入 PDF'),
    })
    const first = await reader.fetchPage({ url: 'https://example.com/', limit: 3 }, signal)
    assert.equal(first.kind, 'page')
    if (first.kind !== 'page') assert.fail()
    assert.equal(first.title, '文档')
    assert.deepEqual(first.lines, ['# Document', '', 'first'])
    assert.equal(first.sourceTruncated, false)
    assert.ok(first.artifactUrl)
    const next = await reader.fetchPage({ url: 'https://example.com/', offset: 4, limit: 2 }, signal)
    assert.equal(next.kind, 'page')
    if (next.kind !== 'page') assert.fail()
    assert.deepEqual(next.lines, ['needle', 'last'])
    const tool = createWebFetchTool(reader)
    const ctx = { projectDir: '.', additionalDirs: [], abortSignal: signal }
    const found = await tool.execute({ url: 'https://example.com/', pattern: 'needle' }, ctx)
    assert.equal(found.isError, false)
    assert.match(found.data, /来源: \[文档\]/)
    assert.match(found.data, /4\tneedle/)
    assert.doesNotMatch(found.data, /仅查找了已提取的部分/)
    const last = await tool.execute({ url: first.artifactUrl, pattern: 'tail' }, ctx)
    assert.equal(last.isError, false)
    assert.match(last.data, /来源: \[文档\] https:\/\/example.com\//)
    assert.match(last.data, /\ttail$/)
    assert.equal(calls, 3)
  })

  it('标题长度上限保留完整字符', async () => {
    const title = '文'.repeat(499)
    const fetchDocument = createConfiguredWebDocumentFetcher({
      getConfig: () => configured, resolveHost, fetchBuiltin: unusedBuiltin,
      fetchImpl: async () => Response.json({ title: title + '🌍', content: '正文' }),
    })
    const document = await fetchDocument('https://example.com/', signal)
    assert.ok(document.kind === 'text')
    assert.equal(document.title, title)
  })

  it('已知 PDF 链接继续使用内置下载而不调用 Markdown 服务', async () => {
    let nativeUrl = ''
    const fetchDocument = createConfiguredWebDocumentFetcher({
      getConfig: () => configured, resolveHost,
      fetchBuiltin: async (url) => {
        nativeUrl = url
        return { kind: 'pdf', requestedUrl: url, finalUrl: url, contentType: 'application/pdf', bytes: new Uint8Array([1, 2]) }
      },
      fetchImpl: async () => assert.fail('PDF 不调用 DeepSeek'),
    })
    assert.equal((await fetchDocument('https://example.com/REPORT.PDF?download=1', signal)).kind, 'pdf')
    assert.equal(nativeUrl, 'https://example.com/REPORT.PDF?download=1')
  })

  it('拒绝非公开地址和内嵌凭据，绝不把这些 URL 发给 DeepSeek', async () => {
    let calls = 0
    const fetchDocument = createConfiguredWebDocumentFetcher({
      getConfig: () => configured, fetchBuiltin: unusedBuiltin,
      resolveHost: async () => ({ endpoints: [{ address: '10.0.0.1' }] }),
      fetchImpl: async () => { calls++; return Response.json({ title: '', content: 'body' }) },
    })
    for (const url of ['file:///secret', 'https://user:pass@example.com']) {
      await assert.rejects(fetchDocument(url, signal), WebPageError)
    }
    for (const url of ['http://localhost', 'http://127.0.0.1', 'http://private.example.com']) {
      await assert.rejects(fetchDocument(url, signal), /不能访问本机、内网或保留地址。可切换到内置抓取/)
    }
    assert.equal(calls, 0)
  })

  it('无法确认公网地址时不向 DeepSeek 发送网址，提示使用内置抓取', async () => {
    const fetchDocument = createConfiguredWebDocumentFetcher({
      getConfig: () => configured, fetchBuiltin: unusedBuiltin,
      resolveHost: async () => { throw new Error('private DNS details') },
      fetchImpl: async () => assert.fail('不应发送网址'),
    })
    await assert.rejects(fetchDocument('https://example.com/', signal), {
      message: '无法解析目标网站地址。可切换到内置抓取。',
    })
  })

  it('缺少网页密钥不借用模型凭据；HTTP 错误不回退、不泄漏正文', async () => {
    const config = { ...configured, webSearch: undefined }
    let calls = 0
    const fetchDocument = createConfiguredWebDocumentFetcher({
      getConfig: () => config, resolveHost, fetchBuiltin: unusedBuiltin,
      fetchImpl: async () => { calls++; return new Response('web-key hostile', { status: 404 }) },
    })
    await assert.rejects(fetchDocument('https://example.com/', signal), /尚未配置/)
    assert.equal(calls, 0)
    const missingKeyTool = createWebFetchTool({
      findInPage: async () => assert.fail(),
      fetchPage: async () => { await fetchDocument('https://example.com/', signal); assert.fail() },
    })
    const missing = await missingKeyTool.execute({ url: 'https://example.com/' }, {
      projectDir: '.', additionalDirs: [], abortSignal: signal,
    })
    assert.equal(missing.isError, true)
    assert.match(missing.data, /尚未配置/)
    const failing = createConfiguredWebDocumentFetcher({
      getConfig: () => configured, resolveHost, fetchBuiltin: unusedBuiltin,
      fetchImpl: async () => { calls++; return new Response('web-key hostile', { status: 404 }) },
    })
    await assert.rejects(failing('https://example.com/', signal), (error: unknown) => {
      assert.ok(error instanceof WebPageError)
      assert.equal(error.message, 'DeepSeek 抓取服务返回 HTTP 404，未取得目标网页正文。')
      assert.doesNotMatch(error.message, /web-key|hostile/)
      return true
    })
    assert.equal(calls, 1)
  })

  it('空正文和畸形响应均为失败', async () => {
    for (const response of [
      Response.json({ title: '', content: '  ' }),
      Response.json({ content: 'no title field' }),
    ]) {
      const fetchDocument = createConfiguredWebDocumentFetcher({
        getConfig: () => configured, resolveHost, fetchBuiltin: unusedBuiltin,
        fetchImpl: async () => response,
      })
      await assert.rejects(fetchDocument('https://example.com/', signal), WebPageError)
    }
  })

  it('按抓取上限拒绝超大响应，不依赖 JSON 结构校验', async () => {
    const fetchDocument = createConfiguredWebDocumentFetcher({
      getConfig: () => configured, resolveHost, fetchBuiltin: unusedBuiltin,
      fetchImpl: async () => Response.json({ title: '标题', content: '正文' }, {
        headers: { 'content-length': String(WEB_DOCUMENT_MAX_BYTES + 1) },
      }),
    })
    await assert.rejects(fetchDocument('https://example.com/', signal), {
      message: 'DeepSeek 网页抓取响应超过安全大小限制',
    })
  })

  it('停止时取消 DNS 等待，不继续调用 API', async () => {
    let startResolving!: () => void
    const resolving = new Promise<void>((resolve) => { startResolving = resolve })
    let finishDns!: (result: { endpoints: { address: string }[] }) => void
    const dns = new Promise<{ endpoints: { address: string }[] }>((resolve) => { finishDns = resolve })
    const controller = new AbortController()
    const fetchDocument = createConfiguredWebDocumentFetcher({
      getConfig: () => configured, fetchBuiltin: unusedBuiltin,
      resolveHost: () => { startResolving(); return dns },
      fetchImpl: async () => assert.fail('取消后不应发请求'),
    })
    const pending = fetchDocument('https://example.com/', controller.signal)
    const check = assert.rejects(pending, /已取消/)
    await resolving
    controller.abort()
    await check
    finishDns({ endpoints: [{ address: '93.184.216.34' }] })
  })
})
