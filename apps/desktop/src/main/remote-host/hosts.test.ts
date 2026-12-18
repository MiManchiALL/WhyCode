import assert from 'node:assert/strict'
import { it, type TestContext } from 'node:test'
import { mkdtemp, mkdir, open, readFile, writeFile, rm, realpath, copyFile, access, symlink, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, relative, resolve, toNamespacedPath } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn, spawnSync } from 'node:child_process'
import { connect, createServer } from 'node:net'
import { randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { Duplex, Readable } from 'node:stream'
import { createRequire } from 'node:module'
import { setTimeout as delay } from 'node:timers/promises'
import ssh2 from 'ssh2'
import {
  BUILTIN_TOOLS, CheckpointManager, CommandSessionManager, createCommandTools, powerShellCommandArgs, shellCommand,
  SessionStore, uploadFileAttachments, uploadedFiles, type ToolContext,
} from '@whycode/core'
import { uploadedFilePath } from '@whycode/core/file-attachments'
import { prepareUserMessageAttachments } from '../user-message-attachments.ts'
import { mutateGitRepository } from '../git-actions.ts'
import { readGitSnapshot } from '../git-snapshot.ts'
import { openGitRepository } from '../git-repository.ts'
import { GitNotFoundError, runGit } from '../git-process.ts'
import { RemoteHosts } from './hosts.ts'
import { HostProcess, hostRequest } from './process.ts'
import { DesktopWorkspaces } from '../desktop-workspaces.ts'
import { SshWorkspaces } from '../ssh/workspaces.ts'
import { SshConnections } from '../ssh/connections.ts'
import { SshConnectionStore } from '../ssh/store.ts'
import { DesktopSessionRuntime } from '../desktop-session-runtime.ts'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../..')
const executable = join(root, '.cache/remote-host-tests/whycode-host.exe')
let compiled = false
async function unusedPort() {
  const server = createServer()
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as import('node:net').AddressInfo).port
  await new Promise<void>(resolve => server.close(() => resolve()))
  return port
}
function startComponent(executable: string, withoutGit: boolean) {
  const child = spawn(executable, [], { windowsHide: true, env: withoutGit ? { ...process.env, PATH: '' } : undefined, stdio: ['pipe', 'pipe', 'pipe'] })
  let stderr = ''
  child.stderr.on('data', data => { stderr += String(data) })
  let timer: ReturnType<typeof setTimeout>
  const ready = new Promise<void>((resolve, reject) => {
    timer = setTimeout(() => reject(new Error(stderr || 'component startup timeout')), 10_000)
    let output = ''
    child.stdout.on('data', data => { output += String(data); if (output.includes('已允许连接')) resolve() })
    child.once('error', reject)
    child.once('exit', code => reject(new Error(`${code}: ${stderr}`)))
  }).finally(() => clearTimeout(timer))
  child.stdin.end('CONNECT\n')
  return { process: child, ready }
}
async function startHost(t: TestContext, relay = '', withoutGit = false) {
  if (!compiled) {
    await mkdir(dirname(executable), { recursive: true })
    const go = process.env.WHYCODE_GO ?? join(root, '.cache/toolchains/go/bin/go.exe')
    const result = spawnSync(go, ['build', '-o', executable, '.'], { cwd: join(root, 'remote-host'), windowsHide: true, encoding: 'utf8' })
    if (result.error && !process.env.WHYCODE_GO) {
      const fallback = spawnSync('go', ['build', '-o', executable, '.'], { cwd: join(root, 'remote-host'), windowsHide: true, encoding: 'utf8' })
      assert.equal(fallback.status, 0, fallback.stderr)
    } else assert.equal(result.status, 0, result.stderr)
    compiled = true
  }
  const directory = await mkdtemp(join(await realpath(tmpdir()), 'whycode-host-test-'))
  const keys = ssh2.utils.generateKeyPairSync('ecdsa', { bits: 256 })
  const controller = ssh2.utils.generateKeyPairSync('ecdsa', { bits: 256 })
  const id = randomUUID()
  const port = await unusedPort()
  const config = join(directory, 'connection.json')
  await writeFile(config, JSON.stringify({ id, name: 'fixture', hostKey: keys.private, controllerKey: controller.public, port, lan: false, relay, networkSecret: 'fixture-network-secret-not-for-production' }))
  const ownedExe = join(directory, 'whycode-host.exe')
  await copyFile(executable, ownedExe)
  const resources = join(root, 'apps/desktop/resources/remote/windows-host')
  if (relay) {
    await copyFile(join(resources, 'easytier-core.exe'), join(directory, 'easytier-core.exe'))
    // Prevent a developer's system-wide Npcap from hiding an accidental capture dependency.
    await writeFile(join(directory, 'Packet.dll'), 'packet capture is unavailable in this fixture')
  }
  const component = startComponent(ownedExe, withoutGit)
  let hosts: RemoteHosts | undefined
  t.after(async () => {
    await hosts?.close()
    if (component.process.exitCode === null) {
      const closed = once(component.process, 'close')
      component.process.kill()
      await closed
    }
    // Windows 可能在组件进程退出后才释放同一 Job 中的组网程序文件。
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })
  await component.ready
  const codec = { isAvailable: () => true, encrypt: (text: string) => text, decrypt: (text: string) => text }
  const store = join(directory, 'controller'); await mkdir(store)
  await writeFile(join(store, 'hosts.json'), JSON.stringify([{ id, name: 'fixture', address: relay ? '' : '127.0.0.1', relay, port, encryptedKeys: JSON.stringify({ controllerPrivate: controller.private, controllerPublic: controller.public, hostPrivate: keys.private, hostPublic: keys.public, networkSecret: 'fixture-network-secret-not-for-production' }) }]))
  hosts = new RemoteHosts(store, relay ? directory : resources, codec)
  return { hosts, id, directory, controller, keys, port }
}

async function fixture(t: TestContext, withoutGit = false) {
  const env = await startHost(t, '', withoutGit)
  await env.hosts.connect(env.id)
  return env
}

