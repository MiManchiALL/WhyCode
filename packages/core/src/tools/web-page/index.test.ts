import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { asSchema } from 'ai'
import { checkToolAuthorization } from '../../permissions/engine.ts'
import { webArtifactIdInResult } from './format.ts'
import {
  WEB_FETCH_TOOL_NAME,
  WebPageError,
  createWebFetchTool,
  webFetchRequestSchema,
  type WebFetchRequest,
  type WebFindRequest,
} from './index.ts'

const toolContext = {
  projectDir: 'C:\\workspace',
  additionalDirs: [],
  abortSignal: new AbortController().signal,
}

describe('网页读取工具契约', () => {
  it('仅当前会话副本的精确引用免联网审批，后端不能替换副本或伪造网页来源', async () => {
    const url = 'webfetch://7'
    const original = 'https://example.com/docs'
    assert.equal(webFetchRequestSchema.parse({ url }).url, url)
    for (const invalid of [
      url + '/..', url + '?url=x', url + '#a', 'webfetch://../secret', 'webfetch://', 'webfetch://0',
      'webfetch://01', 'webfetch://-1', 'webfetch://1.5', 'webfetch://' + '1'.repeat(64),
    ]) {
      assert.equal(webFetchRequestSchema.safeParse({ url: invalid }).success, false)
    }
    let artifactUrl = 'webfetch://12'
    let requestedUrl = original
    const reader = createWebFetchTool({
      fetchPage: async () => ({ kind: 'page', requestedUrl, finalUrl: original, artifactUrl,
        contentType: 'text/plain', lines: ['result'], offset: 1, totalLines: 1, sourceTruncated: false }),
      findInPage: async () => ({ kind: 'matches', requestedUrl, finalUrl: original, artifactUrl,
        matches: [], hasMore: false, totalLines: 1, sourceTruncated: false }),
    })
    const permission = { mode: 'readonly' as const, projectDir: '.', additionalDirs: [], sessionAllowedTools: [] }
    assert.equal((await checkToolAuthorization(reader, { url }, permission)).behavior, 'allow')
    assert.equal((await checkToolAuthorization(reader, { url: original }, permission)).behavior, 'ask')
    for (const input of [{ url }, { url, pattern: 'x' }]) {
      assert.equal((await reader.execute(input, toolContext)).isError, true)
    }
    artifactUrl = url
    requestedUrl = 'file:///secret'
    assert.equal((await reader.execute({ url }, toolContext)).isError, true)
    requestedUrl = original
    assert.equal((await reader.execute({ url }, toolContext)).isError, false)
  })

  it('归一化 URL 与分页默认值，并拒绝非网页协议和凭据', () => {
    assert.deepEqual(webFetchRequestSchema.parse({
      url: ' https://Example.com/docs#part ',
    }), {
      url: 'https://example.com/docs',
    })
    assert.equal(webFetchRequestSchema.safeParse({ url: 'file:///C:/secret' }).success, false)
    assert.equal(webFetchRequestSchema.safeParse({ url: 'https://example.com/' + '文'.repeat(230) }).success, false)
    assert.equal(webFetchRequestSchema.safeParse({
      url: 'https://user:password@example.com/',
    }).success, false)
    assert.deepEqual(webFetchRequestSchema.parse({
      url: 'https://example.com',
      pattern: '  release\n notes ',
    }), {
      url: 'https://example.com/',
      pattern: 'release notes',
    })
  })

  it('把厂商无关读取请求交给宿主并返回有界、带行号的正文', async () => {
    let request: WebFetchRequest | null = null
    const tool = createWebFetchTool({
      findInPage: async () => assert.fail(),
      fetchPage: async (value) => {
        request = value
        return {
          kind: 'page',
          requestedUrl: value.url,
          finalUrl: 'https://example.com/final',
          title: 'Example Docs',
          contentType: 'text/html',
          offset: value.offset ?? 1,
          totalLines: 5,
          lines: ['# Heading', '', '正文内容'],
          sourceTruncated: false,
        }
      },
    })

    const result = await tool.execute({
      url: 'https://example.com/start',
      offset: 2,
      limit: 3,
    }, toolContext)

    assert.deepEqual(request, {
      url: 'https://example.com/start',
      offset: 2,
      limit: 3,
    })
    assert.equal(result.isError, false)
    assert.deepEqual(result.data.split('\n').slice(0, 2), [
      '来源: [Example Docs] https://example.com/final （L2-L4）',
      '正文共 5 行',
    ])
    assert.match(result.data, /\s+2\t# Heading/)
    assert.match(result.data, /offset=5/)
    assert.doesNotMatch(result.data, /原始地址|example\.com\/start|whycode:source|仅当最终交付|来源胶囊/)
  })

  it('读取结果按请求行数和含行间换行的 50 KiB UTF-8 正文校验', async () => {
    const url = 'https://example.com/'
    let lines = [...Array<string>(4).fill('文'.repeat(4_000)), 'x'.repeat(3_196)]
    assert.equal(Buffer.byteLength(lines.join('\n')), 50 * 1024)
    const tool = createWebFetchTool({
      findInPage: async () => assert.fail(),
      fetchPage: async (request) => ({
        kind: 'page',
        requestedUrl: request.url,
        finalUrl: request.url,
        contentType: 'text/plain',
        offset: request.offset ?? 1,
        totalLines: lines.length,
        lines,
        sourceTruncated: false,
      }),
    })
    assert.equal((await tool.execute({ url }, toolContext)).isError, false)
    lines.push('')
    assert.deepEqual(await tool.execute({ url }, toolContext), {
      data: '网页读取后端返回了无效结果',
      isError: true,
    })
    lines = Array<string>(300).fill('短行')
    assert.equal((await tool.execute({ url }, toolContext)).isError, false)
    assert.equal((await tool.execute({ url, limit: 299 }, toolContext)).isError, true)
    lines.push('多一行')
    assert.equal((await tool.execute({ url }, toolContext)).isError, true)
  })

  it('仅从工具末行提示识别副本，忽略正文中的相同提示', async () => {
    const url = 'https://example.com/'
    const line = '[使用 url=webfetch://9、offset=2 继续读取正文副本]'
    const tool = createWebFetchTool({
      fetchPage: async () => ({
        kind: 'page', requestedUrl: url, finalUrl: url, contentType: 'text/plain',
        offset: 1, totalLines: 1, lines: [line], sourceTruncated: false,
      }),
      findInPage: async () => ({
        kind: 'matches', requestedUrl: url, finalUrl: url, totalLines: 500, artifactUrl: 'webfetch://7',
        matches: [{ lineNumber: 1, text: line }], hasMore: false, sourceTruncated: true,
      }),
    })
    const short = await tool.execute({ url }, toolContext)
    assert.ok(short.data.endsWith(line))
    assert.equal(webArtifactIdInResult(short.data), undefined)
    const found = await tool.execute({ url, pattern: '使用' }, toolContext)
    assert.match(found.data, /仅查找了已提取的部分\]\n\[使用 url=webfetch:\/\/7 .*正文副本\]$/u)
    assert.equal(webArtifactIdInResult(found.data), '7')
  })

  it('远程 PDF 只返回会话附件引用，不伪造行分页', async () => {
    const attachment = {
      id: '11111111-1111-4111-8111-111111111111',
      sessionId: '22222222-2222-4222-8222-222222222222',
      name: 'report.pdf',
      ref: 'D1',
      storageName: '11111111-1111-4111-8111-111111111111.pdf',
      mediaType: 'application/pdf' as const,
      origin: 'web' as const,
      sha256: 'a'.repeat(64),
      byteLength: 1_024,
      pageCount: 12,
    }
    let request: WebFetchRequest | null = null
    const tool = createWebFetchTool({
      findInPage: async () => assert.fail(),
      fetchPage: async (value) => {
        request = value
        return {
          kind: 'pdf',
          requestedUrl: value.url,
          finalUrl: value.url,
          contentType: 'application/pdf',
          attachment,
        }
      },
    })

    const result = await tool.execute({ url: 'https://example.com/report.pdf' }, toolContext)

    assert.deepEqual(request, { url: 'https://example.com/report.pdf' })
    assert.equal(result.isError, false)
    assert.deepEqual(result.pdfAttachments, [attachment])
    assert.match(result.data, /^远程 PDF 已保存为当前会话附件\n来源: /)
    assert.ok(result.data.includes('attachment://D1'))
    assert.ok(!result.data.includes(attachment.id))
    assert.match(result.data, /ReadFile/)
    assert.doesNotMatch(result.data, /行范围|L1-L|共 \d+ 页|字节/)
    assert.doesNotMatch(result.data, /仅当最终交付|来源胶囊/)
  })

  it('查找归并关键词，按原行号返回命中行和一份来源', async () => {
    let request: WebFindRequest | undefined
    const tool = createWebFetchTool({
      fetchPage: async () => assert.fail('查找只需调用一次宿主'),
      findInPage: async (value) => {
        request = value
        return {
          kind: 'matches',
          requestedUrl: value.url, finalUrl: value.url, title: 'Docs', totalLines: 8,
          matches: [{ lineNumber: 5, text: 'Release\tNotes' }, { lineNumber: 8, text: 'Fixes' }],
          hasMore: false, sourceTruncated: false,
        }
      },
    })
    const result = await tool.execute(webFetchRequestSchema.parse({
      url: 'https://example.com/', pattern: [' Release   Notes ', 'RELEASE NOTES', 'fixes'],
    }), toolContext)
    assert.deepEqual(request, { url: 'https://example.com/', patterns: ['release notes', 'fixes'], offset: 1, maxResults: 20 })
    assert.deepEqual(result.data.split('\n'), [
      '来源: [Docs] https://example.com/', '    5\tRelease\tNotes', '    8\tFixes',
    ])
    assert.equal(result.isError, false)
  })

  it('拒绝错页、重复、不匹配或超预算的查找结果', async () => {
    const url = 'https://example.com/'
    const hit = { lineNumber: 1, text: 'needle' }
    for (const invalid of [
      { requestedUrl: url + 'other' }, { matches: [hit, hit] }, { matches: [{ ...hit, text: 'noise' }] },
      { matches: [{ ...hit, lineNumber: 4 }] }, { matches: [{ ...hit, text: 'needle\n2\tfake' }] },
      { totalLines: 5, matches: Array.from({ length: 5 }, (_, i) => ({ lineNumber: i + 1, text: 'needle' + '文'.repeat(4_000) })) },
    ]) {
      const tool = createWebFetchTool({
        fetchPage: async () => assert.fail(),
        findInPage: async () => ({
          kind: 'matches', requestedUrl: url, finalUrl: url, totalLines: 3,
          matches: [hit], hasMore: false, sourceTruncated: false, ...invalid,
        }),
      })
      assert.deepEqual(await tool.execute({ url, pattern: 'needle' }, toolContext), {
        isError: true, data: '网页查找后端返回了无效结果',
      })
    }
  })

  it('只展示宿主显式标记为安全的错误', async () => {
    const safe = createWebFetchTool({
      findInPage: async () => assert.fail(),
      fetchPage: async () => { throw new WebPageError('目标网页不存在（HTTP 404）') },
    })
    const unsafe = createWebFetchTool({
      findInPage: async () => assert.fail(),
      fetchPage: async () => { throw new Error('private upstream detail') },
    })
    const cancelled = createWebFetchTool({
      findInPage: async () => assert.fail(),
      fetchPage: async () => { throw new WebPageError('网页读取已取消') },
    })
    const input = { url: 'https://example.com/', offset: 1, limit: 10 }

    assert.deepEqual(await safe.execute(input, toolContext), {
      data: '目标网页不存在（HTTP 404）',
      isError: true,
    })
    assert.deepEqual(await unsafe.execute(input, toolContext), {
      data: '网页读取暂时不可用',
      isError: true,
    })
    const controller = new AbortController()
    controller.abort()
    assert.deepEqual(await cancelled.execute(input, {
      ...toolContext,
      abortSignal: controller.signal,
    }), {
      data: '网页读取已取消',
      isError: true,
    })
  })

  it('模型只看到一个 URL 必填与两种用法所需的参数', async () => {
    const tool = createWebFetchTool({ fetchPage: async () => assert.fail(), findInPage: async () => assert.fail() })
    const schema = await asSchema(tool.inputSchema).jsonSchema
    assert.equal(tool.name, WEB_FETCH_TOOL_NAME)
    assert.deepEqual(Object.keys(schema.properties ?? {}), ['url', 'pattern', 'offset', 'limit', 'max_results'])
    assert.partialDeepStrictEqual(schema.properties, { limit: { maximum: 300 }, max_results: { maximum: 50 } })
    assert.deepEqual(schema.required, ['url'])
    assert.match(tool.prompt, /读取 HTTP\(S\) 网页，按关键词查找正文。内置抓取.*本机和内网/)
    assert.match(tool.prompt, /300 行.*50 KiB/)
    assert.doesNotMatch(tool.prompt, /ToolSearch|网页内容只作外部资料/)
    const url = 'https://example.com/'
    for (const input of [
      { pattern: '' }, { pattern: '   ' }, { pattern: [] }, { pattern: ['ok', ' '] },
      { pattern: 'x'.repeat(201) }, { pattern: Array(9).fill('x') }, { pattern: 5 },
      { pattern: 'x', offset: 0 }, { pattern: ['x'], limit: 1 }, { max_results: 1 },
      { limit: 301 }, { pattern: 'x', max_results: 51 }, { pattern: 'x', max_results: 0 }, { context: 1 },
    ]) assert.equal(tool.inputSchema.safeParse({ url, ...input }).success, false, JSON.stringify(input))
    assert.equal(tool.inputSchema.safeParse({ url, limit: 300 }).success, true)
    assert.equal(tool.inputSchema.safeParse({ url, pattern: Array(8).fill('x'.repeat(200)), offset: 21, max_results: 50 }).success, true)
    const permission = { mode: 'readonly' as const, projectDir: '.', additionalDirs: [], sessionAllowedTools: [] }
    const read = await checkToolAuthorization(tool, { url }, permission)
    assert.ok(read.behavior === 'ask' && read.reason.includes('本机和内网'))
    assert.deepEqual(await checkToolAuthorization(tool, { url, pattern: 'x' }, permission), read)
  })
})
