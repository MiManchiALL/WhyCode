import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { join, posix } from 'node:path'
import { it } from 'node:test'
import { CheckpointManager, type WorkspaceIO } from '@whycode/core'
import { sshFixture } from './ssh-test-fixture.ts'

it('真实 SFTP 大文件检查点恢复保留全部字节，不调用整文件读取或写入', { timeout: 30_000 }, async t => {
  const env = await sshFixture(t)
  await env.store.trust(env.id, env.fingerprint)
  await env.connections.withFiles(env.id, async fs => {
    const path = `${env.project}/large.tmp`
    const bytes = Buffer.alloc(1024 * 1024 + 13, 255)
    bytes[0] = 0
    await fs.writeFile(path, bytes)
    const io: WorkspaceIO = { identity: 'sftp-fixture', platform: 'linux', path: posix, fs: { ...fs,
      readFile: async () => assert.fail('不得下载完整文件'),
      writeFile: async () => assert.fail('不得缓存完整恢复内容'),
    } }
    const manager = new CheckpointManager({ sessionId: randomUUID(), sessionDir: join(env.root, 'journal'), workspaceIO: io })
    const prepared = await manager.prepare('overwrite', 'turn', { kind: 'exact-files', paths: [path] })
    assert.ok(prepared, manager.disabled ?? '检查点创建失败')
    await fs.writeFile(path, Buffer.from('changed'))
    assert.ok(await manager.finalize(prepared))
    const restored = await manager.restore('overwrite', 'files')
    assert.equal(restored.ok, true, restored.error)
    assert.deepEqual(await fs.readFile(path), bytes)
  })
  assert.equal(env.commands.length, 0)
})