it('Windows host: authenticated files, PowerShell output, isolated paths and cleanup', { skip: process.platform !== 'win32', timeout: 120_000 }, async t => {
  const env = await fixture(t)
  const host = env.hosts.connection(env.id)
  const sessionId = randomUUID()
  await hostRequest(host.client, { action: 'prepare', id: sessionId, workspaceId: sessionId })
  const directory = join(host.root, 'workspaces', sessionId)
  const filename = join(directory, '中文 空格.txt')
  await host.io.fs.writeFile(filename, '远端 🐈\n')
  assert.equal(await host.io.fs.readFile(filename, 'utf8'), '远端 🐈\n')
  assert.equal(await host.io.fs.realpath(filename), filename)
  await assert.rejects(host.io.fs.realpath(join(directory, 'not-created.txt')), { code: 'ENOENT' })
  await host.io.fs.rename(filename, join(directory, 'renamed.txt'))
  assert.equal(await readFile(join(directory, 'renamed.txt'), 'utf8'), '远端 🐈\n')
  const ctx: ToolContext = { workspaceIO: host.io, projectDir: directory, additionalDirs: [], abortSignal: new AbortController().signal }
  const tool = (name: string, input: object) => {
    const definition = BUILTIN_TOOLS.find(item => item.name === name)!
    return definition.execute(definition.inputSchema.parse(input), ctx)
  }
  assert.match((await tool('ReadFile', { path: 'renamed.txt' })).data, /远端 🐈/u)
  // 连接包使用真实长路径，控制端的 TEMP 可能使用同一目录的 8.3 短名。
  const fromTemp = join(tmpdir(), basename(env.directory), relative(env.directory, directory), 'renamed.txt')
  assert.match((await tool('ReadFile', { path: toNamespacedPath(fromTemp) })).data, /远端 🐈/u)
  assert.match((await tool('Glob', { pattern: '*.txt' })).data, /renamed\.txt/u)
  assert.match((await tool('Grep', { pattern: '远端' })).data, /远端 🐈/u)
  const prompt = await tool('RunCommand', { command: 'Read-Host "confirm"', timeoutMs: 10_000 })
  assert.ok(prompt.isError)
  assert.match(prompt.data, /NonInteractive|ReadHostCommand/)
  const checkpoints = new CheckpointManager({ sessionId, sessionDir: join(env.directory, 'checkpoints'), workspaceIO: host.io })
  const prepared = await checkpoints.prepare('delete-file', 'turn', { kind: 'exact-files', paths: [join(directory, 'renamed.txt')] })
  assert.ok(prepared, checkpoints.disabled ?? 'checkpoint missing')
  await host.io.fs.unlink(join(directory, 'renamed.txt'))
  await assert.rejects(host.io.fs.stat(join(directory, 'renamed.txt')), { code: 'ENOENT' })
  assert.ok(await checkpoints.finalize(prepared))
  const restored = await checkpoints.restore('delete-file', 'files')
  assert.equal(restored.ok, true, restored.error)
  assert.equal(await readFile(join(directory, 'renamed.txt'), 'utf8'), '远端 🐈\n')
  const output = await hostRequest(host.client, { action: 'command', cwd: directory, args: powerShellCommandArgs("[pscustomobject]@{ A='中文'; B=2 }; Write-Output 'done'") })
  assert.match(output.toString('utf8'), /中文/u); assert.match(output.toString('utf8'), /done/u)
  await assert.rejects(hostRequest(host.client, { action: 'command', cwd: directory, args: powerShellCommandArgs('exit 5') }))
  const longError = powerShellCommandArgs("[Console]::Error.Write('first-' + ('x' * 5000) + '-last'); exit 5")
  await assert.rejects(hostRequest(host.client, { action: 'command', cwd: directory, args: longError }, undefined, {
    errorPrefixChars: 4500,
  }), { message: 'first-' + 'x'.repeat(4494) })
  const nestedDirectory = join(directory, "nested '目录")
  await host.io.fs.mkdir(join(nestedDirectory, 'child'), { recursive: true })
  await host.io.fs.writeFile(join(nestedDirectory, 'child', 'data.txt'), 'owned')
  await host.io.fs.rm(nestedDirectory, { recursive: true, force: true })
  await assert.rejects(access(nestedDirectory), { code: 'ENOENT' })
  await hostRequest(host.client, { action: 'remove-session', id: sessionId })
  await assert.rejects(hostRequest(host.client, { action: 'remove-session', id: '../workspaces' }))
  await assert.rejects(hostRequest(host.client, { action: 'remove-session', id: sessionId, workspaceId: '..' }))
  assert.equal(await readFile(join(directory, 'renamed.txt'), 'utf8'), '远端 🐈\n')
})

it('Windows host: attachment uploads accept out-of-order acknowledgements and wait for pending writes on failure', {
  skip: process.platform !== 'win32', timeout: 30_000,
}, async t => {
  const env = await fixture(t)
  const { io, sftp } = env.hosts.connection(env.id)
  const target = { scratch: env.directory, directory: join(env.directory, 'archives'), io }
  const path = join(env.directory, '附件.docx')
  const bytes = randomBytes(578_542)
  await writeFile(path, bytes)
  const write = sftp.write.bind(sftp)
  const close = sftp.close.bind(sftp)
  let pending = 0, peak = 0, replies = 0
  let fail = false
  let releaseFirst: () => void
  t.mock.method(sftp, 'write', ((handle, buffer, offset, length, position, done) => {
    peak = Math.max(peak, ++pending)
    write(handle, buffer, offset, length, position, error => {
      const acknowledge = (result = error) => { pending--; done(result) }
      // Delay the first acknowledgement until the caller has handled the second one.
      if (++replies === 1) { releaseFirst = acknowledge; return }
      if (replies === 2) {
        acknowledge(fail ? new Error('test write failure') : error)
        setImmediate(releaseFirst)
      } else acknowledge()
    })
  }) satisfies typeof sftp.write)
  t.mock.method(sftp, 'close', ((handle, done) => {
    assert.equal(pending, 0)
    close(handle, done)
  }) satisfies typeof sftp.close)
  const progress: number[] = []
  const upload = () => uploadFileAttachments([{ kind: 'path', path }], target, new AbortController().signal, (_, percent) => progress.push(percent))
  const result = await upload()
  assert.ok(peak > 1 && peak <= 4)
  assert.equal(progress[0], 0)
  assert.equal(progress.at(-1), 100)
  assert.deepEqual(progress, [...new Set(progress)].sort((a, b) => a - b))
  assert.deepEqual(await readFile(uploadedFilePath(target.scratch, result.files[0]!)), bytes)
  await result.rollback()

  fail = true
  replies = 0
  progress.length = 0
  await assert.rejects(upload(), /test write failure/u)
  assert.ok(!progress.includes(100))
  assert.deepEqual(await readdir(target.directory), [])
  assert.deepEqual(await readdir(join(target.scratch, 'attachments')), [])
})

it('Windows host: Git reads and writes the selected project with native arguments and binary output', { skip: process.platform !== 'win32', timeout: 90_000 }, async t => {
  const env = await fixture(t)
  const path = join(env.directory, "项目 ' & test")
  await mkdir(path)
  const selected = await env.hosts.select(env.id, path)
  const io = env.hosts.io(selected.hostId)
  assert.equal(await openGitRepository(path, io), null)
  assert.equal((await runGit(path, ['init', '-b', 'main'], { io })).code, 0)
  const repo = await openGitRepository(path, io)
  assert.ok(repo)
  const name = "示例 & '文件.bin"
  const bytes = Buffer.from([0, 10, 13, 255, 0, 128])
  await writeFile(join(path, name), bytes)
  const snapshot = await readGitSnapshot(Promise.resolve(repo), { mode: 'uncommitted' })
  assert.equal(snapshot.status, 'ready')
  assert.equal(snapshot.changes?.files[0]?.relativePath, name)
  const git = (args: string[]) => repo.text(args, '测试 Git', { readOnly: false })
  await git(['config', 'user.name', 'Test'])
  await git(['config', 'user.email', 'test@example.org'])
  await git(['config', 'commit.gpgsign', 'false'])
  const subject = '中文 "标题" $name & (test)'
  await mutateGitRepository(repo, { expectedBranch: 'main', expectedHead: null, action: { kind: 'commit', scope: 'all', message: subject } })
  assert.equal((await repo.history(0)).commits[0]?.subject, subject)
  assert.equal((await repo.run(['show', 'HEAD:' + name], { encoding: 'base64' })).stdout, bytes.toString('base64'))
  const expectedHead = await repo.head()
  await mutateGitRepository(repo, { expectedHead, expectedBranch: 'main', action: { kind: 'create', name: 'feature' } })
  const bare = join(env.directory, 'target.git')
  await git(['init', '--bare', bare])
  await git(['remote', 'add', 'origin', bare])
  await mutateGitRepository(repo, { expectedHead, expectedBranch: 'feature', action: { kind: 'push', remote: 'origin', targetRef: 'refs/heads/feature' } })
  assert.equal((await repo.info()).upstream?.ref, 'refs/remotes/origin/feature')
  await mutateGitRepository(repo, { expectedHead, expectedBranch: 'feature', action: { kind: 'switch', ref: 'refs/heads/main' } })
  assert.equal((await repo.info()).branch, 'main')
})

