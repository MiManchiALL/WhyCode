import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { it } from 'node:test'
import { SkillCatalogService } from '@whycode/core'
import { RemoteProcessHost } from './process.ts'
import { execChannel, quoteShell } from './provision.ts'
import { remoteSkillIndexer } from './skill-index.ts'
import { sshFixture } from './ssh-test-fixture.ts'

it('远端拒绝启动 Skill 索引或本机请求队列已满时仍可通过 SFTP 发现正文', async t => {
  const env = await sshFixture(t, 'protocol')
  await env.connections.connect(env.id, env.fingerprint)
  const host = env.connections.host(env.id)
  const folder = join(env.root, '.whycode/skills/demo')
  await mkdir(folder, { recursive: true })
  const content = '---\nname: demo\ndescription: 测试\n---\n正文'
  await writeFile(join(folder, 'SKILL.md'), content)
  const spawn = t.mock.method(host.processes, 'spawn')
  const catalog = new SkillCatalogService({ homeDir: host.home, workspaceIO: host.io })
  const snapshot = await catalog.snapshot(null)
  assert.equal(spawn.mock.callCount(), 1)
  assert.deepEqual(snapshot.diagnostics, [])
  assert.equal(snapshot.entries[0]?.content, content)

  // 在收到第一条回复前占满进程通道，第二次索引的启动请求无法发出。
  const pending = Array.from({ length: 64 }, () => host.processes.request({ method: 'ping' }))
  const [busy] = await Promise.all([catalog.snapshot(null), Promise.all(pending)])
  assert.deepEqual(busy, snapshot)
})

for (const confirmed of [false, true]) {
  it(`Skill 索引启动确认${confirmed ? '后' : '前'}进程通道断开，保留原始错误且不再走 SFTP`, async t => {
    const env = await sshFixture(t, 'protocol')
    await env.connections.connect(env.id, env.fingerprint)
    const host = env.connections.host(env.id)
    // 单独打开进程通道，保证出错时 SFTP 仍可用，避免二次读取的错误掩盖断线。
    const channel = await execChannel(host.client, `exec ${quoteShell(host.executable)}`)
    const processes = new RemoteProcessHost(channel)
    t.after(() => processes.close())
    await processes.ready()
    const failure = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' })
    const disconnect = () => channel.emit('error', failure)
    const spawn = processes.spawn.bind(processes)
    t.mock.method(processes, 'spawn', () => {
      const child = spawn('cat', env.project)
      if (confirmed) child.once('spawn', disconnect)
      else queueMicrotask(disconnect)
      return child
    })
    const lstat = t.mock.method(host.io.fs, 'lstat')
    const io = { ...host.io, indexSkillFiles: remoteSkillIndexer(processes, host.executable) }
    const catalog = new SkillCatalogService({ homeDir: host.home, workspaceIO: io })
    await assert.rejects(catalog.snapshot(null), error => error === failure)
    assert.equal(lstat.mock.callCount(), 0)
  })
}
