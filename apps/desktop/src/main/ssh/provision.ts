import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join, posix } from 'node:path'
import type { Client, ClientChannel } from 'ssh2'
import { unknownWorkspaceOutcome, type WorkspaceFileSystem } from '@whycode/core'
import { atomicSftpWrite } from './sftp.ts'
import type { RemoteComponent } from './component.ts'

export const quoteShell = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`
export const digest = (data: Uint8Array): string => createHash('sha256').update(data).digest('hex')
export const parseStdinSha256 = (output: string): string | undefined => /^([a-f0-9]{64}) [ *]-\r?\n?$/u.exec(output)?.[1]

export function execChannel(client: Client, command: string): Promise<ClientChannel> {
  return new Promise((resolve, reject) => client.exec(command, (error, channel) => error ? reject(error) : resolve(channel)))
}

export async function removeRemoteEnvironment(client: Client, directory: string): Promise<void> {
  if (!posix.isAbsolute(directory) || !directory.endsWith('/.cache/whycode-remote/office') || posix.normalize(directory) !== directory) throw new Error('远端环境清理路径无效')
  return removeRemoteDirectory(client, directory)
}

/** 路径归属由调用方验证。让服务器遍历目录树，SSH 往返次数与文件数无关。 */
export async function removeRemoteDirectory(client: Client, directory: string): Promise<void> {
  const channel = await execChannel(client, `rm -rf -- ${quoteShell(directory)}`)
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => { reject(unknownWorkspaceOutcome('远端目录清理超时')); channel.close() }, 120_000)
    let diagnostic = ''
    channel.resume()
    channel.stderr.setEncoding('utf8').on('data', (text: string) => { diagnostic = (diagnostic + text).slice(-1024) })
    channel.once('error', (error: Error) => { clearTimeout(timer); reject(unknownWorkspaceOutcome(error.message)) })
    channel.once('close', (code?: number) => {
      clearTimeout(timer)
      if (code === 0) resolve()
      else if (typeof code === 'number') reject(new Error(diagnostic.trim() || '远端目录清理失败'))
      else reject(unknownWorkspaceOutcome(diagnostic.trim() || '远端目录清理中断'))
    })
  })
}

async function architecture(client: Client): Promise<'x64' | 'arm64'> {
  const [os, arch] = (await commandOutput(client, 'uname -s; uname -m')).trim().split(/\s+/u)
  if (os !== 'Linux' || !['x86_64', 'aarch64', 'arm64'].includes(arch ?? '')) throw new Error('目前支持 Linux x64 / ARM64 服务器')
  return arch === 'x86_64' ? 'x64' : 'arm64'
}

async function commandOutput(client: Client, command: string): Promise<string> {
  const channel = await execChannel(client, command)
  return new Promise((resolve, reject) => {
    let output = ''
    const timer = setTimeout(() => { reject(new Error('远端环境检测超时')); channel.close() }, 10_000)
    channel.on('data', (chunk: Buffer) => {
      output += chunk.toString()
      if (output.length > 1024) { clearTimeout(timer); reject(new Error('远端环境检测输出过长')); channel.close() }
    })
    channel.stderr.resume()
    channel.on('error', (error: Error) => { clearTimeout(timer); reject(error) })
    channel.on('close', (code: number) => {
      clearTimeout(timer)
      if (code !== 0) reject(new Error('远端组件检测失败，请确认服务器可执行 uname 和 sha256sum'))
      else resolve(output)
    })
  })
}

async function matchesChecksum(client: Client, executable: string, hash: string): Promise<boolean> {
  // 用标准输入避免解析文件名。只有收到有效摘要才能判断是否需要替换。
  const actual = parseStdinSha256(await commandOutput(client, `sha256sum < ${quoteShell(executable)}`))
  if (!actual) throw new Error('服务器未返回有效的文件摘要，请检查 sha256sum')
  return actual === hash
}

export async function provisionRemote(client: Client, fs: WorkspaceFileSystem, component: RemoteComponent, resourceDirectory: string): Promise<{ executable: string; ripgrep: string }> {
  const arch = await architecture(client)
  const { directory } = component
  const install = async (resource: string, prefix: string): Promise<string> => {
    const binary = await readFile(join(resourceDirectory, resource))
    const hash = digest(binary)
    const executable = posix.join(directory, `${prefix}-${hash}`)
    const executableInfo = await fs.lstat(executable).catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return null; throw error })
    if (executableInfo && !executableInfo.isFile()) throw new Error('远端组件不是普通文件')
    if (executableInfo && await matchesChecksum(client, executable, hash)) return executable
    // 缺失和损坏共用一次原子发布，保留同目录的其他版本与 Office 环境。
    await atomicSftpWrite(fs, executable, binary, 0o700)
    if (!await matchesChecksum(client, executable, hash)) throw new Error('远端组件上传后校验失败，已停止连接')
    return executable
  }
  const executable = await install(`whycode-remote-linux-${arch}`, 'host')
  const ripgrep = await install(`ripgrep-linux-${arch}`, 'rg')
  return { executable, ripgrep }
}
