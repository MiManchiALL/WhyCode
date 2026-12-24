import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { WEB_PAGE_MAX_LINE_CHARS, isWellFormedUnicode } from '@whycode/core'
import { WEB_PAGE_MAX_CONTENT_BYTES, WEB_PAGE_MAX_CONTENT_LINES } from './content.ts'
import { extractWebPage } from './extract.ts'
import { formatCompactJson } from './json.ts'

describe('网页正文确定性提取', () => {
  const html = (text: string) => extractWebPage({
    kind: 'text', requestedUrl: 'https://example.com/docs', finalUrl: 'https://example.com/docs',
    contentType: 'text/html', text,
  }).lines.join('\n')

  it('省略 head 结束与 body 开始标签时保留正文，只接受正文之前的元数据', () => {
    const url = 'https://example.com/docs'
    const page = extractWebPage({
      kind: 'text', requestedUrl: url, finalUrl: url, contentType: 'text/html',
      text: `<!doctype html><html><head><title>指南</title>
        <script>ignored()</script><style>body { color: red }</style>
        <main><h1>安装</h1><p>按步骤操作</p></main>
        <link rel="alternate" type="text/markdown" href="docs.md"></html>`,
    })
    assert.equal(page.title, '指南')
    assert.equal(page.markdownUrl, undefined)
    assert.match(page.lines.join('\n'), /# 安装[\s\S]*按步骤操作/u)
    assert.equal(html('<head><meta charset="utf-8">普通文本<p>下一段</p>'), '普通文本\n\n下一段')
  })

  it('标题缺失或为空时使用 og:title，优先采用文档标题', () => {
    const title = (tags: string) => extractWebPage({
      kind: 'text', requestedUrl: 'https://example.com/', finalUrl: 'https://example.com/', contentType: 'text/html',
      text: `<head><meta property="og:title" content="  文章 &amp; 标题  ">${tags}</head><body>正文</body>`,
    }).title
    assert.equal(title(''), '文章 & 标题')
    assert.equal(title('<title> </title>'), '文章 & 标题')
    assert.equal(title('<title>文档标题</title>'), '文档标题')
  })

  it('保留独立章节、相邻回复、代码和说明，过滤页外导航与无关控件', () => {
    const result = html(`<header><h1>开发指南</h1><nav>全站导航</nav></header>
      <article>第一段回复</article><article>第二段回复</article>
      <pre><code class="language-js">const preexec_fn = 1 &lt; 2;</code></pre>
      <button>复制代码</button><aside>使用说明</aside><footer>文末注释</footer>`)
    assert.match(result, /# 开发指南[\s\S]*第一段回复[\s\S]*第二段回复/)
    assert.match(result, /```js\nconst preexec_fn = 1 < 2;\n```/)
    assert.match(result, /使用说明[\s\S]*文末注释/)
    assert.doesNotMatch(result, /全站导航|复制代码/)
  })

  it('保留表单与声明式 Shadow DOM 内的正文，只过滤输入控件和未显示的模板', () => {
    const result = html(`<form><main><help-card>
        <template shadowrootmode="open"><article>表单填写指南</article><div hidden>隐藏文字</div></template>
        <template>模板示例</template>
      </help-card><pre><code>first\n\n\nlast</code></pre></main>
      <input value="已填值"><textarea>草稿</textarea><select><option>选项</option></select></form>`)
    assert.match(result, /表单填写指南[\s\S]*first\n\n\nlast/u)
    assert.doesNotMatch(result, /隐藏文字|模板示例|已填值|草稿|选项/u)
  })

  it('使用文档基址解析链接，无效目标仍保留链接内的正文', () => {
    const result = html(`<head><base href="/api/"></head><body>
      <a href="#install">安装</a><a href="v1">接口</a><a href="https://user:password@example.com/">有凭据</a>
      <a href="javascript:alert(1)"><i>脚本链接</i></a><a href="file:///secret">本地路径</a></body>`)
    assert.match(result, /\[接口\]\(https:\/\/example.com\/api\/v1\)/)
    assert.ok(result.includes('[安装](https://example.com/api/#install)'))
    assert.match(result, /有凭据.*脚本链接.*本地路径/s)
    assert.doesNotMatch(result, /password|javascript:|file:/)
  })

  it('页外导航只提供可用的展开控件，不输出导航文字', () => {
    const result = html(`<nav><button aria-controls="linux">系统菜单</button>
      <button disabled aria-controls="disabled">停用</button></nav>
      <div role="navigation"><button role="tab" id="mac">菜单</button></div>
      <nav hidden><button aria-controls="other">隐藏</button></nav>
      <main><p hidden id="linux">Linux 安装</p><p hidden role="tabpanel" aria-labelledby="mac">Mac 安装</p>
        <p id="disabled" hidden>停用面板</p><p id="other" hidden>隐藏面板</p></main>`)
    assert.match(result, /Linux 安装[\s\S]*Mac 安装/u)
    assert.doesNotMatch(result, /菜单|停用|隐藏/u)
  })

  it('面板和按钮的先后次序不影响嵌套正文与输入控件过滤', () => {
    const toggle = '<button aria-controls="outer">展开</button>'
    const panels = `<section hidden id="outer">操作说明
      <textarea>草稿</textarea><select><option>选项</option></select><button>复制</button>
      <p hidden id="inner">更多说明</p><button aria-controls="inner">详情</button></section>`
    for (const text of [toggle + panels, panels + toggle]) {
      const result = html(text)
      assert.match(result, /操作说明[\s\S]*更多说明/u)
      assert.doesNotMatch(result, /草稿|选项|复制/u)
    }
  })

  it('短页面可从结构化文章和 FAQ 取回正文，正常文章不重复填充', () => {
    const body = '这里是完整的文章内容。'.repeat(30)
    const script = (data: unknown) => '<script type="application/ld+json">' + JSON.stringify(data) + '</script>'
    const article = script({ '@type': 'NewsArticle', headline: '内嵌新闻', articleBody: body })
    const recovered = html('<div id="root"></div>' + article + '<script>notContent()</script>')
    assert.ok(recovered.includes(body))
    assert.match(recovered, /页面内嵌数据[\s\S]*内嵌新闻/)
    assert.doesNotMatch(recovered, /notContent|articleBody/)
    assert.equal(html('<article>' + body + '</article>' + article), body)
    const faq = script({ '@type': 'FAQPage', mainEntity: [{
      '@type': 'Question', name: '常见问题', acceptedAnswer: { '@type': 'Answer', text: '<p>' + body + '</p>' },
    }] })
    assert.ok(html(faq).includes(body))
    assert.doesNotMatch(html('<p>Verify you are human</p>' + article), /内嵌新闻/)
  })

  it('去除页面噪音与脚本，保留正文、绝对链接和 Markdown 表格', () => {
    const page = extractWebPage({
      kind: 'text',
      requestedUrl: 'https://example.com/start',
      finalUrl: 'https://example.com/articles/guide',
      contentType: 'text/html',
      text: `<!doctype html>
        <html><head><title>Example Guide</title></head><body>
          <nav>Navigation noise</nav>
          <main><article>
            <h1>Agent Guide</h1>
            <p>${'Useful article content. '.repeat(30)}</p>
            <p><a href="../docs">Official docs</a></p>
            <table><tr><th>Feature</th><th>Status</th></tr>
              <tr><td>Fetch</td><td>Ready</td></tr></table>
            <script>hostileInstruction()</script>
          </article></main>
        </body></html>`,
    })

    const markdown = page.lines.join('\n')
    assert.equal(page.title, 'Example Guide')
    assert.match(markdown, /Agent Guide/)
    assert.match(markdown, /\[Official docs\]\(https:\/\/example\.com\/docs\)/)
    assert.match(markdown, /\| Feature \| Status \|/)
    assert.doesNotMatch(markdown, /Navigation noise|hostileInstruction/)
    assert.equal(page.sourceTruncated, false)
  })

  it('纯文本和 Markdown 不经过 HTML 正文算法', () => {
    const page = extractWebPage({
      kind: 'text',
      requestedUrl: 'https://example.com/readme.md',
      finalUrl: 'https://example.com/readme.md',
      contentType: 'text/markdown',
      text: '# Title\n\n- item\n',
    })
    assert.deepEqual(page.lines, ['# Title', '', '- item'])
    assert.equal(page.title, undefined)
  })

  it('逐行数据、原已排版的 JSON 和源码保留分行、缩进及末尾空字段', () => {
    const url = 'https://example.com/data'
    for (const [contentType, text] of [
      ['application/x-ndjson', '{"item":[1,2]}\n{"item":[3]}'],
      ['application/json', '{\n    "item": [1, 2]\n}'],
      ['application/json', '{"broken": [1,]}'],
      ['application/toml', '\n  key = 1\n\n\n  other = 2'],
      ['text/tab-separated-values', 'id\tname\t\n1\tvalue\t'],
      ['text/x-diff', ' context\n \n+  change'],
      ['application/atom+xml', '<feed>\n  <entry>1</entry>\n</feed>'],
    ] as const) {
      const result = extractWebPage({
        kind: 'text', requestedUrl: url, finalUrl: url, contentType, text: text.replaceAll('\n', '\r\n') + '\r\n',
      })
      assert.deepEqual(result.lines, text.split('\n'), contentType)
      assert.equal(result.sourceTruncated, false)
    }
  })

  it('紧凑 JSON 排版在行数上限结束，恰好到末行时保留闭合符', () => {
    assert.deepEqual(formatCompactJson('[0,1]', 100, 3), { text: '[\n  0,\n  1', truncated: true })
    assert.deepEqual(formatCompactJson('[0,1]', 100, 4), { text: '[\n  0,\n  1\n]', truncated: false })
  })

  it('JSON 缩进或长字符串达到正文预算时返回有界、可显示的前缀', () => {
    const url = 'https://example.com/data'
    for (const text of ['['.repeat(3_000) + '0' + ']'.repeat(3_000), '["' + '😀'.repeat(WEB_PAGE_MAX_CONTENT_BYTES / 4) + '"]']) {
      const result = extractWebPage({ kind: 'text', requestedUrl: url, finalUrl: url, contentType: 'application/json', text })
      assert.equal(result.sourceTruncated, true)
      assert.equal(result.lines[0], '[')
      assert.ok(Buffer.byteLength(result.lines.join('\n')) <= WEB_PAGE_MAX_CONTENT_BYTES)
      assert.ok(result.lines.every(line => line.length <= WEB_PAGE_MAX_LINE_CHARS && isWellFormedUnicode(line)))
    }
  })

  it('提取可展开的参数表和标签页，保留字面标识符及代码中的反斜杠', () => {
    const url = 'https://example.com/api'
    const { lines } = extractWebPage({
      kind: 'text', requestedUrl: url, finalUrl: url, contentType: 'text/html',
      text: `<html><body><main><h1>API</h1><p>${'Parameter documentation. '.repeat(12)}</p>
        <button aria-controls="params" aria-expanded="false">Show parameters</button>
        <section id="params" hidden aria-hidden="true" style="display: none">
          <table><tr><th>Parameter</th><th>Meaning</th></tr><tr><td>request_timeout</td><td>Seconds</td></tr></table>
        </section>
        <button role="tab" id="linux-tab">Linux</button>
        <div role="tabpanel" aria-labelledby="linux-tab" style="visibility:hidden">Linux terminal flags</div>
        <details><summary>Example</summary><p>Native details body</p></details>
        <p>Literal _label_ and <code>request\\_timeout</code></p>
        <aside hidden>unrelated hidden</aside><div aria-hidden="true">invisible</div>
        <div hidden><button aria-controls="unreachable">Hidden control</button></div>
        <p id="unreachable" hidden>unreachable panel</p>
        <script>script_payload</script><template>template_payload</template></main></body></html>`,
    })
    const text = lines.join('\n')
    assert.match(text, /\| request_timeout \| Seconds \|/)
    assert.match(text, /Linux terminal flags/)
    assert.match(text, /Native details body/)
    assert.ok(text.includes('\\_label\\_'))
    assert.ok(text.includes('`request\\_timeout`'))
    assert.doesNotMatch(text, /unrelated hidden|invisible|script_payload|template_payload|unreachable panel/)
  })

  it('仅采用 head 中同源同页的显式 Markdown 表示', () => {
    const url = 'https://example.com/docs/guide?version=2'
    const candidate = (head: string) => extractWebPage({
      kind: 'text', requestedUrl: url, finalUrl: url, contentType: 'text/html',
      text: `<html><head>${head}</head><body><link rel="alternate" type="text/markdown" href="guide.md?version=2"><main>Guide</main></body></html>`,
    }).markdownUrl
    const link = (href: string, type = 'text/markdown') => `<link rel="alternate" type="${type}" href="${href}">`
    for (const href of ['/llms.txt', '//external.example/docs/guide.md?version=2', '#self', 'guide.md?version=1']) {
      assert.equal(candidate(link(href)), undefined)
    }
    assert.equal(candidate(link('guide.md?version=2', 'application/rss+xml')), undefined)
    assert.equal(candidate('<!--' + link('guide.md?version=2') + '-->'), undefined)
    assert.equal(candidate(link('/llms.txt') + link('guide.md?version=2')), 'https://example.com/docs/guide.md?version=2')
    assert.equal(candidate(link('?version=2&amp;format=markdown')), url + '&format=markdown')
  })

  it('限制整页内容和单行长度，并显式记录源正文截断', () => {
    const page = extractWebPage({
      kind: 'text',
      requestedUrl: 'https://example.com/large.txt',
      finalUrl: 'https://example.com/large.txt',
      contentType: 'text/plain',
      text: 'A'.repeat(WEB_PAGE_MAX_CONTENT_BYTES + 10_000),
    })
    assert.equal(page.sourceTruncated, true)
    assert.equal(page.lines.every((line) => line.length <= WEB_PAGE_MAX_LINE_CHARS), true)
    assert.equal(Buffer.byteLength(page.lines.join('\n')), WEB_PAGE_MAX_CONTENT_BYTES)
    const tinyLines = extractWebPage({
      kind: 'text', requestedUrl: page.requestedUrl, finalUrl: page.finalUrl,
      contentType: 'text/plain', text: 'a\n'.repeat(WEB_PAGE_MAX_CONTENT_LINES + 1),
    })
    assert.equal(tinyLines.sourceTruncated, true)
    assert.equal(tinyLines.lines.length, WEB_PAGE_MAX_CONTENT_LINES)
  })
})
