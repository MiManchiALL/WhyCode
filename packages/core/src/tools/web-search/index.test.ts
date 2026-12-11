import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  WEB_SEARCH_MAX_SNIPPET_CHARS,
  WebSearchError,
  createWebSearchTool,
  webSearchRequestSchema,
} from './index.ts'

const toolContext = {
  projectDir: 'C:\\workspace',
  additionalDirs: [],
  abortSignal: new AbortController().signal,
}

describe('WebSearch 工具契约', () => {
  it('归一化查询，默认六条并限制每次查询为一到十条', () => {
    assert.deepEqual(webSearchRequestSchema.parse({
      query: '  WhyCode\nweb search  ',
    }), {
      query: 'WhyCode web search',
      max_results: 6,
    })
    for (const max_results of [0, 11, 1.5]) {
      assert.equal(webSearchRequestSchema.safeParse({ query: 'test', max_results }).success, false)
    }
    assert.equal(webSearchRequestSchema.safeParse({
      query: 'test',
      domains: ['example.com'],
    }).success, false)
    assert.deepEqual(webSearchRequestSchema.parse({
      query: [' first\nquery ', ' second query '],
    }).query, ['first query', 'second query'])
    assert.equal(webSearchRequestSchema.safeParse({
      query: ['same query', 'same query'],
    }).success, false)
  })

  it('把厂商无关输入交给宿主并输出可引用的有界结果', async () => {
    const tool = createWebSearchTool({
      search: async (value) => {
        assert.equal(value.maxResults, 3)
        assert.equal(value.queries[0]?.text, 'WhyCode')
        return {
          results: [
            {
              title: '  官方\n文档  ',
              url: 'https://example.com/docs',
              snippet: 'A'.repeat(WEB_SEARCH_MAX_SNIPPET_CHARS + 20),
              publishedDate: '2026-07-19',
            },
            {
              title: '无效来源',
              url: 'file:///C:/secret.txt',
              snippet: '不能进入结果',
            },
            {
              title: '重复来源',
              url: 'https://example.com/docs#section',
              snippet: '不应重复进入结果',
            },
          ],
        }
      },
    })

    const result = await tool.execute({
      query: 'WhyCode site:example.com',
      max_results: 3,
    }, toolContext)

    assert.equal(result.isError, false)
    assert.match(result.data, /^找到 1 条结果。\n\n结果 1：\[官方 文档\] https:\/\/example\.com\/docs\n/)
    assert.doesNotMatch(result.data, /WhyCode site:/)
    assert.doesNotMatch(result.data, /\[S1\]|whycode:source/)
    assert.doesNotMatch(result.data, /仅当最终交付|来源胶囊/)
    assert.doesNotMatch(result.data, /file:\/\/|不能进入结果/)
    assert.doesNotMatch(result.data, /重复来源|不应重复进入结果/)
    assert.equal(result.data.includes('A'.repeat(WEB_SEARCH_MAX_SNIPPET_CHARS + 1)), false)
  })

  it('按域名和完整路径段筛选，支持子域、多个来源、排除目录和 URL 条件', async () => {
    const urls = [
      'github.com/org/repo-fork/issues/1',
      'notgithub.com/org/repo/issues/2',
      'github.com.evil.org/org/repo/issues/3',
      'github.com/org/repo/issues/archive/4',
      'github.com/org/repo/pulls/5',
      'github.com/org/repo/issues/6?preview=true',
      'github.com/org/repo/issues/7',
      'sub.example.org/issues/8',
    ]
    const tool = createWebSearchTool({ search: async () => ({
      results: urls.map(url => ({ title: 'link', url: 'https://' + url, snippet: '' })),
    }) })
    const output = await tool.execute({
      query: 'fix (site:https://GitHub.com/org/repo/ OR site:example.org) -site:github.com/org/repo/issues/archive inurl:/issues/ -inurl:preview',
      max_results: 2,
    }, toolContext)
    assert.deepEqual(output.data.match(/https:\/\/[^\s]+$/gmu), [
      'https://github.com/org/repo/issues/7', 'https://sub.example.org/issues/8',
    ])
  })

  it('OR 组内匹配任一，独立 URL 和标题条件仍须满足', async () => {
    const tool = createWebSearchTool({ search: async () => ({ results: [
        { title: 'Release Notes', url: 'https://example.com/docs/foo', snippet: '' },
        { title: 'Changes', url: 'https://example.com/docs/bar', snippet: '' },
        { title: 'Other', url: 'https://example.com/docs/foo/bar', snippet: '' },
        { title: 'Changes', url: 'https://example.com/bar', snippet: '' },
        { title: 'Changes', url: 'https://example.com/docs/baz', snippet: '' },
    ] }) })
    const result = await tool.execute({
      query: 'x (inurl:foo OR inurl:bar) inurl:docs intitle:"release notes" OR intitle:changes',
      max_results: 10,
    }, toolContext)
    assert.equal(result.isError, false)
    assert.deepEqual(result.data.match(/https:\/\/\S+/gu), [
      'https://example.com/docs/foo', 'https://example.com/docs/bar',
    ])
    assert.doesNotMatch(result.data, /已放宽/)
  })

  it('同类 OR 可跨括号，组外的 URL 条件仍须满足', async () => {
    const paths = ['v2/api', 'v2/guide', 'v2/help', 'v2/news', 'v1/api']
    const tool = createWebSearchTool({ search: async () => ({
      results: paths.map(path => ({ title: path, url: 'https://example.com/' + path, snippet: '' })),
    }) })
    for (const group of [
      '(inurl:api OR inurl:guide) OR inurl:help',
      'inurl:api OR (inurl:guide OR inurl:help)',
      '((inurl:api OR inurl:guide) OR (inurl:help))',
    ]) {
      const result = await tool.execute({ query: 'docs ' + group + ' inurl:/v2/', max_results: 5 }, toolContext)
      assert.equal(result.isError, false)
      assert.deepEqual(result.data.match(/\[v\d\/\w+\]/gu), ['[v2/api]', '[v2/guide]', '[v2/help]'])
    }
  })

  it('无法表达的混合 OR 提示拆分查询，避免静默改成同时满足', async () => {
    const tool = createWebSearchTool({ search: async () => assert.fail('无效查询不应发送') })
    for (const query of ['x inurl:foo OR intitle:bar', 'x (inurl:docs inurl:api) OR inurl:help']) {
      const result = await tool.execute({ query, max_results: 10 }, toolContext)
      assert.equal(result.isError, true)
      assert.match(result.data, /拆成独立查询/)
    }
  })

  it('区分分组、引号和路径内的字面括号', async () => {
    const tool = createWebSearchTool({ search: async () => ({ results: [
      { title: '版本', url: 'https://example.com/release%20(stable)', snippet: '' },
      { title: '百科', url: 'https://example.org/wiki/Function_(mathematics)', snippet: '' },
      { title: '其它', url: 'https://example.org/wiki/Function_(analysis)', snippet: '' },
    ] }) })
    const quoted = await tool.execute({ query: 'x (inurl:foo OR inurl:"release (stable)")', max_results: 5 }, toolContext)
    assert.deepEqual(quoted.data.match(/\[.+?\]/gu), ['[版本]'])
    const scoped = await tool.execute({
      query: 'x (site:other.org OR site:example.org/wiki/Function_(mathematics))', max_results: 5,
    }, toolContext)
    assert.deepEqual(scoped.data.match(/\[.+?\]/gu), ['[百科]'])
  })

  it('允许路径含 @，仍拒绝主机前的用户信息', async () => {
    let calls = 0
    const tool = createWebSearchTool({ search: async () => {
      calls++
      return { results: [
        { title: '作者', url: 'https://youtube.com/@artist/videos', snippet: '' },
        { title: '包', url: 'https://npmjs.com/package/@openai/agents', snippet: '' },
      ] }
    } })
    const scope = 'site:youtube.com/@artist site:npmjs.com/package/@openai/agents'
    const included = await tool.execute({ query: 'x ' + scope, max_results: 5 }, toolContext)
    assert.deepEqual(included.data.match(/\[.+?\]/gu), ['[作者]', '[包]'])
    const excluded = await tool.execute({ query: 'x -site:youtube.com/@artist', max_results: 5 }, toolContext)
    assert.deepEqual(excluded.data.match(/\[.+?\]/gu), ['[包]'])
    for (const host of ['user:pass@example.org', '@example.org']) {
      const result = await tool.execute({ query: 'x site:' + host, max_results: 2 }, toolContext)
      assert.equal(result.isError, true)
    }
    assert.equal(calls, 2)
  })

  it('inurl 包含和排除一致匹配方括号的字面或编码写法', async () => {
    const tool = createWebSearchTool({ search: async () => ({ results: [
      { title: '字面', url: 'https://example.com/search?tags[]=api', snippet: '' },
      { title: '编码', url: 'https://example.com/search?tags%5B%5D=docs', snippet: '' },
      { title: '无关', url: 'https://example.com/search?tags=api', snippet: '' },
    ] }) })
    for (const term of ['tags[]', 'tags%5b%5d']) {
      const included = await tool.execute({ query: 'x inurl:' + term, max_results: 5 }, toolContext)
      assert.match(included.data, /找到 2 条结果/)
      assert.doesNotMatch(included.data, /无关/)
      const excluded = await tool.execute({ query: 'x -inurl:' + term, max_results: 5 }, toolContext)
      assert.match(excluded.data, /找到 1 条结果[\s\S]*无关/)
    }
  })

  it('严格范围没有命中时返回空结果，引号里的 site: 只作为搜索词', async () => {
    const tool = createWebSearchTool({ search: async () => ({
      results: [{ title: 'link', url: 'https://elsewhere.org/', snippet: '' }],
    }) })
    const scoped = await tool.execute({ query: 'fix site:example.com', max_results: 1 }, toolContext)
    assert.equal(scoped.isError, false)
    assert.match(scoped.data, /没有找到/)
    assert.doesNotMatch(scoped.data, /elsewhere/)
    const literal = await tool.execute({ query: '"fix site:example.com"', max_results: 1 }, toolContext)
    assert.match(literal.data, /elsewhere/)
  })

  it('中文目录和 URL 片段可匹配编码后的地址', async () => {
    const tool = createWebSearchTool({ search: async () => ({ results: [
      { title: '保留', url: 'https://example.com/文档/说明', snippet: '' },
      { title: '排除', url: 'https://example.com/文档/说明/旧版', snippet: '' },
    ] }) })
    const output = await tool.execute({
      query: '安装 site:example.com/文档 inurl:说明 -inurl:%E6%97%A7%E7%89%88', max_results: 10,
    }, toolContext)
    assert.match(output.data, /\[保留\]/)
    assert.doesNotMatch(output.data, /\[排除\]/)
  })

  it('站点包含和排除忽略转义字节大小写，保留普通路径大小写和编码斜杠', async () => {
    const paths = ['文档/API%2Fv1', '文档/api%2Fv1', '文档/API/v1', '%e6%96%87%e6%a1%a3/API%2fv1/page']
    const tool = createWebSearchTool({ search: async () => ({
      results: paths.map((path, index) => ({ title: String(index), url: 'https://example.com/' + path, snippet: '' })),
    }) })
    const site = 'site:example.com/%e6%96%87%e6%a1%a3/API%2fv1'
    const included = await tool.execute({ query: 'x ' + site, max_results: 10 }, toolContext)
    const excluded = await tool.execute({ query: 'x -' + site, max_results: 10 }, toolContext)
    assert.deepEqual(included.data.match(/\[\d\]/gu), ['[0]', '[3]'])
    assert.deepEqual(excluded.data.match(/\[\d\]/gu), ['[1]', '[2]'])
  })

  it('优先匹配标题、文件后缀和日期，保留未知日期，放宽时告知模型且仍遵守站点限制', async () => {
    const tool = createWebSearchTool({ search: async () => ({ results: [
      { title: 'Release Notes', url: 'https://example.com/1.pdf?download', snippet: '', publishedDate: '2026-01-01' },
      { title: 'Release Notes', url: 'https://example.com/2.pdf', snippet: '', publishedDate: '2026-02-01' },
      { title: 'Release Notes', url: 'https://example.com/3.pdf', snippet: '' },
      { title: 'Blog', url: 'https://example.com/4.pdf', snippet: '' },
      { title: 'Release Notes', url: 'https://example.com/5.html', snippet: '' },
      { title: 'Other', url: 'https://elsewhere.org/6.zip', snippet: '' },
    ] }) })
    const output = await tool.execute({
      query: 'app site:example.com intitle:"release notes" filetype:pdf after:2026-01-01 before:2026-02-01',
      max_results: 10,
    }, toolContext)
    assert.match(output.data, /example.com\/1.pdf/)
    assert.match(output.data, /example.com\/3.pdf/)
    assert.doesNotMatch(output.data, /已放宽|example.com\/[245]|elsewhere/)
    const relaxed = await tool.execute({
      query: 'app site:example.com intitle:other filetype:zip', max_results: 10,
    }, toolContext)
    assert.match(relaxed.data, /已放宽 intitle:、filetype:/)
    assert.doesNotMatch(relaxed.data, /elsewhere/)
  })

  it('无效筛选直接提示，不静默扩大范围或发送请求', async () => {
    let calls = 0
    const tool = createWebSearchTool({ search: async () => { calls++; return { results: [] } } })
    for (const query of ['x site:', 'x site:https://', 'x after:2026-02-30', 'x after:2026-11-01 before:2026-09-01']) {
      const output = await tool.execute({ query, max_results: 10 }, toolContext)
      assert.equal(output.isError, true)
    }
    assert.equal(calls, 0)
  })

  it('使用完整标题筛选，只在展示时限长', async () => {
    const tool = createWebSearchTool({ search: async () => ({ results: [
      { title: '没有命中', url: 'https://example.com/1', snippet: '' },
      { title: '文'.repeat(301) + 'needle', url: 'https://example.com/2', snippet: '' },
    ] }) })
    const result = await tool.execute({ query: 'doc intitle:needle', max_results: 1 }, toolContext)
    assert.match(result.data, /\[文{300}\] https:\/\/example.com\/2/)
    assert.doesNotMatch(result.data, /已放宽|needle|没有命中/)
  })

  it('四个查询各自限量，默认可返回 24 条，显式取十条可返回 40 条', async () => {
    const query = ['one', 'two', 'three', 'four']
    const tool = createWebSearchTool({
      search: async ({ queries }) => ({
        results: queries.flatMap(({ raw }, queryIndex) => Array.from({ length: 12 }, (_, i) => ({
          queryIndex, title: raw, url: `https://example.com/${raw}/${i}`, snippet: '',
        }))),
      }),
    })
    for (const max_results of [undefined, 1, 10]) {
      const output = await tool.execute(webSearchRequestSchema.parse({ query, max_results }), toolContext)
      assert.equal(output.isError, false)
      for (const term of query) assert.equal(output.data.split(`[${term}]`).length - 1, max_results ?? 6)
    }
  })

  it('批量查询保留成功来源并明确展示部分失败', async () => {
    const tool = createWebSearchTool({
      search: async () => ({
        results: [{
          title: '成功来源',
          queryIndex: 0,
          url: 'https://example.com/result',
          snippet: 'available result',
        }],
        failures: [{
          query: 'failed query',
          message: '搜索请求过于频繁',
        }],
      }),
    })

    const result = await tool.execute({
      query: ['successful query', 'failed query'],
      max_results: 3,
    }, toolContext)

    assert.equal(result.isError, false)
    assert.match(result.data, /^找到 1 条结果。/)
    assert.match(result.data, /查询 2 未完成：搜索请求过于频繁/)
    assert.doesNotMatch(result.data, /successful query|failed query/)
    assert.match(result.data, /^结果 1：\[成功来源\] https:\/\/example\.com\/result$/m)
    assert.doesNotMatch(result.data, /仅当最终交付|来源胶囊/)
  })

  it('解析失败只跳过对应查询，放宽和后端失败均指向原始序号', async () => {
    const invalid = 'x (inurl:docs site:example.com) OR (site:other.org inurl:guide)'
    const good = 'first site:docs.example.org intitle:needle'
    const failed = 'last site:other.org'
    const input = webSearchRequestSchema.parse({ query: [invalid, good, good, failed] })
    const tool = createWebSearchTool({ search: async ({ queries }) => {
      assert.deepEqual(queries.map(query => query.raw), [good, failed])
      return {
        results: [{ queryIndex: 0, title: 'Doc', url: 'https://docs.example.org/a', snippet: 'text' }],
        failures: [{ query: failed, message: '搜索服务超时' }],
      }
    } })
    const result = await tool.execute(input, toolContext)
    assert.equal(result.isError, false)
    assert.match(result.data, /^找到 1 条结果。/)
    assert.match(result.data, /查询 1 未完成：.*拆成独立查询/)
    assert.match(result.data, /查询 2 已放宽 intitle:/)
    assert.match(result.data, /查询 4 未完成：搜索服务超时/)
    assert.match(result.data, /\[Doc\] https:\/\/docs.example.org\/a/)
    for (const raw of input.query) assert.ok(!result.data.includes(raw))
  })

  it('全部查询失败会返回错误，成功但无结果的查询不算失败', async () => {
    let calls = 0
    const tool = createWebSearchTool({ search: async () => {
      calls++
      return { results: [] }
    } })
    const invalid = await tool.execute({ query: ['x site:', 'z after:never'], max_results: 3 }, toolContext)
    assert.equal(invalid.isError, true)
    assert.match(invalid.data, /查询 1 未完成：.*\n查询 2 未完成：/)
    assert.doesNotMatch(invalid.data, /没有找到/)
    const canceled = await tool.execute({ query: 'x site:', max_results: 3 }, {
      ...toolContext, abortSignal: AbortSignal.abort(),
    })
    assert.deepEqual(canceled, { isError: true, data: '网页搜索已取消' })
    assert.equal(calls, 0)
    const partial = await tool.execute({ query: ['x site:', 'valid search'], max_results: 3 }, toolContext)
    assert.equal(partial.isError, false)
    assert.match(partial.data, /^没有找到匹配结果。\n\n查询 1 未完成：/)
    assert.doesNotMatch(partial.data, /valid search/)
    assert.equal(calls, 1)
  })

  it('只展示宿主显式标记为安全的错误', async () => {
    const safeTool = createWebSearchTool({
      search: async () => { throw new WebSearchError('尚未配置网页搜索密钥') },
    })
    const unsafeTool = createWebSearchTool({
      search: async () => { throw new Error('Bearer secret-value') },
    })
    const invalidTool = createWebSearchTool({
      search: async () => ({
        results: [{ title: 'invalid', url: 'file:///secret', snippet: 'content' }],
      }),
    })
    const input = { query: 'test', max_results: 5 }

    assert.deepEqual(await safeTool.execute(input, toolContext), {
      data: '尚未配置网页搜索密钥',
      isError: true,
    })
    assert.deepEqual(await unsafeTool.execute(input, toolContext), {
      data: '网页搜索暂时不可用',
      isError: true,
    })
    assert.deepEqual(await invalidTool.execute(input, toolContext), {
      data: '网页搜索后端返回了无效结果',
      isError: true,
    })
  })

  it('首次使用必须告知搜索词会发往外部服务', () => {
    const tool = createWebSearchTool({ search: async () => ({ results: [] }) })
    assert.equal(tool.isReadOnly, true)
    assert.match(tool.initialApprovalReason ?? '', /搜索词.*外部搜索服务/)
    assert.match(tool.prompt, /多个独立查询可以批量提交/)
  })
})
