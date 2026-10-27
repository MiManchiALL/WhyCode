import { EventEmitter } from 'node:events'
import { randomBytes, randomUUID } from 'node:crypto'
import { spawn, type ChildProcess } from 'node:child_process'
import { createServer } from 'node:net'
import { mkdir, readFile, writeFile, rename, rm, copyFile, mkdtemp } from 'node:fs/promises'
import path, { join, win32 } from 'node:path'
import ssh2 from 'ssh2'
import type { Client } from 'ssh2'
import { z } from 'zod'
import { IMAGE_ATTACHMENT_MAX_SOURCE_BYTES, powerShellCommandArgs, type WorkspaceIO, type WorkspaceBinding, type ScreenshotCaptureHandler } from '@whycode/core'
import { remoteHostInputSchema, type RemoteHostInput, type RemoteHostSnapshot, type RemoteHostStatus } from '../../shared/remote-hosts.ts'
import type { ConfigSecretCodec } from '../config-storage.ts'
import { createSftpFileSystem } from '../ssh/sftp.ts'
import { HostProcess, hostRequest } from './process.ts'

const storedSchema = remoteHostInputSchema.extend({ id: z.string().uuid(), encryptedKeys: z.string() })
const { Client: SshClient, utils } = ssh2
type StoredHost = z.infer<typeof storedSchema>
const keysSchema = z.object({ controllerPrivate: z.string(), controllerPublic: z.string(), hostPrivate: z.string(), hostPublic: z.string(), networkSecret: z.string() })
const helloSchema = z.object({ version: z.literal(1), id: z.string().uuid(), home: z.string(), root: z.string(), platform: z.literal('win32') })
export interface HostConnection { client: Client; closed: Promise<void>; sftp: import('ssh2').SFTPWrapper; processes: Set<HostProcess>; io: WorkspaceIO; home: string; root: string; tunnel?: ChildProcess }

