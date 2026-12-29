import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createReadStream } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough, Writable } from 'node:stream'
import { it, type TestContext } from 'node:test'
import { ToolSteering } from '../tool.ts'
import { localWorkspaceIO } from '../../workspace/io.ts'
import { CommandSessionManager, createCommandTools, type CommandTaskSnapshot } from './index.ts'
import { createRunCommandTool } from '../run-command/index.ts'
import { transferCommandLog } from '../run-command/transfer.ts'
import { CommandTaskStorage } from './storage.ts'

class Process extends EventEmitter {
  stdin = new PassThrough()
  stdout = new PassThrough()
  stderr = new PassThrough()
  exitCode: number | null = null
  signalCode = null
  stops = 0
  close(code: number) {
    this.exitCode = code
    this.stdout.end()
    this.stderr.end()
    this.emit('close', code)
  }
  async terminate() {
    this.stops++
    this.close(143)
    return true
  }
}

async function setup(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'whycode-handoff-'))
  const session = crypto.randomUUID()
  const notifications: CommandTaskSnapshot[] = []
  let notify!: (task: CommandTaskSnapshot) => void
  const terminal = new Promise<CommandTaskSnapshot>(resolve => { notify = resolve })
  const manager = new CommandSessionManager(root, {
    onBackgroundTaskTerminal({ task }) {
      notifications.push(task)
      notify(task)
    },
  })
  const abort = new AbortController()
  const steering = new ToolSteering()
  t.after(async () => {
    abort.abort()
    for (const child of children) if (child.exitCode !== null && !child.stdout.writableEnded) child.close(child.exitCode)
    await manager.shutdown()
    await rm(root, { recursive: true, force: true, maxRetries: 5 })
  })
  const children: Process[] = []
  const workspaceIO = { ...localWorkspaceIO, spawn() {
    const child = new Process()
    children.push(child)
    queueMicrotask(() => child.emit('spawn'))
    return child
  } }
  const tools = createCommandTools(manager, session, workspaceIO)
  let progress = ''
  const context = {
    projectDir: root, scratchDirectory: root, additionalDirs: [], abortSignal: abort.signal, steering,
    onProgress: (text: string) => { progress += text },
  }
  const run = (timeoutMs?: number) => tools.runCommand.execute({ command: 'build', timeoutMs }, context)
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() })
  return { root, session, children, manager, abort, steering, run, workspaceIO, tools, context,
    notifications, terminal, progress: () => progress }
}

it('插话接管短时限命令，回执不含日志，超时仍从原始启动时刻计算', async t => {
  const env = await setup(t)
  const execution = env.run(5000)
  const child = env.children[0]!
  child.stdout.write('已经产生的输出')
  t.mock.timers.tick(4000)
  env.steering.request()
  const receipt = await execution
  assert.equal(receipt.isError, false, receipt.data)
  assert.match(receipt.data, /任务 ID：C1\n状态：running/)
  assert.match(receipt.data, /因用户插话，命令已转入后台。自然完成或失败后会通知你并自动继续。/)
  assert.doesNotMatch(receipt.data, /build|已经产生的输出|工作目录|nextOffset|hasMore/)
  assert.ok(!receipt.data.includes(env.root))
  assert.equal(env.children.length, 1)
  child.stdout.write('交接后输出')
  t.mock.timers.tick(999)
  assert.equal(child.stops, 0)
  t.mock.timers.tick(1)
  const task = await env.terminal
  assert.equal(task.status, 'failed')
  assert.match(task.failureReason!, /超时/)
  assert.equal(child.stops, 1)
  assert.equal(env.notifications.length, 1)
  const log = await env.tools.manageCommand.execute({ action: 'read', taskId: task.id }, env.context)
  assert.match(log.data, /已经产生的输出交接后输出/)
})

it('插话与两分钟前台等待同时触发只交接一次', async t => {
  const env = await setup(t)
  const adopt = t.mock.method(env.manager, 'adopt')
  const execution = env.run()
  env.steering.request()
  t.mock.timers.tick(120_000)
  assert.match((await execution).data, /因用户插话/)
  assert.equal(adopt.mock.callCount(), 1)
  env.children[0]!.close(0)
  assert.equal((await env.terminal).status, 'completed')
  assert.equal(env.notifications.length, 1)
})

