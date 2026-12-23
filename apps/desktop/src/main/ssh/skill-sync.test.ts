import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdir, readFile, rm, writeFile, access } from 'node:fs/promises'
import { join } from 'node:path'
import type { Client } from 'ssh2'
import { SkillCatalogService, installSystemSkills } from '@whycode/core'
import { sshFixture } from './ssh-test-fixture.ts'
import { SshSkillSync } from './skill-sync.ts'
import { ModifiedSshSkillsError } from './skill-remote.ts'
import { SshConnections, SshCredentialsRequiredError } from './connections.ts'
import { SshConnectionStore } from './store.ts'

async function localSkill(home: string, name: string, content = '初始内容') {
  const root = join(home, '.whycode', 'skills', name)
  await mkdir(join(root, 'references'), { recursive: true })
  await writeFile(join(root, 'SKILL.md'), `---\nname: ${name}\ndescription: 用于测试完整资源同步\n---\n${content}\n`)
  await writeFile(join(root, 'references', '中文资料.txt'), content)
  await writeFile(join(root, 'empty.txt'), '')
  return root
}

test('新连接一次同步内置和用户 Skill；清理和重启后不自动补回，手动同步仍可恢复', async t => {
  const env = await sshFixture(t, 'protocol')
  const home = join(env.root, 'local-home')
  await localSkill(home, 'mine')
  await installSystemSkills(home)
  await localSkill(env.root, 'documents', '服务器原有用户 Skill')
  const sync = new SshSkillSync(env.connections, home, () => {})
  await env.connections.connect(env.id, env.fingerprint)
  await sync.initialize(env.id)
  assert.ok(sync.job(env.id)?.results.every(item => item.ok))
  const spawn = t.mock.method(env.connections.host(env.id).processes, 'spawn')
  const rows = (await sync.list(env.id)).rows
  assert.equal(spawn.mock.callCount(), 1)
  const builtin = rows.filter(row => row.id.startsWith('.system/')).map(row => row.id)
  assert.equal(builtin.length, 7)
  assert.ok(rows.filter(row => builtin.includes(row.id)).every(row => row.status === 'same'))
  assert.equal(rows.find(row => row.id === 'mine')!.status, 'same')
  assert.equal(sync.job(env.id)!.results.length, builtin.length + 1)
  assert.equal(await readFile(join(env.root, '.whycode/skills/mine/references/中文资料.txt'), 'utf8'), '初始内容')
  const catalog = new SkillCatalogService({ homeDir: env.remoteRoot, workspaceIO: env.connections.host(env.id).io })
  const available = (await catalog.list(null)).skills
  assert.equal(available.filter(skill => skill.scope === 'system').length, 7)
  assert.ok(available.some(skill => skill.scope === 'user' && skill.name === 'mine'))
  const copied = [...builtin, 'mine']
  await sync.clean(env.id, copied, [])
  await assert.rejects(access(join(env.root, '.whycode/skills/.system')), { code: 'ENOENT' })
  await assert.rejects(access(join(env.root, '.whycode/skills/mine')), { code: 'ENOENT' })
  env.connections.disconnect(env.id)
  await localSkill(home, 'later')
  await env.connections.connect(env.id)
  const restarted = new SshSkillSync(env.connections, home, () => {})
  await restarted.initialize(env.id)
  assert.equal(restarted.job(env.id), undefined)
  await assert.rejects(access(join(env.root, '.whycode/skills/.system')), { code: 'ENOENT' })
  await assert.rejects(access(join(env.root, '.whycode/skills/mine')), { code: 'ENOENT' })
  await assert.rejects(access(join(env.root, '.whycode/skills/later')), { code: 'ENOENT' })
  const restored = await restarted.sync(env.id, copied)
  assert.ok(restored.results.every(item => item.ok))
  assert.match(await readFile(join(env.root, '.whycode/skills/documents/SKILL.md'), 'utf8'), /服务器原有/)
  await env.connections.remove(env.id)
  await assert.rejects(access(join(env.root, '.whycode/skills/.system')), { code: 'ENOENT' })
  await access(join(env.root, '.whycode/skills/documents/SKILL.md'))
})

