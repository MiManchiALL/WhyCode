import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'

test('Electron 模型流、目录与本机 Git 共享代理选择，切换和重载保留正确线路', {
  skip: process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY,
  timeout: 45_000,
}, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'whycode-network-'))
  t.after(async () => {
    assert.equal(dirname(directory), resolve(tmpdir()))
    assert.ok(basename(directory).startsWith('whycode-network-'))
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  const fixture = join(import.meta.dirname, 'test-fixtures', 'desktop-network.mjs')
  const { stdout } = await promisify(execFile)(createRequire(import.meta.url)('electron'), [fixture, directory], {
    env, windowsHide: true, timeout: 40_000,
  })
  assert.match(stdout, /desktop network passed/)
})
