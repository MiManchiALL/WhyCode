import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { buildRendererFixture } from './test-fixtures/build-renderer.mjs'

const require = createRequire(import.meta.url)
const desktop = path.resolve(import.meta.dirname, '../../..')
test('桌面代码跳转、原生拖选、引用预览、跨标签批注和 Markdown 章节导航', {
  timeout: 120_000, skip: process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY,
}, async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'whycode-code-review-'))
  t.after(async () => {
    assert.equal(path.dirname(directory), path.resolve(tmpdir()))
    assert.ok(path.basename(directory).startsWith('whycode-code-review-'))
    await rm(directory, { recursive: true, force: true })
  })
  await buildRendererFixture(directory, 'code-review', {
    format: 'es',
    // 此用例加载源码及语法 Worker。PDF 和 Mermaid 属于其它预览模式的惰性入口。
    rollupOptions: {
      external: ['./pdf-preview.tsx', 'mermaid'],
      // 测试以库模式构建，CSS 和链接图标都在根目录，显式指定目录以正确生成相对地址。
      output: { assetFileNames: '[name][extname]' },
    },
  })
  await writeFile(path.join(directory, 'index.html'), '<meta charset="utf-8"><link rel="stylesheet" href="./renderer.css"><div id="root"></div><script type="module" src="./renderer.js"></script>')
  const env = { ...process.env, WHYCODE_REVIEW_TEST_DIR: directory }
  delete env.ELECTRON_RUN_AS_NODE
  const { stdout } = await promisify(execFile)(require('electron'), [path.join(desktop, 'src/main/test-fixtures/code-review.mjs')],
    { env, windowsHide: true, timeout: 90_000 })
  assert.match(stdout, /code review passed/)
})