it('Windows host: missing Git is distinct from a non-repository', { skip: process.platform !== 'win32', timeout: 30_000 }, async t => {
  const env = await fixture(t, true)
  await assert.rejects(openGitRepository(env.directory, env.hosts.io(env.id)), GitNotFoundError)
})

it('Windows host: preparation and cleanup reject junctions and preserve external folders', { skip: process.platform !== 'win32', timeout: 30_000 }, async t => {
  const env = await fixture(t); const host = env.hosts.connection(env.id)
  const outside = join(env.directory, 'user-files'); await mkdir(outside); await writeFile(join(outside, 'keep.txt'), 'keep')
  await mkdir(host.root)
  await symlink(outside, join(host.root, 'scratch'), 'junction')
  await assert.rejects(hostRequest(host.client, { action: 'prepare', id: randomUUID() }), /链接/u)
  await assert.rejects(hostRequest(host.client, { action: 'remove-session', id: randomUUID() }), /链接/u)
  assert.deepEqual(await readdir(outside), ['keep.txt'])
  assert.equal(await readFile(join(outside, 'keep.txt'), 'utf8'), 'keep')
  await access(join(env.directory, 'connection.json'))
})

it('Windows host: no-TUN networking transports authenticated commands without packet capture', { skip: process.platform !== 'win32', timeout: 90_000 }, async t => {
  let address = process.env.WHYCODE_TEST_HOST_RELAY
  let relayEvents: Readable | undefined
  if (!address) {
    // A loopback-only relay cannot be reached by sockets bound to physical adapters.
    const binding = process.env.ET_BIND_DEVICE
    process.env.ET_BIND_DEVICE = 'false'
    t.after(() => { if (binding === undefined) delete process.env.ET_BIND_DEVICE; else process.env.ET_BIND_DEVICE = binding })
    address = `tcp://127.0.0.1:${await unusedPort()}`
    const relay = spawn(join(root, 'apps/desktop/resources/remote/windows-host/easytier-core.exe'), [
      '--no-tun', '--ipv4', '10.238.0.3', '--listeners', address, '--rpc-portal', `127.0.0.1:${await unusedPort()}`,
    ], {
      windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'],
      env: {
        ...process.env, ET_NETWORK_NAME: `test-relay-${randomUUID()}`, ET_NETWORK_SECRET: randomUUID(),
        RUST_LOG: 'easytier::peers::foreign_network_manager=info',
      },
    })
    const closed = new Promise<void>(resolve => relay.once('close', () => resolve()))
    t.after(async () => { if (relay.exitCode === null) relay.kill(); await closed })
    await once(relay, 'spawn')
    relayEvents = relay.stderr
  }
  const env = await startHost(t, address)
  if (relayEvents) {
    // “已允许连接”只表示主机开始监听。等本地中继确认首个节点加入，再开始控制端的连接计时。
    const lines = createInterface({ input: relayEvents, signal: AbortSignal.timeout(30_000) })
    let joined = false
    for await (const line of lines) {
      if (!line.includes('PeerAdded(')) continue
      joined = true
      break
    }
    relayEvents.resume()
    assert.ok(joined, '本地测试中继未确认 Windows 主机加入')
  }
  await env.hosts.connect(env.id)
  const result = await hostRequest(env.hosts.connection(env.id).client, { action: 'command', cwd: env.directory, args: powerShellCommandArgs("Write-Output 'whycode-network-probe'") })
  assert.match(result.toString(), /whycode-network-probe/u)
})

it('Windows host: raw streaming preserves large UTF-8 output and cancellation closes process trees', { skip: process.platform !== 'win32', timeout: 90_000 }, async t => {
  const env = await fixture(t); const host = env.hosts.connection(env.id)
  const process = new HostProcess(host.client, { action: 'command', cwd: env.directory, args: powerShellCommandArgs("[Console]::Write(('汉🙂' * 200000))") })
  const chunks: Buffer[] = []; process.stdout.on('data', data => chunks.push(data)); process.stderr.resume()
  const closed = new Promise<void>((resolve, reject) => { process.once('error', reject); process.once('close', code => { assert.equal(code, 0); resolve() }) })
  // Ordinary commands do not require EOF from the caller to finish.
  await closed
  assert.equal(Buffer.concat(chunks).toString('utf8'), '汉🙂'.repeat(200000))
  const pending = new HostProcess(host.client, { action: 'command', cwd: env.directory, args: powerShellCommandArgs('Start-Sleep -Seconds 60') })
  pending.stdout.resume(); pending.stderr.resume(); pending.on('error', () => {})
  await new Promise<void>(resolve => pending.once('spawn', resolve))
  pending.stdin.end()
  assert.equal(await pending.terminate(), true)
})

it('Windows host: command shells follow the host for foreground, background and terminal launches', {
  skip: process.platform !== 'win32', timeout: 40_000,
}, async t => {
  const { hosts, id, directory } = await fixture(t)
  const workspaceIO = hosts.io(id)
  const manager = new CommandSessionManager(join(directory, 'tasks'))
  t.after(() => manager.shutdown())
  const sessionId = randomUUID()
  const { runCommand, manageCommand } = createCommandTools(manager, sessionId, workspaceIO)
  const ctx = { workspaceIO, projectDir: directory, additionalDirs: [], abortSignal: t.signal }
  const version = await runCommand.execute({ command: '$PSVersionTable.PSVersion.Major' }, ctx)
  assert.equal(version.isError, false, version.data)
  assert.equal(version.data.trim(), runCommand.prompt.includes('PowerShell 7') ? '7' : '5')
  await assert.rejects(hostRequest(hosts.connection(id).client, {
    action: 'command', cwd: directory, shell: 'unsupported', args: ['exit 0'],
  }), /不可用的命令 Shell/)
  if (!workspaceIO.commandShells?.bash) {
    assert.doesNotMatch(runCommand.prompt, /Git Bash/)
    return
  }
  assert.match(runCommand.prompt, /Git Bash/)
  const bash = await runCommand.execute({ shell: 'bash', command: 'read -r x <<< 中文; printf "%s" "$x"; exit 7' }, ctx)
  assert.deepEqual(bash, { isError: true, data: '中文\n[退出码 7]' })
  for (const tty of [false, true]) {
    const started = await runCommand.execute({
      command: 'read -r word; [[ -n $BASH_VERSION ]] && echo "answer=$word"', shell: 'bash',
      runInBackground: true, tty, timeoutMs: 15_000,
    }, ctx)
    assert.equal(started.isError, false, started.data)
    const taskId = (await manager.list(sessionId)).find(task => task.status === 'running')!.id
    const reply = await manageCommand.execute({
      action: 'write', taskId, input: tty ? '中文\r' : '中文\n', waitMs: 5_000, offset: 0,
    }, ctx)
    assert.match(reply.data, /状态：completed[\s\S]*answer=中文/)
  }
})

