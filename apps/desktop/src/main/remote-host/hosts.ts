import { EventEmitter } from 'node:events'
import { randomBytes, randomUUID } from 'node:crypto'
import { spawn, type ChildProcess } from 'node:child_process'
import { connect, createServer, type Socket } from 'node:net'
import { mkdir, readFile, writeFile, rename, rm, copyFile, mkdtemp } from 'node:fs/promises'
import path, { join, win32 } from 'node:path'
import ssh2 from 'ssh2'
import type { Client } from 'ssh2'
import { z } from 'zod'
import { IMAGE_ATTACHMENT_MAX_SOURCE_BYTES, powerShellCommandArgs, type WorkspaceIO, type WorkspaceBinding, type ScreenshotCaptureHandler } from '@whycode/core'
import { remoteHostInputSchema, type RemoteHostInput, type RemoteHostSnapshot, type RemoteHostStatus } from '../../shared/remote-hosts.ts'
import type { ConfigSecretCodec } from '../config-storage.ts'
import { createSftpFileSystem } from '../ssh/sftp.ts'
import type { GitWorkspaceIO } from '../git-process.ts'
import { screenshotResult } from '../screenshot-selection.ts'
import { HostProcess, hostRequest } from './process.ts'

const storedSchema = remoteHostInputSchema.extend({ id: z.string().uuid(), encryptedKeys: z.string() })
const { Client: SshClient, utils } = ssh2
type StoredHost = z.infer<typeof storedSchema>
const keysSchema = z.object({ controllerPrivate: z.string(), controllerPublic: z.string(), hostPrivate: z.string(), hostPublic: z.string(), networkSecret: z.string() })
const shellPath = z.string().regex(/^[a-z]:[\\/]/i)
const helloSchema = z.object({
  version: z.number(), id: z.string().uuid(), home: z.string(), root: z.string(), platform: z.literal('win32'),
  shells: z.strictObject({ powershell: shellPath, bash: shellPath.optional() }).optional(),
  ripgrep: z.boolean().optional(), terminal: z.boolean().optional(),
})
export interface HostConnection { client: Client; closed: Promise<void>; sftp: import('ssh2').SFTPWrapper; io: GitWorkspaceIO; home: string; root: string; tunnel?: ChildProcess }