test('管理列表同时发现原生目录和受管副本时共用八个 SFTP 目录名额', async t => {
  const env = await sshFixture(t, 'protocol')
  const home = join(env.root, 'local-home')
  await localSkill(home, 'mine')
  for (let i = 0; i < 20; i++) {
    await mkdir(join(env.root, '.whycode/skills', 'group-' + i, 'nested'), { recursive: true })
  }
  await env.connections.connect(env.id, env.fingerprint)
  const { fs } = env.connections.host(env.id).io
  const readdir = fs.readdir.bind(fs)
  let active = 0, peak = 0
  t.mock.method(fs, 'readdir', async (...args: Parameters<typeof readdir>) => {
    peak = Math.max(peak, ++active)
    try { return await readdir(...args) } finally { active-- }
  })
  const { rows } = await new SshSkillSync(env.connections, home, () => {}).list(env.id)
  assert.deepEqual(rows.map(row => row.status), ['missing'])
  assert.ok(peak > 1 && peak <= 8)
  assert.equal(active, 0)
})

test('首次同步用户 Skill 保留远端同名项，沿用手动同步的来源范围', async t => {
  const env = await sshFixture(t, 'protocol')
  const home = join(env.root, 'local-home')
  await localSkill(home, 'mine'); await localSkill(home, 'review')
  await localSkill(env.root, 'review', '服务器原有用户 Skill')
  for (const directory of [join(home, '.agents/skills/local-only'), join(home, 'project/.agents/skills/project-only')]) {
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, 'SKILL.md'), '---\nname: outside\ndescription: 不参与上传\n---\n保留在本机')
  }
  await env.connections.connect(env.id, env.fingerprint)
  const sync = new SshSkillSync(env.connections, home, () => {})
  await sync.initialize(env.id)
  assert.deepEqual(Object.fromEntries(sync.job(env.id)!.results.map(item => [item.id, item.ok])), { mine: true, review: false })
  assert.equal(env.connections.isConnected(env.id), true)
  assert.match(await readFile(join(env.root, '.whycode/skills/review/SKILL.md'), 'utf8'), /服务器原有用户 Skill/)
  await assert.rejects(access(join(env.root, '.whycode/skills/review/.whycode-skill-sync.json')), { code: 'ENOENT' })
  await assert.rejects(access(join(env.root, '.whycode/skills/local-only')), { code: 'ENOENT' })
  await assert.rejects(access(join(env.root, '.whycode/skills/project-only')), { code: 'ENOENT' })
})

test('SSH Skill 同步完整目录、更新未改副本、保护冲突，并可离线清空包括远端孤立副本', async t => {
  const env = await sshFixture(t, 'protocol')
  const home = join(env.root, 'local-home')
  const source = await localSkill(home, 'alpha')
  await writeFile(join(source, 'image.bin'), Buffer.from([0, 127, 128, 255]))
  await mkdir(join(source, 'empty-directory'))
  await localSkill(home, 'beta')
  let changes = 0
  const sync = new SshSkillSync(env.connections, home, () => { changes++ })
  await env.connections.connect(env.id, env.fingerprint)
  const listing = await sync.list(env.id)
  assert.deepEqual(listing.rows.map(row => row.status), ['missing', 'missing'])
  assert.equal((await sync.sync(env.id, ['alpha', 'beta'])).results.every(item => item.ok), true)
  assert.ok(changes >= 4)
  const destination = join(env.root, '.whycode/skills/alpha')
  assert.equal(await readFile(join(destination, 'references/中文资料.txt'), 'utf8'), '初始内容')
  assert.equal(await readFile(join(destination, 'empty.txt'), 'utf8'), '')
  assert.deepEqual(await readFile(join(destination, 'image.bin')), Buffer.from([0, 127, 128, 255]))
  await access(join(destination, 'empty-directory'))
  const host = env.connections.host(env.id)
  const catalog = new SkillCatalogService({ homeDir: env.remoteRoot, workspaceIO: host.io })
  assert.deepEqual((await catalog.list(null)).skills.map(item => item.name), ['alpha', 'beta'])
  assert.equal((await sync.list(env.id)).rows[0]!.status, 'same')

  await writeFile(join(source, 'references/中文资料.txt'), '本地更新')
  assert.equal((await sync.list(env.id)).rows[0]!.status, 'update')
  assert.equal((await sync.sync(env.id, ['alpha'])).results[0]!.ok, true)
  assert.equal(await readFile(join(destination, 'references/中文资料.txt'), 'utf8'), '本地更新')
  // 等长资源修改也必须发现，不能用大小或时间戳替代内容校验。
  await writeFile(join(destination, 'references/中文资料.txt'), '远端修改')
  assert.equal((await sync.list(env.id)).rows[0]!.status, 'conflict')
  assert.equal((await sync.sync(env.id, ['alpha'])).results[0]!.ok, false)
  await assert.rejects(sync.clean(env.id, ['alpha'], []), ModifiedSshSkillsError)
  assert.equal(await readFile(join(destination, 'references/中文资料.txt'), 'utf8'), '远端修改')

  // 本机目录和远端正文丢失都不丢清理入口。
  await rm(join(home, '.whycode/skills/beta'), { recursive: true })
  await rm(join(env.root, '.whycode/skills/beta/SKILL.md'))
  const orphan = (await sync.list(env.id)).rows.find(row => row.id === 'beta')!
  assert.equal(orphan.local, false); assert.equal(orphan.managed, true); assert.equal(orphan.modified, true)
  env.connections.disconnect(env.id)
  assert.equal(env.connections.isConnected(env.id), false)
  const commands = env.commands.length
  const cleaned = await sync.clean(env.id, ['alpha', 'beta'], ['alpha', 'beta'])
  assert.equal(cleaned.results.every(item => item.ok), true)
  assert.ok(env.commands.slice(commands).every(command => command === '/bin/sh -s' || command.startsWith(`rm -rf -- '${env.remoteRoot}/.whycode/skills/.whycode-sync-`)))
  await assert.rejects(access(join(env.root, '.whycode')), { code: 'ENOENT' })
  assert.equal(env.connections.status(env.id), 'disconnected')
})

