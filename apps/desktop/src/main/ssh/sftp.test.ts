import assert from 'node:assert/strict'
import { once } from 'node:events'
import { access, mkdir, readFile, rmdir, unlink, utimes, writeFile } from 'node:fs/promises'
import { join, posix } from 'node:path'
import { Readable } from 'node:stream'
import { text } from 'node:stream/consumers'
import { pipeline } from 'node:stream/promises'
import { it, type TestContext } from 'node:test'
import type { SFTPWrapper } from 'ssh2'
import { createReadFileTool, isUnknownWorkspaceOutcome, type WorkspaceFileSystem } from '@whycode/core'
import { createSftpFileSystem, SFTP_TIMEOUT_MS } from './sftp.ts'
import { removeRemoteDirectory } from './provision.ts'
import { sshFixture } from './ssh-test-fixture.ts'

async function withSftp(t: TestContext, run: (
  sftp: SFTPWrapper, local: string, remote: string, fs: WorkspaceFileSystem, peer: SFTPWrapper,
) => Promise<void>) {
  const env = await sshFixture(t)
  await env.store.trust(env.id, env.fingerprint)
  await env.connections.withFiles(env.id, async (_fs, _home, client) => {
    const peer = new Promise<SFTPWrapper>(resolve => env.sftp.once('open', resolve))
    const sftp = await new Promise<SFTPWrapper>((resolve, reject) => client.sftp((error, value) => error ? reject(error) : resolve(value)))
    try { await run(sftp, env.root, env.remoteRoot, createSftpFileSystem(sftp, directory => removeRemoteDirectory(client, directory)), await peer) }
    finally { sftp.end() }
  })
}

for (const [event, cancel] of [['OPEN', false], ['READ', false], ['OPEN', true], ['READ', true]] as const) {
  it(`ReadFile 等待 SFTP ${event} 时能${cancel ? '取消并释放句柄，不因旧请求超时关闭共享通道' : '按请求超时'}`, { timeout: 8_000 }, async t => {
    await withSftp(t, async (sftp, local, remote, fs, peer) => {
      await writeFile(join(local, 'read.txt'), 'text')
      peer.removeAllListeners(event)
      const waiting = once(peer, event)
      const controller = new AbortController()
      const end = t.mock.method(sftp, 'end')
      t.mock.timers.enable({ apis: ['setTimeout'] })
      const pending = createReadFileTool().execute({ path: 'read.txt' }, {
        projectDir: remote, additionalDirs: [], abortSignal: controller.signal,
        workspaceIO: { identity: 'sftp', fs, path: posix, platform: 'linux' },
      })
      const [request, opened] = await waiting
      if (cancel) {
        const closed = once(peer, 'CLOSE')
        controller.abort()
        await assert.rejects(pending, { name: 'AbortError' })
        assert.ok((await fs.stat(remote)).isDirectory())
        t.mock.timers.tick(SFTP_TIMEOUT_MS)
        assert.equal(end.mock.callCount(), 0)
        const handle = event === 'OPEN' ? Buffer.from('late') : opened
        if (event === 'OPEN') peer.handle(request, handle)
        else peer.status(request, 1)
        assert.deepEqual((await closed)[1], handle)
        assert.ok((await fs.stat(remote)).isDirectory())
      } else {
        t.mock.timers.tick(SFTP_TIMEOUT_MS)
        await assert.rejects(pending, /SSH 文件请求超时/)
        assert.equal(end.mock.callCount(), 1)
      }
      t.mock.timers.reset()
    })
  })
}

it('SFTP READ 返回状态码 7 时保留结果未知的错误，通道仍可用时关闭已打开的句柄', { timeout: 8_000 }, async t => {
  await withSftp(t, async (_sftp, local, remote, fs, peer) => {
    await writeFile(join(local, 'read.txt'), 'text')
    const closed: Buffer[] = []
    peer.on('CLOSE', (_id: number, handle: Buffer) => closed.push(handle))
    peer.removeAllListeners('READ')
    const waiting = once(peer, 'READ')
    const pending = text(fs.createReadStream(`${remote}/read.txt`))
    const [request, handle] = await waiting
    peer.status(request, 7, 'Connection lost')
    await assert.rejects(pending, isUnknownWorkspaceOutcome)
    assert.ok((await fs.stat(remote)).isDirectory())
    assert.deepEqual(closed, [handle])
  })
})

it('SFTP READ 期间通道断开时，释放和后续请求都无需再等一轮超时', { timeout: 8_000 }, async t => {
  await withSftp(t, async (sftp, local, remote, fs, peer) => {
    await writeFile(join(local, 'read.txt'), 'text')
    const close = t.mock.method(sftp, 'close')
    peer.removeAllListeners('READ')
    const waiting = once(peer, 'READ')
    const pending = text(fs.createReadStream(`${remote}/read.txt`))
    await waiting
    peer.end()
    await assert.rejects(pending, isUnknownWorkspaceOutcome)
    assert.equal(close.mock.callCount(), 0)
    await assert.rejects(fs.stat(remote), isUnknownWorkspaceOutcome)
  })
})

