import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, stat, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'
import {
  createWebFetchTool,
  webArtifactId,
  webPageFiles,
  type WebFetchPageResponse,
  type WebFetchResponse,
} from '@whycode/core'
import { visitWebArtifact } from './artifacts.ts'
import { extractWebPage } from './extract.ts'
import { createWebDocumentFetcher, fetchLinkedMarkdown, WEB_DOCUMENT_MAX_BYTES, type WebDocumentFetcherOptions } from './network.ts'
import {
  createWebPageReader,
  type WebPageReaderOptions,
} from './reader.ts'

const activeSignal = new AbortController().signal
const root = await mkdtemp(join(tmpdir(), 'whycode-web-pages-'))
after(() => rm(root, { recursive: true, force: true }))

function createTestReader(
  options: Pick<WebPageReaderOptions, 'fetchDocument'> & Partial<WebPageReaderOptions>,
) {
  return createWebPageReader({
    artifactDirectory: join(root, 'pages'),
    fetchLinkedMarkdown: async () => assert.fail('未请求 Markdown 替代页'),
    extractDocument: async (document) => extractWebPage(document),
    importPdfDocument: async () => assert.fail('测试未配置 PDF 导入'),
    ...options,
  })
}

describe('网页正文读取器', () => {
  it('长网页在请求后保存转换结果，重开会话可以离线分页和查找，来源仍是实际网页', async () => {
    const artifactDirectory = join(root, 'offline')
    const requestedUrl = 'http://localhost/start'
    const finalUrl = 'http://localhost/topic'
    const text = '<head><title>变更记录</title></head><main>' +
      '<script>private_script_body</script>' + '<p>普通条目</p>'.repeat(150) +
      '<p>第一处 关键词</p><p>第二处 关键词</p><p>末尾标记</p></main>'
    const online = createTestReader({
      artifactDirectory,
      fetchDocument: async () => ({ kind: 'text', requestedUrl, finalUrl, contentType: 'text/html', text }),
    })
    const ctx = { projectDir: '.', additionalDirs: [], abortSignal: activeSignal }
    const first = await createWebFetchTool(online).execute({ url: requestedUrl, pattern: '关键词', max_results: 1 }, ctx)
    assert.ok(!first.isError && first.data.includes('第一处'))
    const url = first.data.match(/webfetch:\/\/\S+/u)?.[0]
    const id = webArtifactId(url)
    assert.equal(url, 'webfetch://1')
    assert.ok(id)
    const file = (await webPageFiles(artifactDirectory)).get(id)
    assert.ok(file)
    const stored = await readFile(join(artifactDirectory, file), 'utf8')
    assert.doesNotMatch(stored, /private_script_body|<p>/)
    assert.match(stored, /末尾标记/)
    const offline = createWebFetchTool(createTestReader({
      artifactDirectory,
      fetchDocument: async () => assert.fail('副本不应请求原网页'),
    }))
    const next = await offline.execute({ url, pattern: '关键词', offset: 2 }, ctx)
    assert.equal(next.isError, false)
    assert.equal(next.data.split('\n')[0], '来源: [变更记录] http://localhost/topic')
    assert.ok(!next.data.includes(requestedUrl))
    const row = Number(next.data.match(/(\d+)\t第二处/u)?.[1])
    assert.ok(row > 100)
    const last = await offline.execute({ url, offset: row }, ctx)
    assert.match(last.data, /第二处 关键词[\s\S]*末尾标记/)
    assert.deepEqual(await readdir(artifactDirectory), [file])
  })

  it('相同来源和正文只存一份，原站更新后旧引用仍能读到原有行', async () => {
    const artifactDirectory = join(root, 'revisions')
    const url = 'https://example.com/site'
    let revision = 'A'
    const reader = createTestReader({
      artifactDirectory, fetchDocument: async () => ({
        kind: 'text', requestedUrl: url, finalUrl: url, contentType: 'text/plain',
        text: revision + '\n' + '中文😀\n'.repeat(35_000) + 'end\n\n',
      }),
    })
    const capture = async () => page(await reader.fetchPage({ url, limit: 1 }, activeSignal)).artifactUrl
    const original = await capture()
    assert.ok(original)
    assert.equal(await capture(), original)
    revision = 'B'
    assert.notEqual(await capture(), original)
    assert.equal((await readdir(artifactDirectory)).length, 2)
    const old = page(await reader.fetchPage({ url: original, limit: 1 }, activeSignal))
    assert.deepEqual(old.lines, ['A'])
    assert.equal(old.totalLines, 35_003)
    const end = page(await reader.fetchPage({ url: original, offset: 35_001 }, activeSignal))
    assert.deepEqual(end.lines, ['中文😀', 'end', ''])
  })

  it('并行抓取按内容分配短编号，重开会话后续号且旧引用不变', async () => {
    const artifactDirectory = join(root, 'concurrent')
    const openReader = () => createTestReader({
      artifactDirectory,
      fetchDocument: async url => ({
        kind: 'text', requestedUrl: url, finalUrl: url, contentType: 'text/plain', text: url + '\n正文'.repeat(105),
      }),
    })
    const a = openReader()
    const b = openReader()
    const capture = async (reader: ReturnType<typeof openReader>, n: number) =>
      page(await reader.fetchPage({ url: 'https://example.com/' + n }, activeSignal)).artifactUrl
    const urls = await Promise.all(Array.from({ length: 24 }, (_, n) => capture(n < 12 ? a : b, n % 12)))
    assert.deepEqual(urls.slice(0, 12), urls.slice(12))
    assert.deepEqual(new Set(urls), new Set(Array.from({ length: 12 }, (_, n) => 'webfetch://' + (n + 1))))
    assert.equal((await readdir(artifactDirectory)).length, 12)
    const reopened = openReader()
    assert.equal(await capture(reopened, 0), urls[0])
    assert.equal(await capture(reopened, 12), 'webfetch://13')
    for (const [n, url] of urls.slice(0, 12).entries()) {
      assert.ok(url)
      assert.deepEqual(page(await reopened.fetchPage({ url, limit: 1 }, activeSignal)).lines, ['https://example.com/' + n])
    }
  })

  it('副本头部字段超限时只交付当次正文，不留下不可读的文件和引用', async t => {
    const artifactDirectory = await mkdtemp(join(root, 'invalid-header-'))
    const warn = t.mock.method(console, 'warn', () => {})
    const tool = createWebFetchTool(createTestReader({
      artifactDirectory,
      fetchDocument: async url => ({
        kind: 'text', requestedUrl: url, finalUrl: url, contentType: 'text/' + 'x'.repeat(200), text: '正文\n'.repeat(120),
      }),
    }))
    const result = await tool.execute({ url: 'https://example.com/', limit: 1 }, {
      projectDir: '.', additionalDirs: [], abortSignal: activeSignal,
    })
    assert.equal(result.isError, false)
    assert.match(result.data, /正文副本保存失败[\s\S]*1\t正文/u)
    assert.doesNotMatch(result.data, /webfetch:\/\//u)
    assert.deepEqual(await readdir(artifactDirectory), [])
    assert.equal(warn.mock.callCount(), 1)
  })

  it('取消副本查找后停止处理已缓冲的行，文件能立即删除', async () => {
    const artifactDirectory = join(root, 'cancel')
    const url = 'https://example.com/news'
    const reader = createTestReader({
      artifactDirectory, fetchDocument: async () => ({
        kind: 'text', requestedUrl: url, finalUrl: url, contentType: 'text/plain', text: '正文\n'.repeat(15_000),
      }),
    })
    const id = webArtifactId(page(await reader.fetchPage({ url }, activeSignal)).artifactUrl)
    assert.ok(id)
    const controller = new AbortController()
    let visited = 0
    await assert.rejects(visitWebArtifact(artifactDirectory, id, controller.signal, () => {
      visited++
      controller.abort()
      return true
    }), { name: 'AbortError' })
    assert.equal(visited, 1)
    const file = (await webPageFiles(artifactDirectory)).get(id)
    assert.ok(file)
    await rm(join(artifactDirectory, file))
  })

  it('副本无法保存时仍交付当前正文和分页提示，不发布无效引用', async t => {
    const artifactDirectory = join(root, 'occupied')
    await writeFile(artifactDirectory, '原有文件')
    const warn = t.mock.method(console, 'warn', () => {})
    const reader = createTestReader({
      artifactDirectory, fetchDocument: async url => ({
        kind: 'text', requestedUrl: url, finalUrl: url, contentType: 'text/plain', text: '正文\n'.repeat(120),
      }),
    })
    const result = await createWebFetchTool(reader).execute({ url: 'https://example.com/news', limit: 1 }, {
      projectDir: '.', additionalDirs: [], abortSignal: activeSignal,
    })
    assert.equal(result.isError, false)
    assert.match(result.data, /正文副本保存失败[\s\S]*1\t正文[\s\S]*offset=2/u)
    assert.doesNotMatch(result.data, /webfetch:\/\/|occupied/u)
    assert.equal(await readFile(artifactDirectory, 'utf8'), '原有文件')
    assert.equal(warn.mock.callCount(), 1)
  })

  it('其它会话或损坏的副本不可读，也不回退到联网请求', async () => {
    let requests = 0
    const offline = (folder: string) => createWebFetchTool(createTestReader({
      artifactDirectory: folder, fetchDocument: async () => { requests++; throw new Error('unexpected request') },
    }))
    const url = 'https://example.com/private'
    const folder = join(root, 'private')
    const online = createTestReader({
      artifactDirectory: folder,
      fetchDocument: async () => ({
        requestedUrl: url, finalUrl: url, contentType: 'text/plain', kind: 'text', text: '秘密\n'.repeat(120),
      }),
    })
    const saved = page(await online.fetchPage({ url }, activeSignal))
    const id = webArtifactId(saved.artifactUrl)
    assert.ok(saved.artifactUrl && id)
    const ctx = { projectDir: '.', additionalDirs: [], abortSignal: activeSignal }
    const read = { url: saved.artifactUrl }
    const other = await offline(join(root, 'other')).execute(read, ctx)
    assert.ok(other.isError && other.data.includes('副本不可用'))
    const file = (await webPageFiles(folder)).get(id)
    assert.ok(file)
    const path = join(folder, file)
    await truncate(path, (await stat(path)).size - 3)
    const incomplete = await offline(folder).execute({ ...read, limit: 1 }, ctx)
    assert.ok(incomplete.isError && incomplete.data.includes('副本不可用'))
    await writeFile(path, '{"requestedUrl":"file:///secret"}\n秘密\n')
    const damaged = await offline(folder).execute(read, ctx)
    assert.ok(damaged.isError && damaged.data.includes('副本不可用'))
    assert.equal(requests, 0)
  })

  it('紧凑 API 响应展开后分页、引用和查找共用行号，保留原始键和值', async () => {
    const url = 'https://api.example.com/repos/demo/branches?per_page=100'
    const body = String.raw`[{"2":"two","1":"one","id":9007199254740993,"name":"dev\u002fmain","id":-0,"scale":1.2300e+19},{}]`
    let requests = 0
    const reader = createTestReader({
      fetchDocument: createWebDocumentFetcher({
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

  it('首次查找仍能搜索超限网页的可读前缀，结果和副本标明截断', async () => {
    const tool = createWebFetchTool(createTestReader({
      fetchDocument: createWebDocumentFetcher({
        fetchImpl: async () => new Response('<p>needle</p>' + ' '.repeat(WEB_DOCUMENT_MAX_BYTES), {
          headers: { 'content-type': 'text/html', 'content-length': String(WEB_DOCUMENT_MAX_BYTES + 13) },
        }),
      }),
    }))
    const ctx = { projectDir: '.', additionalDirs: [], abortSignal: activeSignal }
    const result = await tool.execute({ url: 'https://example.com/api', pattern: 'needle' }, ctx)
    assert.equal(result.isError, false)
    assert.match(result.data, /1\tneedle/)
    assert.match(result.data, /仅查找了已提取的部分/)
    const url = result.data.match(/webfetch:\/\/\S+/u)?.[0]
    assert.ok(url)
    const copy = await tool.execute({ url }, ctx)
    assert.match(copy.data, /1\tneedle/)
    assert.match(copy.data, /末尾已截断/)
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
    assert.equal(found.data.split('\n')[0], `来源: [指南] ${origin}/guide/index.md`)
    assert.ok(!found.data.includes(origin + '/start'))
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

  it('替代 Markdown 转换失败时仍交付 HTML 正文和来源，主动取消不回退', async () => {
    const url = 'https://example.com/guide'
    const alternate = url + '.md'
    const controller = new AbortController()
    let attempts = 0
    const reader = createTestReader({
      fetchDocument: async () => ({
        kind: 'text', requestedUrl: url, finalUrl: url, contentType: 'text/html',
        text: '<head><title>指南</title><link rel="alternate" type="text/markdown" href="guide.md"></head><p>原始正文</p>',
      }),
      fetchLinkedMarkdown: async () => ({
        kind: 'text', requestedUrl: alternate, finalUrl: alternate, contentType: 'text/markdown', text: '# 替代正文',
      }),
      extractDocument: async (document, signal) => {
        if (document.contentType === 'text/html') return extractWebPage(document)
        attempts++
        if (signal === controller.signal) controller.abort()
        throw new Error('worker unavailable')
      },
    })
    const result = page(await reader.fetchPage({ url }, activeSignal))
    assert.equal(result.finalUrl, url)
    assert.equal(result.title, '指南')
    assert.deepEqual(result.lines, ['原始正文'])
    await assert.rejects(reader.findInPage({
      url, patterns: ['原始正文'], offset: 1, maxResults: 1,
    }, controller.signal), { name: 'AbortError' })
    assert.equal(attempts, 2)
  })

  it('替代链接或后续跳转改变文章身份时，读取和查找均引用原文', async () => {
    const url = 'https://example.com/article?id=1'
    const linked = 'https://example.com/article.md?id=1'
    const other = 'https://example.com/other.md'
    for (const href of [linked + '&id=2', linked]) {
      const calls: string[] = []
      const network: WebDocumentFetcherOptions = {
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
        const source = 'pattern' in input ? `来源: ${url}` : `来源: ${url} （L1-L1）`
        assert.equal(result.data.split('\n')[0], source)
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
      artifactDirectory: join(root, 'pdf'),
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
    assert.equal(result.data.split('\n')[1], '来源: [remote.pdf] https://cdn.example.com/remote.pdf')
    assert.ok(!result.data.includes('https://example.com/download'))
    assert.equal(imports, 1)
  })
})

function page(result: WebFetchResponse): WebFetchPageResponse {
  assert.equal(result.kind, 'page')
  if (result.kind !== 'page') throw new Error('期望文本网页结果')
  return result
}
