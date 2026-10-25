import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const source = join(root, 'remote-host')
const output = join(root, 'apps/desktop/resources/remote/windows-host')
const cache = join(root, '.cache/remote-host-dependencies')
const digest = bytes => createHash('sha256').update(bytes).digest('hex')
await mkdir(output, { recursive: true }); await mkdir(cache, { recursive: true })
async function download(name, url, expected) {
  const file = join(cache, name)
  let bytes = await readFile(file).catch(error => { if (error.code === 'ENOENT') return null; throw error })
  if (!bytes) {
    const response = await fetch(url, { signal: AbortSignal.timeout(120_000) })
    if (!response.ok) throw new Error(`远端主机依赖下载失败：${name} HTTP ${response.status}`)
    bytes = Buffer.from(await response.arrayBuffer())
    if (digest(bytes) !== expected) throw new Error(`远端主机依赖校验失败：${name}`)
    await writeFile(file, bytes)
  }
  if (digest(bytes) !== expected) throw new Error(`远端主机依赖缓存校验失败：${name}`)
  return { file, bytes }
}
const archive = await download('easytier-v2.6.4.zip', 'https://github.com/EasyTier/EasyTier/releases/download/v2.6.4/easytier-windows-x86_64-v2.6.4.zip', '27af91e270e554709b048bd32327fefd2dfce5062ae1e8701af7550c6f525f84')
const license = await download('EasyTier-LICENSE', 'https://raw.githubusercontent.com/EasyTier/EasyTier/v2.6.4/LICENSE', 'e3a994d82e644b03a792a930f574002658412f62407f5fee083f2555c5f23118')
const binary = spawnSync('tar', ['-xOf', archive.file, 'easytier-windows-x86_64/easytier-core.exe'], { windowsHide: true, maxBuffer: 64 * 1024 * 1024 })
if (binary.error || binary.status !== 0) throw new Error(`无法提取 EasyTier：${binary.error?.message ?? binary.stderr}`)
await writeFile(join(output, 'easytier-core.exe'), binary.stdout)
await writeFile(join(output, 'EasyTier-LICENSE'), license.bytes)
const hash = createHash('sha256')
for (const name of (await readdir(source)).filter(name => /\.(go|mod|sum)$/u.test(name)).sort()) { hash.update(name); hash.update(await readFile(join(source, name))) }
const version = hash.digest('hex')
const portable = join(root, '.cache/toolchains/go/bin', process.platform === 'win32' ? 'go.exe' : 'go')
const go = process.env.WHYCODE_GO ?? (existsSync(portable) ? portable : 'go')
const options = { cwd: source, windowsHide: true, env: { ...process.env, CGO_ENABLED: '0', GOOS: 'windows', GOARCH: 'amd64' } }
if (await readFile(join(output, 'source.sha256'), 'utf8').catch(() => '') !== version || !existsSync(join(output, 'whycode-host.exe'))) {
  const result = spawnSync(go, ['build', '-trimpath', '-ldflags=-s -w', '-o', join(output, 'whycode-host.exe'), '.'], { ...options, stdio: 'inherit' })
  if (result.error || result.status !== 0) throw new Error('远端主机组件构建失败：需要 Go 1.26+')
}
function goText(args) {
  const result = spawnSync(go, args, { ...options, encoding: 'utf8' })
  if (result.error || result.status !== 0) throw new Error(`无法收集远端组件许可证：${result.error?.message ?? result.stderr}`)
  return result.stdout.trim()
}
const notices = [await readFile(join(root, 'LICENSE'), 'utf8')]
notices.push(`Go standard library\n${await readFile(join(goText(['env', 'GOROOT']), 'LICENSE'), 'utf8')}`)
const modules = new Set(goText(['list', '-deps', '-f', '{{with .Module}}{{if not .Main}}{{.Path}} {{.Version}} {{.Dir}}{{end}}{{end}}', '.']).split(/\r?\n/u).filter(Boolean))
for (const module of modules) {
  const [, name, version, directory] = /^(\S+) (\S+) (.+)$/u.exec(module)
  const license = (await readdir(directory)).find(name => /^LICENSE(?:\.txt|\.md)?$/iu.test(name))
  if (!license) throw new Error(`缺少依赖许可证：${name}`)
  notices.push(`${name} ${version}\n${await readFile(join(directory, license), 'utf8')}`)
}
await writeFile(join(output, 'ThirdPartyNotices.txt'), notices.join('\n\n'))
await writeFile(join(output, 'source.sha256'), version)
