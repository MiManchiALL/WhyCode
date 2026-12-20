import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { access, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, posix } from 'node:path'
import { Writable } from 'node:stream'
import { it } from 'node:test'
import { BUILTIN_TOOLS, shellCommand, type WorkspaceBinding } from '@whycode/core'
import { readCommandOutputResult } from '@whycode/core/command-output'
import { RemoteProcessHost } from './process.ts'
import { execChannel, quoteShell } from './provision.ts'
import { sshFixture } from './ssh-test-fixture.ts'
import { SshWorkspaces } from './workspaces.ts'

const run = BUILTIN_TOOLS.find(tool => tool.name === 'RunCommand')!

it('SSH 转后台按已交付的进度拼接日志与在途输出，后续 ACK 切换为仅传输', async t => {
  const env = await sshFixture(t, 'protocol')
  await env.connections.connect(env.id, env.fingerprint)
  const { client, executable, io } = env.connections.host(env.id)
  const channel = await execChannel(client, `exec ${quoteShell(executable)}`)
  const processes = new RemoteProcessHost(channel)
  t.after(() => processes.close())
  await processes.ready()
  const requests = t.mock.method(channel, 'write')
  await mkdir(join(env.root, 'command-output'))
  for (const prefix of ['短日志', '中'.repeat(3000)]) {
    let progress = ''
    const command = processes.captureCommand(shellCommand(io, 'build', 'ignore'), env.project, {
      directory: env.remoteRoot, maxBytes: 4096, maxLines: 2000, transferable: true,
      onProgress: text => { progress += text },
    }, io.fs)
    const task = command.process.id
    await once(command.process, 'spawn')
    const data = (chunk: Buffer) => channel.emit('data', JSON.stringify({ task, event: 'data', data: chunk.toString('base64') }) + '\n')
    // 服务器写入可能领先于传回的进度，截断位置还可能落在分包的字符中间。
    const split = Buffer.from('😀')
    const saved = Buffer.byteLength(prefix) > 4096
    const path = join(env.root, 'command-output', task + '.log')
    if (saved) await writeFile(path, prefix + '😀')
    data(Buffer.concat([Buffer.from(prefix), split.subarray(0, 2)]))
    const chunks: Buffer[] = []
    const done = command.transfer!(new Writable({
      write(chunk: Buffer, _encoding, callback) { chunks.push(chunk); callback() },
    }))
    data(split.subarray(2))
    data(Buffer.from('完成'))
    channel.emit('data', JSON.stringify({
      task, event: 'exit', code: 0, capture: { tail: '', boundary: false, bytes: Buffer.byteLength(prefix) + 4, lines: 1, saved },
    }) + '\n')
    await done
    assert.equal(progress, prefix)
    assert.equal(Buffer.concat(chunks).toString(), prefix + '😀完成')
    assert.ok(requests.mock.calls.some(call => {
      const packet = JSON.parse(String(call.arguments[0]))
      return packet.method === 'ack' && packet.task === task && packet.streamOnly === true
    }))
    if (saved) await assert.rejects(access(path), { code: 'ENOENT' })
  }
})

it('Linux 组件交接后停止追加前台副本，后台仍能收到全部输出', {
  skip: process.env.WHYCODE_SSH_INTEGRATION !== '1', timeout: 60_000,
}, async t => {
  const env = await sshFixture(t, true)
  await env.connections.connect(env.id, env.fingerprint)
  const { io } = env.connections.host(env.id)
  const directory = posix.join(env.remoteRoot, 'scratch')
  await io.fs.mkdir(directory)
  // 在进程适配器上用 stdin 控制第二段输出的开始，避免依赖调度时序。
  const script = "head -c 65536 /dev/zero; printf ready; read -r line; head -c 1048576 /dev/zero; printf done"
  let ready!: () => void
  const firstPart = new Promise<void>(resolve => { ready = resolve })
  let received = 0
  const command = io.captureCommand!(shellCommand(io, script, 'pipe'), env.project, {
    directory, maxBytes: 4096, maxLines: 2000, transferable: true,
    onProgress(text) {
      received += Buffer.byteLength(text)
      if (received === 65536 + 5) ready()
    },
  })
  await Promise.race([firstPart, command.result])
  assert.equal(received, 65536 + 5)
  const chunks: Buffer[] = []
  const done = command.transfer!(new Writable({
    write(chunk: Buffer, _encoding, callback) { chunks.push(chunk); callback() },
  }))
  command.process.stdin.write('continue\n')
  await done
  const expected = Buffer.concat([Buffer.alloc(65536), Buffer.from('ready'), Buffer.alloc(1048576), Buffer.from('done')])
  assert.ok(Buffer.concat(chunks).equals(expected))
  const summary = await command.result
  assert.ok(summary.totalBytes < expected.length)
  assert.deepEqual(await io.fs.readdir(posix.join(directory, 'command-output'), { withFileTypes: true }), [])
})