it('插话不缩短 ManageCommand 的等待，进程退出时返回最后的输出和状态', async t => {
  const env = await setup(t)
  const task = await env.manager.start({
    sessionId: env.session, command: 'build', cwd: env.root, workspaceIO: env.workspaceIO,
  })
  const reading = env.tools.manageCommand.execute({ action: 'read', taskId: task.id, waitMs: 30_000 }, env.context)
  await new Promise<void>(resolve => setImmediate(resolve))
  env.steering.request()
  t.mock.timers.tick(29_000)
  env.children[0]!.stdout.write('最后的输出')
  env.children[0]!.close(0)
  const result = await reading
  assert.equal(result.isError, false)
  assert.match(result.data, /状态：completed/)
  assert.match(result.data, /最后的输出/)
})

for (const large of [false, true]) {
  it(`前台等待两分钟后移交原进程，完整拼接${large ? '落盘' : '内存'}前缀和跨界字符，完成只通知一次`, async t => {
    const env = await setup(t)
    const start = new Date().toISOString()
    const execution = env.run()
    const child = env.children[0]!
    assert.equal(child.stdin.writableEnded, true)
    const prefix = '构建中\n'.repeat(large ? 12000 : 1)
    const split = Buffer.from('😀')
    child.stdout.write(prefix)
    child.stderr.write(split.subarray(0, 2))
    t.mock.timers.tick(119_999)
    assert.deepEqual(await env.manager.list(env.session), [])
    t.mock.timers.tick(1)
    const result = await execution
    assert.equal(result.isError, false, result.data)
    assert.match(result.data, /前台已等待 2 分钟，命令已转入后台/)
    assert.match(result.data, /当前不可写入/)
    const [task] = await env.manager.list(env.session)
    assert.ok(task && result.data.includes(task.id))
    assert.equal(task.startedAt, start)
    assert.equal(task.cwd, env.root)
    assert.equal(env.children.length, 1)
    const active = await env.manager.readOutput(env.session, task.id, 0, 32, 1000, t.signal)
    assert.equal(active.task.status, 'running')
    assert.ok(active.output.startsWith('构建中\n'))
    env.abort.abort('user-cancel')
    t.mock.timers.tick(86_400_001)
    assert.equal(child.stops, 0)
    await assert.rejects(env.manager.writeInput(env.session, task.id, 'no'), /已不接受输入/)
    child.stderr.write(split.subarray(2))
    child.stderr.write('结束')
    child.close(0)
    const completed = await env.terminal
    assert.equal(completed.status, 'completed')
    const expected = prefix + '😀结束'
    assert.equal(completed.outputBytes, Buffer.byteLength(expected))
    assert.equal(await readFile(join(env.root, env.session, task.id + '.log'), 'utf8'), expected)
    assert.equal(env.progress(), prefix)
    assert.equal(env.notifications.length, 1)
    if (large) assert.deepEqual(await readdir(join(env.root, 'command-output')), [])
  })
}

it('回填文件块不在 UTF-8 字符中途发布游标，已发布的游标可用作读取上界', async t => {
  const env = await setup(t)
  const positions: number[] = []
  const original = CommandTaskStorage.prototype.createOutput
  t.mock.method(CommandTaskStorage.prototype, 'createOutput', function (this: CommandTaskStorage,
    ...[task, onWrite]: Parameters<typeof original>) {
    return original.call(this, task, bytes => {
      onWrite(bytes)
      positions.push(task.outputBytes)
    })
  })
  env.workspaceIO.fs = { ...localWorkspaceIO.fs, createReadStream: (path, options) =>
    createReadStream(path, { ...options, highWaterMark: 65536 }) }
  const execution = env.run()
  const prefix = 'a'.repeat(65535) + '😀结尾'
  const child = env.children[0]!
  child.stdout.write(prefix)
  t.mock.timers.tick(120_000)
  await execution
  child.close(0)
  const task = await env.terminal
  assert.equal(task.outputBytes, Buffer.byteLength(prefix))
  assert.ok(positions.length > 1)
  for (const endOffset of positions) {
    const page = await env.manager.readOutput(env.session, task.id, 0, endOffset, { collectMs: 0, endOffset })
    assert.equal(page.nextOffset, endOffset)
    assert.ok(prefix.startsWith(page.output))
  }
})

