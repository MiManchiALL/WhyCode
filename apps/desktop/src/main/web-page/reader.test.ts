import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  createWebFetchTool,
  type WebFetchPageResponse,
  type WebFetchResponse,
} from '@whycode/core'
import { extractWebPage } from './extract.ts'
import { createWebDocumentFetcher, fetchLinkedMarkdown, WEB_DOCUMENT_MAX_BYTES, type WebDocumentFetcherOptions } from './network.ts'
import {
  createWebPageReader,
  type WebPageReaderOptions,
} from './reader.ts'

const activeSignal = new AbortController().signal

function createTestReader(
  options: Pick<WebPageReaderOptions, 'fetchDocument'> & Partial<WebPageReaderOptions>,
) {
  return createWebPageReader({
    fetchLinkedMarkdown: async () => assert.fail('未请求 Markdown 替代页'),
    extractDocument: async (document) => extractWebPage(document),
    importPdfDocument: async () => assert.fail('测试未配置 PDF 导入'),
    ...options,
  })
}

describe('网页正文读取器', () => {
  it('紧凑 API 响应展开后分页、引用和查找共用行号，保留原始键和值', async () => {
    const url = 'https://api.example.com/repos/demo/branches?per_page=100'
    const body = String.raw`[{"2":"two","1":"one","id":9007199254740993,"name":"dev\u002fmain","id":-0,"scale":1.2300e+19},{}]`
    let requests = 0
    const reader = createTestReader({
      fetchDocument: createWebDocumentFetcher({
        resolveHost: async () => ({ endpoints: [{ address: '93.184.216.34' }] }),
        fetchImpl: async () => {
          requests++
          return new Response(body, { headers: { 'content-type': 'application/vnd.github+json; charset=utf-8' } })
        },
      }),
    })
    const first = page(await reader.fetchPage({ url, limit: 4 }, activeSignal))
    assert.deepEqual(first.lines, ['[', '  {', '    "2": "two",', '    "1": "one",'])
    assert.equal(first.totalLines, 11)
    const tool = createWebFetchTool(reader)
    const ctx = { projectDir: '.', additionalDirs: [], abortSignal: activeSignal }
    const next = await tool.execute({ url, offset: 5, limit: 4 }, ctx)
    assert.equal(next.isError, false)
    assert.match(next.data, /L5-L8/)
    assert.ok(next.data.includes(String.raw`"name": "dev\u002fmain",`))
    assert.ok(next.data.includes('8\t    "scale": 1.2300e+19'))
    assert.match(next.data, /offset=9/)
    const found = await tool.execute({ url, pattern: '"id"' }, ctx)
    assert.equal(found.isError, false)
    assert.ok(found.data.includes('5\t    "id": 9007199254740993,'))
    assert.ok(found.data.includes('7\t    "id": -0,'))
    assert.equal(requests, 3)
  })

  it('首次查词、续查和按行读取都使用本次请求的正文', async () => {
    const url = 'https://example.com/releases'
    let revision = 0
    const tool = createWebFetchTool(createTestReader({
      fetchDocument: createWebDocumentFetcher({
        resolveHost: async () => ({ endpoints: [{ address: '93.184.216.34' }] }),
        fetchImpl: async (target) => {
          assert.equal(target, url)
          revision++
          return new Response(`heading\nRelease ${revision}\nNotes ${revision}`)
        },
      }),
    }))
    const ctx = { projectDir: '.', additionalDirs: [], abortSignal: activeSignal }
    const input = { url, pattern: ['release', 'notes'], max_results: 1 }
    const first = await tool.execute(input, ctx)
    assert.equal(first.isError, false)
    assert.match(first.data, /2\tRelease 1/)
    assert.match(first.data, /offset=2/)
    const next = await tool.execute({ ...input, offset: 2 }, ctx)
    assert.equal(next.isError, false)
    assert.match(next.data, /3\tNotes 2$/)
    const read = await tool.execute({ url, offset: 3, limit: 1 }, ctx)
    assert.match(read.data, /3\tNotes 3$/)
    assert.equal(revision, 3)
  })

  it('首次查找遇到过大的响应时直接报告下载错误', async () => {
    const tool = createWebFetchTool(createTestReader({
      fetchDocument: createWebDocumentFetcher({
        resolveHost: async () => ({ endpoints: [{ address: '93.184.216.34' }] }),
        fetchImpl: async () => new Response(null, {
          headers: { 'content-type': 'text/html', 'content-length': String(WEB_DOCUMENT_MAX_BYTES + 1) },
        }),
      }),
    }))
    const result = await tool.execute({ url: 'https://example.com/api', pattern: 'needle' }, {
      projectDir: '.', additionalDirs: [], abortSignal: activeSignal,
    })
    assert.deepEqual(result, { isError: true, data: '目标网页超过安全大小限制' })
  })

  it('默认读取 100 行，显式请求可返回 300 行并从第 301 行续读', async () => {
    const url = 'https://example.com/rows'
    const rows = Array.from({ length: 301 }, (_, i) => `正文 ${i + 1}`)
    const tool = createWebFetchTool(createTestReader({
      fetchDocument: async () => ({
        kind: 'text', requestedUrl: url, finalUrl: url, contentType: 'text/plain', text: rows.join('\n'),
      }),
    }))
    const ctx = { projectDir: '.', additionalDirs: [], abortSignal: activeSignal }
    const first = await tool.execute({ url }, ctx)
    assert.match(first.data, /L1-L100）/)
    assert.match(first.data, /offset=101/)
    const expanded = await tool.execute(tool.inputSchema.parse({ url, limit: 300 }), ctx)
    assert.match(expanded.data, /L1-L300）/)
    assert.match(expanded.data, /offset=301/)
    const tail = await tool.execute({ url, offset: 301 }, ctx)
    assert.match(tail.data, /301\t正文 301$/)
  })

  it('所有关键词共享名额，优先覆盖稀有词，同一行只显示一次', async () => {
    const url = 'https://example.com/guide'
    const reader = createTestReader({
      fetchDocument: async () => ({
        kind: 'text', requestedUrl: url, finalUrl: url, contentType: 'text/plain',
        text: 'common one\ncommon two\ncommon three\nrare  word and common\nlast',
      }),
    })
    const find = async (maxResults: number, patterns = ['rare word', 'common']) => {
      const result = await reader.findInPage({ url, patterns, offset: 1, maxResults }, activeSignal)
      assert.ok(result.kind === 'matches')
      return result
    }
    const shared = await find(3)
    assert.deepEqual(shared.matches.map((row) => row.lineNumber), [1, 2, 4])
    assert.equal(shared.hasMore, true)
    assert.deepEqual((await find(1)).matches.map((row) => row.lineNumber), [4])
    const all = await find(4)
    assert.deepEqual(all.matches.map((row) => row.lineNumber), [1, 2, 3, 4])
    assert.equal(all.hasMore, false)
    assert.deepEqual((await find(20, ['missing'])).matches, [])
  })

  it('跟随 offset 分别取默认 20、7 和 50 个匹配，页尾关键词亦不遗漏或重复', async () => {
    const url = 'https://example.com/list'
    const expected = Array.from({ length: 77 }, (_, i) => (i + 1) * 2)
    const lastLine = expected.at(-1)!
    const text = expected.map((line) => 'section\n' + (line === lastLine ? 'item rare' : 'item')).join('\n')
    const reader = createTestReader({
      fetchDocument: async () => ({ kind: 'text', requestedUrl: url, finalUrl: url, contentType: 'text/plain', text }),
    })
    const tool = createWebFetchTool(reader)
    const ctx = { projectDir: '.', additionalDirs: [], abortSignal: activeSignal }
    const seen: number[] = []
    let offset = 1
    for (const max_results of [undefined, 7, 50]) {
      const input = { url, pattern: ['item', 'rare'], offset, max_results }
      const result = await tool.execute(tool.inputSchema.parse(input), ctx)
      assert.equal(result.isError, false)
      const rows = [...result.data.matchAll(/^ *(\d+)\t/gmu)].map((hit) => Number(hit[1]))
      assert.equal(rows.length, max_results ?? 20)
      assert.deepEqual(rows, rows.toSorted((a, b) => a - b))
      if (offset === 1) assert.ok(rows.includes(lastLine))
      if (offset === 21) assert.deepEqual(await tool.execute(input, ctx), result)
      seen.push(...rows)
      const hint = /offset=(\d+)/u.exec(result.data)
      if (seen.length < expected.length) {
        assert.ok(hint)
        offset = Number(hint[1])
        assert.equal(offset, seen.length + 1)
      } else {
        assert.equal(hint, null)
      }
    }
    assert.deepEqual(seen.toSorted((a, b) => a - b), expected)
    const beyond = await tool.execute({ url, pattern: 'item', offset: 78 }, ctx)
    assert.equal(beyond.isError, false)
    assert.match(beyond.data, /没有更多结果/)
    assert.doesNotMatch(beyond.data, /offset=|未找到匹配文本/)
    assert.ok((await tool.execute({ url, offset: lastLine, limit: 1 }, ctx)).data.endsWith(`${lastLine}\titem rare`))
  })

  it('首次查找采用同页显式 Markdown，按最终证据地址续读', async () => {
    const calls: string[] = []
    const origin = 'https://example.com'
    const network: WebDocumentFetcherOptions = {
      resolveHost: async () => ({ endpoints: [{ address: '93.184.216.34' }] }),
      fetchImpl: async (url, init) => {
        const path = new URL(url).pathname
        calls.push(path)
        assert.equal(init.credentials, 'omit')
        assert.match(new Headers(init.headers).get('accept') ?? '', /^text\/markdown/)
        if (path === '/start') return Response.redirect(origin + '/guide')
        if (path === '/guide') return new Response(
          '<html><head><title>指南</title><link rel="alternate" type="text/markdown" href="guide.md"></head><body><main>HTML 正文</main></body></html>',
          { headers: { 'content-type': 'text/html' } },
        )
        if (path === '/guide.md') return Response.redirect(origin + '/guide/index.md')
        assert.equal(path, '/guide/index.md')
        return new Response('# 指南\nrequest_timeout', { headers: { 'content-type': 'text/plain' } })
      },
    }
    const reader = createTestReader({
      fetchDocument: createWebDocumentFetcher(network),
      fetchLinkedMarkdown: (url, pageUrl, signal) => fetchLinkedMarkdown(url, pageUrl, network, signal),
    })
    const tool = createWebFetchTool(reader)
    const ctx = { projectDir: '.', additionalDirs: [], abortSignal: activeSignal }
    const found = await tool.execute({ url: origin + '/start', pattern: ['missing', 'REQUEST_TIMEOUT'] }, ctx)
    assert.equal(found.isError, false)
    assert.deepEqual(found.data.split('\n').slice(0, 2), [
      `来源: [指南] ${origin}/guide/index.md （外部网页资料）`,
      `原始地址: ${origin}/start`,
    ])
    assert.match(found.data, /2\trequest_timeout/)
    const next = await tool.execute({ url: origin + '/guide/index.md', offset: 2 }, ctx)
    assert.equal(next.isError, false)
    assert.equal(next.data.split('\n')[0], `来源: ${origin}/guide/index.md （L2-L2）`)
    assert.match(next.data, /2\trequest_timeout/)
    assert.deepEqual(calls, ['/start', '/guide', '/guide.md', '/guide/index.md', '/guide/index.md'])
  })

  it('每次分页结果受字符预算约束，并保留继续读取的真实行号', async () => {
    const longLine = 'A'.repeat(3_900)
    const reader = createTestReader({
      fetchDocument: async (url) => ({
        kind: 'text',
        requestedUrl: url,
        finalUrl: url,
        contentType: 'text/plain',
        text: [...Array<string>(7).fill(longLine), 'A short tail'].join('\n'),
      }),
    })

    const result = await reader.fetchPage({
      url: 'https://example.com/large',
      offset: 1,
      limit: 100,
    }, activeSignal)
    const resultPage = page(result)
    assert.deepEqual(resultPage.lines, Array<string>(6).fill(longLine))
    assert.equal(resultPage.totalLines, 8)
    const tool = createWebFetchTool(reader)
    const ctx = { projectDir: '.', additionalDirs: [], abortSignal: activeSignal }
    const input = { url: resultPage.finalUrl, pattern: 'a', max_results: 20 }
    const first = await tool.execute(input, ctx)
    assert.match(first.data, /offset=7/)
    assert.doesNotMatch(first.data, /A short tail/)
    const next = await tool.execute({ ...input, offset: 7 }, ctx)
    assert.equal(next.isError, false)
    assert.match(next.data, /7\tA+\n +8\tA short tail$/)
  })

  it('替代页失效时读取 HTML，下一次查找可使用已恢复的 Markdown', async () => {
    const url = 'https://example.com/guide'
    const calls: string[] = []
    let markdown = '<html>Login</html>'
    const network: WebDocumentFetcherOptions = {
      resolveHost: async () => ({ endpoints: [{ address: '93.184.216.34' }] }),
      fetchImpl: async (target) => {
        calls.push(target)
        if (target.endsWith('.md')) return new Response(markdown, { headers: { 'content-type': 'text/markdown' } })
        return new Response('<html><head><link rel="alternate" type="text/markdown" href="guide.md"></head><body><main><h1>guide_title</h1><p>request_timeout</p></main></body></html>',
          { headers: { 'content-type': 'text/html' } })
      },
    }
    const reader = createTestReader({
      fetchDocument: createWebDocumentFetcher(network),
      fetchLinkedMarkdown: (target, pageUrl, signal) => fetchLinkedMarkdown(target, pageUrl, network, signal),
    })
    const first = page(await reader.fetchPage({ url, limit: 1 }, activeSignal))
    assert.equal(first.finalUrl, url)
    assert.match(first.lines[0]!, /guide_title/)
    markdown = '# 指南\nupdated_timeout'
    const found = await reader.findInPage({ url, patterns: ['updated_timeout'], offset: 1, maxResults: 1 }, activeSignal)
    assert.ok(found.kind === 'matches')
    assert.equal(found.finalUrl, url + '.md')
    assert.deepEqual(found.matches, [{ lineNumber: 2, text: 'updated_timeout' }])
    assert.deepEqual(calls, [url, url + '.md', url, url + '.md'])
  })

  it('替代链接或后续跳转改变文章身份时，读取和查找均引用原文', async () => {
    const url = 'https://example.com/article?id=1'
    const linked = 'https://example.com/article.md?id=1'
    const other = 'https://example.com/other.md'
    for (const href of [linked + '&id=2', linked]) {
      const calls: string[] = []
      const network: WebDocumentFetcherOptions = {
        resolveHost: async () => ({ endpoints: [{ address: '93.184.216.34' }] }),
        fetchImpl: async (target) => {
          calls.push(target)
          if (target === url) return new Response(
            `<html><head><link rel="alternate" type="text/markdown" href="${href.replaceAll('&', '&amp;')}"></head><body><main>Original article</main></body></html>`,
            { headers: { 'content-type': 'text/html' } },
          )
          if (target === linked) return Response.redirect(other)
          return new Response('# Different article', { headers: { 'content-type': 'text/markdown' } })
        },
      }
      const tool = createWebFetchTool(createTestReader({
        fetchDocument: createWebDocumentFetcher(network),
        fetchLinkedMarkdown: (target, pageUrl, signal) => fetchLinkedMarkdown(target, pageUrl, network, signal),
      }))
      const ctx = { projectDir: '.', additionalDirs: [], abortSignal: activeSignal }
      for (const input of [{ url }, { url, pattern: 'article' }]) {
        const result = await tool.execute(input, ctx)
        assert.equal(result.isError, false)
        assert.ok(result.data.startsWith(`来源: ${url} （`))
        assert.match(result.data, /1\tOriginal article/)
        assert.doesNotMatch(result.data, /Different/)
      }
      assert.deepEqual(calls, href === linked ? [url, linked, url, linked] : [url, url])
    }
  })

  it('同一 URL 的并行查找与读取各自请求，取消查找不影响读取', async () => {
    const signals: AbortSignal[] = []
    let finishFetch!: () => void
    const gate = new Promise<void>((resolve) => { finishFetch = resolve })
    const reader = createTestReader({
      fetchDocument: async (url, signal) => {
        signals.push(signal)
        await gate
        return {
          kind: 'text',
          requestedUrl: url,
          finalUrl: url,
          contentType: 'text/plain',
          text: 'one\ntwo\nthree\nfour',
        }
      },
    })
    const url = 'https://example.com/'
    const controller = new AbortController()
    const tool = createWebFetchTool(reader)
    const ctx = { projectDir: '.', additionalDirs: [], abortSignal: controller.signal }
    const find = tool.execute({ url, pattern: 'one' }, ctx)
    const read = reader.fetchPage({ url, offset: 3, limit: 2 }, activeSignal)
    controller.abort()
    finishFetch()
    assert.deepEqual(await find, { isError: true, data: '网页查找已取消' })
    assert.deepEqual(page(await read).lines, ['three', 'four'])
    assert.deepEqual(signals, [controller.signal, activeSignal])
  })

  it('首次查找到远程 PDF 时直接返回已导入的附件引用', async () => {
    const attachment = {
      id: '11111111-1111-4111-8111-111111111111',
      sessionId: '22222222-2222-4222-8222-222222222222',
      name: 'remote.pdf',
      storageName: '11111111-1111-4111-8111-111111111111.pdf',
      mediaType: 'application/pdf' as const,
      origin: 'web' as const,
      sha256: 'a'.repeat(64),
      byteLength: 20,
      pageCount: 3,
    }
    let imports = 0
    const reader = createWebPageReader({
      fetchLinkedMarkdown: async () => assert.fail('PDF 不应请求 Markdown'),
      fetchDocument: async (url) => ({
        kind: 'pdf',
        requestedUrl: url,
        finalUrl: 'https://cdn.example.com/remote.pdf',
        contentType: 'application/pdf',
        bytes: new TextEncoder().encode('%PDF-1.4'),
      }),
      extractDocument: async () => assert.fail('PDF 不应进入网页正文提取'),
      importPdfDocument: async () => {
        imports++
        return attachment
      },
    })

    const result = await createWebFetchTool(reader).execute({ url: 'https://example.com/download', pattern: 'anything' }, {
      projectDir: '.', additionalDirs: [], abortSignal: activeSignal,
    })
    assert.equal(result.isError, false)
    assert.deepEqual(result.pdfAttachments, [attachment])
    assert.ok(result.data.includes(`ReadFile {"path":"attachment://${attachment.id}"}`))
    assert.deepEqual(result.data.split('\n').slice(1, 3), [
      '来源: [remote.pdf] https://cdn.example.com/remote.pdf',
      '原始地址: https://example.com/download',
    ])
    assert.equal(imports, 1)
  })
})

function page(result: WebFetchResponse): WebFetchPageResponse {
  assert.equal(result.kind, 'page')
  if (result.kind !== 'page') throw new Error('期望文本网页结果')
  return result
}