it('Windows host: terminal rejects oversized commands without dropping the connection', {
  skip: process.platform !== 'win32', timeout: 20_000,
}, async t => {
  const { hosts, id, directory } = await fixture(t)
  const workspaceIO = hosts.io(id)
  const manager = new CommandSessionManager(join(directory, 'tasks'))
  const sessionId = randomUUID()
  try {
    const task = await manager.start({ sessionId, workspaceIO, cwd: directory, tty: true, command: 'a'.repeat(100_000) })
    assert.equal(hosts.status(id), 'connected')
    assert.match(task.failureReason ?? '', /启动失败：.*命令行长度限制/)
    if (workspaceIO.commandShells?.bash) {
      const bash = await manager.start({ sessionId, workspaceIO, cwd: directory, shell: 'bash', tty: true, command: '"'.repeat(20_000) })
      assert.match(bash.failureReason ?? '', /启动失败：.*命令行长度限制/)
    }
    assert.ok((await workspaceIO.fs.stat(directory)).isDirectory())
  } finally {
    await manager.shutdown()
  }
})

it('Windows host: terminal separates startup failures and process exit from program output', {
  skip: process.platform !== 'win32', timeout: 20_000,
}, async t => {
  const { hosts, id, directory } = await fixture(t)
  const workspaceIO = hosts.io(id)
  const manager = new CommandSessionManager(join(directory, 'tasks'))
  const sessionId = randomUUID()
  try {
    const command = "Write-Output 'alpha','','','beta'; [Console]::Write('no-newline'); exit 4"
    const options = { sessionId, workspaceIO, tty: true, command }
    const failed = await manager.start({ ...options, cwd: join(directory, 'missing') })
    const task = await manager.start({ ...options, cwd: directory })
    const { task: result, output } = await manager.readOutput(sessionId, task.id, 0, undefined, { collectMs: 5_000 }, t.signal)
    assert.equal(failed.status, 'failed')
    assert.match(failed.failureReason ?? '', /启动失败：.*missing/)
    assert.equal(failed.exitCode, null)
    assert.equal(result.exitCode, 4)
    assert.equal(output, 'alpha\r\n\r\n\r\nbeta\r\nno-newline')
  } finally {
    await manager.shutdown()
  }
})

it('Windows host: terminal still acknowledges cancellation when the output sink has failed', {
  skip: process.platform !== 'win32', timeout: 25_000,
}, async t => {
  const { hosts, id, directory } = await fixture(t)
  const io = hosts.io(id)
  // 重复写入单列、多字节字符，填满同样的 SSH 缓冲区时减少 ConPTY 滚屏次数。
  const command = "$block = '€' * 8192; while ($true) { [Console]::Write($block) }"
  const child = io.spawnPty!(shellCommand(io, command, 'pipe'), directory)
  child.stderr.resume()
  const closed = once(child, 'close', { signal: t.signal })
  const [channel] = await once(child.stdout, 'pipe', { signal: t.signal })
  assert.ok(channel instanceof Readable)
  while (channel.readableLength < channel.readableHighWaterMark) await delay(10, undefined, { signal: t.signal })
  child.stdout.destroy()
  const [stopped] = await Promise.all([child.terminate(), closed])
  assert.ok(stopped)
  assert.notEqual(child.exitCode, null)
  assert.equal(hosts.status(id), 'connected')
})

it('Windows host: terminal uses its own console and releases descendants on stop and disconnect', {
  skip: process.platform !== 'win32', timeout: 60_000,
}, async t => {
  const { hosts, id, directory } = await fixture(t)
  const workspaceIO = hosts.io(id)
  assert.ok(workspaceIO.spawnPty)
  const ctx = { workspaceIO, projectDir: directory, additionalDirs: [], abortSignal: t.signal }
  const manager = new CommandSessionManager(join(directory, 'tasks'))
  const sessionId = randomUUID()
  const { runCommand, manageCommand } = createCommandTools(manager, sessionId, workspaceIO)
  try {
    const started = await runCommand.execute({
      command: 'if ([Console]::IsInputRedirected -or [Console]::IsOutputRedirected) { exit 2 }; $v = Read-Host "value"; Write-Output ("received-" + $v); exit 7',
      runInBackground: true, tty: true, timeoutMs: 15_000,
    }, ctx)
    assert.equal(started.isError, false, started.data)
    const [task] = await manager.list(sessionId)
    assert.ok(task?.tty)
    const reply = await manageCommand.execute({
      action: 'write', taskId: task.id, input: '中文\r', offset: 0, waitMs: 5_000,
    }, ctx)
    assert.match(reply.data, /退出码：7[\s\S]*received-中文/)
    assert.doesNotMatch(reply.data, /\x1b/)

    await writeFile(join(directory, 'child.cjs'), 'console.log("pid=" + process.pid); setTimeout(() => {}, 30000)')
    for (const end of ['stop', 'disconnect']) {
      const pending = await manager.start({ sessionId, workspaceIO, cwd: directory, tty: true,
        command: `& '${process.execPath.replaceAll("'", "''")}' child.cjs` })
      let log = ''
      while (!/pid=\d+\r?\n/.test(log)) {
        const chunk = await manager.readOutput(sessionId, pending.id, Buffer.byteLength(log), undefined, 5_000, t.signal)
        assert.equal(chunk.task.status, 'running', chunk.task.failureReason)
        log += chunk.output
      }
      const pid = Number(/pid=(\d+)/.exec(log)![1])
      if (end === 'stop') {
        assert.equal((await manager.stop(sessionId, pending.id, { source: 'user' })).status, 'stopped')
      } else {
        await hosts.disconnect(id)
      }
      // 传输断开后主机异步回收 Job，无需重连或再次发送命令。
      const deadline = Date.now() + 5_000
      while (Date.now() < deadline) {
        try { process.kill(pid, 0) } catch (error) {
          assert.equal((error as NodeJS.ErrnoException).code, 'ESRCH')
          break
        }
        await delay(25)
      }
      assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
    }
  } finally {
    await manager.shutdown()
  }
})

it('Windows host: refreshing the list while forgetting a connected host sees the committed deletion', {
  skip: process.platform !== 'win32', timeout: 30_000,
}, async t => {
  const { hosts, id } = await fixture(t)
  const { closed } = hosts.connection(id)
  const refreshes: ReturnType<typeof hosts.list>[] = []
  hosts.on('changed', () => { refreshes.push(hosts.list()) })
  const deleting = hosts.forget(id)
  // Let the disconnect finish and the deletion enter storage before the next UI refresh.
  await closed
  await new Promise<void>(resolve => setImmediate(resolve))
  const refreshed = hosts.list()
  await deleting
  await Promise.all(refreshes)
  assert.deepEqual(await refreshed, [])
  assert.equal(hosts.status(id), 'disconnected')
  assert.deepEqual(JSON.parse(await readFile(join(hosts.directory, 'hosts.json'), 'utf8')), [])
  assert.deepEqual(await readdir(hosts.directory), ['hosts.json'])
})

it('Windows host: a blocked replacement preserves the pairing and allows retry after the file is released', {
  skip: process.platform !== 'win32', timeout: 30_000,
}, async t => {
  const { hosts, id } = await fixture(t)
  const path = join(hosts.directory, 'hosts.json')
  const original = await readFile(path)
  const reader = await open(path, 'r')
  try {
    await assert.rejects(hosts.forget(id), /无法更新本机连接记录/u)
  } finally {
    await reader.close()
  }
  assert.deepEqual(await readFile(path), original)
  assert.deepEqual(await readdir(hosts.directory), ['hosts.json'])
  assert.equal((await hosts.list())[0]?.status, 'disconnected')
  await hosts.forget(id)
  assert.deepEqual(await hosts.list(), [])
})