it('服务端合并双流 UTF-8，进度与完整日志一致，停止后日志也可分页读取和清理', {
  skip: process.env.WHYCODE_SSH_INTEGRATION !== '1', timeout: 90_000,
}, async t => {
  const env = await sshFixture(t, true)
  await env.connections.connect(env.id, env.fingerprint)
  const host = env.connections.host(env.id)
  const io = env.connections.io(host.target)
  const sessionId = randomUUID()
  const scratchDirectory = posix.join(env.remoteRoot, '.cache/whycode-scratch', sessionId, 'Main')
  await io.fs.mkdir(scratchDirectory, { recursive: true })
  const context = { workspaceIO: io, projectDir: env.project, scratchDirectory, additionalDirs: [scratchDirectory], abortSignal: new AbortController().signal }
  const live = createHash('sha256')
  const result = await run.execute({
    command: `(awk 'BEGIN {for(i=0;i<60000;i++) printf "stdout-%06d 中文😀\\n", i}') & (awk 'BEGIN {for(i=0;i<60000;i++) printf "stderr-%06d 汉字🌟\\n", i}' >&2) & wait`,
    timeoutMs: 60_000,
  }, { ...context, onProgress: text => { live.update(text) } })
  assert.equal(result.isError, false, result.data)
  const saved = readCommandOutputResult(result.data)!
  const full = await io.fs.readFile(saved.fullOutputPath!, 'utf8')
  assert.equal(live.digest('hex'), createHash('sha256').update(full).digest('hex'))
  assert.equal(Buffer.byteLength(full), saved.totalBytes)
  assert.equal(saved.totalLines, 120_000)
  assert.equal([...full.matchAll(/😀/gu)].length, 60_000)
  assert.equal([...full.matchAll(/🌟/gu)].length, 60_000)
  assert.doesNotMatch(full, /�/u)
  const page = await BUILTIN_TOOLS.find(tool => tool.name === 'ReadFile')!.execute({ path: saved.fullOutputPath!, offset: 60_000, limit: 2 }, context)
  assert.equal(page.isError, false, page.data)
  assert.match(page.data, /60000\t/)
  const abort = new AbortController()
  const stopped = await run.execute({ command: "head -c 65536 /dev/zero | tr '\\0' x; printf '\\nready\\n'; sleep 20" }, {
    ...context, abortSignal: abort.signal, onProgress: text => { if (text.includes('ready')) abort.abort('user-cancel') },
  })
  const partial = readCommandOutputResult(stopped.data)!
  assert.ok(stopped.isError)
  assert.match(partial.diagnostic!, /用户已停止/u)
  assert.notEqual(partial.fullOutputPath, saved.fullOutputPath)
  assert.equal(await io.fs.readFile(partial.fullOutputPath!, 'utf8'), 'x'.repeat(65536) + '\nready\n')

  const workspace: WorkspaceBinding = { mode: 'ssh', label: 'fixture', target: host.target, workingDirectory: env.project }
  await new SshWorkspaces(env.connections).removeScratch(sessionId, workspace)
  await assert.rejects(access(join(env.root, '.cache/whycode-scratch', sessionId)), { code: 'ENOENT' })

  await writeFile(join(env.root, 'project', 'command-output'), '既有文件')
  const blocked = { ...context, scratchDirectory: env.project }
  assert.deepEqual(await run.execute({ command: 'printf ok' }, blocked), { isError: false, data: 'ok' })
  const failed = await run.execute({ command: "head -c 65536 /dev/zero | tr '\\0' x; sleep 20" }, blocked)
  assert.ok(failed.isError)
  const failure = readCommandOutputResult(failed.data)!
  assert.match(failure.diagnostic!, /完整输出未保存/u)
  assert.equal(failure.fullOutputPath, undefined)
  assert.equal(await readFile(join(env.root, 'project', 'command-output'), 'utf8'), '既有文件')
})