/** Pairing credentials and child processes have one owner in Main. No reconnect replays commands. */
export class RemoteHosts extends EventEmitter {
  private readonly live = new Map<string, HostConnection>()
  private readonly busy = new Map<string, RemoteHostStatus>()
  private readonly operations = new Map<string, Promise<unknown>>()
  private readonly connecting = new Map<string, AbortController>()
  private readonly releasing = new Set<Promise<void>>()
  private readonly exports = new Set<Promise<void>>()
  private storageTail = Promise.resolve()
  private closing = false
  readonly directory: string
  readonly resources: string
  private readonly codec: ConfigSecretCodec
  constructor(directory: string, resources: string, codec: ConfigSecretCodec) { super(); this.directory = directory; this.resources = resources; this.codec = codec }
  // 连接状态变化会触发列表刷新。Windows 替换配置文件前，必须等读取句柄关闭。
  private withRecords<T>(operation: (entries: StoredHost[], path: string) => T | Promise<T>): Promise<T> {
    const pending = this.storageTail.then(async () => {
      const path = join(this.directory, 'hosts.json')
      const text = await readFile(path, 'utf8').catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return '[]'
        throw error
      })
      return operation(z.array(storedSchema).parse(JSON.parse(text)), path)
    })
    this.storageTail = pending.then(() => {}, () => {})
    return pending
  }
  private mutate(transform: (entries: StoredHost[]) => StoredHost[]): Promise<void> {
    return this.withRecords(async (entries, target) => {
      const updated = transform(entries)
      await mkdir(this.directory, { recursive: true })
      const temporary = `${target}.${randomUUID()}.tmp`
      try {
        await writeFile(temporary, JSON.stringify(updated), { mode: 0o600, flag: 'wx', flush: true })
        await rename(temporary, target).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'EPERM' && error.code !== 'EBUSY' && error.code !== 'EACCES') throw error
          throw new Error('无法更新本机连接记录。请检查 hosts.json 是否被占用或缺少写入权限，再重试。', { cause: error })
        })
      } finally {
        await rm(temporary, { force: true })
      }
      this.emit('changed')
    })
  }
  list(): Promise<RemoteHostSnapshot[]> {
    return this.withRecords(entries => entries.map(({ encryptedKeys: _, ...host }) => ({ ...host, status: this.status(host.id) })))
  }
  status(id: string): RemoteHostStatus { return this.busy.get(id) ?? (this.live.has(id) ? 'connected' : 'disconnected') }
  private record(id: string): Promise<StoredHost> {
    return this.withRecords(entries => {
      const record = entries.find(host => host.id === id)
      if (!record) throw new Error('远端主机记录已删除')
      return record
    })
  }
  connection(id: string): HostConnection {
    const host = this.live.get(id)
    if (!host || this.busy.has(id)) throw new Error('远端主机未连接，请连接后重试')
    return host
  }
  io(id: string): GitWorkspaceIO {
    // Resolve the live connection on every operation so resumed conversations do not retain dead channels.
    const current = () => this.connection(id).io
    const connected = () => this.status(id) === 'connected' ? current() : undefined
    return { identity: `host:${id}`, platform: 'win32', path: path.win32,
      fs: new Proxy({} as WorkspaceIO['fs'], { get: (_, key) => (...args: unknown[]) => Reflect.apply(Reflect.get(current().fs, key), current().fs, args) }),
      get commandShells() { return connected()?.commandShells },
      spawn: (command, cwd) => current().spawn!(command, cwd),
      get spawnPty() { return connected()?.spawnPty },
      get ripgrep() { return current().ripgrep },
      spawnGit: (args, cwd, env) => current().spawnGit!(args, cwd, env) }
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
      for (const file of ['ripgrep-win32-x64.exe', 'ripgrep-LICENSE-MIT', 'ripgrep-UNLICENSE']) {
        await copyFile(join(this.resources, '..', file), join(bundle, file))
      }
      await writeFile(join(bundle, 'connection.json'), JSON.stringify({ id, name: values.name, hostKey: keys.hostPrivate, controllerKey: keys.controllerPublic, networkSecret: keys.networkSecret, relay: values.relay, port: values.port, lan: Boolean(values.address) }), { mode: 0o600 })
      await writeFile(join(bundle, '启动.cmd'), '@echo off\r\nchcp 65001 >nul\r\ncd /d "%~dp0"\r\nwhycode-host.exe\r\nif errorlevel 1 pause\r\n')
      await writeFile(join(bundle, '说明.txt'), '双击 启动.cmd，确认授权后输入 CONNECT。按 Ctrl+C 停止连接并返回菜单，输入 EXIT 退出。\r\n输入 CLEAN 清理临时文件；DELETE 清理默认工作文件和临时文件。停止后删除本连接包文件夹即可移除组件及配对信息。\r\n用户另行选择的目录不会被清理。请勿把连接包公开发布。\r\n公网节点可以在 connection.json 的 relay 中修改；WhyCode 设置中也需使用相同节点。\r\nEasyTier v2.6.4，LGPL-3.0，基于未修改的上游源码构建。源码：https://github.com/EasyTier/EasyTier/tree/v2.6.4\r\n构建：x86_64-pc-windows-msvc，release，C 运行库静态链接；链接参数 /DELAYLOAD:packet.dll 和 delayimp.lib。\r\n')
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
      let socket: Socket | undefined
      const client = new SshClient()
      const closed = new Promise<void>(resolve => client.once('close', resolve))
      // 组网、SSH 握手和组件初始化共享一次等待预算。
      const timeout = setTimeout(() => abort.abort(new Error('连接超时，请确认对方已输入 CONNECT，并检查双方网络')), 12_000)
      const cancel = () => client.destroy()
      abort.signal.addEventListener('abort', cancel, { once: true })
      try {
        const record = await this.record(id)
        abort.signal.throwIfAborted()
        const keys = keysSchema.parse(JSON.parse(this.codec.decrypt(record.encryptedKeys)))
        if (record.address) {
          socket = connect(record.port, record.address)
        } else {
          if (!record.relay) throw new Error('请配置公网节点或局域网地址')
          const port = await unusedPort(); const rpc = await unusedPort()
          abort.signal.throwIfAborted()
          tunnel = spawn(join(this.resources, 'easytier-core.exe'), [
            '--no-tun', '--ipv4', '10.238.0.1', '--no-listener', '--peers', record.relay,
            '--tcp-whitelist', '0', '--udp-whitelist', '0', '--relay-network-whitelist', '--rpc-portal', `127.0.0.1:${rpc}`,
            '--port-forward', `tcp://127.0.0.1:${port}/10.238.0.2:${record.port}`,
          ], { windowsHide: true, stdio: 'ignore', env: { ...process.env, ET_NETWORK_NAME: `whycode-${id}`, ET_NETWORK_SECRET: keys.networkSecret } })
          tunnel.on('error', () => {})
          socket = await connectTunnelService(port, tunnel, abort.signal)
        }
        abort.signal.throwIfAborted()
        await new Promise<void>((resolve, reject) => {
          client.once('ready', resolve); client.once('error', reject)
          client.once('close', () => reject(new Error('主机连接已关闭')))
          // ssh2 只按应答计数。保活包照常发送，断线由下方的入站活动期限判定。
          client.connect({ sock: socket, username: 'whycode', privateKey: keys.controllerPrivate,
            hostVerifier: (key: Buffer) => key.toString('base64') === keys.hostPublic.split(' ')[1], readyTimeout: 0, keepaliveInterval: 2_000, keepaliveCountMax: Infinity })
          client.setNoDelay(true)
        })
        watchIncomingData(socket)
        const [response, sftp] = await Promise.all([
          hostRequest(client, { action: 'hello' }),
          new Promise<import('ssh2').SFTPWrapper>((resolve, reject) => client.sftp((error, channel) => error ? reject(error) : resolve(channel))),
        ])
        abort.signal.throwIfAborted()
        const hello = helloSchema.parse(JSON.parse(response.toString('utf8')))
        const commandShells = hello.shells
        if (hello.version !== 4 || !commandShells) {
          const executable = join(this.resources, 'whycode-host.exe')
          throw new Error(`远端主机组件版本不匹配。请退出远端组件，从本机「${executable}」复制新版程序，只替换原连接包中的同名文件。保留 connection.json 和 data，重新启动组件并输入 CONNECT 后再连接。`)
        }
        if (hello.id !== id) throw new Error('远端主机身份与连接包不一致')
        const io: GitWorkspaceIO = { identity: `host:${id}`, platform: 'win32', path: path.win32, fs: createSftpFileSystem(sftp, async directory => {
          await hostRequest(client, { action: 'command', cwd: hello.home,
            args: powerShellCommandArgs(`Remove-Item -LiteralPath '${directory.replaceAll("'", "''")}' -Recurse -Force -ErrorAction Stop`) })
        }, win32),
          commandShells,
          spawn: (command, cwd) => new HostProcess(client, {
            action: 'command', cwd, ...(typeof command === 'string' ? { args: powerShellCommandArgs(command) }
              : { shell: command.shell, args: command.args }),
          }),
          spawnPty: hello.terminal ? ({ shell, args }, cwd) => new HostProcess(client, { action: 'terminal', cwd, shell, args }) : undefined,
          ripgrep: hello.ripgrep ? (args, cwd) => new HostProcess(client, { action: 'search', cwd, args }) : undefined,
          spawnGit: (args, cwd, env) => new HostProcess(client, { action: 'git', cwd, args, env }),
        }
        io.fs.realpath = async cwd => {
          const result = z.union([z.object({ path: z.string() }), z.object({ code: z.literal('ENOENT') })]).parse(JSON.parse((await hostRequest(client, { action: 'realpath', cwd })).toString('utf8')))
          if ('code' in result) throw Object.assign(new Error(`路径不存在：${cwd}`), { code: result.code })
          return win32.normalize(result.path)
        }
        const connected: HostConnection = { client, closed, sftp, io, home: hello.home, root: hello.root, tunnel }
        this.live.set(id, connected)
        const dropped = (reason: string, code?: string | number | null) => {
          if (this.live.get(id) !== connected) return
          const pending = this.drop(id).finally(() => this.releasing.delete(pending))
          this.releasing.add(pending)
          this.emit('connection-lost', { hostId: id, reason, code })
          this.emit('changed')
        }
        client.on('error', (error: NodeJS.ErrnoException & { level?: string }) => dropped('ssh-error', error.code ?? error.level))
        client.once('close', () => dropped('ssh-closed'))
        tunnel?.once('close', (code, signal) => dropped('tunnel-closed', signal ?? code))
        sftp.once('close', () => dropped('sftp-closed'))
      } catch (error) {
        client.destroy()
        socket?.destroy()
        const failure = abort.signal.aborted ? abort.signal.reason : error
        await stopProcess(tunnel)
        throw failure
      } finally {
        clearTimeout(timeout)
        this.connecting.delete(id)
        abort.signal.removeEventListener('abort', cancel)
      }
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
    if (this.connecting.has(id)) { this.connecting.get(id)!.abort(new DOMException('连接已取消', 'AbortError')); await this.operations.get(id)?.catch(() => {}); return }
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
  forget(id: string): Promise<void> { return this.exclusive(id, 'disconnected', async () => { await this.drop(id); await this.mutate(entries => entries.filter(entry => entry.id !== id)) }) }
  capture(id: string): ScreenshotCaptureHandler {
    return async (request, signal) => {
      const started = performance.now()
      let firstData: number | undefined
      const bytes = await hostRequest(this.connection(id).client, { action: 'screenshot', screenshot: request }, signal, {
        maxBytes: IMAGE_ATTACHMENT_MAX_SOURCE_BYTES,
        // 窗口候选按相关性排列，长列表也要保留开头的错误原因和首选窗口。
        errorPrefixChars: 16_384,
        onFirstData: () => { firstData = performance.now() },
      }).catch(error => {
        if (error instanceof Error && /exit status 0xc0000005\b/i.test(error.message)) {
          throw new Error('远端截图进程发生内存访问异常（0xC0000005）。请在主机上手动截图并附到消息中。', { cause: error })
        }
        throw error
      })
      if (request.target === 'window' && request.application_path) {
        return z.object({ type: z.literal('application-start'), description: z.string() }).parse(JSON.parse(bytes.toString('utf8')))
      }
      if (firstData === undefined) throw new Error('远端主机未返回截图')
      this.emit('screenshot-received', {
        hostId: id, target: request.target, bytes: bytes.length,
        firstByteMs: Math.round(firstData - started), transferMs: Math.round(performance.now() - firstData),
      })
      const label = request.target === 'window'
        ? request.window_id || request.window_title!
        : request.display_id || '（主显示器）'
      return screenshotResult(request, label, { bytes, extension: 'webp' })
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
// 保活应答可能排在大块图片或文件之后。只用对端发来的数据续期，本机发包不能掩盖断线。
function watchIncomingData(socket: Socket): void {
  const idle = setTimeout(() => {
    socket.destroy(Object.assign(new Error('远端主机未响应'), { code: 'client-timeout' }))
  }, 8_000)
  const received = () => { idle.refresh() }
  socket.on('data', received)
  socket.once('close', () => {
    clearTimeout(idle)
    socket.off('data', received)
  })
}

async function connectTunnelService(port: number, child: ChildProcess, signal: AbortSignal): Promise<Socket> {
  // 组网刚启动时，过早打开的转发连接可能一直无响应。先快速重试，再给慢链路留足握手时间。
  let timeout = 600
  while (true) {
    const started = Date.now()
    signal.throwIfAborted()
    if (child.exitCode !== null || !child.pid) throw new Error('组网组件未能启动')
    // 转发端口可能比对端先就绪。等首字节可读后把同一条连接交给 ssh2 校验握手和主机身份。
    const ready = await new Promise<Socket | null>(resolve => {
      const socket = connect(port, '127.0.0.1')
      const finish = (ok: boolean) => {
        signal.removeEventListener('abort', failed)
        socket.off('readable', readable).off('error', failed).off('close', failed).off('timeout', failed)
        socket.setTimeout(0)
        if (!ok) socket.destroy()
        resolve(ok ? socket : null)
      }
      const failed = () => finish(false)
      const readable = () => finish(socket.readableLength > 0)
      signal.addEventListener('abort', failed, { once: true })
      socket.once('readable', readable).once('error', failed).once('close', failed).setTimeout(timeout, failed)
    })
    if (ready) return ready
    const elapsed = Date.now() - started
    if (elapsed >= timeout) timeout = Math.min(5_000, timeout * 2)
    if (elapsed < 150) await new Promise(resolve => setTimeout(resolve, 150 - elapsed))
  }
}
async function stopProcess(child?: ChildProcess): Promise<void> {
  if (!child || child.exitCode !== null || child.signalCode !== null) return
  await new Promise<void>(resolve => { child.once('close', resolve); child.kill() })
}
function runBinary(executable: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => { const child = spawn(executable, args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] }); let error = ''; child.stderr.on('data', data => { error = (error + String(data)).slice(-4000) }); child.once('error', reject); child.once('close', code => code === 0 ? resolve() : reject(new Error(error || '连接包生成失败'))) })
}
