import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { copyFile, mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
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
const sourceDigest = 'b08ecc378b7ad679b3f4188fa5b9f6417670b5e3c1e5f53b2f19d06c021814cb'
// Upstream port forwarding is part of socks5 (which also enables smoltcp).
const networkFeatures = ['wireguard', 'socks5']
const linkerArgs = ['-C', 'link-arg=/DELAYLOAD:packet.dll', '-C', 'link-arg=delayimp.lib']
const windowsLibraries = [
  ['VC-LTL-Binary.7z', 'https://github.com/Chuyu-Team/VC-LTL5/releases/download/v5.2.2/VC-LTL-Binary.7z', '04aa46a7d2af655bcf42c4937504525eb7e66a75910ed42fd25a1cdcec587df0', 'VC-LTL-5.2.2'],
  ['YY-Thunks-Objs.zip', 'https://github.com/Chuyu-Team/YY-Thunks/releases/download/v1.1.7/YY-Thunks-Objs.zip', 'c3066f3f074ebc2a89b2def5f427bdea238dee17349d2bab579af519781691ab', 'YY-Thunks-1.1.7'],
]
const networkVersion = digest(JSON.stringify({ sourceDigest, networkFeatures, linkerArgs, windowsLibraries, target: 'x86_64-pc-windows-msvc', crt: 'static', protoc: '26.1' }))
if (await readFile(join(output, 'network.sha256'), 'utf8').catch(() => '') !== networkVersion || !existsSync(join(output, 'easytier-core.exe'))) {
  if (process.platform !== 'win32') throw new Error('构建 Windows 主机组网组件需要 Windows、Rust 1.95+ 和 MSVC C++ 构建工具')
  const archive = await download('easytier-source-v2.6.4.zip', 'https://codeload.github.com/EasyTier/EasyTier/zip/refs/tags/v2.6.4', sourceDigest)
  const protoc = await download('protoc-26.1-win64.zip', 'https://github.com/protocolbuffers/protobuf/releases/download/v26.1/protoc-26.1-win64.zip', '9090d135a1159042b13b4e51b210e40cb820d85a5032a6eca5f9b3ca3bdfb539')
  // A parent pwsh can put its .NET archive module on Windows PowerShell's module path.
  // Use the inbox module, which also extracts the source ZIP without symlink privileges.
  const expand = [
    "$ErrorActionPreference = 'Stop'",
    "Import-Module (Join-Path $PSHOME 'Modules/Microsoft.PowerShell.Archive')",
    'Expand-Archive -LiteralPath $env:WHYCODE_ARCHIVE -DestinationPath $env:WHYCODE_EXTRACT_DIR -Force',
  ].join('; ')
  for (const [archivePath, destination] of [[archive.file, cache], [protoc.file, join(cache, 'protoc-26.1')]]) {
    const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', expand], {
      windowsHide: true, stdio: 'inherit', env: { ...process.env, WHYCODE_ARCHIVE: archivePath, WHYCODE_EXTRACT_DIR: destination },
    })
    if (result.error || result.status !== 0) throw new Error(`无法提取远端主机构建依赖：${archivePath}`)
  }
  for (const [name, url, sha256, directory] of windowsLibraries) {
    const archive = await download(name, url, sha256)
    await mkdir(join(cache, directory), { recursive: true })
    const result = spawnSync('tar', ['-xf', archive.file, '-C', join(cache, directory)], { windowsHide: true, stdio: 'inherit' })
    if (result.error || result.status !== 0) throw new Error(`无法提取 Windows 链接库：${name}`)
  }
  const networkSource = join(cache, 'EasyTier-2.6.4')
  // no-TUN uses Windows network APIs. Packet.dll is only for optional packet capture;
  // the upstream eager import otherwise requires an unrelated installed Npcap runtime.
  const result = spawnSync('cargo', ['rustc', '--locked', '--release', '--package', 'easytier', '--bin', 'easytier-core', '--target', 'x86_64-pc-windows-msvc', '--no-default-features', '--features', networkFeatures.join(','), '--', ...linkerArgs], {
    cwd: networkSource, windowsHide: true, stdio: 'inherit', env: { ...process.env,
      CARGO_ENCODED_RUSTFLAGS: '-C\x1ftarget-feature=+crt-static',
      PROTOC: join(cache, 'protoc-26.1/bin/protoc.exe'), GIT_CEILING_DIRECTORIES: cache,
      VC_LTL: join(cache, windowsLibraries[0][3]), YY_THUNKS: join(cache, windowsLibraries[1][3]),
    },
  })
  if (result.error || result.status !== 0) throw new Error('组网组件构建失败：需要 Rust 1.95+（MSVC 工具链）和 MSVC C++ 构建工具')
  await copyFile(join(networkSource, 'target/x86_64-pc-windows-msvc/release/easytier-core.exe'), join(output, 'easytier-core.exe'))
}
const license = await download('EasyTier-LICENSE', 'https://raw.githubusercontent.com/EasyTier/EasyTier/v2.6.4/LICENSE', 'e3a994d82e644b03a792a930f574002658412f62407f5fee083f2555c5f23118')
const gpl = await download('GPL-3.0.txt', 'https://raw.githubusercontent.com/gcc-mirror/gcc/releases/gcc-15.1.0/COPYING3', '8ceb4b9ee5adedde47b31e975c1d90c73ad27b6b165a1dcd80c7c545eb65b903')
const vcLicense = await download('VC-LTL-LICENSE', 'https://raw.githubusercontent.com/Chuyu-Team/VC-LTL5/v5.2.2/LICENSE', '84c677edb6b15ac6485a5352128787771ebbf740cf4b232987c99b9048931ff9')
const thunkLicense = await download('YY-Thunks-LICENSE', 'https://raw.githubusercontent.com/Chuyu-Team/YY-Thunks/v1.1.7/LICENSE', '09a1c20e9b40e3bbfff81e0ddc1209265f55eba07cd072c5a1bc755a134579b3')
await writeFile(join(output, 'EasyTier-LICENSE'), `EasyTier v2.6.4\n${license.bytes}\n\n${gpl.bytes}\n\nVC-LTL 5.2.2\n${vcLicense.bytes}\n\nYY-Thunks 1.1.7\n${thunkLicense.bytes}`)
const hash = createHash('sha256')
for (const name of (await readdir(source)).filter(name => /\.(go|mod|sum)$/u.test(name)).sort()) { hash.update(name); hash.update(await readFile(join(source, name))) }
const version = hash.digest('hex')
const portable = join(root, '.cache/toolchains/go/bin', process.platform === 'win32' ? 'go.exe' : 'go')
const go = process.env.WHYCODE_GO ?? (existsSync(portable) ? portable : 'go')
const options = { cwd: source, windowsHide: true, env: { ...process.env, CGO_ENABLED: '0', GOOS: 'windows', GOARCH: 'amd64' } }
if (process.platform === 'win32') {
  const checked = spawnSync(go, ['test', '-run', '^TestNetworkRuntime$', '-count=1', '.'], {
    ...options, stdio: 'inherit', env: { ...options.env, WHYCODE_NETWORK_RUNTIME: join(output, 'easytier-core.exe') },
  })
  if (checked.error || checked.status !== 0) throw new Error('组网组件独立运行检查失败')
}
await writeFile(join(output, 'network.sha256'), networkVersion)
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
  const licenses = (await readdir(directory)).filter(file => /^(?:LICENSE(?:\.txt|\.md)?|COPYING(?:\..+)?|PATENTS)$/iu.test(file)).sort()
  if (!licenses.some(file => !/^PATENTS$/iu.test(file))) throw new Error(`缺少依赖许可证：${name}`)
  notices.push(`${name} ${version}`)
  for (const file of licenses) notices.push(await readFile(join(directory, file), 'utf8'))
}
await writeFile(join(output, 'ThirdPartyNotices.txt'), notices.join('\n\n'))
await writeFile(join(output, 'source.sha256'), version)
