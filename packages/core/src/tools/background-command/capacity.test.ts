import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { it } from 'node:test'
import { localWorkspaceIO } from '../../workspace/io.ts'
import { CommandSessionManager, createCommandTools } from './index.ts'

it('管道和终端跨会话争用最后一个名额，准备失败或停止后释放名额', async t => {
  const root = await mkdtemp(join(tmpdir(), 'whycode-command-capacity-'))
  const manager = new CommandSessionManager(root)
  t.after(async () => {
    await manager.shutdown()
    await rm(root, { recursive: true, force: true, maxRetries: 5 })
  })
  let launches = 0
  const spawn = () => {
    launches++
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
      exitCode: null as number | null, signalCode: null,
      async terminate() {
        child.stdin.destroy()
        child.stdout.end()
        child.stderr.end()
        child.exitCode = 143
        child.emit('close', 143)
        return true
      },
    })
    queueMicrotask(() => child.emit('spawn'))
    return child
  }
  const workspaceIO = { ...localWorkspaceIO, spawn, spawnPty: spawn }
  const start = (sessionId: string, tty = false) =>
    manager.start({ sessionId, command: 'private-command', cwd: root, workspaceIO, tty })
  const owner = crypto.randomUUID()
  const other = crypto.randomUUID()
  const empty = crypto.randomUUID()
  const initial = await Promise.all(Array.from({ length: 15 }, () => start(owner)))
  // 用已有文件阻止会话日志目录创建，失败不能永久占用最后一个名额。
  await writeFile(join(root, empty), '')
  await assert.rejects(start(empty), { code: 'EEXIST' })
  await rm(join(root, empty))

  const pair = await Promise.allSettled([start(other, true), start(empty)])
  assert.equal(pair[0].status, 'fulfilled')
  assert.equal(pair[1].status, 'rejected')
  assert.equal(launches, 16)
  assert.deepEqual(await manager.list(empty), [])
  assert.ok(!(await readdir(root)).includes(empty))
  const run = (sessionId: string) => createCommandTools(manager, sessionId, workspaceIO).runCommand
    .execute({ command: 'another', runInBackground: true }, { projectDir: root, additionalDirs: [], abortSignal: t.signal })
  await assert.rejects(run(empty), /^Error: 后台命令已达到全局上限 16，全部由其他会话占用。可等待名额释放或使用前台命令。$/)
  await assert.rejects(run(owner), /当前会话占用 15 个。可用 ManageCommand 的 list/)
  await manager.stop(owner, initial[0]!.id, { source: 'model' })
  assert.equal((await start(empty)).status, 'running')
  await assert.rejects(run(owner), /当前会话占用 14 个/)
})