test('删除连接自动清理同步副本，远端修改单独确认，原有 Skill、项目和临时目录保留', async t => {
  const env = await sshFixture(t, 'protocol')
  const home = join(env.root, 'local-home')
  await localSkill(home, 'alpha'); await localSkill(home, 'beta')
  const sync = new SshSkillSync(env.connections, home, () => {})
  await env.connections.connect(env.id, env.fingerprint)
  await sync.sync(env.id, ['alpha', 'beta'])
  await localSkill(env.root, 'native')
  await writeFile(join(env.root, '.whycode/skills/beta/empty.txt'), '保留')
  await mkdir(join(env.root, '.cache/whycode-scratch/session/Main'), { recursive: true })
  await writeFile(join(env.root, '.cache/whycode-scratch/session/Main/file'), '工作文件')
  await assert.rejects(env.connections.remove(env.id), ModifiedSshSkillsError)
  assert.equal((await env.store.list()).length, 1)
  await access(join(env.root, '.whycode/skills/alpha/SKILL.md'))
  assert.equal(await readFile(join(env.root, '.whycode/skills/beta/empty.txt'), 'utf8'), '保留')
  const preserved = await env.connections.remove(env.id, { keepModified: ['beta'] })
  assert.deepEqual(preserved, ['beta'])
  assert.equal((await env.store.list()).length, 0)
  await assert.rejects(access(join(env.root, '.whycode/skills/alpha')), { code: 'ENOENT' })
  await access(join(env.root, '.whycode/skills/native/SKILL.md'))
  await access(join(env.root, '.whycode/skills/beta/empty.txt'))
  await access(join(env.root, '.cache/whycode-scratch/session/Main/file'))
  await access(join(env.root, 'project'))
})

test('没有保存密码也能仅删除本地连接，保留同步副本和组件；重新添加后首次连接会同步', async t => {
  const env = await sshFixture(t, 'protocol')
  const home = join(env.root, 'local-home')
  await localSkill(home, 'alpha')
  await env.connections.connect(env.id, env.fingerprint)
  const sync = new SshSkillSync(env.connections, home, () => {})
  await sync.initialize(env.id)
  const copy = join(env.root, '.whycode/skills/alpha/SKILL.md')
  await access(copy)
  env.connections.disconnect(env.id)
  const saved = await env.store.get(env.id)
  const store = new SshConnectionStore(join(env.root, 'connections.json'), {
    isAvailable: () => false, encrypt: assert.fail, decrypt: assert.fail,
  })
  const restarted = new SshConnections(store, env.connections.resources)
  t.after(() => restarted.close())
  const commands = env.commands.length
  await assert.rejects(restarted.remove(env.id), SshCredentialsRequiredError)
  await restarted.removeLocal(env.id)
  assert.deepEqual(await store.list(), [])
  assert.equal(env.commands.length, commands)
  await access(copy)
  await access(join(env.root, '.cache/whycode-remote/.owner'))

  await localSkill(home, 'later')
  const { connection, secret } = saved
  const added = await restarted.save({ ...connection, id: undefined, secret })
  await restarted.connect(added.id, env.fingerprint)
  await new SshSkillSync(restarted, home, () => {}).initialize(added.id)
  await access(join(env.root, '.whycode/skills/later/SKILL.md'))
})