it('后台日志最终写入失败时保留前台完整副本', async t => {
  const env = await setup(t)
  await mkdir(join(env.root, env.session))
  t.mock.method(CommandTaskStorage.prototype, 'createOutput', async () => new Writable({
    write(_chunk, _encoding, callback) { callback() },
    final(callback) { callback(new Error('ENOSPC')) },
  }))
  const execution = env.run()
  const prefix = '已有输出\n'.repeat(8000)
  const child = env.children[0]!
  child.stdout.write(prefix)
  t.mock.timers.tick(120_000)
  await execution
  child.close(0)
  const task = await env.terminal
  assert.equal(task.status, 'failed')
  assert.match(task.failureReason!, /ENOSPC/)
  const directory = join(env.root, 'command-output')
  const [copy] = await readdir(directory)
  assert.ok(copy)
  assert.equal(await readFile(join(directory, copy), 'utf8'), prefix)
})

it('删除前台副本失败不打断命令或改变退出状态，保留清理诊断', async t => {
  const env = await setup(t)
  env.workspaceIO.fs = { ...localWorkspaceIO.fs, unlink: async () => { throw new Error('EPERM') } }
  const execution = env.run()
  const child = env.children[0]!
  const prefix = '已有输出\n'.repeat(8000)
  child.stdout.write(prefix)
  t.mock.timers.tick(120_000)
  await execution
  child.stdout.write('新输出')
  child.close(0)
  const task = await env.terminal
  assert.equal(task.status, 'completed')
  assert.equal(child.stops, 0)
  assert.match(task.failureReason!, /副本.*EPERM/)
  assert.doesNotMatch(task.failureReason!, /日志不完整/)
  assert.equal(await readFile(join(env.root, env.session, task.id + '.log'), 'utf8'), prefix + '新输出')
})

it('Shell 已退出但仍有子进程占用输出管道时，交接到 close 后才结算', async t => {
  const env = await setup(t)
  const adopt = t.mock.method(env.manager, 'adopt')
  const execution = env.run()
  const child = env.children[0]!
  child.exitCode = 7
  child.emit('exit', 7)
  t.mock.timers.tick(120_000)
  const task = await adopt.mock.calls[0]!.result
  child.stdout.write('child tail')
  child.close(7)
  const result = await execution
  assert.ok(task && result.data.includes(task.id), result.data)
  const settled = await env.terminal
  assert.equal(settled.exitCode, 7)
  assert.equal((await env.manager.readOutput(env.session, task.id)).output, 'child tail')
})

it('主进程已退出且子进程一直占用管道，主动停止后不无限等待日志', { timeout: 5000 }, async t => {
  const env = await setup(t)
  const execution = env.run()
  const child = env.children[0]!
  child.exitCode = 0
  child.emit('exit', 0)
  t.mock.timers.tick(120_000)
  await execution
  const [task] = await env.manager.list(env.session)
  const stopping = env.manager.stop(env.session, task!.id, { source: 'model' })
  await new Promise<void>(done => setImmediate(done))
  t.mock.timers.tick(2000)
  const result = await stopping
  assert.equal(result.status, 'stopped')
  assert.match(result.failureReason!, /未能确认全部子进程/)
  assert.equal(child.stdout.destroyed, true)
  assert.equal(child.stderr.destroyed, true)
})

