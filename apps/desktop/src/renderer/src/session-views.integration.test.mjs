import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { build } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

const require = createRequire(import.meta.url)
const desktop = path.resolve(import.meta.dirname, '../../..')

test('清理会话草稿与侧栏，验证 SSH 临时文件、仅删除本地和统一 Skill 管理入口', {
  timeout: 60_000,
  skip: process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY,
}, async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'whycode-session-views-'))
  t.after(async () => {
    assert.equal(path.dirname(directory), path.resolve(tmpdir()))
    assert.ok(path.basename(directory).startsWith('whycode-session-views-'))
    await rm(directory, { recursive: true, force: true })
  })
  await build({
    configFile: false, root: desktop, logLevel: 'silent', plugins: [react(), tailwindcss()],
    define: { 'process.env.NODE_ENV': JSON.stringify(process.env.NODE_ENV ?? 'production') },
    build: { outDir: directory, emptyOutDir: false, lib: {
      entry: path.join(import.meta.dirname, 'test-fixtures/session-views.tsx'),
      name: 'Views', formats: ['iife'], fileName: () => 'renderer.js', cssFileName: 'renderer',
    } },
  })
  await writeFile(path.join(directory, 'index.html'),
    '<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="renderer.css"><div id="root"></div><script src="renderer.js"></script>')
  const env = { ...process.env, WHYCODE_SESSION_VIEWS_DIR: directory }
  delete env.ELECTRON_RUN_AS_NODE
  const { stdout } = await promisify(execFile)(require('electron'), [path.join(desktop, 'src/main/test-fixtures/session-views.mjs')], {
    env, windowsHide: true, timeout: 40_000,
  })
  assert.match(stdout, /session views passed/)
})
