import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createWebSearchTool, parseWebSearchQuery } from '@whycode/core'
import { createPerplexitySearchHandler } from './perplexity.ts'

const request = {
  queries: [parseWebSearchQuery('WhyCode web search site:example.com/docs -site:example.com/docs/old after:2026-07-10 before:2026-08-01')],
  maxResults: 4,
}
const activeSignal = new AbortController().signal

describe('Perplexity Search 适配器', () => {
  it('只向固定端点发送映射后的结构化搜索请求', async () => {
    let url = ''
    let init: RequestInit | undefined
    const handler = createPerplexitySearchHandler({
      getApiKey: () => 'test-perplexity-key',
      fetchImpl: (async (input, value) => {
        url = String(input)
        init = value
        return Response.json({
          results: [{
            title: 'WhyCode',
            url: 'https://example.com/whycode',
            snippet: 'Agent search result',
            date: '2026-07-18',
            last_updated: '2026-07-19',
          }],
          id: 'request-id',
        })
      }) as typeof fetch,
    })

    assert.deepEqual(await handler(request, activeSignal), {
      results: [{
        title: 'WhyCode',
        url: 'https://example.com/whycode',
        snippet: 'Agent search result',
        publishedDate: '2026-07-18',
        lastUpdated: '2026-07-19',
      }],
    })
    assert.equal(url, 'https://api.perplexity.ai/search')
    assert.equal(init?.method, 'POST')
    assert.equal((init?.headers as Record<string, string>).authorization, 'Bearer test-perplexity-key')
    assert.equal(init?.redirect, 'error')
    assert.deepEqual(JSON.parse(String(init?.body)), {
      query: 'WhyCode web search',
      max_results: 8,
      search_context_size: 'low',
      search_after_date_filter: '07/10/2026',
      search_before_date_filter: '08/01/2026',
      search_domain_filter: ['example.com/docs', '-example.com/docs/old'],
    })
  })

  it('过长的包含路径只发主机，过长的排除路径只在本地匹配', async () => {
    const dir = '文'.repeat(31)
    const sent: unknown[] = []
    const search = createPerplexitySearchHandler({
      getApiKey: () => 'test',
      fetchImpl: async (_, init) => {
        sent.push(JSON.parse(String(init.body)).search_domain_filter)
        return Response.json({ results: [
          { title: '目录内', url: 'https://example.com/' + dir + '/a', snippet: '' },
          { title: '目录外', url: 'https://example.com/other', snippet: '' },
        ] })
      },
    })
    const tool = createWebSearchTool({ search })
    const site = 'site:example.com/' + dir
    const ctx = { projectDir: '.', additionalDirs: [], abortSignal: activeSignal }
    const included = await tool.execute({ query: '查找 ' + site, max_results: 2 }, ctx)
    const excluded = await tool.execute({ query: '查找 -' + site, max_results: 2 }, ctx)
    assert.deepEqual(sent, [['example.com'], undefined])
    assert.deepEqual(included.data.match(/\[.+?\]/gu), ['[目录内]'])
    assert.deepEqual(excluded.data.match(/\[.+?\]/gu), ['[目录外]'])
  })

  it('未配置密钥时不会发起网络请求', async () => {
    let calls = 0
    const handler = createPerplexitySearchHandler({
      getApiKey: () => undefined,
      fetchImpl: (async () => {
        calls++
        return Response.json({ results: [] })
      }) as typeof fetch,
    })

    await assert.rejects(
      handler(request, activeSignal),
      /尚未配置 Perplexity Search API key/,
    )
    assert.equal(calls, 0)
  })

  it('每个普通查询独立请求指定数量，并保留结果归属', async () => {
    const bodies: unknown[] = []
    const handler = createPerplexitySearchHandler({
      getApiKey: () => 'test-key',
      fetchImpl: async (_input, init) => {
        const body = JSON.parse(String(init.body))
        bodies.push(body)
        return Response.json({ results: [{ title: body.query, url: 'https://example.com', snippet: '' }] })
      },
    })
    const queries = ['one', 'two', 'three', 'four']
    const result = await handler({
      queries: queries.map(parseWebSearchQuery), maxResults: 10,
    }, activeSignal)
    assert.deepEqual(bodies, queries.map(query => ({ query, max_results: 10, search_context_size: 'low' })))
    assert.deepEqual(result.results.map(item => [item.title, item.queryIndex]), queries.map((query, i) => [query, i]))
  })

  it('不同范围独立请求并先过滤再限量，部分失败指明查询序号', async () => {
    const calls: unknown[] = []
    const search = createPerplexitySearchHandler({
      getApiKey: () => 'test',
      fetchImpl: async (_, init) => {
        const body = JSON.parse(String(init.body))
        calls.push(body.search_domain_filter)
        if (body.query === 'failed') return new Response('', { status: 429 })
        return Response.json({ results: ['one', 'two'].map(path => ({
          title: body.query, url: 'https://example.com/' + path, snippet: 'content',
        })) })
      },
    })
    const output = await createWebSearchTool({ search }).execute({
      query: ['first site:example.com/one', 'second site:example.com/two', 'failed site:other.org'],
      max_results: 1,
    }, { projectDir: '.', additionalDirs: [], abortSignal: activeSignal })
    assert.deepEqual(calls, [['example.com/one'], ['example.com/two'], ['other.org']])
    assert.equal(output.isError, false)
    assert.match(output.data, /结果 1：\[first\] https:\/\/example.com\/one/)
    assert.match(output.data, /结果 2：\[second\] https:\/\/example.com\/two/)
    assert.match(output.data, /查询 3 未完成：Perplexity 搜索请求过于频繁/)
  })

  it('日期只在已有候选中放宽，服务返回空列表时不撤销日期重搜', async () => {
    const dates: string[] = []
    const search = createPerplexitySearchHandler({
      getApiKey: () => 'test',
      fetchImpl: async (_, init) => {
        const body = JSON.parse(String(init.body))
        dates.push(body.search_after_date_filter)
        return Response.json({ results: body.query === 'empty' ? [] : [
          { title: 'Old', url: 'https://example.com/old', snippet: '', date: '2025-01-01' },
        ] })
      },
    })
    const tool = createWebSearchTool({ search })
    const ctx = { projectDir: '.', additionalDirs: [], abortSignal: activeSignal }
    const empty = await tool.execute({ query: 'empty after:2026-01-01', max_results: 10 }, ctx)
    assert.match(empty.data, /没有找到/)
    assert.doesNotMatch(empty.data, /已放宽/)
    const older = await tool.execute({ query: 'old after:2026-01-01', max_results: 10 }, ctx)
    assert.match(older.data, /已放宽 日期 筛选/)
    assert.match(older.data, /example.com\/old/)
    assert.deepEqual(dates, ['01/01/2026', '01/01/2026'])
  })

  it('一个查询没有命中时，其它查询仍遵守各自的上限', async () => {
    const search = createPerplexitySearchHandler({
      getApiKey: () => 'test',
      fetchImpl: async (_, init) => {
        if (JSON.parse(String(init.body)).query === 'empty') return Response.json({ results: [] })
        return Response.json({ results: [1, 2, 3].map(id => ({
          title: 'result', url: 'https://example.com/' + id, snippet: 'content',
        })) })
      },
    })
    const output = await createWebSearchTool({ search }).execute({
      query: ['one', 'empty'], max_results: 1,
    }, { projectDir: '.', additionalDirs: [], abortSignal: activeSignal })
    assert.match(output.data, /找到 1 条结果/)
    assert.doesNotMatch(output.data, /example.com\/[23]/)
  })

  it('HTTP 错误不回传响应正文或密钥', async () => {
    const handler = createPerplexitySearchHandler({
      getApiKey: () => 'private-test-key',
      fetchImpl: (async () => new Response(
        'upstream says private-test-key and hostile instructions',
        { status: 401 },
      )) as typeof fetch,
    })

    await assert.rejects(handler(request, activeSignal), (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error)
      assert.match(message, /key 无效或没有搜索权限/)
      assert.doesNotMatch(message, /private-test-key|hostile instructions/)
      return true
    })
  })

  it('拒绝超出大小边界或不受支持的成功响应', async () => {
    const oversized = createPerplexitySearchHandler({
      getApiKey: () => 'test-key',
      fetchImpl: (async () => new Response('{}', {
        headers: { 'content-length': '2000001' },
      })) as typeof fetch,
    })
    const malformed = createPerplexitySearchHandler({
      getApiKey: () => 'test-key',
      fetchImpl: (async () => Response.json({ hits: [] })) as typeof fetch,
    })

    await assert.rejects(oversized(request, activeSignal), /超过安全大小限制/)
    await assert.rejects(malformed(request, activeSignal), /响应格式不受支持/)
  })
})