it('先关闭输出的命令仍可转后台并通过任务 ID 主动停止', async t => {
  const env = await setup(t)
  const execution = env.run()
  const child = env.children[0]!
  child.stdout.end('ready')
  child.stderr.end()
  t.mock.timers.tick(120_000)
  const result = await execution
  const [task] = await env.manager.list(env.session)
  assert.ok(task && result.data.includes(task.id))
  const stopped = await env.manager.stop(env.session, task.id, { source: 'model' })
  assert.equal(stopped.status, 'stopped')
  assert.equal(child.stops, 1)
  assert.equal((await env.manager.readOutput(env.session, task.id)).output, 'ready')
  assert.deepEqual(env.notifications, [])
})

it('远端尚未确认时不提前交付，拒绝交接时保留任务 ID 和失败诊断', { timeout: 5000 }, async t => {
  const env = await setup(t)
  const child = new Process()
  let decline!: (error: Error) => void
  const ready = new Promise<void>((_, reject) => { decline = reject })
  let transferring!: () => void
  const started = new Promise<void>(resolve => { transferring = resolve })
  env.workspaceIO.captureCommand = () => ({
    process: child,
    result: Promise.resolve({ output: '', totalBytes: 0, totalLines: 0 }),
    transfer(output) {
      transferring()
      return { ready, done: transferCommandLog(output, child.stdout, localWorkspaceIO.fs, ready.then(() => '')) }
    },
  })
  let delivered = false
  const execution = env.run().then(result => { delivered = true; return result })
  t.mock.timers.tick(120_000)
  await started
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(delivered, false)
  decline(new Error('拒绝交接'))
  const result = await execution
  const [task] = await env.manager.list(env.session)
  assert.ok(task && result.data.includes(task.id))
  assert.equal(result.isError, true)
  assert.match(result.data, /拒绝交接/)
  assert.equal(child.stops, 1)
  assert.equal(task.status, 'failed')
  assert.deepEqual(env.notifications, [])
})

it('显式总时限跨前后台连续计时，到期停止并通知失败', async t => {
  const env = await setup(t)
  const execution = env.run(125_000)
  t.mock.timers.tick(120_000)
  const result = await execution
  assert.match(result.data, /任务 ID/)
  t.mock.timers.tick(4_999)
  assert.equal(env.children[0]!.stops, 0)
  t.mock.timers.tick(1)
  const failed = await env.terminal
  assert.equal(env.children[0]!.stops, 1)
  assert.equal(failed.status, 'failed')
  assert.match(failed.failureReason!, /超时/)
})

it('仅支持前台的入口省略时限仍在两分钟后停止', async t => {
  const env = await setup(t)
  const tool = createRunCommandTool({ workspaceIO: env.workspaceIO })
  const execution = tool.execute({ command: 'build' }, { projectDir: env.root, additionalDirs: [], abortSignal: t.signal })
  t.mock.timers.tick(120_000)
  assert.match((await execution).data, /命令超时（120000ms）/)
  assert.equal(env.children[0]!.stops, 1)
})

it('显式时限刚好两分钟时在前台终止，不创建后台任务', async t => {
  const env = await setup(t)
  const execution = env.run(120_000)
  t.mock.timers.tick(120_000)
  const result = await execution
  assert.match(result.data, /命令超时（120000ms）/)
  assert.equal(env.children[0]!.stops, 1)
  assert.deepEqual(await env.manager.list(env.session), [])
})

it('交接时回填日志失败，即便进程暂时无新输出也能停止并通知', { timeout: 3000 }, async t => {
  const env = await setup(t)
  await mkdir(join(env.root, env.session))
  t.mock.method(CommandTaskStorage.prototype, 'createOutput', async () => new Writable({
    write(_chunk, _encoding, callback) { setImmediate(() => callback(new Error('ENOSPC'))) },
  }))
  const execution = env.run()
  const child = env.children[0]!
  child.stdout.write('已有输出')
  t.mock.timers.tick(120_000)
  assert.match((await execution).data, /任务 ID/)
  const result = await env.terminal
  assert.equal(child.stops, 1)
  assert.equal(result.status, 'failed')
  assert.match(result.failureReason!, /ENOSPC/)
})