test('更新及清理仅核对选中副本，服务器回收暂存树并保留相邻副本', async t => {
  const env = await sshFixture(t, 'protocol')
  const home = join(env.root, 'local-home')
  const source = await localSkill(home, 'alpha')
  await localSkill(home, 'alphabet')
  await env.connections.connect(env.id, env.fingerprint)
  const sync = new SshSkillSync(env.connections, home, () => {})
  assert.ok((await sync.sync(env.id, ['alpha', 'alphabet'])).results.every(item => item.ok))

  const sibling = join(env.root, '.whycode/skills/alphabet/.whycode-skill-sync.json')
  await writeFile(sibling, 'broken marker')
  await assert.rejects(sync.list(env.id), SyntaxError)
  const fs = env.connections.host(env.id).io.fs
  const readdir = fs.readdir.bind(fs)
  t.mock.method(fs, 'readdir', ((directory, options) => {
    assert.ok(!directory.includes('/.whycode-sync-'), '清理暂存树不应逐目录读取 SFTP')
    return readdir(directory, options)
  }) satisfies typeof fs.readdir)
  await writeFile(join(source, 'references/中文资料.txt'), '新内容')
  assert.equal((await sync.sync(env.id, ['alpha'])).results[0]!.ok, true)
  assert.equal(await readFile(join(env.root, '.whycode/skills/alpha/references/中文资料.txt'), 'utf8'), '新内容')
  assert.equal((await sync.clean(env.id, ['alpha'], [])).results[0]!.ok, true)
  await assert.rejects(access(join(env.root, '.whycode/skills/alpha')), { code: 'ENOENT' })
  assert.equal(await readFile(sibling, 'utf8'), 'broken marker')
})

test('双根发现不扩大本地同步来源；远端 agents 同名项阻止覆盖且不纳入清理', async t => {
  const env = await sshFixture(t, 'protocol')
  const home = join(env.root, 'local-home')
  await localSkill(home, 'alpha'); await localSkill(home, 'review')
  const remoteAgents = join(env.root, '.agents/skills/review')
  const content = '---\nname: review\ndescription: 服务器原有 Skill\n---\n远端正文'
  const localAgents = join(home, '.agents/skills/local-only')
  await mkdir(localAgents, { recursive: true })
  await writeFile(join(localAgents, 'SKILL.md'), '---\nname: local-only\ndescription: 不参与同步\n---\n本机正文')
  await mkdir(remoteAgents, { recursive: true })
  await writeFile(join(remoteAgents, 'SKILL.md'), content)
  await env.connections.connect(env.id, env.fingerprint)
  const { io } = env.connections.host(env.id)
  const open = t.mock.method(io.fs, 'open')
  io.indexSkillFiles = async () => new Map([
    [env.remoteRoot + '/.agents/skills', [{ directory: ['review'], source: Buffer.from(content) }]],
  ])
  const sync = new SshSkillSync(env.connections, home, () => {})
  const rows = (await sync.list(env.id)).rows
  assert.deepEqual(rows.map(row => [row.id, row.status]), [['alpha', 'missing'], ['review', 'conflict']])
  assert.equal(open.mock.callCount(), 0)
  await assert.rejects(sync.sync(env.id, ['local-only']), /Skill 已变化/)
  const synced = await sync.sync(env.id, ['alpha', 'review'])
  assert.deepEqual(Object.fromEntries(synced.results.map(item => [item.id, item.ok])), { alpha: true, review: false })
  await assert.rejects(access(join(env.root, '.whycode/skills/review')), { code: 'ENOENT' })
  await assert.rejects(access(join(env.root, '.whycode/skills/local-only')), { code: 'ENOENT' })
  // 即使外部目录里也有归属文件，清理权限仍只属于 .whycode 下的副本。
  const marker = await readFile(join(env.root, '.whycode/skills/alpha/.whycode-skill-sync.json'))
  await writeFile(join(remoteAgents, '.whycode-skill-sync.json'), marker)
  await assert.rejects(sync.clean(env.id, ['review'], ['review']), /不属于/)
  await env.connections.remove(env.id)
  await assert.rejects(access(join(env.root, '.whycode')), { code: 'ENOENT' })
  assert.equal(await readFile(join(remoteAgents, 'SKILL.md'), 'utf8'), content)
  assert.deepEqual(await readFile(join(remoteAgents, '.whycode-skill-sync.json')), marker)
  assert.match(await readFile(join(localAgents, 'SKILL.md'), 'utf8'), /本机正文/)
})