/** Pairing credentials and child processes have one owner in Main. No reconnect replays commands. */
export class RemoteHosts extends EventEmitter {
  private readonly live = new Map<string, HostConnection>()
  private readonly busy = new Map<string, RemoteHostStatus>()
  private readonly operations = new Map<string, Promise<unknown>>()
  private readonly connecting = new Map<string, AbortController>()
  private readonly releasing = new Set<Promise<void>>()
  private readonly exports = new Set<Promise<void>>()
  private storageTail: Promise<unknown> = Promise.resolve()
  private closing = false
  readonly directory: string
  readonly resources: string
  private readonly codec: ConfigSecretCodec
  constructor(directory: string, resources: string, codec: ConfigSecretCodec) { super(); this.directory = directory; this.resources = resources; this.codec = codec }
  private async read(): Promise<StoredHost[]> {
    const text = await readFile(join(this.directory, 'hosts.json'), 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return '[]'; throw error
    })
    return z.array(storedSchema).parse(JSON.parse(text))
  }
  private mutate(transform: (entries: StoredHost[]) => StoredHost[]): Promise<void> {
    const pending = this.storageTail.then(async () => {
      const entries = transform(await this.read())
      await mkdir(this.directory, { recursive: true })
      const target = join(this.directory, 'hosts.json'); const temporary = `${target}.${randomUUID()}.tmp`
      try { await writeFile(temporary, JSON.stringify(entries), { mode: 0o600, flag: 'wx', flush: true }); await rename(temporary, target) }
      finally { await rm(temporary, { force: true }) }
      this.emit('changed')
    })
    this.storageTail = pending.catch(() => {}); return pending
  }
  async list(): Promise<RemoteHostSnapshot[]> {
    return (await this.read()).map(({ encryptedKeys: _, ...host }) => ({ ...host, status: this.status(host.id) }))
  }
  status(id: string): RemoteHostStatus { return this.busy.get(id) ?? (this.live.has(id) ? 'connected' : 'disconnected') }
  private async record(id: string): Promise<StoredHost> {
    const record = (await this.read()).find(host => host.id === id)
    if (!record) throw new Error('远端主机记录已删除'); return record
  }
  connection(id: string): HostConnection {
    const host = this.live.get(id); if (!host || this.busy.has(id)) throw new Error('远端主机未连接，请先在设置中连接'); return host
  }
  io(id: string): WorkspaceIO {
    // Resolve the live connection on every operation so resumed conversations do not retain dead channels.
    const current = () => this.connection(id).io
    return { identity: `host:${id}`, platform: 'win32', path: path.win32,
      fs: new Proxy({} as WorkspaceIO['fs'], { get: (_, key) => (...args: unknown[]) => Reflect.apply(Reflect.get(current().fs, key), current().fs, args) }),
      spawn: (command, cwd) => current().spawn!(command, cwd) }
  }
  private exclusive<T>(id: string, status: RemoteHostStatus, operation: () => Promise<T>): Promise<T> {
    if (this.closing || this.operations.has(id)) return Promise.reject(new Error('此主机正在处理上一项操作，请稍候'))
    this.busy.set(id, status); this.emit('changed')
    const pending = operation().finally(() => { this.operations.delete(id); this.busy.delete(id); this.emit('changed') })
    this.operations.set(id, pending); return pending
  }
  exportBundle(input: RemoteHostInput, destination: string): Promise<void> {
    if (this.closing) return Promise.reject(new Error('应用正在关闭'))
    const pending = this.writeBundle(input, destination).finally(() => this.exports.delete(pending))
    this.exports.add(pending)
    return pending
  }
  private async writeBundle(input: RemoteHostInput, destination: string): Promise<void> {
    if (process.platform !== 'win32') throw new Error('导出 Windows 连接包需要 Windows 版 WhyCode')
    if (!this.codec.isAvailable()) throw new Error('系统密钥保护不可用，无法创建连接包')
    const values = remoteHostInputSchema.parse(input)
    if (!values.address && !values.relay) throw new Error('请填写局域网地址或公网节点')
    const id = randomUUID(); const controller = keyPair(); const host = keyPair()
    const keys = { controllerPrivate: controller.privateKey, controllerPublic: controller.publicKey, hostPrivate: host.privateKey, hostPublic: host.publicKey, networkSecret: randomBytes(32).toString('hex') }
    const record: StoredHost = { ...values, id, encryptedKeys: this.codec.encrypt(JSON.stringify(keys)) }
    await mkdir(this.directory, { recursive: true })
    const temporary = await mkdtemp(join(this.directory, 'export-'))
    const archive = `${destination}.${id}.tmp`
    try {
      const bundle = join(temporary, `WhyCodeRemote-${id}`); await mkdir(bundle)
      for (const file of ['whycode-host.exe', 'easytier-core.exe', 'EasyTier-LICENSE', 'ThirdPartyNotices.txt']) await copyFile(join(this.resources, file), join(bundle, file))
      await writeFile(join(bundle, 'connection.json'), JSON.stringify({ id, name: values.name, hostKey: keys.hostPrivate, controllerKey: keys.controllerPublic, networkSecret: keys.networkSecret, relay: values.relay, port: values.port, lan: Boolean(values.address) }), { mode: 0o600 })
      await writeFile(join(bundle, '启动.cmd'), '@echo off\r\nchcp 65001 >nul\r\ncd /d "%~dp0"\r\nwhycode-host.exe\r\npause\r\n')
      await writeFile(join(bundle, '说明.txt'), '双击 启动.cmd，确认授权后输入 CONNECT。关闭窗口可停止连接。\r\n输入 CLEAN 清理临时文件；DELETE 清理默认工作文件和临时文件。停止后删除本连接包文件夹即可移除组件及配对信息。\r\n用户另行选择的目录不会被清理。请勿把连接包公开发布。\r\n公网节点可以在 connection.json 的 relay 中修改；WhyCode 设置中也需使用相同节点。\r\nEasyTier v2.6.4，LGPL-3.0，基于未修改的上游源码构建。源码：https://github.com/EasyTier/EasyTier/tree/v2.6.4\r\n构建：x86_64-pc-windows-msvc，release，C 运行库静态链接；链接参数 /DELAYLOAD:packet.dll 和 delayimp.lib。\r\n')
      await runBinary(join(this.resources, 'whycode-host.exe'), ['pack', temporary, archive])
      // Register before publishing the package: no exported host is left without its matching controller key.
      await this.mutate(entries => [...entries, record])
      try { await rename(archive, destination) } catch (error) { await this.mutate(entries => entries.filter(entry => entry.id !== id)); throw error }
    } finally { await rm(temporary, { recursive: true, force: true }); await rm(archive, { force: true }) }
  }
  update(id: string, input: RemoteHostInput): Promise<void> {
    return this.exclusive(id, 'disconnected', async () => {
      await this.drop(id)
      await this.mutate(entries => { if (!entries.some(entry => entry.id === id)) throw new Error('主机记录不存在'); return entries.map(entry => entry.id === id ? { ...entry, ...remoteHostInputSchema.parse(input) } : entry) })
    })
  }
  connect(id: string): Promise<void> {
    if (this.live.has(id) && !this.busy.has(id)) return Promise.resolve()
    return this.exclusive(id, 'connecting', async () => {
      const abort = new AbortController()
      this.connecting.set(id, abort)
      let tunnel: ChildProcess | undefined
      const client = new SshClient()
      const closed = new Promise<void>(resolve => client.once('close', resolve))
      const cancel = () => client.destroy()
      abort.signal.addEventListener('abort', cancel, { once: true })
      try {
        const record = await this.record(id)
        abort.signal.throwIfAborted()
        const keys = keysSchema.parse(JSON.parse(this.codec.decrypt(record.encryptedKeys)))
        let port = record.port
        let address = record.address
        if (!address) {
          if (!record.relay) throw new Error('请配置公网节点或局域网地址')
          port = await unusedPort(); const rpc = await unusedPort()
          abort.signal.throwIfAborted()
          tunnel = spawn(join(this.resources, 'easytier-core.exe'), [
            '--no-tun', '--ipv4', '10.238.0.1', '--no-listener', '--peers', record.relay,
            '--tcp-whitelist', '0', '--udp-whitelist', '0', '--relay-network-whitelist', '--rpc-portal', `127.0.0.1:${rpc}`,
            '--port-forward', `tcp://127.0.0.1:${port}/10.238.0.2:${record.port}`,
          ], { windowsHide: true, stdio: 'ignore', env: { ...process.env, ET_NETWORK_NAME: `whycode-${id}`, ET_NETWORK_SECRET: keys.networkSecret } })
          tunnel.on('error', () => {}); address = '127.0.0.1'
          await waitForTunnelService(port, tunnel, abort.signal)
        }
        abort.signal.throwIfAborted()
        await new Promise<void>((resolve, reject) => {
          client.once('ready', resolve); client.once('error', reject)
          client.once('close', () => reject(new Error('主机连接已关闭')))
          client.connect({ host: address, port, username: 'whycode', privateKey: keys.controllerPrivate,
            hostVerifier: (key: Buffer) => key.toString('base64') === keys.hostPublic.split(' ')[1], readyTimeout: 45_000, keepaliveInterval: 10_000, keepaliveCountMax: 3 })
        })
        const hello = helloSchema.parse(JSON.parse((await hostRequest(client, { action: 'hello' })).toString('utf8')))
        abort.signal.throwIfAborted()
        if (hello.id !== id) throw new Error('远端主机身份与连接包不一致')
        const sftp = await new Promise<import('ssh2').SFTPWrapper>((resolve, reject) => client.sftp((error, channel) => error ? reject(error) : resolve(channel)))
        abort.signal.throwIfAborted()
        const processes = new Set<HostProcess>()
        const io: WorkspaceIO = { identity: `host:${id}`, platform: 'win32', path: path.win32, fs: createSftpFileSystem(sftp, async directory => {
          await hostRequest(client, { action: 'command', cwd: hello.home,
            args: powerShellCommandArgs(`Remove-Item -LiteralPath '${directory.replaceAll("'", "''")}' -Recurse -Force -ErrorAction Stop`) })
        }, win32), spawn: (command, cwd) => {
          const process = new HostProcess(client, { action: 'command', cwd, args: powerShellCommandArgs(command) })
          processes.add(process); process.once('close', () => processes.delete(process)); return process
        } }
        io.fs.realpath = async cwd => {
          const result = z.union([z.object({ path: z.string() }), z.object({ code: z.literal('ENOENT') })]).parse(JSON.parse((await hostRequest(client, { action: 'realpath', cwd })).toString('utf8')))
          if ('code' in result) throw Object.assign(new Error(`路径不存在：${cwd}`), { code: result.code })
          return win32.normalize(result.path)
        }
        const connected: HostConnection = { client, closed, sftp, processes, io, home: hello.home, root: hello.root, tunnel }
        this.live.set(id, connected)
        const dropped = () => {
          if (this.live.get(id) !== connected) return
          const pending = this.drop(id).finally(() => this.releasing.delete(pending))
          this.releasing.add(pending)
          this.emit('changed')
        }
        client.on('error', dropped); client.once('close', dropped); tunnel?.once('close', dropped)
        sftp.once('close', () => { if (this.busy.get(id) !== 'cleaning') dropped() })
      } catch (error) { client.destroy(); await stopProcess(tunnel); throw error }
      finally { this.connecting.delete(id); abort.signal.removeEventListener('abort', cancel) }
    })
  }
  async select(id: string, directory: string): Promise<Extract<WorkspaceBinding, { mode: 'host' }>> {
    const host = this.connection(id); const record = await this.record(id)
    const managed = !directory
    const workingDirectory = managed ? win32.join(host.root, 'workspaces', randomUUID()) : win32.normalize(await host.io.fs.realpath(directory))
    if (!managed && !(await host.io.fs.stat(workingDirectory)).isDirectory()) throw new Error('请选择远端文件夹')
    return { mode: 'host', hostId: id, label: record.name, workingDirectory, managed }
  }
  async disconnect(id: string): Promise<void> {
    if (this.connecting.has(id)) { this.connecting.get(id)!.abort(new Error('连接已取消')); await this.operations.get(id)?.catch(() => {}); return }
    await this.exclusive(id, 'disconnected', () => this.drop(id))
  }
  private async drop(id: string): Promise<void> {
    const host = this.live.get(id)
    this.live.delete(id)
    if (!host) return
    // SSH close releases SFTP and command channels; the tunnel is a separate child owner.
    host.client.destroy()
    await Promise.all([host.closed, stopProcess(host.tunnel)])
  }
  cleanup(id: string, keepWorkspaces: boolean): Promise<void> {
    const connection = this.connection(id)
    return this.exclusive(id, 'cleaning', async () => {
      if (connection.processes.size) throw new Error('远端仍有命令在运行，请先停止后再清理')
      try {
        await new Promise<void>(resolve => { connection.sftp.once('close', resolve); connection.sftp.end() })
        await hostRequest(connection.client, { action: 'cleanup', keepWorkspaces })
      } finally { await this.drop(id) }
    })
  }
  forget(id: string): Promise<void> { return this.exclusive(id, 'disconnected', async () => { await this.drop(id); await this.mutate(entries => entries.filter(entry => entry.id !== id)) }) }
  capture(id: string): ScreenshotCaptureHandler {
    return async (request, signal) => {
      const bytes = await hostRequest(this.connection(id).client, { action: 'screenshot', screenshot: request }, signal, IMAGE_ATTACHMENT_MAX_SOURCE_BYTES)
      if (request.target === 'window' && request.application_path) {
        return z.object({ type: z.literal('application-start'), description: z.string() }).parse(JSON.parse(bytes.toString('utf8')))
      }
      return { name: 'remote-screenshot.png', bytes, description: '远端 Windows 主机截图' }
    }
  }
  async close(): Promise<void> {
    this.closing = true
    for (const abort of this.connecting.values()) abort.abort(new Error('应用正在关闭'))
    await Promise.allSettled([...this.operations.values(), ...this.exports])
    await Promise.all([...this.live.keys()].map(id => this.drop(id)))
    await Promise.all(this.releasing)
    await this.storageTail
  }
}

