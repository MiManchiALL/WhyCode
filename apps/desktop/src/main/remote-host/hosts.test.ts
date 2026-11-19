import assert from 'node:assert/strict'
import { it, type TestContext } from 'node:test'
import { mkdtemp, mkdir, readFile, writeFile, rm, realpath, copyFile, access, symlink, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn, spawnSync } from 'node:child_process'
import { createServer } from 'node:net'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createRequire } from 'node:module'
import { setTimeout as delay } from 'node:timers/promises'
import ssh2 from 'ssh2'
import { BUILTIN_TOOLS, CheckpointManager, powerShellCommandArgs, SessionStore, uploadedFiles, type ToolContext } from '@whycode/core'
import { uploadedFilePath } from '@whycode/core/file-attachments'
import { prepareUserMessageAttachments } from '../user-message-attachments.ts'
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
function startComponent(executable: string) {
  const process = spawn(executable, [], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
  let stderr = ''
  process.stderr.on('data', data => { stderr += String(data) })
  let timer: ReturnType<typeof setTimeout>
  const ready = new Promise<void>((resolve, reject) => {
    timer = setTimeout(() => reject(new Error(stderr || 'component startup timeout')), 10_000)
    let output = ''
    process.stdout.on('data', data => { output += String(data); if (output.includes('已允许连接')) resolve() })
    process.once('error', reject)
    process.once('exit', code => reject(new Error(`${code}: ${stderr}`)))
  }).finally(() => clearTimeout(timer))
  process.stdin.end('CONNECT\n')
  return { process, ready }
}
async function fixture(t: TestContext, relay = '') {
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
  let component = startComponent(ownedExe)
  let hosts: RemoteHosts | undefined
  t.after(async () => { await hosts?.close(); if (component.process.exitCode === null) { const closed = once(component.process, 'close'); component.process.kill(); await closed }; await rm(directory, { recursive: true, force: true }) })
  await component.ready
  const codec = { isAvailable: () => true, encrypt: (text: string) => text, decrypt: (text: string) => text }
  const store = join(directory, 'controller'); await mkdir(store)
  await writeFile(join(store, 'hosts.json'), JSON.stringify([{ id, name: 'fixture', address: relay ? '' : '127.0.0.1', relay, port, encryptedKeys: JSON.stringify({ controllerPrivate: controller.private, controllerPublic: controller.public, hostPrivate: keys.private, hostPublic: keys.public, networkSecret: 'fixture-network-secret-not-for-production' }) }]))
  hosts = new RemoteHosts(store, relay ? directory : resources, codec)
  await hosts.connect(id)
  return { hosts, id, directory, controller, keys, port, get component() { return component.process }, restart: async () => {
    assert.notEqual(component.process.exitCode, null)
    component = startComponent(ownedExe)
    await component.ready
    await hosts!.connect(id)
  } }
}

it('Windows host: authenticated files, PowerShell output, isolated paths and cleanup', { skip: process.platform !== 'win32', timeout: 120_000 }, async t => {
  const env = await fixture(t)
  const host = env.hosts.connection(env.id)
  const sessionId = randomUUID()
  const reply = await hostRequest(host.client, { action: 'workspace', id: sessionId })
  const directory = JSON.parse(reply.toString()).path as string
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
  assert.match((await tool('Glob', { pattern: '*.txt' })).data, /renamed\.txt/u)
  assert.match((await tool('Grep', { pattern: '远端' })).data, /远端 🐈/u)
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
  const nestedDirectory = join(directory, "nested '目录")
  await host.io.fs.mkdir(join(nestedDirectory, 'child'), { recursive: true })
  await host.io.fs.writeFile(join(nestedDirectory, 'child', 'data.txt'), 'owned')
  await host.io.fs.rm(nestedDirectory, { recursive: true, force: true })
  await assert.rejects(access(nestedDirectory), { code: 'ENOENT' })
  const scratchId = randomUUID(); await hostRequest(host.client, { action: 'scratch', id: scratchId })
  await hostRequest(host.client, { action: 'remove-scratch', id: scratchId })
  await assert.rejects(hostRequest(host.client, { action: 'remove-scratch', id: '../workspaces' }))
  await env.hosts.cleanup(env.id, true)
  assert.equal(await readFile(join(directory, 'renamed.txt'), 'utf8'), '远端 🐈\n')
})

it('Windows host: cleanup rejects junctions and preserves external folders', { skip: process.platform !== 'win32', timeout: 30_000 }, async t => {
  const env = await fixture(t); const host = env.hosts.connection(env.id)
  const outside = join(env.directory, 'user-files'); await mkdir(outside); await writeFile(join(outside, 'keep.txt'), 'keep')
  await symlink(outside, join(host.root, 'scratch'), 'junction')
  await assert.rejects(env.hosts.cleanup(env.id, false), /链接/u)
  assert.equal(await readFile(join(outside, 'keep.txt'), 'utf8'), 'keep')
  await access(join(env.directory, 'connection.json'))
})

it('Windows host: no-TUN networking transports authenticated commands without packet capture', { skip: process.platform !== 'win32', timeout: 90_000 }, async t => {
  let address = process.env.WHYCODE_TEST_HOST_RELAY
  if (!address) {
    // A loopback-only relay cannot be reached by sockets bound to physical adapters.
    const binding = process.env.ET_BIND_DEVICE
    process.env.ET_BIND_DEVICE = 'false'
    t.after(() => { if (binding === undefined) delete process.env.ET_BIND_DEVICE; else process.env.ET_BIND_DEVICE = binding })
    address = `tcp://127.0.0.1:${await unusedPort()}`
    const relay = spawn(join(root, 'apps/desktop/resources/remote/windows-host/easytier-core.exe'), [
      '--no-tun', '--ipv4', '10.238.0.3', '--listeners', address, '--rpc-portal', `127.0.0.1:${await unusedPort()}`,
    ], { windowsHide: true, stdio: 'ignore', env: { ...process.env, ET_NETWORK_NAME: `test-relay-${randomUUID()}`, ET_NETWORK_SECRET: randomUUID() } })
    const closed = new Promise<void>(resolve => relay.once('close', () => resolve()))
    t.after(async () => { if (relay.exitCode === null) relay.kill(); await closed })
    await once(relay, 'spawn')
  }
  const env = await fixture(t, address)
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
  assert.throws(() => io.fs.readFile(join(env.directory, 'connection.json')), /未连接/u)
  await env.hosts.connect(env.id)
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
  const selected = await env.hosts.select(env.id, env.directory)
  assert.equal(selected.managed, false)
  const host = env.hosts.connection(env.id)
  const journal = await new SessionStore(join(env.directory, 'journals')).create({ workspace: first, modelId: 'test:text' })
  const source = journal.sessionId, fork = randomUUID()
  await hostRequest(host.client, { action: 'scratch', id: source })
  const sourceScratch = workspaces.scratchPaths(first, source).rootDirectory
  await host.io.fs.writeFile(join(sourceScratch, 'log.txt'), 'complete output')
  const inputs = [join(env.directory, '附件.txt'), join(env.directory, 'later.txt')]
  for (const path of inputs) await writeFile(path, 'original')
  const scratch = workspaces.scratchPaths(first, source).mainDirectory
  const prepared = await prepareUserMessageAttachments({
    journal, abortSignal: new AbortController().signal, imageInputMode: 'none', modelDisplayName: 'test',
    pdfProcessor: {
      async inspect(): Promise<never> { throw new Error('unexpected PDF') },
      async readPages(): Promise<never> { throw new Error('unexpected PDF') },
    },
    command: { type: 'user-message', text: '', fileAttachments: inputs.map(path => ({ kind: 'path', path })) },
    uploadTarget: { scratch, io: host.io },
  })
  const [earlier, later] = uploadedFiles(prepared.fileAttachments)
  assert.ok(earlier && later)
  assert.equal(await host.io.fs.readFile(uploadedFilePath(scratch, earlier), 'utf8'), 'original')
  await host.io.fs.writeFile(uploadedFilePath(scratch, earlier), 'edited')
  await workspaces.snapshot(host, source, fork, [earlier.id])
  const forkMain = workspaces.scratchPaths(first, fork).mainDirectory
  assert.equal(await readFile(uploadedFilePath(forkMain, earlier), 'utf8'), 'edited')
  await assert.rejects(access(uploadedFilePath(forkMain, later)), { code: 'ENOENT' })
  assert.equal(await readFile(inputs[0]!, 'utf8'), 'original')
  await workspaces.removeScratch(source, first)
  await assert.rejects(access(sourceScratch), { code: 'ENOENT' })
  assert.equal(await readFile(join(workspaces.scratchPaths(first, fork).rootDirectory, 'log.txt'), 'utf8'), 'complete output')
  await assert.rejects(workspaces.connect({ ...first, workingDirectory: join(env.directory, randomUUID()) }), /归属/u)
  const command = host.io.spawn!('Start-Sleep -Seconds 60', env.directory)
  command.stdout.resume(); command.stderr.resume(); command.on('error', () => {})
  await once(command, 'spawn')
  await assert.rejects(env.hosts.cleanup(env.id, false), /命令/u)
  assert.equal(env.hosts.status(env.id), 'connected')
  await command.terminate()
  await env.hosts.cleanup(env.id, false)
  await assert.rejects(access(first.workingDirectory), { code: 'ENOENT' })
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
    const stopped = once(env.component, 'close')
    await env.hosts.cleanup(env.id, keepWorkspaces)
    await stopped
    assert.equal(env.hosts.status(env.id), 'disconnected')
    await assert.rejects(access(join(root, 'scratch')), { code: 'ENOENT' })
    if (keepWorkspaces) assert.equal(await readFile(saved, 'utf8'), 'work')
    else await assert.rejects(access(join(root, 'workspaces')), { code: 'ENOENT' })
    await access(join(env.directory, 'connection.json'))

    await env.restart()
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

it('Windows host: exported LAN package contains no controller private key and starts without an installed runtime', { skip: process.platform !== 'win32', timeout: 30_000 }, async t => {
  const env = await fixture(t)
  const resources = join(env.directory, 'resources')
  await mkdir(resources)
  await copyFile(executable, join(resources, 'whycode-host.exe'))
  // LAN must not execute the networking binary. Package resources stay test-owned.
  for (const name of ['easytier-core.exe', 'EasyTier-LICENSE', 'ThirdPartyNotices.txt']) await writeFile(join(resources, name), 'fixture')
  const codec = { isAvailable: () => true, encrypt: (text: string) => Buffer.from(text).toString('base64'), decrypt: (text: string) => Buffer.from(text, 'base64').toString() }
  const controllerDirectory = join(env.directory, 'export-controller')
  const hosts = new RemoteHosts(controllerDirectory, resources, codec)
  t.after(() => hosts.close())
  const port = await unusedPort()
  const archive = join(env.directory, 'bundle.zip')
  await hosts.exportBundle({ name: 'exported host', address: '127.0.0.1', port, relay: '' }, archive)
  assert.deepEqual(await readdir(controllerDirectory), ['hosts.json'])
  const unpacked = join(env.directory, 'unpacked'); await mkdir(unpacked)
  const unpack = spawnSync('tar', ['-xf', archive, '-C', unpacked], { windowsHide: true, encoding: 'utf8' })
  assert.equal(unpack.status, 0, unpack.stderr)
  const bundle = join(unpacked, (await readdir(unpacked))[0]!)
  const config = await readFile(join(bundle, 'connection.json'), 'utf8')
  const [stored] = JSON.parse(await readFile(join(controllerDirectory, 'hosts.json'), 'utf8'))
  const keys = JSON.parse(codec.decrypt(stored.encryptedKeys))
  assert.equal(config.includes(keys.controllerPrivate), false)
  assert.equal(JSON.parse(config).controllerKey, keys.controllerPublic)
  assert.equal(JSON.parse(config).lan, true)
  const component = spawn(join(bundle, 'whycode-host.exe'), [], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
  component.stderr.resume()
  const ready = new Promise<void>(resolve => { component.stdout.on('data', data => { if (String(data).includes('已允许连接')) resolve() }) })
  const exited = once(component, 'exit')
  t.after(async () => { await hosts.close(); if (component.exitCode === null) component.kill(); await exited })
  component.stdin.end('CONNECT\n')
  await ready
  await hosts.connect(stored.id)
  const result = await hostRequest(hosts.connection(stored.id).client, { action: 'command', cwd: bundle, args: powerShellCommandArgs("Write-Output 'bundle authenticated'") })
  assert.match(result.toString(), /bundle authenticated/u)
  await hosts.cleanup(stored.id, false)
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
    const setState = async (state: string) => { const applied = once(target, 'message'); target.send(state); await applied }
    for (const state of ['background', 'minimized', 'hidden']) {
      await setState('background')
      await setState(state)
      const before = read(hwnd)
      const result = await capture({ target: 'window', window_title: title, detail: 'high' }, new AbortController().signal)
      assert.ok('bytes' in result)
      assert.equal(Buffer.from(result.bytes).subarray(1, 4).toString(), 'PNG')
      const { loadImage, createCanvas } = await import('@napi-rs/canvas')
      const image = await loadImage(Buffer.from(result.bytes))
      const canvas = createCanvas(image.width, image.height)
      const context = canvas.getContext('2d')
      context.drawImage(image, 0, 0)
      const { data } = context.getImageData(Math.floor(image.width / 2), Math.floor(image.height / 2), 1, 1)
      assert.ok(data[0]! > 200 && data[1]! < 150, `captures fixture pixels (${state}): ${data}`)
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
        assert.deepEqual(read(window), state)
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