it('Windows host: an unrelated key is rejected and shutdown never falls back to local IO', { skip: process.platform !== 'win32', timeout: 30_000 }, async t => {
  const env = await fixture(t)
  const attacker = new ssh2.Client(); t.after(() => attacker.destroy())
  const other = ssh2.utils.generateKeyPairSync('ecdsa', { bits: 256 })
  await assert.rejects(new Promise<void>((resolve, reject) => { attacker.once('ready', resolve); attacker.once('error', reject); attacker.connect({ host: '127.0.0.1', port: env.port, username: 'whycode', privateKey: other.private, readyTimeout: 5000 }) }))
  const io = env.hosts.io(env.id)
  const disconnected = once(env.hosts, 'changed')
  env.hosts.connection(env.id).sftp.end()
  await disconnected
  assert.equal(env.hosts.status(env.id), 'disconnected')
  assert.equal(io.spawnPty, undefined)
  const disconnectedShells = io.commandShells
  assert.equal(disconnectedShells, undefined)
  assert.throws(() => io.fs.readFile(join(env.directory, 'connection.json')), /未连接/u)
  await env.hosts.connect(env.id)
  assert.ok(io.spawnPty)
  assert.ok(io.commandShells?.powershell)
  assert.equal(await io.fs.realpath(env.directory), env.directory)
  await env.hosts.disconnect(env.id)
  assert.throws(() => io.fs.readFile(join(env.directory, 'connection.json')), /未连接/u)
})

it('Windows host: defaults, forked scratch and cleanup keep other sessions and selected folders', { skip: process.platform !== 'win32', timeout: 30_000 }, async t => {
  const env = await fixture(t)
  const codec = { isAvailable: () => false, encrypt: () => '', decrypt: () => '' }
  const ssh = new SshConnections(new SshConnectionStore(join(env.directory, 'ssh.json'), codec), env.directory)
  t.after(() => ssh.close())
  const workspaces = new DesktopWorkspaces(new SshWorkspaces(ssh), env.hosts)
  const first = await env.hosts.select(env.id, '')
  const second = await env.hosts.select(env.id, '')
  assert.notEqual(first.workingDirectory, second.workingDirectory)
  await assert.rejects(access(first.workingDirectory), { code: 'ENOENT' })
  await workspaces.connect(first)
  await assert.rejects(access(first.workingDirectory), { code: 'ENOENT' })
  const draft = new DesktopSessionRuntime({ workspace: first, modelId: null, emit: () => {} })
  await workspaces.prepare(draft)
  await writeFile(join(first.workingDirectory, '保留.txt'), '保留')
  await workspaces.discardEmptyDraftDirectories(draft)
  await assert.rejects(access(draft.workspaceScratch!.rootDirectory), { code: 'ENOENT' })
  assert.equal(await readFile(join(first.workingDirectory, '保留.txt'), 'utf8'), '保留')
  const selected = await env.hosts.select(env.id, env.directory)
  assert.equal(selected.managed, false)
  const host = env.hosts.connection(env.id)
  const journal = await new SessionStore(join(env.directory, 'journals')).create({ workspace: first, modelId: 'test:text' })
  const source = journal.sessionId, fork = randomUUID()
  await workspaces.prepare(new DesktopSessionRuntime({ runtimeId: source, workspace: first, modelId: null, emit: () => {} }))
  const sourceScratch = workspaces.scratchPaths(first, source).rootDirectory
  await host.io.fs.writeFile(join(sourceScratch, 'log.txt'), 'complete output')
  const inputs = [join(env.directory, '附件.txt'), join(env.directory, 'later.txt')]
  for (const path of inputs) await writeFile(path, 'original')
  const folder = join(env.directory, '资料')
  await mkdir(folder)
  await writeFile(join(folder, '原件.txt'), 'folder content')
  const scratch = workspaces.scratchPaths(first, source).mainDirectory
  const prepared = await prepareUserMessageAttachments({
    journal, abortSignal: new AbortController().signal, imageInputMode: 'none', modelDisplayName: 'test',
    pdfProcessor: {
      async inspect(): Promise<never> { throw new Error('unexpected PDF') },
      async readPages(): Promise<never> { throw new Error('unexpected PDF') },
    },
    command: { type: 'user-message', text: '', fileAttachments: [
      ...inputs.map(path => ({ kind: 'path' as const, path })), { kind: 'path', path: folder, directory: true },
    ] },
    uploadTarget: { scratch, io: host.io },
  })
  const [earlier, later, directory] = uploadedFiles(prepared.fileAttachments)
  assert.ok(earlier && later && directory)
  assert.equal(await host.io.fs.readFile(uploadedFilePath(scratch, earlier), 'utf8'), 'original')
  await host.io.fs.writeFile(uploadedFilePath(scratch, earlier), 'edited')
  await workspaces.snapshot(host, source, fork, [earlier.id, directory.id])
  const forkMain = workspaces.scratchPaths(first, fork).mainDirectory
  assert.equal(await readFile(uploadedFilePath(forkMain, earlier), 'utf8'), 'edited')
  assert.equal(await readFile(join(uploadedFilePath(forkMain, directory), '原件.txt'), 'utf8'), 'folder content')
  await assert.rejects(access(uploadedFilePath(forkMain, later)), { code: 'ENOENT' })
  assert.equal(await readFile(inputs[0]!, 'utf8'), 'original')
  await workspaces.removeSessionFiles(source, first)
  await assert.rejects(access(sourceScratch), { code: 'ENOENT' })
  assert.equal(await readFile(join(workspaces.scratchPaths(first, fork).rootDirectory, 'log.txt'), 'utf8'), 'complete output')
  await assert.rejects(workspaces.removeSessionFiles(fork, { ...first, workingDirectory: join(env.directory, randomUUID()) }, true), /归属/u)
  await access(first.workingDirectory)
  await workspaces.removeSessionFiles(fork, first, true)
  assert.equal(env.hosts.status(env.id), 'connected')
  await assert.rejects(access(host.root), { code: 'ENOENT' })
  await workspaces.removeSessionFiles(randomUUID(), selected, true)
  assert.equal(await host.io.fs.readFile(inputs[0]!, 'utf8'), 'original')
  await access(join(env.directory, 'connection.json'))
})

