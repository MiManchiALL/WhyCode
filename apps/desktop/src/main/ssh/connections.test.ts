import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { access, readFile, writeFile, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { it } from 'node:test'
import { AgentSession, SessionStore, CheckpointManager, CommandSessionManager, createCommandTools, BUILTIN_TOOLS, type ToolContext, type CoreEvent } from '@whycode/core'
import { WorkspaceFiles } from '../workspace-files.ts'
import { sshFixture } from './ssh-test-fixture.ts'
import { SshConnectionStore } from './store.ts'
import { SshCredentialsRequiredError } from './connections.ts'
import { SshWorkspaces } from './workspaces.ts'
import { sshScratchPaths } from './scratch.ts'
import { DesktopSessionRuntime } from '../desktop-session-runtime.ts'
import { languageModel, modelEntry, toolStream, finalStream } from '../subagent-test-fixture.ts'

const tool = (name: string) => BUILTIN_TOOLS.find(item => item.name === name)!

it('选择已知 SSH 工作路径只需验证目录，浏览目录才读取子项', async t => {
  const env = await sshFixture(t, 'protocol')
  await env.connections.connect(env.id, env.fingerprint)
  const host = env.connections.host(env.id)
  const workspaces = new SshWorkspaces(env.connections)
  t.mock.method(host.io.fs, 'readdir', async () => { throw new Error('不可列出目录') })
  assert.equal((await workspaces.select(host.target, 'project')).workingDirectory, env.project)
  await assert.rejects(env.connections.directory(env.id, env.project), /不可列出目录/)
  await writeFile(join(env.root, 'project/file.txt'), '')
  await assert.rejects(workspaces.select(host.target, `${env.project}/file.txt`), /请选择远端文件夹/)
})

it('未知主机先返回指纹，认证失败和取消不部署组件，密码不进入公开配置', async t => {
  const env = await sshFixture(t)
  const changes: string[] = []
  env.connections.on('changed', () => changes.push(env.connections.status(env.id)))
  assert.equal(env.connections.status(env.id), 'disconnected')
  assert.deepEqual(await env.connections.connect(env.id), { status: 'trust-required', fingerprint: env.fingerprint, host: `127.0.0.1:${(await env.store.get(env.id)).connection.port}` })
  assert.deepEqual(changes.splice(0), ['connecting', 'disconnected'])
  assert.equal(env.commands.length, 0)
  await assert.rejects(env.connections.connect(env.id, 'SHA256:wrong'), /指纹/)
  await assert.rejects(env.connections.connect(env.id, env.fingerprint, 'wrong'), SshCredentialsRequiredError)
  assert.deepEqual(changes.splice(0), ['connecting', 'disconnected', 'connecting', 'disconnected'])
  const publicData = JSON.stringify(await env.store.list())
  assert.ok(!publicData.includes((await env.store.get(env.id)).secret!))
  assert.equal((await env.store.list())[0]?.fingerprint, undefined)
  const connecting = env.connections.connect(env.id, env.fingerprint)
  assert.equal(env.connections.status(env.id), 'connecting')
  assert.equal(env.connections.connect(env.id, env.fingerprint), connecting)
  env.connections.disconnect(env.id)
  assert.equal(env.connections.status(env.id), 'disconnected')
  await assert.rejects(connecting, /取消/)
  assert.deepEqual(changes, ['connecting', 'disconnected'])
  assert.equal(env.connections.isConnected(env.id), false)
  await assert.rejects(env.connections.resume(env.id), /请先点击/)
  assert.equal(env.commands.length, 0)
})

it('损坏或不能解密的配置不被覆盖，临时密码不持久化，修改服务器会清除旧指纹', async t => {
  const env = await sshFixture(t)
  const file = join(env.root, 'connections.json')
  const current = (await env.store.get(env.id)).connection
  assert.ok(!(await readFile(file, 'utf8')).includes((await env.store.get(env.id)).secret!))
  await env.store.trust(env.id, env.fingerprint)
  await env.store.save({ ...current, host: 'localhost', secret: '', rememberSecret: false })
  assert.equal((await env.store.list())[0]?.fingerprint, undefined)
  await env.store.save({ ...current, secret: 'fixture-secret', rememberSecret: true })
  const bytes = await readFile(file, 'utf8')
  assert.ok(!bytes.includes('fixture-secret'))
  const locked = new SshConnectionStore(file, { isAvailable: () => true, encrypt: () => '', decrypt: () => { throw new Error('locked') } })
  await assert.rejects(locked.save({ ...current, secret: '', rememberSecret: true }), /无法解密/)
  assert.equal(await readFile(file, 'utf8'), bytes)
  await writeFile(file, '{broken')
  await assert.rejects(env.store.save({ ...current, name: 'new' }), /无法读取/)
  assert.equal(await readFile(file, 'utf8'), '{broken')
})

it('真实 SSH/SFTP 与 Linux 组件完成文件、检查点、输出、后台停止、PTY 和组件清理', {
  skip: process.env.WHYCODE_SSH_INTEGRATION !== '1', timeout: 120_000,
}, async t => {
  const env = await sshFixture(t, true)
  await assert.rejects(env.connections.resume(env.id), /请先点击/)
  assert.equal(env.commands.length, 0)
  assert.equal((await env.connections.connect(env.id, env.fingerprint)).status, 'connected')
  const host = env.connections.host(env.id)
  const io = env.connections.io(host.target)
  const ctx: ToolContext = { workspaceIO: io, projectDir: env.project, additionalDirs: [], abortSignal: new AbortController().signal }
  assert.equal((await tool('WriteFile').execute({ path: '目录/说明.txt', content: 'hello\n世界\n' }, ctx)).isError, false)
  assert.equal(await readFile(join(env.root, 'project/目录/说明.txt'), 'utf8'), 'hello\n世界\n')
  const read = await tool('ReadFile').execute({ path: '目录/说明.txt' }, ctx)
  assert.match(read.data, /世界/)
  const checkpoints = new CheckpointManager({ sessionId: randomUUID(), sessionDir: join(env.root, 'journal'), workspaceIO: io })
  const file = `${env.project}/目录/说明.txt`
  const prepared = await checkpoints.prepare('edit', 'turn', { kind: 'exact-files', paths: [file] })
  assert.ok(prepared, checkpoints.disabled ?? 'checkpoint unavailable')
  assert.equal((await tool('EditFile').execute({ edits: [{ path: file, oldText: 'hello', newText: 'changed' }] }, ctx)).isError, false)
  const checkpoint = await checkpoints.finalize(prepared)
  assert.ok(checkpoint)
  assert.equal((await checkpoints.restore('edit', 'files')).ok, true)
  assert.equal(await io.fs.readFile(file, 'utf8'), 'hello\n世界\n')
  const files = new WorkspaceFiles()
  const view = await files.open(1, { runtimeId: 'remote', kind: 'file', path: file }, env.project, () => {}, io)
  assert.ok(view.kind === 'file' && view.remote && view.url)
  assert.equal(await (await files.response(new Request(view.url))).text(), 'hello\n世界\n')
  await assert.rejects(files.pathFor(1, view.id), /远端/)
  files.closeOwner(1)

  const command = host.processes.spawn("printf '中文'; printf 'error' >&2", env.project)
  let output = ''
  command.stdout.setEncoding('utf8'); command.stdout.on('data', chunk => { output += chunk })
  let errors = ''
  command.stderr.setEncoding('utf8'); command.stderr.on('data', chunk => { errors += chunk })
  assert.deepEqual(await once(command, 'close'), [0])
  assert.equal(output, '中文')
  assert.equal(errors, 'error')
  const noninteractive = await tool('RunCommand').execute({ command: "read value || printf 'stdin closed'", timeoutMs: 2_000 }, ctx)
  assert.equal(noninteractive.isError, false)
  assert.equal(noninteractive.data, 'stdin closed')
  const manager = new CommandSessionManager(join(env.root, 'tasks'))
  t.after(() => manager.shutdown())
  const { manageCommand: manage, runCommand } = createCommandTools(manager, 'session', io)
  assert.match(runCommand.prompt, /使用 Bash。|使用 Bash，/)
  const oversized = await runCommand.execute({ command: '#' + '测'.repeat(350_000) }, ctx)
  assert.equal(oversized.isError, true)
  assert.match(oversized.data, /1 MiB/)
  assert.doesNotMatch(oversized.data, /结果未知|完整输出未保存/)
  assert.ok(env.connections.isConnected(env.id))
  const native = await runCommand.execute({
    command: 'read -r driver addr <<< "smart 123"; while read -r val; do printf "%s/%s/%s" "$driver" "$addr" "$val"; done < <(echo ok)',
  }, ctx)
  assert.deepEqual(native, { data: 'smart/123/ok', isError: false })
  const interactive = await manager.start({ sessionId: 'session', command: "shopt -qo posix && exit 3; [[ -n $BASH_VERSION ]] || exit 4; cat; printf '|EOF'", cwd: env.project, workspaceIO: io })
  await manage.execute({ action: 'write', taskId: interactive.id, input: '中文' }, ctx)
  await manage.execute({ action: 'close', taskId: interactive.id, input: '😀\n' }, ctx)
  const readBackground = async (taskId: string) => {
    const deadline = Date.now() + 30_000
    let offset = 0
    let output = ''
    while (Date.now() < deadline) {
      const chunk = await manager.readOutput('session', taskId, offset, undefined, 500, t.signal)
      output += chunk.output
      offset = chunk.nextOffset
      if (chunk.task.status === 'completed' && !chunk.hasMore) return output
      assert.ok(chunk.task.status === 'running' || chunk.task.status === 'completed', chunk.task.failureReason)
    }
    assert.fail('后台日志未在时限内完成')
  }
  assert.equal(await readBackground(interactive.id), '中文😀\n|EOF')
  const started = await runCommand.execute({
    command: '[[ -n $BASH_VERSION && -t 0 && -t 1 ]] || exit 2; printf "ready> "; read first; read second; echo "pair=$first/$second"',
    runInBackground: true, tty: true, timeoutMs: 15_000,
  }, ctx)
  assert.equal(started.isError, false, started.data)
  assert.match(started.data, /状态：running（tty）/)
  const tty = (await manager.list('session')).find(task => task.tty)!
  assert.match(started.data, new RegExp(tty.id))
  const echo = await manage.execute({ action: 'write', taskId: tty.id, input: '第一行\r', waitMs: 500 }, ctx)
  assert.match(echo.data, /nextOffset:/)
  await manage.execute({ action: 'write', taskId: tty.id, input: 'second\r' }, ctx)
  const transcript = await readBackground(tty.id)
  assert.match(transcript, /ready> 第一行\r?\nsecond\r?\npair=第一行\/second/)
  assert.doesNotMatch(transcript, /\x1b/)
  const large = await manager.start({ sessionId: 'session', cwd: env.project, workspaceIO: io,
    command: "printf '开始😀\\n'; head -c 9437184 /dev/zero | tr '\\000' x; printf '\\n结束\\n'",
  })
  const log = await readBackground(large.id)
  assert.equal(log, `开始😀\n${'x'.repeat(9437184)}\n结束\n`)
  assert.equal(await readFile(join(env.root, 'tasks/session', `${large.id}.log`), 'utf8'), log)
  const background = await manager.start({ sessionId: 'session', command: 'sleep 60 & wait', cwd: env.project, workspaceIO: io })
  assert.equal(background.status, 'running')
  assert.equal((await manager.stop('session', background.id, { source: 'user' })).status, 'stopped')
  const shell = await manager.start({ sessionId: 'session', command: 'exec bash --noprofile --norc -i', cwd: env.project, workspaceIO: io, tty: true })
  // Bash 把前台作业放进独立进程组。忽略挂断及普通终止信号，验证停止会覆盖该作业组。
  await manager.writeInput('session', shell.id, `sh -c 'trap "" HUP TERM; echo "worker=$$!"; exec sleep 15'\r`)
  let outputLog = ''
  while (!/worker=\d+!/.test(outputLog)) {
    const chunk = await manager.readOutput('session', shell.id, Buffer.byteLength(outputLog), undefined, 5_000, t.signal)
    assert.equal(chunk.task.status, 'running', chunk.task.failureReason)
    outputLog += chunk.output
  }
  const worker = Number(/worker=(\d+)!/.exec(outputLog)![1])
  assert.equal((await manager.stop('session', shell.id, { source: 'user' })).status, 'stopped')
  const check = await tool('RunCommand').execute({ command: `test ! -r /proc/${worker}/stat || grep -q ') Z ' /proc/${worker}/stat` }, ctx)
  assert.equal(check.isError, false, check.data)
  assert.ok((await manager.backgroundTasks('session')).tasks.every(task => task.status !== 'running'))

  const terminal = host.processes.spawn('read value; stty size; printf "%s" "$value"', env.project, { cols: 80, rows: 24 })
  let terminalOutput = ''
  terminal.stdout.setEncoding('utf8'); terminal.stdout.on('data', chunk => { terminalOutput += chunk })
  await once(terminal, 'spawn')
  await terminal.resize(100, 30)
  const done = once(terminal, 'close')
  terminal.stdin.write('终端输入\n')
  assert.deepEqual(await done, [0])
  assert.match(terminalOutput, /30 100/)
  assert.match(terminalOutput, /终端输入/)

  const paused = host.processes.spawn('yes buffered-output', env.project, { cols: 80, rows: 24 })
  await once(paused, 'spawn')
  await delay(150)
  const concurrent = host.processes.spawn('printf responsive', env.project)
  concurrent.stdout.resume()
  assert.deepEqual(await once(concurrent, 'close'), [0])
  assert.ok(paused.stdout.writableLength < 256 * 1024)
  assert.equal(await paused.terminate(), true)
  assert.equal(env.connections.isConnected(env.id), true)

  await mkdir(join(env.root, 'project/.git'))
  await io.fs.writeFile(`${env.project}/AGENTS.md`, 'Remote fixture instructions')
  const journal = await new SessionStore(join(env.root, 'sessions')).create({
    workspace: { mode: 'ssh', target: host.target, label: 'fixture', home: env.remoteRoot, workingDirectory: env.project }, modelId: 'test:subagent',
  })
  const workspace = journal.metadataSnapshot.workspace
  const runtime = new DesktopSessionRuntime({ workspace, modelId: null, emit: () => {} })
  runtime.journal = journal
  const workspaces = new SshWorkspaces(env.connections)
  const remote = await workspaces.prepare(runtime)
  assert.ok(remote)
  await io.fs.writeFile(`${remote.scratch.mainDirectory}/keep.txt`, 'session scratch')
  await io.fs.mkdir(`${remote.scratch.mainDirectory}/attachments`)
  const earlier = randomUUID()
  const later = randomUUID()
  for (const id of [earlier, later]) {
    await io.fs.mkdir(`${remote.scratch.mainDirectory}/attachments/${id}`)
    await io.fs.writeFile(`${remote.scratch.mainDirectory}/attachments/${id}/input.txt`, '远端编辑后的内容')
  }
  const forkId = randomUUID()
  const forkScratch = sshScratchPaths(host.home, forkId)
  const sftpCopy = t.mock.method(host.io.fs, 'copyFile', () => assert.fail('Fork 不应通过 SFTP 传输临时文件'))
  await workspaces.snapshot(host, journal.sessionId, forkId, [earlier])
  const forkFile = `${forkScratch.mainDirectory}/attachments/${earlier}/input.txt`
  assert.equal(await io.fs.readFile(forkFile, 'utf8'), '远端编辑后的内容')
  await io.fs.writeFile(forkFile, '分支修改')
  assert.equal(await io.fs.readFile(`${remote.scratch.mainDirectory}/attachments/${earlier}/input.txt`, 'utf8'), '远端编辑后的内容')
  await assert.rejects(io.fs.stat(`${forkScratch.mainDirectory}/attachments/${later}`), { code: 'ENOENT' })
  assert.equal(await io.fs.readFile(`${forkScratch.mainDirectory}/keep.txt`, 'utf8'), 'session scratch')
  await io.fs.writeFile(`${forkScratch.mainDirectory}/keep.txt`, 'fork scratch')
  await assert.rejects(workspaces.snapshot(host, journal.sessionId, forkId, [earlier]))
  assert.equal(await io.fs.readFile(`${forkScratch.mainDirectory}/keep.txt`, 'utf8'), 'fork scratch')
  assert.equal(await io.fs.readFile(`${remote.scratch.mainDirectory}/keep.txt`, 'utf8'), 'session scratch')
  const linked = host.processes.spawn('ln -s keep.txt linked', remote.scratch.mainDirectory)
  assert.deepEqual(await once(linked, 'close'), [0])
  try {
    const rejectedId = randomUUID()
    await assert.rejects(workspaces.snapshot(host, journal.sessionId, rejectedId, []), /只支持普通文件和目录/)
    await assert.rejects(io.fs.stat(sshScratchPaths(host.home, rejectedId).rootDirectory), { code: 'ENOENT' })
  } finally {
    const unlinked = host.processes.spawn('unlink linked', remote.scratch.mainDirectory)
    assert.deepEqual(await once(unlinked, 'close'), [0])
  }
  assert.equal(sftpCopy.mock.callCount(), 0)
  await workspaces.removeScratch(forkId, journal.workspace)
  let calls = 0
  const events: CoreEvent[] = []
  const session = new AgentSession({
    model: modelEntry(languageModel(async options => {
      assert.match(JSON.stringify(options.prompt), /Remote fixture instructions/)
      return calls++ === 0 ? toolStream('WriteFile', { path: 'agent.txt', content: 'remote agent' }) : finalStream('完成')
    })),
    providerConfig: { apiKey: 'fixture-only' }, sessionRecorder: journal, workspaceIO: io,
    promptContext: { projectDir: env.project, homeDir: env.remoteRoot, osPlatform: 'linux' },
    emit: event => events.push(event), requestApproval: async () => ({ approved: true }),
  })
  assert.equal(await session.handleUserMessage('写入远端项目'), 'completed')
  await session.dispose()
  assert.equal(await io.fs.readFile(`${env.project}/agent.txt`, 'utf8'), 'remote agent')
  assert.ok(events.some(event => event.type === 'checkpoint-created'))

  const interrupted = host.processes.spawn('sleep 60', env.project)
  await once(interrupted, 'spawn')
  const failed = once(interrupted, 'error')
  for (const client of env.clients) client.end()
  assert.match(String((await failed)[0]), /SSH|closed|连接/)
  await delay(50)
  assert.equal(env.connections.isConnected(env.id), false)
  const disconnectedShells = io.commandShells
  assert.equal(disconnectedShells, undefined)
  assert.equal(io.spawnPty, undefined)
  assert.throws(() => io.fs.readFile(file), /未连接/)
  await env.store.save({ ...(await env.store.get(env.id)).connection, authentication: 'key', privateKeyPath: env.keyPath, secret: env.keyPassword, rememberSecret: false })
  await workspaces.connect(workspace)
  assert.ok(io.commandShells?.bash)
  assert.ok(io.spawnPty)
  assert.equal(await io.fs.readFile(file, 'utf8'), 'hello\n世界\n')

  await io.fs.writeFile(`${host.component.directory}/keep.txt`, 'keep')
  await assert.rejects(env.connections.remove(env.id), /未知文件/)
  await assert.rejects(workspaces.prepare(runtime), /请先点击/)
  assert.equal(await readFile(join(env.root, '.cache/whycode-remote/keep.txt'), 'utf8'), 'keep')
  await env.connections.connect(env.id)
  await env.connections.host(env.id).io.fs.unlink(`${host.component.directory}/keep.txt`)
  env.connections.disconnect(env.id)
  assert.equal(await readFile(join(env.root, 'project/目录/说明.txt'), 'utf8'), 'hello\n世界\n')
  assert.equal((await env.store.list()).length, 1)
  assert.equal(await readFile(join(env.root, '.cache/whycode-scratch', journal.sessionId, 'Main/keep.txt'), 'utf8'), 'session scratch')
  const commandCount = env.commands.length
  await assert.rejects(workspaces.prepare(runtime), /请先点击/)
  await assert.rejects(workspaces.select(host.target, env.project), /SSH 未连接/)
  assert.equal(env.commands.length, commandCount)

  await env.connections.connect(env.id)
  const componentDirectory = env.connections.host(env.id).component.directory
  const executable = (await io.fs.readdir(componentDirectory, { withFileTypes: true })).find(entry => entry.name.startsWith('host-'))!
  env.connections.disconnect(env.id)
  await assert.rejects(workspaces.connect(workspace), /请先点击/)
  await writeFile(join(env.root, '.cache/whycode-remote', executable.name), 'damaged component')
  await env.connections.connect(env.id)
  assert.equal(env.connections.isConnected(env.id), true)
  assert.equal(env.connections.host(env.id).component.identity, host.component.identity)
  const original = await env.store.get(env.id)
  const removal = env.connections.remove(env.id)
  await assert.rejects(env.connections.connect(env.id), /正在清理/)
  await removal
  assert.equal(env.connections.isConnected(env.id), false)
  assert.deepEqual(await env.store.list(), [])
  await assert.rejects(access(join(env.root, '.cache/whycode-remote')), { code: 'ENOENT' })
  assert.equal(await readFile(join(env.root, '.cache/whycode-scratch', journal.sessionId, 'Main/keep.txt'), 'utf8'), 'session scratch')
  assert.equal(await readFile(join(env.root, 'project/agent.txt'), 'utf8'), 'remote agent')

  await assert.rejects(workspaces.prepare(runtime), /连接不存在或已删除/)
  const replacement = await env.store.save({ ...original.connection, id: undefined, secret: original.secret, name: '重新添加的服务器' })
  assert.notEqual(replacement.id, env.id)
  await assert.rejects(workspaces.prepare(runtime), /连接不存在或已删除/)
  const changes: string[] = []
  env.connections.on('changed', () => changes.push(env.connections.status(replacement.id)))
  await env.connections.connect(replacement.id, env.fingerprint)
  assert.equal((await workspaces.select(host.target, env.project)).workingDirectory, env.project)
  assert.equal((await workspaces.prepare(runtime))?.scratch.rootDirectory, remote.scratch.rootDirectory)
  assert.equal(await io.fs.readFile(`${remote.scratch.mainDirectory}/keep.txt`, 'utf8'), 'session scratch')
  const continued = await tool('RunCommand').execute({ command: "printf 'resumed'", timeoutMs: 2_000 }, { ...ctx, workspaceIO: runtime.workspaceIO })
  assert.equal(continued.isError, false)
  assert.equal(continued.data, 'resumed')
  await workspaces.removeScratch(journal.sessionId, journal.workspace)
  await assert.rejects(access(join(env.root, '.cache/whycode-scratch')), { code: 'ENOENT' })
  assert.ok((await workspaces.prepare(runtime))?.scratch.mainDirectory)
  await access(join(env.root, '.cache/whycode-scratch', journal.sessionId, 'Main'))
  env.connections.disconnect(replacement.id)
  assert.deepEqual(changes, ['connecting', 'connected', 'disconnected'])
})