test('远端原有同名目录不接管，连接配置显式本地删除不会访问远端', async t => {
  const env = await sshFixture(t, 'protocol')
  const home = join(env.root, 'local-home')
  await localSkill(home, 'alpha'); await localSkill(env.root, 'alpha', '原有内容')
  const nested = await localSkill(home, 'alpha/nested')
  await writeFile(join(nested, 'SKILL.md'), '---\nname: nested\ndescription: 嵌套冲突\n---\n正文')
  // 本机只选择子目录；远端已有父级 Skill 不能被注入资源。
  await rm(join(home, '.whycode/skills/alpha/SKILL.md'))
  const sync = new SshSkillSync(env.connections, home, () => {})
  await env.connections.connect(env.id, env.fingerprint)
  const row = (await sync.list(env.id)).rows.find(item => item.id === 'alpha/nested')!
  assert.equal(row.status, 'conflict'); assert.equal(row.managed, false)
  await assert.rejects(sync.clean(env.id, ['alpha'], ['alpha']), /不属于/)
  env.connections.disconnect(env.id)
  const commands = env.commands.length
  await env.connections.removeLocal(env.id)
  assert.equal((await env.store.list()).length, 0)
  assert.equal(env.commands.length, commands)
  assert.match(await readFile(join(env.root, '.whycode/skills/alpha/SKILL.md'), 'utf8'), /原有内容/)
})

test('后台任务快照跨界面保留，同账号重复操作和组件清理不会与上传交错', async t => {
  const env = await sshFixture(t, 'protocol')
  const home = join(env.root, 'local-home')
  await localSkill(home, 'alpha')
  const sync = new SshSkillSync(env.connections, home, () => {})
  await env.connections.connect(env.id, env.fingerprint)
  const port = await env.addEndpoint()
  const alias = await env.store.save({ ...(await env.store.get(env.id)).connection, id: undefined, name: '同一账号的其它入口', port, secret: (await env.store.get(env.id)).secret })
  await env.connections.connect(alias.id, env.fingerprint)
  const host = env.connections.host(env.id)
  const write = host.io.fs.writeFile
  let enter!: () => void
  let resume!: () => void
  const entered = new Promise<void>(resolve => { enter = resolve })
  const continueWrite = new Promise<void>(resolve => { resume = resolve })
  host.io.fs.writeFile = async (file, data, options) => {
    if (file.endsWith('SKILL.md')) { enter(); await continueWrite }
    await write(file, data, options)
  }
  const task = sync.sync(env.id, ['alpha'])
  await entered
  try {
    assert.equal(sync.job(env.id)?.running, true)
    await assert.rejects(sync.sync(env.id, ['alpha']), /后台/)
    await assert.rejects(sync.sync(alias.id, ['alpha']), /后台/)
    await assert.rejects(env.connections.remove(alias.id), /后台/)
    await assert.rejects(env.connections.save({ ...(await env.store.get(env.id)).connection, name: '改名' }), /正在处理/)
  } finally { resume() }
  assert.equal((await task).results[0]!.ok, true)
  assert.equal(sync.job(env.id)?.running, false)
})

