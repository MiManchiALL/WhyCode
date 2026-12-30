import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it, type TestContext } from 'node:test'
import { ProjectStore } from './project-store.ts'
import { pendingWorktreeWorkspace } from '../shared/workspace.ts'

async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'whycode-projects-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const directory = join(root, 'project')
  await mkdir(directory)
  const path = join(root, 'state', 'projects.json')
  const store = new ProjectStore(path)
  await store.initialize()
  return { root, directory, path, store }
}

it('Windows 主机默认会话归入同一主机，指定文件夹和其它主机单独归组并持久化', async t => {
  const { store, path } = await fixture(t)
  const binding = { mode: 'host' as const, hostId: randomUUID(), label: '我的电脑', managed: true, workingDirectory: `C:\\WhyCodeRemote\\data\\workspaces\\${randomUUID()}` }
  const first = await store.addHost(binding)
  const anotherSession = { ...binding, workingDirectory: `C:\\WhyCodeRemote\\data\\workspaces\\${randomUUID()}` }
  assert.equal((await store.addHost(anotherSession)).id, first.id)
  assert.equal((await store.addHost({ ...binding, label: '主机新名称' })).name, '主机新名称')
  const selected = await store.addHost({ ...binding, managed: false, workingDirectory: 'D:\\Notes' })
  const otherHost = await store.addHost({ ...binding, hostId: randomUUID() })
  assert.notEqual(selected.id, first.id)
  assert.notEqual(otherHost.id, first.id)
  const sessionId = randomUUID()
  await store.attachSession(sessionId, anotherSession)
  await store.rename(first.id, '自定义主机项目')
  await store.addHost(binding)
  const restored = new ProjectStore(path)
  await restored.initialize()
  assert.deepEqual(restored.get(first.id).sessionIds, [sessionId])
  assert.equal(restored.get(first.id).name, '自定义主机项目')
  assert.deepEqual(restored.get(selected.id).sessionIds, [])
})

it('项目登记规范化目录，并发添加同一路径只保留一个项目；改名和归属在重启后恢复', async t => {
  const { directory, path, store } = await fixture(t)
  const [first, second] = await Promise.all([store.add(directory), store.add(join(directory, '.'))])
  assert.equal(first.id, second.id)
  if (process.platform === 'win32') assert.equal((await store.add(directory.toUpperCase())).id, first.id)
  const sessionId = randomUUID()
  await Promise.all([
    store.rename(first.id, '  新项目名称  '),
    store.attachSession(sessionId, { mode: 'local', workingDirectory: directory }),
  ])
  const restarted = new ProjectStore(path)
  await restarted.initialize()
  assert.deepEqual(restarted.list(), [{ ...first, name: '新项目名称', sessionIds: [sessionId] }])
  const copy = restarted.list()
  copy[0]!.sessionIds.length = 0
  assert.deepEqual(restarted.get(first.id).sessionIds, [sessionId])
  assert.throws(() => store.rename(first.id, '\n'), /名称/)
  assert.throws(() => store.rename(first.id, 'a'.repeat(201)), /名称/)
  assert.throws(() => store.rename(first.id, 'a\nb'), /名称/)
})

it('移除项目只解除归属，保留项目文件和会话文件；重新添加不认领旧会话', async t => {
  const { root, directory, path, store } = await fixture(t)
  const project = await store.add(directory)
  const sessionId = randomUUID()
  const sessionFile = join(root, 'session.jsonl')
  const projectFile = join(directory, 'keep.txt')
  await writeFile(sessionFile, 'session history')
  await writeFile(projectFile, 'project content')
  await store.attachSession(sessionId, { mode: 'local', workingDirectory: directory })
  await store.remove(project.id)
  assert.equal(await readFile(sessionFile, 'utf8'), 'session history')
  assert.equal(await readFile(projectFile, 'utf8'), 'project content')
  const restarted = new ProjectStore(path)
  await restarted.initialize()
  assert.deepEqual(restarted.list(), [])
  const replacement = await restarted.add(directory)
  assert.notEqual(replacement.id, project.id)
  assert.deepEqual(replacement.sessionIds, [])
  await restarted.inheritSession(sessionId, randomUUID())
  assert.deepEqual(restarted.get(replacement.id).sessionIds, [])
})