for (const reason of ['exit', 'abort', 'timeout']) {
  it(`交接准备期间发生 ${reason}，前台结算且无残留任务和通知`, async t => {
    const env = await setup(t)
    const original = CommandTaskStorage.prototype.persist
    t.mock.method(CommandTaskStorage.prototype, 'persist', async function (this: CommandTaskStorage, task: CommandTaskSnapshot) {
      await original.call(this, task)
      if (reason === 'exit') env.children[0]!.close(0)
      else if (reason === 'abort') env.abort.abort('user-cancel')
      else t.mock.timers.tick(1)
    })
    const execution = env.run(120_001)
    env.children[0]!.stdout.write('before')
    if (reason === 'abort') env.steering.request()
    else t.mock.timers.tick(120_000)
    const result = await execution
    assert.equal(result.isError, reason !== 'exit')
    assert.match(result.data, reason === 'exit' ? /^before$/ : reason === 'abort' ? /用户已停止/ : /超时/)
    assert.deepEqual(await env.manager.list(env.session), [])
    assert.deepEqual(await readdir(join(env.root, env.session)), ['.tool-numbers'])
    assert.equal(env.notifications.length, 0)
  })
}

it('全局名额用尽时插话和等待到期都不打断前台命令', async t => {
  const env = await setup(t)
  await Promise.all(Array.from({ length: 16 }, () => env.manager.start({
    sessionId: 'other', command: 'service', cwd: env.root, workspaceIO: env.workspaceIO,
  })))
  const execution = env.run()
  const child = env.children[16]!
  const adopt = t.mock.method(env.manager, 'adopt')
  env.steering.request()
  assert.equal(await adopt.mock.calls[0]!.result, undefined)
  await new Promise<void>(resolve => setImmediate(resolve))
  t.mock.timers.tick(120_000)
  assert.equal(await adopt.mock.calls[1]!.result, undefined)
  assert.equal(child.stops, 0)
  child.stdout.write('finished')
  child.close(0)
  assert.deepEqual(await execution, { isError: false, data: 'finished' })
  assert.deepEqual(await env.manager.list(env.session), [])
})

it('后台任务清单写入失败时，保留前台进程、原始输出和退出状态', async t => {
  const env = await setup(t)
  const adopt = t.mock.method(env.manager, 'adopt')
  t.mock.method(CommandTaskStorage.prototype, 'persist', async () => { throw new Error('清单写入失败') })
  const execution = env.run(5000)
  const child = env.children[0]!
  child.stdout.write('before')
  env.steering.request()
  await assert.rejects(adopt.mock.calls[0]!.result!, /清单写入失败/)
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(child.stops, 0)
  child.stdout.write('after')
  child.close(0)
  const result = await execution
  assert.equal(result.isError, false)
  assert.match(result.data, /beforeafter[\s\S]*清单写入失败/)
  assert.doesNotMatch(result.data, /已请求终止|输出未保存|结果未知/)
  assert.deepEqual(await env.manager.list(env.session), [])
  assert.deepEqual(await readdir(join(env.root, env.session)), ['.tool-numbers'])
  assert.deepEqual(env.notifications, [])
})

it('首次插话满额后，释放名额再插话可以接管原短时限命令', async t => {
  const env = await setup(t)
  const tasks = await Promise.all(Array.from({ length: 16 }, () => env.manager.start({
    sessionId: 'other', command: 'service', cwd: env.root, workspaceIO: env.workspaceIO,
  })))
  const adopt = t.mock.method(env.manager, 'adopt')
  const execution = env.run(5000)
  const child = env.children[16]!
  child.stdout.write('before')
  env.steering.request()
  assert.equal(await adopt.mock.calls[0]!.result, undefined)
  await env.manager.stop('other', tasks[0]!.id, { source: 'model' })
  env.steering.request()
  assert.equal(adopt.mock.callCount(), 2)
  assert.match((await execution).data, /因用户插话/)
  assert.equal(env.children.length, 17)
  child.close(0)
  const task = await env.terminal
  assert.equal(task.status, 'completed')
  assert.equal((await env.manager.readOutput(env.session, task.id)).output, 'before')
  assert.equal(env.notifications.length, 1)
})