it('Windows host: an existing session rebuilds cleaned directories and saves command logs after reconnect', { skip: process.platform !== 'win32', timeout: 60_000 }, async t => {
  for (const keepWorkspaces of [true, false]) await t.test(keepWorkspaces ? 'temporary files' : 'all work files', async t => {
    const env = await fixture(t)
    const ssh = new SshConnections(new SshConnectionStore(join(env.directory, 'ssh.json'), { isAvailable: () => false, encrypt: () => '', decrypt: () => '' }), env.directory)
    t.after(() => ssh.close())
    const workspaces = new DesktopWorkspaces(new SshWorkspaces(ssh), env.hosts)
    const workspace = await env.hosts.select(env.id, '')
    const runtime = new DesktopSessionRuntime({ workspace, modelId: null, emit: () => {} })
    runtime.registerSession()
    await workspaces.prepare(runtime)
    const scratch = runtime.workspaceScratch!
    const io = runtime.workspaceIO!
    const saved = join(workspace.workingDirectory, 'keep.txt')
    await io.fs.writeFile(saved, 'work')
    await io.fs.writeFile(join(scratch.mainDirectory, 'old.txt'), 'temporary')
    const root = env.hosts.connection(env.id).root
    await workspaces.removeSessionFiles(runtime.runtimeId, workspace, !keepWorkspaces)
    await env.hosts.disconnect(env.id)
    await assert.rejects(access(join(root, 'scratch')), { code: 'ENOENT' })
    if (keepWorkspaces) assert.equal(await readFile(saved, 'utf8'), 'work')
    else await assert.rejects(access(join(root, 'workspaces')), { code: 'ENOENT' })
    await access(join(env.directory, 'connection.json'))

    await env.hosts.connect(env.id)
    await workspaces.connect(workspace)
    if (!keepWorkspaces) await assert.rejects(access(root), { code: 'ENOENT' })
    await workspaces.prepare(runtime)
    assert.deepEqual(runtime.workspaceScratch, scratch)
    assert.deepEqual(await readdir(scratch.mainDirectory), [])
    await access(scratch.subagentsDirectory)
    if (!keepWorkspaces) assert.deepEqual(await readdir(workspace.workingDirectory), [])
    const run = BUILTIN_TOOLS.find(tool => tool.name === 'RunCommand')!
    const result = await run.execute(run.inputSchema.parse({ command: "[Console]::Write(('恢复日志' + [char]10) * 6000)", cwd: scratch.mainDirectory }), {
      workspaceIO: io, projectDir: workspace.workingDirectory, scratchDirectory: scratch.mainDirectory,
      additionalDirs: [scratch.rootDirectory], abortSignal: new AbortController().signal,
    })
    assert.equal(result.isError, false, result.data)
    const logs = join(scratch.mainDirectory, 'command-output')
    const files = await readdir(logs)
    assert.equal(files.length, 1)
    assert.equal(await readFile(join(logs, files[0]!), 'utf8'), '恢复日志\n'.repeat(6000))
  })
})

it('Windows host: cancelling an in-flight handshake settles and leaves no connected state', { skip: process.platform !== 'win32', timeout: 30_000 }, async t => {
  const env = await fixture(t)
  await env.hosts.disconnect(env.id)
  const server = createServer()
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const connected = once(server, 'connection')
  const port = (server.address() as import('node:net').AddressInfo).port
  await env.hosts.update(env.id, { name: 'cancel', address: '127.0.0.1', port, relay: '' })
  const pending = assert.rejects(env.hosts.connect(env.id))
  const [socket] = await connected
  try {
    await env.hosts.disconnect(env.id)
    await pending
    assert.equal(env.hosts.status(env.id), 'disconnected')
  } finally {
    socket.destroy()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
})

async function relayedFixture(t: TestContext, downstream?: Duplex) {
  const env = await fixture(t)
  await env.hosts.disconnect(env.id)
  const relay = createServer()
  await new Promise<void>(resolve => relay.listen(0, '127.0.0.1', resolve))
  t.after(() => { relay.close() })
  const port = (relay.address() as import('node:net').AddressInfo).port
  await env.hosts.update(env.id, { name: 'interrupted', address: '127.0.0.1', port, relay: '' })
  const accepted = once(relay, 'connection')
  const pending = env.hosts.connect(env.id)
  const [controller] = await accepted
  const component = connect(env.port, '127.0.0.1')
  t.after(() => { controller.destroy(); component.destroy() })
  for (const socket of [controller, component]) {
    socket.on('error', (error: NodeJS.ErrnoException) => assert.equal(error.code, 'ECONNRESET'))
  }
  controller.pipe(component)
  if (downstream) component.pipe(downstream).pipe(controller)
  else component.pipe(controller)
  await pending
  return { ...env, controller, component }
}

it('Windows host: sustained binary transfers survive delayed keepalive replies and the request deadline', { skip: process.platform !== 'win32', timeout: 65_000 }, async t => {
  // 把已加密的响应限速到约 16 KiB/s，保活应答排在数据之后。正常传输超过 8 秒和 30 秒两个旧期限。
  let throttle = false
  const downstream = Duplex.from(async function* (source: AsyncIterable<Buffer>) {
    for await (const chunk of source) {
      if (!throttle) { yield chunk; continue }
      for (let offset = 0; offset < chunk.length; offset += 16_384) {
        const part = chunk.subarray(offset, offset + 16_384)
        await delay(part.length / 16.384)
        yield part
      }
    }
  })
  const env = await relayedFixture(t, downstream)
  const host = env.hosts.connection(env.id)
  const data = Buffer.alloc(512 * 1024, 0xa5)
  await writeFile(join(env.directory, 'payload.bin'), data)
  throttle = true
  const bytes = await hostRequest(host.client, {
    action: 'command', cwd: env.directory,
    args: powerShellCommandArgs("[Console]::OpenStandardOutput().Write([IO.File]::ReadAllBytes((Join-Path $PWD 'payload.bin')), 0, 524288)"),
  })
  throttle = false
  assert.deepEqual(bytes, data)
  assert.equal(env.hosts.status(env.id), 'connected')
  await hostRequest(host.client, { action: 'hello' })
})

it('Windows host: a half-open connection goes offline without starting a second connection during deletion', { skip: process.platform !== 'win32', timeout: 25_000 }, async t => {
  const env = await relayedFixture(t)
  const { controller, component } = env
  const workspace = await env.hosts.select(env.id, '')
  // 保留 TCP，但丢弃两端后续数据，模拟远端停止后转发端口仍未关闭。
  for (const socket of [controller, component]) {
    socket.unpipe()
    socket.resume()
  }
  const ssh = new SshConnections(new SshConnectionStore(join(env.directory, 'ssh.json'), { isAvailable: () => false, encrypt: () => '', decrypt: () => '' }), env.directory)
  t.after(() => ssh.close())
  const workspaces = new DesktopWorkspaces(new SshWorkspaces(ssh), env.hosts)
  const states: string[] = []
  const losses: unknown[] = []
  env.hosts.on('connection-lost', event => losses.push(event))
  env.hosts.on('changed', () => states.push(env.hosts.status(env.id)))
  await assert.rejects(workspaces.removeSessionFiles(randomUUID(), workspace, true), /未连接/)
  assert.deepEqual(states, ['disconnected'])
  assert.deepEqual(losses, [{ hostId: env.id, reason: 'ssh-error', code: 'client-timeout' }])
  await assert.rejects(workspaces.removeSessionFiles(randomUUID(), workspace, true), /未连接/)
})

it('Windows host: a silent peer cannot leave the connection pending indefinitely', { skip: process.platform !== 'win32', timeout: 30_000 }, async t => {
  const env = await fixture(t)
  await env.hosts.disconnect(env.id)
  const server = createServer(socket => socket.resume())
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.close() })
  const port = (server.address() as import('node:net').AddressInfo).port
  await env.hosts.update(env.id, { name: 'silent', address: '127.0.0.1', port, relay: '' })
  await assert.rejects(env.hosts.connect(env.id), /连接超时.*CONNECT/)
  assert.equal(env.hosts.status(env.id), 'disconnected')
})