it('SFTP 以单个句柄读取跨块字节范围，按指定编码解码并关闭句柄', async t => {
  await withSftp(t, async (sftp, local, remote, fs) => {
    const body = '中😀'.repeat(24_000)
    await writeFile(join(local, 'range.txt'), '[' + body + ']')
    const opened = t.mock.method(sftp, 'open')
    const closed = t.mock.method(sftp, 'close')
    const stream = fs.createReadStream(`${remote}/range.txt`, { start: 1, end: Buffer.byteLength(body), encoding: 'utf8' })
    let output = ''
    for await (const chunk of stream) output += chunk
    assert.equal(output, body)
    assert.equal(opened.mock.callCount(), 1)
    assert.equal(closed.mock.callCount(), 1)
  })
})

it('SFTP 读写流将断线传递为结果未知，将缺失路径传递为文件错误', { timeout: 8_000 }, async t => {
  await withSftp(t, async (_sftp, _local, remote, fs, peer) => {
    const path = `${remote}/missing/file`
    const write = () => pipeline(Readable.from(['data']), fs.createWriteStream(path))
    await assert.rejects(text(fs.createReadStream(path)), { code: 'ENOENT' })
    await assert.rejects(write(), { code: 'ENOENT' })
    peer.removeAllListeners('OPEN').on('OPEN', (id: number) => peer.status(id, 7, 'Connection lost'))
    await assert.rejects(text(fs.createReadStream(path)), isUnknownWorkspaceOutcome)
    await assert.rejects(write(), isUnknownWorkspaceOutcome)
  })
})

it('SFTP 路径、目录项与打开的文件均以毫秒返回修改时间', async t => {
  await withSftp(t, async (_sftp, local, remote, fs) => {
    const file = join(local, 'time.txt')
    const path = `${remote}/time.txt`
    const time = new Date('2025-01-02T03:04:05Z')
    await writeFile(file, 'test')
    await utimes(file, time, time)
    assert.equal((await fs.stat(path)).mtimeMs, time.getTime())
    assert.equal((await fs.lstat(path)).mtimeMs, time.getTime())
    const entries = await fs.readdir(remote, { withFileTypes: true })
    assert.equal(entries.find(entry => entry.name === 'time.txt')?.mtimeMs, time.getTime())
    const handle = await fs.open(path, 'r')
    try { assert.equal((await handle.stat()).mtimeMs, time.getTime()) }
    finally { await handle.close() }
  })
})

for (const afterFailure of ['empty', 'removed', 'new-file'] as const) {
  it(`SFTP rmdir 非空失败与并发清理交错：${afterFailure}`, { timeout: 15_000 }, async t => {
    await withSftp(t, async (sftp, local, remote, fs) => {
      const directory = join(local, 'scratch')
      const marker = join(directory, 'old.txt')
      await mkdir(directory)
      await writeFile(marker, 'old')
      const remove = sftp.rmdir.bind(sftp)
      let calls = 0
      t.mock.method(sftp, 'rmdir', ((path, done) => {
        calls++
        if (calls === 2 && afterFailure === 'new-file') {
          void writeFile(join(directory, 'new.txt'), 'keep').then(() => remove(path, done), done)
          return
        }
        remove(path, error => {
          if (calls !== 1 || !error) { done(error); return }
          // 先取得真实 SFTP 非空失败，再让另一任务清理，最后交付原失败回包。
          void unlink(marker).then(async () => {
            if (afterFailure === 'removed') await rmdir(directory)
            done(error)
          }).catch(done)
        })
      }) satisfies SFTPWrapper['rmdir'])
      if (afterFailure === 'empty') await fs.rmdir(`${remote}/scratch`)
      else await assert.rejects(fs.rmdir(`${remote}/scratch`), { code: afterFailure === 'removed' ? 'ENOENT' : 'ENOTEMPTY' })
      assert.equal(calls, afterFailure === 'removed' ? 1 : 2)
      if (afterFailure === 'new-file') assert.equal(await readFile(join(directory, 'new.txt'), 'utf8'), 'keep')
      else await assert.rejects(access(directory), { code: 'ENOENT' })
    })
  })
}

it('SFTP rmdir 保留非空目录及文件，不重试删除', async t => {
  await withSftp(t, async (sftp, local, remote, fs) => {
    await mkdir(join(local, 'scratch'))
    await writeFile(join(local, 'scratch/keep.txt'), 'keep')
    const remove = t.mock.method(sftp, 'rmdir')
    await assert.rejects(fs.rmdir(`${remote}/scratch`), { code: 'ENOTEMPTY' })
    assert.equal(remove.mock.callCount(), 1)
    assert.equal(await readFile(join(local, 'scratch/keep.txt'), 'utf8'), 'keep')
  })
})

for (const code of [3, 4, 7]) {
  it(`SFTP rmdir 不掩盖持续失败、权限或连接错误：${code}`, async t => {
    await withSftp(t, async (sftp, local, remote, fs) => {
      await mkdir(join(local, 'scratch'))
      const remove = t.mock.method(sftp, 'rmdir', ((_path, done) => done(Object.assign(new Error('拒绝删除'), { code }))) satisfies SFTPWrapper['rmdir'])
      const pending = fs.rmdir(`${remote}/scratch`)
      if (code === 7) await assert.rejects(pending, isUnknownWorkspaceOutcome)
      else await assert.rejects(pending, { code: code === 3 ? 'EACCES' : 'EIO' })
      assert.equal(remove.mock.callCount(), code === 4 ? 2 : 1)
      await access(join(local, 'scratch'))
    })
  })
}