it('只有明确选中的本地项目和 Worktree 源目录归组，默认目录与子目录不误归组；Fork 沿用归属', async t => {
  const { root, directory, store } = await fixture(t)
  const project = await store.add(directory)
  const ids = Array.from({ length: 7 }, () => randomUUID())
  await store.attachSession(ids[0]!, { mode: 'pending-managed', id: ids[0]!, workingDirectory: directory })
  await store.attachSession(ids[1]!, { mode: 'managed', id: ids[1]!, workingDirectory: directory, createdAt: new Date().toISOString() })
  await store.attachSession(ids[2]!, { mode: 'local', workingDirectory: join(directory, 'nested') })
  await store.attachSession(ids[3]!, pendingWorktreeWorkspace({ mode: 'worktree', selectedDirectory: directory,
    baseRef: 'main', expectedBaseCommit: 'a'.repeat(40), acknowledgeUncommittedChangesExcluded: false }))
  await store.attachSession(ids[4]!, { mode: 'worktree', id: randomUUID(), repositoryDirectory: root,
    relativeWorkingDirectory: 'project', worktreeDirectory: join(root, 'checkout'), baseRef: 'main', baseCommit: 'a'.repeat(40), createdAt: new Date().toISOString() })
  await store.inheritSession(ids[3]!, ids[5]!)
  await store.inheritSession(ids[3]!, ids[5]!)
  await store.inheritSession(ids[0]!, ids[6]!)
  assert.deepEqual(store.get(project.id).sessionIds, ids.slice(3, 6))
  await store.detachSession(ids[3]!)
  assert.deepEqual(store.get(project.id).sessionIds, ids.slice(4, 6))
})

it('保存失败不发布未持久化变更；损坏登记明确报错，不静默重置', async t => {
  const { root, directory, path, store } = await fixture(t)
  const project = await store.add(directory)
  await rm(join(root, 'state'), { recursive: true })
  await writeFile(join(root, 'state'), 'blocked')
  await assert.rejects(store.remove(project.id))
  assert.deepEqual(store.list(), [project])
  await rm(join(root, 'state'))
  await mkdir(join(root, 'state'))
  await writeFile(path, JSON.stringify({ version: 1, projects: [{ ...project, sessionIds: ['../invalid'] }] }))
  await assert.rejects(new ProjectStore(path).initialize())
  await store.rename(project.id, '可继续保存')
  const restored = new ProjectStore(path)
  await restored.initialize()
  assert.equal(restored.get(project.id).name, '可继续保存')
})

it('远端项目按服务器身份和区分大小写的目录归组，重新添加复用原项目与会话归属', async t => {
  const { path, store } = await fixture(t)
  const binding = { mode: 'ssh' as const, target: 'ssh:user@host:22#SHA256:key', label: '服务器', home: '/home/test', workingDirectory: '/project' }
  const first = await store.addRemote(binding)
  const secondHost = await store.addRemote({ ...binding, target: 'ssh:user@other:22#SHA256:key' })
  const upperCase = await store.addRemote({ ...binding, workingDirectory: '/Project' })
  assert.equal(new Set([first.id, secondHost.id, upperCase.id]).size, 3)
  const sessionId = randomUUID()
  await store.attachSession(sessionId, binding)
  await store.rename(first.id, '远端开发')
  const replacement = { ...binding, label: '新连接' }
  assert.equal((await store.addRemote(replacement)).id, first.id)
  const restarted = new ProjectStore(path)
  await restarted.initialize()
  assert.deepEqual(restarted.get(first.id), { ...first, name: '远端开发', sessionIds: [sessionId],
    remote: { target: binding.target, label: replacement.label } })
  assert.deepEqual(restarted.get(secondHost.id).sessionIds, [])
  assert.deepEqual(restarted.get(upperCase.id).sessionIds, [])
  const nextSession = randomUUID()
  await restarted.attachSession(nextSession, replacement)
  assert.deepEqual(restarted.get(first.id).sessionIds, [sessionId, nextSession])
})

it('只在失去连接的项目最后一个会话删除后移除分组；重建连接、断开和组件清理保留分组', async t => {
  const { path, directory, store } = await fixture(t)
  const target = 'ssh:user@host:22#SHA256:key'
  const binding = { mode: 'ssh' as const, target, label: '服务器', home: '/home/test', workingDirectory: '/project' }
  const project = await store.addRemote(binding)
  const other = await store.addRemote({ ...binding, workingDirectory: '/other' })
  const local = await store.add(directory)
  const first = randomUUID(), second = randomUUID()
  await store.attachSession(first, binding)
  await store.attachSession(second, binding)
  await store.detachSession(second, new Set())
  assert.deepEqual(store.get(project.id).sessionIds, [first])
  await store.detachSession(first, new Set([target]))
  assert.deepEqual(store.get(project.id).sessionIds, [])
  await store.attachSession(first, binding)
  await store.detachSession(first, new Set())
  assert.throws(() => store.get(project.id), /项目不存在/)
  const restarted = new ProjectStore(path)
  await restarted.initialize()
  assert.deepEqual(restarted.list(), [other, local])
})