test('重启后缺少密码可重试；同步和清理临时连接不启动组件或启用会话', async t => {
  const env = await sshFixture(t, 'protocol')
  const home = join(env.root, 'local-home')
  const source = await localSkill(home, 'alpha')
  await env.store.trust(env.id, env.fingerprint)
  await new SshSkillSync(env.connections, home, () => {}).sync(env.id, ['alpha'])
  const saved = await env.store.get(env.id)
  const store = new SshConnectionStore(join(env.root, 'connections.json'), {
    isAvailable: () => false, encrypt: () => { throw new Error('此用例不保存密码') }, decrypt: () => { throw new Error('此用例不读取密码') },
  })
  const connections = new SshConnections(store, join(env.root, 'missing-resources'))
  const sync = new SshSkillSync(connections, home, () => {})
  t.after(() => connections.close())
  await assert.rejects(sync.sync(env.id, ['alpha']), SshCredentialsRequiredError)
  await assert.rejects(sync.clean(env.id, ['alpha'], []), SshCredentialsRequiredError)
  assert.equal((await store.list()).length, 1)
  assert.equal(sync.job(env.id)?.running, false)
  await access(join(env.root, '.whycode/skills/alpha/SKILL.md'))
  await connections.save({ ...saved.connection, secret: saved.secret })
  const commands = env.commands.length
  await writeFile(join(source, 'references/中文资料.txt'), '离线更新')
  assert.equal((await sync.sync(env.id, ['alpha'])).results[0]!.ok, true)
  assert.equal(await readFile(join(env.root, '.whycode/skills/alpha/references/中文资料.txt'), 'utf8'), '离线更新')
  assert.equal(connections.status(env.id), 'disconnected')
  assert.throws(() => connections.host(env.id), /未连接/)
  await assert.rejects(connections.resume(env.id), /请先点击/)
  await assert.rejects(access(join(env.root, '.cache/whycode-remote')), { code: 'ENOENT' })
  assert.equal((await sync.clean(env.id, ['alpha'], [])).results[0]!.ok, true)
  const offline = env.commands.slice(commands)
  assert.equal(offline.filter(command => command.startsWith('rm -rf -- ')).length, 2)
  assert.ok(offline.every(command => command === '/bin/sh -s' || command.startsWith(`rm -rf -- '${env.remoteRoot}/.whycode/skills/.whycode-sync-`)))
  await assert.rejects(access(join(env.root, '.whycode')), { code: 'ENOENT' })
})

test('临时同步期间可以单独连接会话，任务收尾只关闭临时连接', async t => {
  const env = await sshFixture(t, 'protocol')
  const home = join(env.root, 'local-home')
  await localSkill(home, 'alpha')
  await env.store.trust(env.id, env.fingerprint)
  let entered!: () => void
  let resume!: () => void
  const uploading = new Promise<void>(resolve => { entered = resolve })
  const continueWrite = new Promise<void>(resolve => { resume = resolve })
  let temporary: Client | undefined
  let closed = Promise.resolve()
  const withFiles = env.connections.withFiles.bind(env.connections)
  const paused: SshConnections['withFiles'] = (id, operation, target) => withFiles(id, (fs, home, client) => {
    temporary = client
    closed = new Promise<void>(resolve => { client.once('close', resolve) })
    return operation({ ...fs, writeFile: async (file, data, options) => {
      if (file.endsWith('SKILL.md')) { entered(); await continueWrite }
      await fs.writeFile(file, data, options)
    } }, home, client)
  }, target)
  t.mock.method(env.connections, 'withFiles', paused)
  const sync = new SshSkillSync(env.connections, home, () => {})
  const task = sync.sync(env.id, ['alpha'])
  await uploading
  try {
    assert.equal(sync.job(env.id)?.running, true)
    assert.equal(env.connections.status(env.id), 'disconnected')
    await assert.rejects(env.connections.resume(env.id), /请先点击/)
    assert.equal((await env.connections.connect(env.id)).status, 'connected')
    assert.notEqual(env.connections.host(env.id).client, temporary)
  } finally { resume() }
  const host = env.connections.host(env.id)
  assert.equal((await task).results[0]!.ok, true)
  await closed
  assert.equal(env.connections.host(env.id), host)
  assert.equal((await env.connections.directory(env.id, env.project)).path, env.project)
})

test('单次同步总量超限时整批拒绝，不提前发布部分 Skill', async t => {
  const env = await sshFixture(t, 'protocol')
  const home = join(env.root, 'local-home')
  for (const name of ['alpha', 'beta']) {
    const directory = await localSkill(home, name)
    await writeFile(join(directory, 'large.bin'), Buffer.alloc(11 * 1024 * 1024))
  }
  await env.connections.connect(env.id, env.fingerprint)
  const sync = new SshSkillSync(env.connections, home, () => {})
  await assert.rejects(sync.sync(env.id, ['alpha', 'beta']), /单次 20 MiB/)
  assert.equal(sync.job(env.id)?.results.filter(result => !result.ok).length, 2)
  await assert.rejects(access(join(env.root, '.whycode')), { code: 'ENOENT' })
})
