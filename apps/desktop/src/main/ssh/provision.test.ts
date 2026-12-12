import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, posix, resolve } from 'node:path'
import { PassThrough } from 'node:stream'
import { it } from 'node:test'
import ssh2 from 'ssh2'
import { isUnknownWorkspaceOutcome, localWorkspaceIO, type WorkspaceFileSystem } from '@whycode/core'
import { digest, provisionRemote, quoteShell, removeRemoteDirectory } from './provision.ts'
import { prepareRemoteComponent } from './component.ts'

it('服务器收到删除命令后未返回退出状态，保留结果未知并只发起一次删除', async t => {
  const client = new ssh2.Client()
  const channel = Object.assign(new PassThrough(), { stderr: new PassThrough() })
  const execute = t.mock.method(client, 'exec', (_command: string, done: (error: null, stream: typeof channel) => void) => {
    done(null, channel)
    setImmediate(() => channel.destroy())
  })
  await assert.rejects(removeRemoteDirectory(client, '/fixture/staging'), isUnknownWorkspaceOutcome)
  assert.equal(execute.mock.callCount(), 1)
})

it('只读取远端摘要，重连复用完好组件，损坏时仅重传对应文件一次并复验', async t => {
  const root = await mkdtemp(join(tmpdir(), 'whycode-provision-'))
  t.after(async () => {
    assert.ok(resolve(root).startsWith(resolve(tmpdir(), 'whycode-provision-')))
    await rm(root, { recursive: true, force: true })
  })
  const home = join(root, "home with ' quote").replaceAll('\\', '/')
  const resources = join(root, 'resources')
  await mkdir(resources)
  const commands: string[] = []
  const remoteFiles = new Map<string, string>()
  for (const [name, prefix] of [['whycode-remote-linux-x64', 'host'], ['ripgrep-linux-x64', 'rg']]) {
    const binary = Buffer.alloc(8192, prefix)
    await writeFile(join(resources, name!), binary)
    const file = posix.join(home, '.cache/whycode-remote', `${prefix}-${digest(binary)}`)
    remoteFiles.set(`sha256sum < ${quoteShell(file)}`, file)
  }
  let checksumResponse: string | number | undefined
  const client = new ssh2.Client()
  t.mock.method(client, 'exec', (command: string, done: (error: null, stream: PassThrough) => void) => {
    commands.push(command)
    const channel = Object.assign(new PassThrough(), {
      stderr: new PassThrough(), close: () => channel.emit('close', 1),
    })
    done(null, channel)
    void new Promise<void>(resolve => setImmediate(resolve)).then(async () => {
      if (command === 'uname -s; uname -m') channel.write('Linux\nx86_64\n')
      else {
        const file = remoteFiles.get(command)
        assert.ok(file, command)
        if (typeof checksumResponse === 'number') { channel.emit('close', checksumResponse); return }
        channel.write(checksumResponse ?? `${digest(await readFile(file))}  -\n`)
      }
      channel.emit('close', 0)
    }).catch(error => channel.emit('error', error))
  })
  const uploads: string[] = []
  const fs: WorkspaceFileSystem = {
    ...localWorkspaceIO.fs,
    readFile: ((file: string, encoding?: 'utf8') => {
      assert.ok(['.owner', '.identity'].includes(posix.basename(file)), '组件二进制不能通过 SFTP 读回本机')
      return encoding ? localWorkspaceIO.fs.readFile(file, encoding) : localWorkspaceIO.fs.readFile(file)
    }) as WorkspaceFileSystem['readFile'],
    writeFile: async (file, data, options) => {
      if (file.endsWith('.tmp')) uploads.push(file)
      await localWorkspaceIO.fs.writeFile(file, data, options)
    },
  }
  const component = await prepareRemoteComponent(fs, home)
  const installed = await provisionRemote(client, fs, component, resources)
  assert.equal(uploads.length, 2)
  assert.equal(commands.filter(command => command.startsWith('sha256sum')).length, 2)
  commands.length = 0
  uploads.length = 0
  assert.deepEqual(await prepareRemoteComponent(fs, home), component)
  assert.deepEqual(await provisionRemote(client, fs, component, resources), installed)
  assert.equal(uploads.length, 0)
  assert.deepEqual(commands, ['uname -s; uname -m', ...remoteFiles.keys()])
  await writeFile(installed.executable, 'corrupted')
  const wrong = '0'.repeat(64)
  for (const response of [127, 'invalid  -', `${wrong}  other`, wrong, `${wrong}  -\n${wrong}  -\n`]) {
    checksumResponse = response
    await assert.rejects(provisionRemote(client, fs, component, resources), /sha256sum/)
    assert.equal(await readFile(installed.executable, 'utf8'), 'corrupted')
  }
  assert.equal(uploads.length, 0)
  checksumResponse = undefined
  commands.length = 0
  assert.deepEqual(await provisionRemote(client, fs, component, resources), installed)
  assert.deepEqual(await readFile(installed.executable), await readFile(join(resources, 'whycode-remote-linux-x64')))
  assert.equal(uploads.length, 1)
  assert.ok(uploads[0]?.startsWith(installed.executable + '.'))
  assert.equal(commands.filter(command => remoteFiles.get(command) === installed.executable).length, 2)
  await provisionRemote(client, fs, component, resources)
  assert.equal(uploads.length, 1, '已修复的文件不能重复上传')
  checksumResponse = `${wrong}  -\n`
  await assert.rejects(provisionRemote(client, fs, component, resources), /上传后校验失败/)
  assert.equal(uploads.length, 2, '上传后校验仍失败时必须停止')
})