function keyPair(): { privateKey: string; publicKey: string } { const keys = utils.generateKeyPairSync('ecdsa', { bits: 256 }); return { privateKey: keys.private, publicKey: keys.public } }
function unusedPort(): Promise<number> { return new Promise((resolve, reject) => { const server = createServer(); server.once('error', reject); server.listen(0, '127.0.0.1', () => { const port = (server.address() as import('node:net').AddressInfo).port; server.close(error => error ? reject(error) : resolve(port)) }) }) }
async function waitForTunnelService(port: number, child: ChildProcess, signal: AbortSignal): Promise<void> {
  const { connect } = await import('node:net')
  const deadline = Date.now() + 45_000
  while (Date.now() < deadline) {
    signal.throwIfAborted()
    if (child.exitCode !== null || !child.pid) throw new Error('组网组件未能启动')
    const ready = await new Promise<boolean>(resolve => {
      const socket = connect(port, '127.0.0.1')
      const done = (ok: boolean) => { signal.removeEventListener('abort', abort); socket.destroy(); resolve(ok) }
      const abort = () => done(false)
      signal.addEventListener('abort', abort, { once: true })
      let banner = ''
      socket.on('data', data => { banner += data.toString('ascii'); if (banner.includes('\n')) done(banner.startsWith('SSH-2.0-')) })
      socket.once('error', () => done(false)); socket.once('end', () => done(false)); socket.setTimeout(5_000, () => done(false))
    })
    if (ready) return
    await new Promise(resolve => setTimeout(resolve, 250))
  }
  throw new Error('未能连接远端组件，请确认对方已允许运行，或更换双方使用的公网节点')
}
async function stopProcess(child?: ChildProcess): Promise<void> {
  if (!child || child.exitCode !== null || child.signalCode !== null) return
  await new Promise<void>(resolve => { child.once('close', resolve); child.kill() })
}
function runBinary(executable: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => { const child = spawn(executable, args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] }); let error = ''; child.stderr.on('data', data => { error = (error + String(data)).slice(-4000) }); child.once('error', reject); child.once('close', code => code === 0 ? resolve() : reject(new Error(error || '连接包生成失败'))) })
}
