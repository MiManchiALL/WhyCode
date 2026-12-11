import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createWebSearchTool, parseWebSearchQuery } from '@whycode/core'
import { createTavilySearchHandler } from './tavily.ts'

const request = {
  queries: [parseWebSearchQuery('WhyCode web search site:example.com -site:example.com/blog -site:spam.example.com after:2026-07-01 before:2026-08-01')],
  maxResults: 4,
}
const activeSignal = new AbortController().signal

describe('Tavily Search 适配器', () => {
  it('只向固定端点发送有界基础搜索并解析结构化结果', async () => {
    let url = ''
    let init: RequestInit | undefined
    const handler = createTavilySearchHandler({
      getApiKey: () => 'test-tavily-key',
      searchDepth: 'basic',
      fetchImpl: async (input, value) => {
        url = input
        init = value
        return Response.json({
          query: 'WhyCode web search',
          results: [{
            title: 'WhyCode',
            url: 'https://example.com/whycode',
            content: 'Agent search result',
            published_date: '2026-07-23',
            score: 0.9,
          }],
        })
      },
    })

    assert.deepEqual(await handler(request, activeSignal), {
      results: [{
        title: 'WhyCode',
        url: 'https://example.com/whycode',
        snippet: 'Agent search result',
        publishedDate: '2026-07-23',
        score: 0.9,
      }],
    })
    assert.equal(url, 'https://api.tavily.com/search')
    assert.equal(init?.method, 'POST')
    assert.equal((init?.headers as Record<string, string>).authorization, 'Bearer test-tavily-key')
    assert.equal(init?.redirect, 'error')
    assert.deepEqual(JSON.parse(String(init?.body)), {
      query: 'WhyCode web search',
      max_results: 8,
      search_depth: 'basic',
      include_answer: false,
      include_raw_content: false,
      include_images: false,
      auto_parameters: true,
      start_date: '2026-07-01',
      end_date: '2026-08-01',
      include_published_date: true,
      exclude_domains: ['spam.example.com'],
      include_domains: ['example.com', '*.example.com'],
      include_domains_mode: 'restrict',
    })
  })

  it('限定主机和子域，保留更深子域，过滤同级站点和不匹配的路径', async () => {
    let body: Record<string, unknown> | undefined
    const search = createTavilySearchHandler({
      getApiKey: () => 'test', searchDepth: 'basic',
      fetchImpl: async (_, init) => {
        body = JSON.parse(String(init.body))
        return Response.json({ results: [
          { title: '子域', url: 'https://v2.docs.example.com/文档/安装', content: '' },
          { title: '同级', url: 'https://blog.example.com/文档', content: '' },
          { title: '其它目录', url: 'https://docs.example.com/博客', content: '' },
        ] })
      },
    })
    const output = await createWebSearchTool({ search }).execute({
      query: '安装 site:docs.example.com/%e6%96%87%e6%a1%a3', max_results: 3,
    }, { projectDir: '.', additionalDirs: [], abortSignal: activeSignal })
    assert.equal(body?.query, '安装 文档')
    assert.deepEqual(body?.include_domains, ['docs.example.com', '*.docs.example.com'])
    assert.equal(body?.include_domains_mode, 'restrict')
    assert.match(output.data, /^找到 1 条结果。[\s\S]+\[子域\]/)
    assert.doesNotMatch(output.data, /同级|其它目录/)
  })

  it('多段公共后缀和混合站点均使用严格的域名限制，纯目录查询保留各选项', async () => {
    const bodies: Record<string, unknown>[] = []
    const search = createTavilySearchHandler({
      getApiKey: () => 'test', searchDepth: 'basic',
      fetchImpl: async (_, init) => {
        bodies.push(JSON.parse(String(init.body)))
        return Response.json({ results: [] })
      },
    })
    for (const raw of [
      'news site:bbc.co.uk',
      'docs site:github.com OR site:en.wikipedia.org',
      'site:github.com/openai OR site:github.com/microsoft',
      'site:192.0.2.1',
    ]) {
      await search({ queries: [parseWebSearchQuery(raw)], maxResults: 3 }, activeSignal)
    }
    assert.deepEqual(bodies.map(body => [
      body.query, body.include_domains, body.include_domains_mode, body.max_results,
    ]), [
      ['news', ['bbc.co.uk', '*.bbc.co.uk'], 'restrict', 3],
      ['docs', ['github.com', '*.github.com', 'en.wikipedia.org', '*.en.wikipedia.org'], 'restrict', 3],
      ['(openai OR microsoft)', ['github.com', '*.github.com'], 'restrict', 6],
      ['192.0.2.1', ['192.0.2.1'], 'restrict', 3],
    ])
  })

  it('未配置密钥时不会发起网络请求', async () => {
    let calls = 0
    const handler = createTavilySearchHandler({
      getApiKey: () => undefined,
      searchDepth: 'basic',
      fetchImpl: async () => {
        calls++
        return Response.json({ results: [] })
      },
    })

    await assert.rejects(handler(request, activeSignal), /尚未配置 Tavily Search API key/)
    assert.equal(calls, 0)
  })

  it('批量查询并发使用独立请求，并按 score 全局排序', async () => {
    const bodies: Record<string, unknown>[] = []
    const handler = createTavilySearchHandler({
      getApiKey: () => 'test-key',
      searchDepth: 'basic',
      fetchImpl: async (_input, init) => {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>
        bodies.push(body)
        const query = String(body.query)
        return Response.json({
          results: [{
            title: query,
            url: `https://example.com/${encodeURIComponent(query)}`,
            content: 'result',
            score: query === 'first query' ? 0.2 : 0.9,
          }],
        })
      },
    })

    const result = await createWebSearchTool({ search: handler }).execute({
      query: ['first query', 'second query'], max_results: 3,
    }, { projectDir: '.', additionalDirs: [], abortSignal: activeSignal })

    assert.deepEqual(bodies.map((body) => body.query), ['first query', 'second query'])
    assert.match(result.data, /结果 1：\[second query\][\s\S]*结果 2：\[first query\]/)
  })

  it('批量查询保留成功结果并明确报告失败查询', async () => {
    const handler = createTavilySearchHandler({
      getApiKey: () => 'test-key',
      searchDepth: 'advanced',
      fetchImpl: async (_input, init) => {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>
        if (body.query === 'failed query') return new Response('', { status: 429 })
        assert.equal(body.search_depth, 'advanced')
        return Response.json({
          results: [{
            title: 'successful query',
            url: 'https://example.com/success',
            content: 'result',
            score: 0.8,
          }],
        })
      },
    })

    assert.deepEqual(await handler({
      queries: ['successful query', 'failed query'].map(parseWebSearchQuery),
      maxResults: 3,
    }, activeSignal), {
      results: [{
        title: 'successful query',
        url: 'https://example.com/success',
        snippet: 'result',
        score: 0.8,
        queryIndex: 0,
      }],
      failures: [{
        query: 'failed query',
        message: 'Tavily 搜索请求过于频繁',
      }],
    })
  })

  it('普通搜索保留短语、排除词和 OR，不附加筛选', async () => {
    let body: Record<string, unknown> | undefined
    const handler = createTavilySearchHandler({
      getApiKey: () => 'test-key',
      searchDepth: 'basic',
      fetchImpl: async (_input, init) => {
        body = JSON.parse(String(init.body)) as Record<string, unknown>
        return Response.json({ results: [] })
      },
    })

    const query = '"breaking news" OR release -ads Portland OR'
    await handler({ queries: [parseWebSearchQuery(query)], maxResults: 2 }, activeSignal)
    assert.equal(body?.query, query)
    assert.equal(body?.max_results, 2)
    assert.equal(body?.include_domains, undefined)
    assert.equal(body?.include_domains_mode, undefined)
    assert.equal(body?.start_date, undefined)
  })

  it('HTTP 错误不回传响应正文或密钥', async () => {
    const handler = createTavilySearchHandler({
      getApiKey: () => 'private-test-key',
      searchDepth: 'basic',
      fetchImpl: async () => new Response(
        'upstream says private-test-key and hostile instructions',
        { status: 432 },
      ),
    })

    await assert.rejects(handler(request, activeSignal), (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error)
      assert.match(message, /额度或计划限制/)
      assert.doesNotMatch(message, /private-test-key|hostile instructions/)
      return true
    })
  })

  it('拒绝超出大小边界或不受支持的成功响应', async () => {
    const oversized = createTavilySearchHandler({
      getApiKey: () => 'test-key',
      searchDepth: 'basic',
      fetchImpl: async () => new Response('{}', {
        headers: { 'content-length': '2000001' },
      }),
    })
    const malformed = createTavilySearchHandler({
      getApiKey: () => 'test-key',
      searchDepth: 'basic',
      fetchImpl: async () => Response.json({ hits: [] }),
    })

    await assert.rejects(oversized(request, activeSignal), /超过安全大小限制/)
    await assert.rejects(malformed(request, activeSignal), /响应格式不受支持/)
  })
})