it('Windows host: exported LAN package contains no controller private key and starts without an installed runtime', { skip: process.platform !== 'win32', timeout: 30_000 }, async t => {
  const env = await fixture(t)
  const resources = join(env.directory, 'resources', 'windows-host')
  await mkdir(resources, { recursive: true })
  for (const name of ['ripgrep-win32-x64.exe', 'ripgrep-LICENSE-MIT', 'ripgrep-UNLICENSE']) {
    await copyFile(join(root, 'apps/desktop/resources/remote', name), join(resources, '..', name))
  }
  await copyFile(executable, join(resources, 'whycode-host.exe'))
  // LAN must not execute the networking binary. Package resources stay test-owned.
  for (const name of ['easytier-core.exe', 'EasyTier-LICENSE', 'ThirdPartyNotices.txt']) await writeFile(join(resources, name), 'fixture')
  const codec = { isAvailable: () => true, encrypt: (text: string) => Buffer.from(text).toString('base64'), decrypt: (text: string) => Buffer.from(text, 'base64').toString() }
  const controllerDirectory = join(env.directory, 'export-controller')
  const hosts = new RemoteHosts(controllerDirectory, resources, codec)
  const port = await unusedPort()
  const archive = join(env.directory, 'bundle.zip')
  await hosts.exportBundle({ name: 'exported host', address: '127.0.0.1', port, relay: '' }, archive)
  assert.deepEqual(await readdir(controllerDirectory), ['hosts.json'])
  const unpacked = join(env.directory, 'unpacked')
  // Windows tar can reject UTF-8 entry names under a different system locale.
  const extract = [
    "$ErrorActionPreference = 'Stop'",
    'Add-Type -AssemblyName System.IO.Compression.FileSystem',
    '[IO.Compression.ZipFile]::ExtractToDirectory($env:WHYCODE_ARCHIVE, $env:WHYCODE_EXTRACT_DIR)',
  ].join('; ')
  const unpack = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', extract], {
    windowsHide: true, encoding: 'utf8',
    env: { ...process.env, WHYCODE_ARCHIVE: archive, WHYCODE_EXTRACT_DIR: unpacked },
  })
  if (unpack.error) throw unpack.error
  assert.equal(unpack.status, 0, unpack.stderr)
  const bundle = join(unpacked, (await readdir(unpacked))[0]!)
  await access(join(bundle, '启动.cmd'))
  await access(join(bundle, '说明.txt'))
  const config = await readFile(join(bundle, 'connection.json'), 'utf8')
  const [stored] = JSON.parse(await readFile(join(controllerDirectory, 'hosts.json'), 'utf8'))
  const keys = JSON.parse(codec.decrypt(stored.encryptedKeys))
  assert.equal(config.includes(keys.controllerPrivate), false)
  assert.equal(JSON.parse(config).controllerKey, keys.controllerPublic)
  assert.equal(JSON.parse(config).lan, true)
  const binary = join(bundle, 'whycode-host.exe')
  const directories = { id: randomUUID(), workspaceId: randomUUID() }
  const component = startComponent(binary, false)
  try {
    await component.ready
    await hosts.connect(stored.id)
    const host = hosts.connection(stored.id)
    const result = await hostRequest(host.client, { action: 'command', cwd: bundle, args: powerShellCommandArgs("Write-Output 'bundle authenticated'") })
    assert.match(result.toString(), /bundle authenticated/u)
    await hostRequest(host.client, { action: 'prepare', ...directories })
    const projectDir = join(host.root, 'workspaces', directories.workspaceId)
    await writeFile(join(projectDir, '样例.txt'), 'hello 123')
    await writeFile(join(projectDir, '.gitignore'), 'ignored.txt')
    await writeFile(join(projectDir, 'ignored.txt'), 'hello 456')
    const workspaceIO = hosts.io(stored.id)
    assert.ok(workspaceIO.ripgrep)
    const ctx: ToolContext = { workspaceIO, projectDir, additionalDirs: [], abortSignal: new AbortController().signal }
    for (const [name, input] of [['Grep', { pattern: 'hello' }], ['Glob', { pattern: '*.txt' }]] as const) {
      const tool = BUILTIN_TOOLS.find(item => item.name === name)!
      const result = await tool.execute(tool.inputSchema.parse(input), ctx)
      assert.match(result.data, /样例\.txt/u)
      assert.doesNotMatch(result.data, /ignored\.txt/u)
    }
  } finally {
    await hosts.close()
    if (component.process.exitCode === null) {
      const closed = once(component.process, 'close')
      component.process.kill()
      await closed
    }
  }
  const menu = spawnSync(binary, [], { windowsHide: true, input: 'CLEAN\nDELETE\nEXIT\n', encoding: 'utf8', timeout: 5000 })
  assert.equal(menu.status, 0, menu.stderr)
  assert.equal(menu.stdout.match(/清理完成/g)?.length, 2)
  await assert.rejects(access(join(bundle, 'data')), { code: 'ENOENT' })

  const resumed = startComponent(binary, false)
  const reconnected = new RemoteHosts(controllerDirectory, resources, codec)
  try {
    await resumed.ready
    await reconnected.connect(stored.id)
    await hostRequest(reconnected.connection(stored.id).client, { action: 'remove-session', ...directories })
    assert.equal(reconnected.status(stored.id), 'connected')
    await assert.rejects(access(join(bundle, 'data')), { code: 'ENOENT' })
  } finally {
    await reconnected.close()
    if (resumed.process.exitCode === null) {
      const closed = once(resumed.process, 'close')
      resumed.process.kill()
      await closed
    }
  }
})

