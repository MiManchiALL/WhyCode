import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream, existsSync } from 'node:fs'
import { copyFile, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'

const script = fileURLToPath(import.meta.url)
const root = dirname(dirname(script))
const source = join(root, 'web-renderer')
const cache = join(root, '.cache/web-renderer')
const output = join(root, 'apps/desktop/resources/web-renderer')
const addon = join(output, 'whycode-web.node')
const notices = join(output, 'THIRD-PARTY-NOTICES.txt')
const stamp = join(output, 'build.sha256')
const revision = 'af0d85ba161a0e1bfbeab53aa5676a9438b2d13c'
const checksum = 'c863c81545156169c6bb147e4e325fbadb375510ceb605286de86d12ce97c0e3'

const hash = createHash('sha256').update(process.platform).update(process.arch).update(await readFile(script))
for (const path of ['Cargo.toml', 'Cargo.lock', 'build.rs', 'omp-web/Cargo.toml', 'src/lib.rs']) {
  hash.update(await readFile(join(source, path)))
}
const version = hash.digest('hex')
const rebuild = !existsSync(addon) || !existsSync(notices) || !existsSync(stamp) || await readFile(stamp, 'utf8') !== version
if (rebuild) {
  await prepareRenderer()
  await mkdir(output, { recursive: true })
  const target = join(cache, 'target')
  run('cargo', ['build', '--release', '--locked', '--target-dir', target])
  const library = { win32: 'whycode_web.dll', darwin: 'libwhycode_web.dylib', linux: 'libwhycode_web.so' }[process.platform]
  if (!library) throw new Error(`不支持当前网页转换器平台：${process.platform}`)
  await copyFile(join(target, 'release', library), addon)
  await writeNotices()
}

// Fail the build on missing dependencies, wrong architecture or a stripped Node-API registration.
run(process.execPath, ['-e', `if (require(process.argv[1]).render('<p>ok</p>', 'https://example.com', 2048).text.trim() !== 'ok') process.exit(1)`, addon])
if (rebuild) await writeFile(stamp, version)

async function prepareRenderer() {
  const archive = join(cache, `oh-my-pi-${revision}.tar.gz`)
  const dest = join(cache, 'omp-web')
  await mkdir(dest, { recursive: true })
  if (!existsSync(archive)) {
    const url = `https://codeload.github.com/can1357/oh-my-pi/tar.gz/${revision}`
    const response = await fetch(url, { signal: AbortSignal.timeout(180_000) })
    if (!response.ok || !response.body) throw new Error(`下载网页转换器源码失败：HTTP ${response.status}`)
    const temp = `${archive}.${process.pid}.tmp`
    try {
      await pipeline(response.body, createWriteStream(temp, { flags: 'wx' }))
      await verify(temp)
      await rename(temp, archive)
    } finally {
      await rm(temp, { force: true })
    }
  } else {
    await verify(archive)
  }

  const base = `oh-my-pi-${revision}`
  const keep = ['dom', 'embedded', 'facts', 'select', 'strategy', 'wall', 'write']
  const modules = ['lib.rs', ...keep.filter(name => name !== 'write').map(name => name === 'select' ? name : name + '.rs'),
    'write/mod.rs', 'write/markdown.rs', 'write/math.rs']
  run('tar', ['-xzf', archive, '--strip-components', '3', '-C', dest, ...modules.map(name => `${base}/crates/web/src/${name}`)])
  run('tar', ['-xzf', archive, '--strip-components', '1', '-C', dest, `${base}/LICENSE`])
  // Only compile the reader modules used by the isolated worker.
  for (const [name, include] of [['lib.rs', keep], ['write/mod.rs', ['markdown']]]) {
    const file = join(dest, 'src', name)
    const code = await readFile(file, 'utf8')
    await writeFile(file, code.replace(/^pub mod (\w+);$/gmu, (line, mod) => include.includes(mod) ? line : ''))
  }
  // Standalone Markdown has no <base>. Resolve fragments through the same URL path as other links.
  const writer = join(dest, 'src/write/markdown.rs')
  const code = await readFile(writer, 'utf8')
  const fragment = "if href.starts_with('#') {"
  if (!code.includes(fragment)) throw new Error('网页转换器的片段链接处理已变更，请核对上游实现')
  await writeFile(writer, code.replace(fragment, "if self.base.is_none() && href.starts_with('#') {"))
}

async function verify(path) {
  const digest = createHash('sha256')
  for await (const chunk of createReadStream(path)) digest.update(chunk)
  if (digest.digest('hex') !== checksum) throw new Error(`网页转换器源码校验失败：${path}`)
}

function run(command, args, capture = false) {
  const result = spawnSync(command, args, {
    cwd: source, windowsHide: true, encoding: 'utf8',
    stdio: ['ignore', capture ? 'pipe' : 'inherit', 'inherit'],
  })
  if (result.error || result.status !== 0) throw new Error(`构建网页转换器失败：${command}`, { cause: result.error })
  return result.stdout
}

async function writeNotices() {
  const { packages } = JSON.parse(run('cargo', ['metadata', '--locked', '--format-version', '1'], true))
  const texts = new Map()
  for (const pkg of packages.filter(pkg => pkg.source)) {
    // neon publishes the workspace licenses with neon-macros.
    const owner = pkg.name === 'neon' ? packages.find(item => item.name === 'neon-macros') : pkg
    const directory = dirname(owner.manifest_path)
    const files = (await readdir(directory)).filter(name => /^LICENSE/i.test(name)).sort()
    const text = (await Promise.all(files.map(file => readFile(join(directory, file), 'utf8')))).join('\n')
    if (!text) throw new Error(`网页转换器依赖缺少许可声明：${pkg.name}`)
    if (!texts.has(text)) texts.set(text, [])
    texts.get(text).push(`${pkg.name} ${pkg.version} (${pkg.license})`)
  }
  const upstream = await readFile(join(cache, 'omp-web/LICENSE'), 'utf8')
  await writeFile(notices, [
    `oh-my-pi (https://github.com/can1357/oh-my-pi/tree/${revision}/crates/web)\n${upstream}`,
    ...Array.from(texts, ([text, names]) => `${names.join('\n')}\n\n${text}`),
  ].join('\n\n'))
}