it('Windows host: screenshots preserve window state and application launches stay in the background', {
  skip: process.platform !== 'win32' || process.env.WHYCODE_TEST_HOST_SCREENSHOT !== '1', timeout: 150_000,
}, async t => {
  const env = await fixture(t)
  const require = createRequire(import.meta.url)
  const variables: NodeJS.ProcessEnv = { ...process.env, WHYCODE_SCREENSHOT_TEST_DIR: join(env.directory, 'electron') }
  await mkdir(variables.WHYCODE_SCREENSHOT_TEST_DIR!)
  delete variables.ELECTRON_RUN_AS_NODE
  delete variables.ELECTRON_RENDERER_URL
  const target = spawn(require('electron'), [join(root, 'apps/desktop/src/main/test-fixtures/screenshot-window.cjs')], {
    env: variables, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  })
  const targetClosed = once(target, 'exit')
  const targetReady = once(target, 'message', { signal: AbortSignal.timeout(15_000) })
  target.stderr?.resume()
  const { default: koffi } = await import('koffi')
  const user32 = koffi.load(join(process.env.SystemRoot!, 'System32/user32.dll'))
  const foreground = user32.func('void * GetForegroundWindow()')
  const minimized = user32.func('int IsIconic(void *)')
  const visible = user32.func('int IsWindowVisible(void *)')
  const style = user32.func('intptr_t GetWindowLongPtrW(void *, int)')
  const layer = user32.func('int GetLayeredWindowAttributes(void *, _Out_ uint32_t *, _Out_ uint8_t *, _Out_ uint32_t *)')
  const exists = user32.func('int IsWindow(void *)')
  const close = user32.func('int PostMessageW(void *, uint32_t, uintptr_t, intptr_t)')
  const read = (hwnd: bigint) => {
    const color = [0], alpha = [0], flags = [0]
    layer(hwnd, color, alpha, flags)
    return { minimized: !!minimized(hwnd), visible: !!visible(hwnd), style: style(hwnd, -20), color, alpha, flags }
  }
  const capture = env.hosts.capture(env.id)
  try {
    const [{ handle, title }] = await targetReady as [{ handle: string; title: string }]
    const hwnd = BigInt(handle)
    const setState = async (state: string) => {
      const applied = once(target, 'message')
      target.send(state)
      return (await applied)[0] as { tile?: string }
    }
    const checkPixels = async (bytes: Uint8Array, state: string) => {
      assert.equal(Buffer.from(bytes).subarray(8, 16).toString(), 'WEBPVP8L')
      const { loadImage, createCanvas } = await import('@napi-rs/canvas')
      const image = await loadImage(Buffer.from(bytes))
      const canvas = createCanvas(image.width, image.height)
      const context = canvas.getContext('2d')
      context.drawImage(image, 0, 0)
      const { data } = context.getImageData(Math.floor(image.width / 2), Math.floor(image.height / 2), 1, 1)
      assert.ok(data[0]! > 200 && data[1]! < 150, `captures fixture pixels (${state}): ${data}`)
    }
    await t.test('returns consecutive large window frames after WinRT teardown', async () => {
      // Image encoding can outlive the capture apartment while frame callbacks finish.
      await setState('large')
      await setState('background')
      for (let i = 0; i < 2; i++) {
        const result = await capture({ target: 'window', window_title: title, detail: 'high' }, new AbortController().signal)
        assert.ok('bytes' in result)
        assert.match(result.name, /\.webp$/u)
        await checkPixels(result.bytes, 'large')
      }
    })
    // Only read the center of the test tile, never the rest of the user's desktop.
    const { tile } = await setState('screen-region')
    try {
      const point = koffi.struct({ x: 'int32_t', y: 'int32_t' })
      const hit = user32.func('__stdcall', 'WindowFromPoint', 'void *', [point])
      const ancestor = user32.func('void * GetAncestor(void *, uint32_t)')
      const metric = user32.func('int GetSystemMetrics(int)')
      const center = { x: Math.floor(metric(0) / 2), y: Math.floor(metric(1) / 2) }
      assert.equal(ancestor(hit(center), 2), BigInt(tile!), 'test tile must cover the capture area')
      const region = { x: 495, y: 495, width: 10, height: 10 }
      const received = once(env.hosts, 'screenshot-received')
      const result = await capture({ target: 'screen', region, detail: 'high' }, new AbortController().signal)
      assert.ok('bytes' in result)
      assert.match(result.name, /^screenshot-screen-region-/)
      assert.match(result.description, /495,495,10,10/)
      await checkPixels(result.bytes, 'region')
      const [timing] = await received
      assert.equal(timing.bytes, result.bytes.length)
      assert.ok(timing.firstByteMs >= 0 && timing.transferMs >= 0)
    } finally {
      await setState('remove-region')
    }
    for (const state of ['background', 'minimized', 'hidden']) {
      await setState('background')
      await setState(state)
      const before = read(hwnd)
      const result = await capture({ target: 'window', window_title: title, detail: 'high' }, new AbortController().signal)
      assert.ok('bytes' in result)
      assert.match(result.name, /^screenshot-window-/)
      assert.ok(result.description.includes(title))
      await checkPixels(result.bytes, state)
      assert.deepEqual(read(hwnd), before)
      assert.notEqual(foreground(), hwnd, 'capture does not activate the borrowed window; user focus may change independently')
    }
    await setState('background')
    await setState('minimized')
    const original = read(hwnd)
    const cancelled = new AbortController()
    const interrupted = assert.rejects(capture({ target: 'window', window_title: title, detail: 'high' }, cancelled.signal))
    let restoredForCapture = false
    for (let attempt = 0; attempt < 1000; attempt++) {
      if (!minimized(hwnd)) { restoredForCapture = true; cancelled.abort(); break }
      await delay(1)
    }
    cancelled.abort()
    await interrupted
    assert.ok(restoredForCapture, 'cancels after the screenshot lease has restored the window')
    assert.deepEqual(read(hwnd), original)
    await setState('duplicate')
    await assert.rejects(capture({ target: 'window', window_title: title, detail: 'high' }, new AbortController().signal), /不唯一/u)
    await setState('remove-duplicate')
    await assert.rejects(capture({ target: 'window', window_id: `${handle}:0`, detail: 'high' }, new AbortController().signal), /失效/u)
    await assert.rejects(capture({ target: 'window', application_path: join(env.directory, 'missing.exe'), detail: 'high' }, new AbortController().signal))

    const launcher = join(env.directory, 'Launcher.exe')
    const build = spawnSync(join(process.env.SystemRoot!, 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'), [
      '/nologo', '/target:winexe', `/out:${launcher}`, '/r:System.Windows.Forms.dll', '/r:System.Drawing.dll', join(root, 'apps/desktop/src/main/test-fixtures/screenshot-launcher.cs'),
    ], { windowsHide: true, encoding: 'utf8' })
    assert.equal(build.status, 0, build.stdout + build.stderr)
    await mkdir(join(env.directory, 'app'))
    await copyFile(launcher, join(env.directory, 'app/Fixture.exe'))
    await copyFile(launcher, join(env.directory, 'Fixture.exe'))
    for (const name of ['Launcher.exe', 'ActiveFixture.exe', 'RestoringFixture.exe']) {
      const path = join(env.directory, name)
      if (path !== launcher) await copyFile(launcher, path)
      let window: bigint | undefined
      try {
        const result = await capture({ target: 'window', application_path: path, detail: 'high' }, new AbortController().signal)
        assert.ok('type' in result); assert.match(result.description, /本次未截图/u)
        const id = result.description.match(/window_id="([^"]+)"/)?.[1]
        assert.ok(id)
        window = BigInt(id.split(':')[0]!)
        assert.ok(minimized(window))
        assert.notEqual(foreground(), window)
        if (name === 'RestoringFixture.exe') assert.equal(await readFile(join(env.directory, 'restored'), 'utf8'), 'protected\nprotected\n')
        const state = read(window)
        assert.ok('bytes' in await capture({ target: 'window', window_id: id, detail: 'high' }, new AbortController().signal))
        assert.deepEqual(read(window), state, name)
        if (name === 'Launcher.exe') {
          const again = await capture({ target: 'window', application_path: join(env.directory, 'app/Fixture.exe'), detail: 'high' }, new AbortController().signal)
          assert.match(again.description, /未重复启动/u)
          await assert.rejects(capture({ target: 'window', application_path: join(env.directory, 'Fixture.exe'), detail: 'high' }, new AbortController().signal), /同名/u)
        }
      } finally {
        if (window) { close(window, 0x10, 0, 0); for (let i = 0; i < 100 && exists(window); i++) await delay(20); assert.equal(exists(window), 0) }
      }
    }
    const marker = join(env.directory, 'app/started')
    await rm(marker, { force: true })
    const abortLaunch = new AbortController()
    const interruptedLaunch = assert.rejects(capture({ target: 'window', application_path: launcher, detail: 'high' }, abortLaunch.signal))
    let started = false
    for (let attempt = 0; attempt < 200 && !started; attempt++) {
      started = await access(marker).then(() => true, () => false)
      if (!started) await delay(5)
    }
    abortLaunch.abort()
    await interruptedLaunch
    assert.ok(started, 'cancels an actual launched process before its window appears')
    await delay(350)
    const remaining = await hostRequest(env.hosts.connection(env.id).client, { action: 'command', cwd: env.directory,
      args: powerShellCommandArgs(`Get-Process | Where-Object { $_.Path -eq '${join(env.directory, 'app/Fixture.exe').replaceAll("'", "''")}' } | Select-Object -ExpandProperty Id`) })
    assert.equal(remaining.toString().trim(), '')
  } finally {
    if (target.connected) target.disconnect()
    await targetClosed
  }
})
