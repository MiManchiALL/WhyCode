import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough, type Writable } from 'node:stream'
import { finished } from 'node:stream/promises'
import { setImmediate } from 'node:timers/promises'
import { it, type TestContext } from 'node:test'
import { localWorkspaceIO, type WorkspaceIO } from '../../workspace/io.ts'
import { ToolResultError } from '../tool.ts'
import { createCommandTools } from './index.ts'
import { CommandSessionManager } from './manager.ts'
import { CommandTaskStorage } from './storage.ts'
import type { CommandTaskTerminalNotification } from './types.ts'

const SESSION = '11111111-1111-4111-8111-111111111111'

it('超过 8 MiB 的后台日志完整保存，整行续读及崩溃恢复不丢失中段和末尾', { timeout: 20_000 }, async t => {
  const env = await fixture(t)
  const line = `日志😀${'x'.repeat(1000)}\n`
  const batch = Buffer.from(line.repeat(32))
  for (let i = 0; i < 290; i++) {
    if (!env.child.stdout.write(batch)) await once(env.child.stdout, 'drain')
  }
  env.finish(0)
  const terminal = await env.terminal.promise
  const expected = line.repeat(32 * 290)
  assert.equal(terminal.task.status, 'completed')
  assert.equal(terminal.task.outputBytes, Buffer.byteLength(expected))
  assert.ok(terminal.task.outputBytes > 8 * 1024 * 1024)
  assert.equal(await readFile(env.log, 'utf8'), expected)
  let offset = 0
  let restored = ''
  do {
    const chunk = await env.manager.readOutput(SESSION, env.task.id, offset)
    assert.equal(chunk.offset, offset)
    assert.ok(chunk.nextOffset > offset)
    assert.equal(chunk.partialLine, false)
    assert.ok(chunk.output.endsWith('\n'))
    assert.doesNotMatch(chunk.output, /\uFFFD/)
    restored += chunk.output
    offset = chunk.nextOffset
    if (!chunk.hasMore) break
  } while (offset < terminal.task.outputBytes)
  assert.equal(restored, expected)

  // 模拟应用在最后一次 manifest 更新之前崩溃，日志已落盘但长度仍旧。
  const manifest = join(env.root, SESSION, `${env.task.id}.json`)
  await writeFile(manifest, JSON.stringify({ ...terminal.task, status: 'running', outputBytes: 0 }))
  const reopened = new CommandSessionManager(env.root)
  t.after(() => reopened.shutdown())
  const [recovered] = await reopened.list(SESSION)
  assert.equal(recovered?.status, 'interrupted')
  assert.equal(recovered?.outputBytes, Buffer.byteLength(expected))
  await assert.rejects(reopened.writeInput(SESSION, env.task.id, 'late'), /已中断，无法重新连接，仍可用 read 查看旧任务日志/)
  assert.equal((await reopened.readOutput(SESSION, env.task.id, offset - Buffer.byteLength(line))).output, line)
  await reopened.removeSession(SESSION)
  assert.deepEqual(await readdir(env.root), [])
})

it('分别解码两路流，任意偏移及超长单行续读不切碎中文或 emoji', async t => {
  const env = await fixture(t)
  const text = '中😀'.repeat(12_000)
  const bytes = Buffer.from(text)
  env.child.stdout.write(bytes.subarray(0, 2))
  env.child.stderr.write('错误\n')
  env.child.stdout.write(bytes.subarray(2, 5))
  env.child.stdout.write(bytes.subarray(5))
  env.finish(0)
  await env.terminal.promise
  const expected = `错误\n${text}`
  assert.equal(await readFile(env.log, 'utf8'), expected)
  let offset = 0
  let actual = ''
  let sawFragment = false
  while (true) {
    const chunk = await env.manager.readOutput(SESSION, env.task.id, offset)
    assert.doesNotMatch(chunk.output, /\uFFFD/)
    assert.ok(chunk.nextOffset > offset)
    actual += chunk.output
    sawFragment ||= chunk.partialLine
    offset = chunk.nextOffset
    if (!chunk.hasMore) break
  }
  assert.ok(sawFragment)
  assert.equal(actual, expected)
  const arbitrary = await env.manager.readOutput(SESSION, env.task.id, Buffer.byteLength('错误\n中') + 2)
  assert.ok(arbitrary.output.startsWith('😀'))
  assert.doesNotMatch(arbitrary.output, /\uFFFD/)
  const tool = createCommandTools(env.manager, SESSION).manageCommand
  const ctx = { projectDir: env.root, additionalDirs: [], abortSignal: t.signal }
  const first = await tool.execute({ action: 'read', taskId: env.task.id, offset: 1 }, ctx)
  assert.match(first.data, /输出字节：84007/)
  assert.match(first.data, /offset: 0\nnextOffset: 7\nhasMore: true/)
  const last = await tool.execute({ action: 'read', taskId: env.task.id, offset }, ctx)
  assert.match(last.data, /nextOffset: \d+\nhasMore: false/)
  assert.doesNotMatch(last.data, /输出字节：|offset: |可写入输入/)
})

it('用两个游标回看日志，末页保留区间内的半行且不带入后续输出', async t => {
  const env = await fixture(t)
  const { manageCommand } = createCommandTools(env.manager, SESSION)
  const ctx = { projectDir: env.root, additionalDirs: [], abortSignal: t.signal }
  const read = async (offset?: number, endOffset?: number) =>
    (await manageCommand.execute({ action: 'read', taskId: env.task.id, offset, endOffset }, ctx)).data
  const head = '中😀\n'
  const page = 'x'.repeat(32767) + '\n'
  const tail = 'hello\n测试'
  const start = Buffer.byteLength(head)
  const end = start + page.length + Buffer.byteLength(tail)
  env.child.stdout.write(head + page + tail + '越界')
  env.finish(0)
  await env.terminal.promise
  assert.ok((await read(undefined, start)).endsWith(`nextOffset: ${start}\nhasMore: false\n\n${head}`))
  assert.ok((await read(start, end)).endsWith(`nextOffset: ${start + page.length}\nhasMore: true\n\n${page}`))
  assert.ok((await read(start + page.length, end)).endsWith(`nextOffset: ${end}\nhasMore: false\n\n${tail}`))
  assert.ok((await read(end)).endsWith('越界'))
  assert.ok((await read(end, end)).endsWith(`nextOffset: ${end}\nhasMore: false\n\n（本次没有新输出）`))
  await assert.rejects(read(0, start - 2), /endOffset.*UTF-8/)
})

for (const tty of [true, false]) {
  it(`read 指定等待时间时收集连续输出，已有内容和第一段输出都不会提前结束等待，tty=${tty}`, { timeout: 5000 }, async t => {
    const env = await fixture(t, tty)
    const { manageCommand } = createCommandTools(env.manager, SESSION)
    const ctx = { projectDir: env.root, additionalDirs: [], abortSignal: t.signal }
    const taskId = env.task.id
    env.child.stdout.write(tty ? 'original\r\n' : 'original\n')
    const { nextOffset: offset } = await env.manager.readOutput(SESSION, taskId, 0, undefined, 5000, t.signal)
    const input = { action: 'read', taskId, waitMs: 30_000 }
    const all = manageCommand.execute(input, ctx)
    const appended = manageCommand.execute({ ...input, offset }, ctx)
    await setImmediate()
    env.child.stdout.write('A')
    await env.manager.readOutput(SESSION, taskId, offset, undefined, 5000, t.signal)
    env.child.stdout.write('BC')
    env.finish(0)
    assert.ok((await all).data.endsWith('original\nABC'))
    assert.ok((await appended).data.endsWith('\n\nABC'))
  })
}

it('直接读屏与显式回看末页互不替代，指定截止位置不会等到进程退出', { timeout: 5000 }, async t => {
  const env = await fixture(t, true)
  const { manageCommand } = createCommandTools(env.manager, SESSION)
  const ctx = { projectDir: env.root, additionalDirs: [], abortSignal: t.signal }
  const taskId = env.task.id
  const read = async (options: { offset?: number; endOffset?: number; waitMs?: number }) =>
    (await manageCommand.execute({ action: 'read', taskId, ...options }, ctx)).data
  const endOffset = Buffer.byteLength('排队中\r\n')
  const first = read({ endOffset, waitMs: 30_000 })
  env.child.stdout.write('\x1b[?1049h\x1b[H排队中\r\n\x1b[H\x1b[2J已完成')
  assert.ok((await first).endsWith('hasMore: false\n\n排队中\n'))
  assert.equal((await read({})).split('\n\n')[1], '已完成')
  assert.equal((await read({ offset: 0 })).split('\n\n')[1], '排队中\n已完成')
})

it('读取与最后一段输出交错时，终态不能误报日志已读完', async t => {
  const env = await fixture(t)
  const read = CommandTaskStorage.prototype.readOutput
  const entered = deferred<void>()
  const release = deferred<void>()
  t.after(() => release.resolve())
  t.mock.method(CommandTaskStorage.prototype, 'readOutput', async function (this: CommandTaskStorage, ...args: Parameters<typeof read>) {
    const chunk = await read.apply(this, args)
    entered.resolve()
    await release.promise
    return chunk
  })
  const reading = env.manager.readOutput(SESSION, env.task.id)
  await entered.promise
  env.child.stdout.write('last output\n')
  env.finish(0)
  await env.manager.shutdown()
  release.resolve()
  const chunk = await reading
  assert.equal(chunk.task.status, 'completed')
  assert.equal(chunk.output, '')
  assert.equal(chunk.hasMore, true)
  assert.equal((await env.manager.readOutput(SESSION, env.task.id, chunk.nextOffset)).output, 'last output\n')
})

it('慢磁盘会暂停输出读取，关闭进程后仍须排空日志才能交付终态', async t => {
  const entered = deferred<void>()
  const release = deferred<void>()
  t.after(() => release.resolve())
  const create = CommandTaskStorage.prototype.createOutput
  t.mock.method(CommandTaskStorage.prototype, 'createOutput', async function (this: CommandTaskStorage, ...args: Parameters<typeof create>) {
    const output = await create.apply(this, args)
    const write = output._write.bind(output)
    t.mock.method(output, '_write', (...[chunk, encoding, callback]: Parameters<Writable['_write']>) => {
      entered.resolve()
      void release.promise.then(() => write(chunk, encoding, callback))
    })
    return output
  })
  const env = await fixture(t)
  env.child.stdout.write(Buffer.alloc(128 * 1024, 97))
  await entered.promise
  assert.ok(env.child.stdout.isPaused())
  assert.equal((await env.manager.list(SESSION))[0]?.outputBytes, 0)
  env.finish(0)
  await setImmediate()
  assert.equal((await env.manager.list(SESSION))[0]?.status, 'running')
  release.resolve()
  assert.equal((await env.terminal.promise).task.status, 'completed')
  assert.equal((await readFile(env.log)).length, 128 * 1024)
})

it('写盘错误停止进程并报告日志不完整，不能显示成功或遗留日志句柄', async t => {
  const create = CommandTaskStorage.prototype.createOutput
  t.mock.method(CommandTaskStorage.prototype, 'createOutput', async function (this: CommandTaskStorage, ...args: Parameters<typeof create>) {
    const output = await create.apply(this, args)
    t.mock.method(output, '_write', (...[_chunk, _encoding, callback]: Parameters<Writable['_write']>) => callback(new Error('ENOSPC')))
    return output
  })
  const env = await fixture(t)
  env.child.stdout.write('cannot save')
  const { task } = await env.terminal.promise
  assert.equal(task.status, 'failed')
  assert.match(task.failureReason!, /输出日志不完整.*ENOSPC/)
  assert.equal(env.stops(), 1)
  await env.manager.removeSession(SESSION)
  assert.deepEqual(await readdir(env.root), [])
})

it('write 不添加换行，close 可先写末段再发 EOF，查询和输入均按会话隔离', async t => {
  const env = await fixture(t)
  const tool = createCommandTools(env.manager, SESSION).manageCommand
  const ctx = { projectDir: env.root, additionalDirs: [], abortSignal: new AbortController().signal }
  let input = ''
  env.child.stdin.setEncoding('utf8').on('data', chunk => { input += chunk })
  const written = await tool.execute({ action: 'write', taskId: env.task.id, input: 'first' }, ctx)
  assert.equal(written.data, '输入已写入。\n状态：running\nnextOffset: 0')
  assert.equal(input, 'first')
  const end = once(env.child.stdin, 'end')
  const result = await tool.execute({ action: 'close', taskId: env.task.id, input: '\nlast' }, ctx)
  await end
  assert.equal(input, 'first\nlast')
  assert.match(result.data, /EOF/)
  assert.equal(result.data, '标准输入已关闭（EOF）。\n状态：running')
  assert.match((await tool.execute({ action: 'read', taskId: env.task.id }, ctx)).data, /当前不可写入/)
  assert.equal((await env.manager.list(SESSION))[0]?.status, 'running')
  await assert.rejects(tool.execute({ action: 'write', taskId: env.task.id, input: 'late' }, ctx), /已不接受输入/)
  const other = createCommandTools(env.manager, 'other-session').manageCommand
  assert.match((await other.execute({ action: 'list' }, ctx)).data, /没有后台命令/)
  for (const action of ['read', 'write', 'close', 'stop']) {
    await assert.rejects(other.execute({ action, taskId: env.task.id, input: 'forbidden' }, ctx), /当前会话不存在/)
  }
})

for (const tty of [true, false]) {
  it(`write 省略 waitMs 只写入，按返回游标能读到先于写入回调的响应，tty=${tty}`, async t => {
    const env = await fixture(t, tty)
    const tool = createCommandTools(env.manager, SESSION).manageCommand
    const ctx = { projectDir: env.root, additionalDirs: [], abortSignal: t.signal }
    const taskId = env.task.id
    const read = env.manager.readOutput.bind(env.manager)
    env.child.stdout.write('旧输出\n')
    const before = await read(SESSION, taskId, 0, undefined, 5_000, t.signal)
    let end = before.nextOffset
    t.mock.method(env.child.stdin, '_write', (...[chunk, _encoding, callback]: Parameters<Writable['_write']>) => {
      env.child.stdout.write(`收到 ${chunk}\n`)
      void read(SESSION, taskId, end, undefined, 5_000, t.signal).then(page => {
        end = page.nextOffset
        callback()
      }, callback)
    })
    const reads = t.mock.method(env.manager, 'readOutput')
    const first = await tool.execute({ action: 'write', taskId, input: 'A' }, ctx)
    const offset = Number(/nextOffset: (\d+)/.exec(first.data)?.[1])
    assert.equal(offset, before.nextOffset)
    const second = await tool.execute({ action: 'write', taskId, input: 'B', offset }, ctx)
    assert.equal(reads.mock.callCount(), 0)
    assert.doesNotMatch(first.data + second.data, /收到|旧输出|任务 ID|hasMore: false/)
    assert.ok(second.data.endsWith(`输出字节：${end}\nnextOffset: ${offset}\nhasMore: true`))
    const reply = await tool.execute({ action: 'read', taskId, offset }, ctx)
    assert.ok(reply.data.endsWith(`nextOffset: ${end}\nhasMore: false\n\n收到 A\n收到 B\n`))
    assert.doesNotMatch(reply.data, /旧输出|任务 ID|输出字节/)
  })
}

it('write 显式立即回读仍报告分页，read 从 nextOffset 读完剩余日志', async t => {
  const env = await fixture(t, true)
  const tool = createCommandTools(env.manager, SESSION).manageCommand
  const ctx = { projectDir: env.root, additionalDirs: [], abortSignal: t.signal }
  const taskId = env.task.id
  const line = 'x'.repeat(32 * 1024 - 1) + '\n'
  const log = line + '末尾'
  env.child.stdout.write(log)
  await env.manager.readOutput(SESSION, taskId, 0, Buffer.byteLength(log), { collectMs: 5_000 }, t.signal)
  const first = await tool.execute({ action: 'write', input: 'go', taskId, offset: 0, waitMs: 0 }, ctx)
  assert.ok(first.data.includes(`输出字节：${Buffer.byteLength(log)}\nnextOffset: ${line.length}\nhasMore: true`))
  assert.ok(first.data.endsWith(line))
  const next = await tool.execute({ action: 'read', taskId, offset: line.length }, ctx)
  assert.ok(next.data.endsWith('hasMore: false\n\n末尾'))
})

it('取消阻塞的 stdin 等待可结束工具调用，保留后台进程且不重发输入', async t => {
  const env = await fixture(t)
  const entered = deferred<void>()
  let complete!: (error?: Error | null) => void
  let writes = 0
  t.mock.method(env.child.stdin, '_write', (...[_chunk, _encoding, callback]: Parameters<Writable['_write']>) => {
    writes++
    complete = callback
    entered.resolve()
  })
  const abort = new AbortController()
  const writing = env.manager.writeInput(SESSION, env.task.id, 'pending', false, abort.signal)
  await entered.promise
  abort.abort()
  await assert.rejects(writing, /可能已被进程接收/)
  assert.equal((await env.manager.list(SESSION))[0]?.status, 'running')
  assert.equal(writes, 1)
  complete()
})

it('stdin 写入错误交还调用方，不产生宿主未处理异常或伪造进程终态', async t => {
  const env = await fixture(t)
  t.mock.method(env.child.stdin, '_write', (...[_chunk, _encoding, callback]: Parameters<Writable['_write']>) => callback(new Error('EPIPE')))
  await assert.rejects(env.manager.writeInput(SESSION, env.task.id, 'closed pipe', true), /EPIPE/)
  await setImmediate()
  const [task] = await env.manager.list(SESSION)
  assert.equal(task?.status, 'running')
  assert.equal(task?.canWrite, false)
})

it('终端控制序列跨读取块时只给可读文本分配字节偏移，末尾提示符无需换行', async t => {
  const env = await fixture(t, true)
  const bytes = Buffer.from('前\x1b[31m中文😀\x1b[0m\r\n\x1b]0;未显示的窗口标题\x1b\\\x1b[?25h\x1b]0;标题二\x07> ')
  for (const byte of bytes) env.child.stdout.write(Buffer.of(byte))
  env.finish(0)
  const text = '前中文😀\r\n> '
  assert.equal((await env.terminal.promise).task.outputBytes, Buffer.byteLength(text))
  assert.equal(await readFile(env.log, 'utf8'), text)
  const recovered = new CommandSessionManager(env.root)
  t.after(() => recovered.shutdown())
  const log = await recovered.readOutput(SESSION, env.task.id)
  assert.equal(log.task.tty, true)
  assert.equal(log.task.canWrite, false)
  assert.equal(log.output, text)
  assert.equal(log.nextOffset, Buffer.byteLength(text))
})

it('终端停止后再写入会指向旧日志，重启后可用原 ID 读取', async t => {
  const env = await fixture(t, true)
  env.child.stdout.write('saved')
  await env.manager.stop(SESSION, env.task.id, { source: 'model' })
  await env.manager.shutdown()
  const recovered = new CommandSessionManager(env.root)
  t.after(() => recovered.shutdown())
  const { manageCommand } = createCommandTools(recovered, SESSION)
  const ctx = { projectDir: env.root, additionalDirs: [], abortSignal: t.signal }
  await assert.rejects(manageCommand.execute({ action: 'write', taskId: env.task.id, input: 'late' }, ctx), {
    constructor: ToolResultError,
    message: '后台命令已不接受输入（状态：stopped），仍可用 read 查看旧任务日志。',
  })
  const log = await manageCommand.execute({ action: 'read', taskId: env.task.id }, ctx)
  assert.match(log.data, /状态：stopped（tty）/)
  assert.match(log.data, /nextOffset: 5\nhasMore: false\n\nsaved$/)
})

it('终端保留光标下移形成的空行，取消跨块控制序列后从正文继续计数', async t => {
  const env = await fixture(t, true)
  const bytes = Buffer.from('alpha\r\n\x1b[4;1Hbeta\x1b[2B\x1b]0;标题\x18提示\x1b]中止\x1a符> ')
  for (const byte of bytes) env.child.stdout.write(Buffer.of(byte))
  env.finish(0)
  const text = 'alpha\r\n\r\n\r\nbeta\r\n\r\n提示符> '
  assert.equal((await env.terminal.promise).task.outputBytes, Buffer.byteLength(text))
  const log = await env.manager.readOutput(SESSION, env.task.id)
  assert.equal(log.output, text)
  assert.equal(log.nextOffset, Buffer.byteLength(text))
})

it('终端回执折叠重绘空行，write 和 read 仍按完整日志的 UTF-8 字节接续', async t => {
  const env = await fixture(t, true)
  const tool = createCommandTools(env.manager, SESSION).manageCommand
  const ctx = { projectDir: env.root, additionalDirs: [], abortSignal: t.signal }
  const taskId = env.task.id
  const frame = (text: string) => `\r\x1b[H\x1b[24;1H${text}\x1b[30;1H`
  env.child.stdout.write(frame('准备') + frame('继续'))
  const first = await env.manager.readOutput(SESSION, taskId, 0, undefined, 5_000, t.signal)
  assert.ok(first.output.includes('\r\n'.repeat(23)))
  const screen = await tool.execute({ action: 'read', taskId }, ctx)
  assert.ok(screen.data.endsWith(`nextOffset: ${Buffer.byteLength(first.output)}\nhasMore: false\n\n继续`), screen.data)
  assert.doesNotMatch(screen.data, /准备|任务 ID|输出字节/)
  const offset = Number(/nextOffset: (\d+)/.exec(screen.data)?.[1])
  assert.equal(offset, Buffer.byteLength(first.output))

  const reply = '完成\r\n\r\n\r\n  保留缩进\r\n' + ' \t\r\n'.repeat(20) + '提示符> '
  env.child.stdout.write(reply)
  env.finish(0)
  await env.terminal.promise
  const read = await tool.execute({ action: 'read', taskId, offset }, ctx)
  assert.ok(read.data.endsWith(`nextOffset: ${offset + Buffer.byteLength(reply)}\nhasMore: false\n\n完成\n\n\n  保留缩进\n提示符> `))
  assert.equal(await readFile(env.log, 'utf8'), first.output + reply)
})

it('终端分页在 CR 和 LF 之间断开时只显示一次换行，保留原日志和字节游标', async t => {
  const env = await fixture(t, true)
  const { manageCommand } = createCommandTools(env.manager, SESSION)
  const ctx = { projectDir: env.root, additionalDirs: [], abortSignal: t.signal }
  const taskId = env.task.id
  const pageBytes = 32 * 1024
  const line = 'x'.repeat(pageBytes - 1)
  const log = line + '\r\n下一行\r\n\r\n末尾'
  env.child.stdout.write(log)
  env.finish(0)
  await env.terminal.promise
  const first = await manageCommand.execute({ action: 'read', taskId }, ctx)
  assert.ok(first.data.includes('nextOffset: ' + pageBytes + '\nhasMore: true'))
  assert.ok(first.data.endsWith(line + '\n'))
  const next = await manageCommand.execute({ action: 'read', taskId, offset: pageBytes }, ctx)
  assert.ok(next.data.endsWith('nextOffset: ' + Buffer.byteLength(log) + '\nhasMore: false\n\n下一行\n\n末尾'), next.data)
  assert.equal((await env.manager.readOutput(SESSION, taskId, pageBytes)).output, '\n下一行\r\n\r\n末尾')
  assert.equal(await readFile(env.log, 'utf8'), log)
})

it('相同消息写入终端的不同位置时各保留一次，原位重复刷新才合并', async t => {
  const env = await fixture(t, true)
  const { manageCommand } = createCommandTools(env.manager, SESSION)
  const ctx = { projectDir: env.root, additionalDirs: [], abortSignal: t.signal }
  const taskId = env.task.id
  const line = 'download completed'
  let offset = 0
  for (const [movement, count] of [
    ['\x1b[H\x1b[2;1H', 2],
    ['\x1b[H\x1b[1;30H', 2],
    ['\r\n\x1b[s\x1b[H\x1b[u', 2],
    ['\x1b[H', 1],
  ] as const) {
    env.child.stdout.write('\x1b[H\x1b[2J' + line + movement + line)
    const page = await env.manager.readOutput(SESSION, taskId, offset, undefined, 5_000, t.signal)
    assert.equal(page.output.split(line).length - 1, 2)
    const result = await manageCommand.execute({ action: 'read', taskId }, ctx)
    assert.equal(result.data.split(line).length - 1, count, result.data)
    offset = page.nextOffset
  }
})

it('终端写后只返回读取时的画面，同屏两条同名记录均保留，被覆盖的提示只留在日志', async t => {
  const env = await fixture(t, true)
  const { manageCommand } = createCommandTools(env.manager, SESSION)
  const ctx = { projectDir: env.root, additionalDirs: [], abortSignal: t.signal }
  const taskId = env.task.id
  env.child.stdout.write('准备输入\r\n')
  const before = await env.manager.readOutput(SESSION, taskId, 0, undefined, 5_000, t.signal)
  const frames = Array.from({ length: 12 }, (_, i) => [
    '\x1b[?25l\x1b[H\x1b[2J\x1b[32m交互程序\x1b[0m\x1b[1;15H在线',
    '❯ 你好', '同名条目', '同名条目', i === 4 ? '临时警告' : i < 8 ? '等待中' : '● 你好！',
  ].join('\r\n'))
  env.child.stdin.once('data', () => {
    env.child.stdout.write(frames.join(''))
    env.finish(0)
  })
  const result = await manageCommand.execute({ action: 'write', taskId, input: '你好\r', waitMs: 5_000 }, ctx)
  assert.equal(result.isError, false)
  assert.doesNotMatch(result.data, /准备输入|\x1b|重绘前|终端画面|临时警告|等待中/)
  for (const text of ['交互程序      在线', '❯ 你好', '● 你好！']) {
    assert.equal(result.data.split(text).length - 1, 1, result.data)
  }
  assert.equal(result.data.split('同名条目').length - 1, 2)
  const log = await readFile(env.log, 'utf8')
  assert.ok(log.includes('临时警告') && log.includes('等待中'))
  assert.equal(log.split('交互程序').length - 1, 12)
  assert.equal(log.split('● 你好！').length - 1, 4)
  const page = await env.manager.readOutput(SESSION, taskId, before.nextOffset)
  assert.equal(before.output + page.output, log)
  assert.ok(result.data.includes(`nextOffset: ${Buffer.byteLength(log)}\n\n`))
  assert.doesNotMatch(result.data, /任务 ID|hasMore|输出字节/)
  const end = await manageCommand.execute({ action: 'read', taskId, offset: page.nextOffset }, ctx)
  assert.ok(end.data.endsWith('（本次没有新输出）'))
  const reopened = new CommandSessionManager(env.root)
  t.after(() => reopened.shutdown())
  assert.equal((await reopened.readOutput(SESSION, taskId)).output, log)
})

it('延迟回读和直接 read 取各自时刻可见的内容，程序仍显示的进度文字不按名称过滤', async t => {
  const env = await fixture(t, true)
  const tool = createCommandTools(env.manager, SESSION).manageCommand
  const ctx = { projectDir: env.root, additionalDirs: [], abortSignal: t.signal }
  const taskId = env.task.id
  const reset = '\x1b[H\x1b[2J'
  const view = '任务列表\r\n同名任务\r\n同名任务'
  env.child.stdin.once('data', () => {
    env.child.stdout.write('\x1b[?1049h' + reset + 'Fluttering…' + reset + view + '\r\nThinking for 1s…')
  })
  const received = await tool.execute({ action: 'write', taskId, input: '你好\r', waitMs: 250 }, ctx)
  assert.ok(received.data.endsWith('\n\n任务列表\n同名任务\n同名任务\nThinking for 1s…'), received.data)
  assert.doesNotMatch(received.data, /Fluttering|重绘前|终端画面/)
  const offset = Number(/nextOffset: (\d+)/.exec(received.data)?.[1])
  env.child.stdout.write('\x1b[4;1H\x1b[2K完成')
  const update = await tool.execute({ action: 'read', taskId, offset, endOffset: offset + Buffer.byteLength('完成'), waitMs: 5_000 }, ctx)
  assert.equal(update.data.split('\n\n')[1], '完成')
  const updated = await tool.execute({ action: 'read', taskId, waitMs: 10 }, ctx)
  const direct = await tool.execute({ action: 'read', taskId }, ctx)
  for (const result of [updated, direct]) {
    assert.equal(result.data.split('\n\n')[1], '任务列表\n同名任务\n同名任务\n完成')
    assert.doesNotMatch(result.data, /Thinking|Fluttering|重绘前|终端画面/)
  }
  assert.match(await readFile(env.log, 'utf8'), /Fluttering[\s\S]+Thinking[\s\S]+完成/)
})

it('只收到清屏控制码时也使用空画面，不把已经消失的文字从日志补回', async t => {
  for (const prefix of ['', '\x1b[?1049h']) {
    const env = await fixture(t, true)
    const tool = createCommandTools(env.manager, SESSION).manageCommand
    const ctx = { projectDir: env.root, additionalDirs: [], abortSignal: t.signal }
    const taskId = env.task.id
    env.child.stdout.write(prefix + '\x1b[H临时状态')
    const before = await env.manager.readOutput(SESSION, taskId, 0, undefined, 5_000, t.signal)
    env.child.stdout.write('\x1b[2J\x1b[H')
    env.finish(0)
    await env.terminal.promise
    const current = await tool.execute({ action: 'read', taskId }, ctx)
    assert.doesNotMatch(current.data, /临时状态|重绘前|终端画面/)
    assert.ok(current.data.includes('nextOffset: ' + before.nextOffset))
    assert.equal(await readFile(env.log, 'utf8'), '临时状态')
  }
})

it('普通终端清理空白行尾不吞掉已经滚出画面的输出', async t => {
  const env = await fixture(t, true)
  const { manageCommand } = createCommandTools(env.manager, SESSION)
  const lines = Array.from({ length: 42 }, (_, i) => 'row ' + i).join('\r\n')
  env.child.stdout.write(lines + '\r\n尾行\x1b[')
  env.child.stdout.write('K')
  env.finish(0)
  await env.terminal.promise
  const result = await manageCommand.execute({ action: 'read', taskId: env.task.id },
    { projectDir: env.root, additionalDirs: [], abortSignal: t.signal })
  assert.ok(result.data.endsWith('\n\n' + lines.replaceAll('\r\n', '\n') + '\n尾行'), result.data)
  assert.match(result.data, /hasMore: false/)
})

it('进度刷新后继续滚动，默认读取保留最终进度和全部正文，指定 offset 可回看每次刷新', async t => {
  const env = await fixture(t, true)
  const { manageCommand } = createCommandTools(env.manager, SESSION)
  const ctx = { projectDir: env.root, additionalDirs: [], abortSignal: t.signal }
  const taskId = env.task.id
  const rows = Array.from({ length: 42 }, (_, i) => 'row ' + i + '\r\n').join('')
  const log = '下载 10%\r下载 100%\r\n' + rows
  env.child.stdout.write(log)
  const end = Buffer.byteLength(log)
  await env.manager.readOutput(SESSION, taskId, 0, end, { collectMs: 5000 }, t.signal)
  const read = async (offset?: number) =>
    (await manageCommand.execute({ action: 'read', taskId, offset }, ctx)).data
  const verify = async () => {
    const data = await read()
    assert.ok(data.includes('nextOffset: ' + end + '\nhasMore: false'))
    assert.equal(data.split('\n\n')[1]?.trimEnd(), '下载 100%\n' + rows.replaceAll('\r\n', '\n').trimEnd())
  }
  await verify()
  env.finish(0)
  await env.terminal.promise
  await verify()
  assert.equal((await read(0)).split('\n\n')[1], log.replace(/\r\n?/g, '\n'))
  assert.equal(await readFile(env.log, 'utf8'), log)
})

it('进度刷新本身已写满一页，随后开始滚动时及时返回最终进度和正文', { timeout: 5000 }, async t => {
  const env = await fixture(t, true)
  const { manageCommand } = createCommandTools(env.manager, SESSION)
  const ctx = { projectDir: env.root, additionalDirs: [], abortSignal: t.signal }
  const taskId = env.task.id
  const updates = '下载 10%\r'.repeat(3200)
  env.child.stdout.write(updates)
  await env.manager.readOutput(SESSION, taskId, 0, undefined, { collectMs: 5000 }, t.signal)
  const read = (waitMs = 0) => manageCommand.execute({ action: 'read', taskId, waitMs }, ctx)
  assert.equal((await read()).data.split('\n\n')[1], '下载 10%')
  const pending = read(30_000)
  await setImmediate()
  const rows = '下载 100%\r\n' + '正文\r\n'.repeat(42)
  env.child.stdout.write(rows)
  const { data } = await pending
  assert.ok(data.includes('nextOffset: ' + Buffer.byteLength(updates + rows) + '\nhasMore: false'))
  assert.equal(data.split('\n\n')[1], rows.replaceAll('\r\n', '\n').trimEnd())
})

it('写后回读不混入输入前的日志，直接读取能拼好跨屏的双列字符和同名行', async t => {
  const env = await fixture(t, true)
  const { manageCommand } = createCommandTools(env.manager, SESSION)
  const ctx = { projectDir: env.root, additionalDirs: [], abortSignal: t.signal }
  const taskId = env.task.id
  env.child.stdout.write('旧提示\r\n')
  await env.manager.readOutput(SESSION, taskId, 0, undefined, 5000, t.signal)
  // 首段滚出屏幕，折到下一行的“中”仍在屏幕第一行。
  const rows = 'a'.repeat(119) + '中文\r\n' + '同名行\r\n'.repeat(28)
  env.child.stdin.once('data', () => {
    env.child.stdout.write('0%\r100%\r\n' + rows)
    env.finish(0)
  })
  const written = await manageCommand.execute({ action: 'write', taskId, input: 'start\r', waitMs: 5000 }, ctx)
  const content = rows.replaceAll('\r\n', '\n').trimEnd()
  assert.doesNotMatch(written.data, /旧提示/)
  assert.ok(written.data.trimEnd().endsWith('100%\n' + content))
  const read = await manageCommand.execute({ action: 'read', taskId }, ctx)
  assert.equal(read.data.split('\n\n')[1], '旧提示\n100%\n' + content)
})

it('普通终端先重绘再滚动超过一页，默认读取按日志分页，游标不会跳到末尾', { timeout: 5000 }, async t => {
  const env = await fixture(t, true)
  const { manageCommand } = createCommandTools(env.manager, SESSION)
  const ctx = { projectDir: env.root, additionalDirs: [], abortSignal: t.signal }
  const taskId = env.task.id
  env.child.stdout.write('构建中\r\x1b[2K就绪\r\n')
  const first = await env.manager.readOutput(SESSION, taskId, 0, undefined, 5000, t.signal)
  const rows = Array.from({ length: 2800 }, (_, i) => '输出记录 ' + i + '\r\n').join('')
  const pending = manageCommand.execute({ action: 'read', taskId, waitMs: 30_000 }, ctx)
  env.child.stdout.write(rows)
  const page = (await pending).data
  assert.match(page, /hasMore: true[\s\S]*输出记录 0\n/)
  const offset = Number(/nextOffset: (\d+)/.exec(page)?.[1])
  assert.ok(offset > first.nextOffset && offset <= 32 * 1024)
  const tail = (await manageCommand.execute({ action: 'read', taskId, offset }, ctx)).data
  assert.ok(tail.includes('nextOffset: ' + (first.nextOffset + Buffer.byteLength(rows)) + '\nhasMore: false'))
  const whole = page.slice(page.indexOf('输出记录 0\n')) + tail.split('\n\n')[1]
  assert.equal(whole, rows.replaceAll('\r\n', '\n'))
})

it('写后仅擦除旧进度也能看到当前画面，未改动时不重复回显，历史日志不变', async t => {
  const env = await fixture(t, true)
  const { manageCommand } = createCommandTools(env.manager, SESSION)
  const ctx = { projectDir: env.root, additionalDirs: [], abortSignal: t.signal }
  const taskId = env.task.id
  const log = '任务标题\r\n下载中'
  env.child.stdout.write(log)
  const before = await env.manager.readOutput(SESSION, taskId, 0, undefined, 5_000, t.signal)
  env.child.stdin.once('data', () => env.child.stdout.write('\x1b[2K'))
  const write = () => manageCommand.execute({ action: 'write', taskId, input: 'x', waitMs: 50 }, ctx)
  const erased = await write()
  assert.ok(erased.data.endsWith('\n\n任务标题'), erased.data)
  assert.ok(erased.data.includes('nextOffset: ' + before.nextOffset))
  assert.ok((await write()).data.endsWith('（本次没有新输出）'))
  env.child.stdin.once('data', () => {
    env.child.stdout.write('\x1b[2J')
    env.finish(0)
  })
  const cleared = await write()
  assert.ok(cleared.data.endsWith('（当前屏幕为空）'), cleared.data)
  assert.ok(cleared.data.includes('nextOffset: ' + before.nextOffset))
  assert.equal((await env.manager.readOutput(SESSION, taskId)).output, log)
})

it('普通终端省略 offset 时，已满一页或在等待中满一页都提前交付', { timeout: 5000 }, async t => {
  const env = await fixture(t, true)
  const { manageCommand } = createCommandTools(env.manager, SESSION)
  const ctx = { projectDir: env.root, additionalDirs: [], abortSignal: t.signal }
  const taskId = env.task.id
  const read = () => manageCommand.execute({ action: 'read', taskId, waitMs: 30_000 }, ctx)
  const pending = read()
  await setImmediate()
  const body = ('x'.repeat(62) + '\r\n').repeat(512)
  env.child.stdout.write(body + '尾行\x1b[K')
  for (const result of [await pending, await read()]) {
    assert.match(result.data, /nextOffset: 32768\nhasMore: true/)
    assert.ok(result.data.endsWith('\n\n' + body.replaceAll('\r\n', '\n')))
  }
})

it('双列字符在末列换行时不插入空格，真实空格和前一个双列字符均保留', async t => {
  const env = await fixture(t, true)
  const lines = ['a'.repeat(119) + '中文', 'a'.repeat(119) + ' 中文', 'a'.repeat(118) + '双中文']
  env.child.stdout.write('\x1b[?1049h\x1b[H' + lines.join('\r\n'))
  env.finish(0)
  await env.terminal.promise
  const page = await env.manager.readOutput(SESSION, env.task.id, { latestFrom: 0 })
  assert.equal(page.preview, lines.join('\n'))
})

it('普通终端首屏还原光标定位的词间空格，保留换行和原始字节位置', async t => {
  const env = await fixture(t, true)
  const taskId = env.task.id
  env.child.stdout.write('\r\n\x1b[3GChoose\x1b[10')
  env.child.stdout.write('Gan\x1b[13Goption\r\n\r\n\x1b[3GYes\r\n')
  env.finish(0)
  await env.terminal.promise
  const page = await env.manager.readOutput(SESSION, taskId, { latestFrom: 0 })
  assert.equal(page.preview, '\n  Choose an option\n\n  Yes\n')
  assert.equal(page.output, '\r\nChooseanoption\r\n\r\nYes\r\n')
  assert.equal(page.nextOffset, Buffer.byteLength(page.output))
  const tail = await env.manager.readOutput(SESSION, taskId, page.nextOffset - 5)
  assert.equal(tail.preview, 'Yes\n')
})

it('备用屏幕分段重绘并上移对话时，写后回读和同窗口 read 只交付一次新问答', async t => {
  const env = await fixture(t, true)
  const { manageCommand } = createCommandTools(env.manager, SESSION)
  const ctx = { projectDir: env.root, additionalDirs: [], abortSignal: t.signal }
  const taskId = env.task.id
  env.child.stdout.write('\x1b[?1049h\x1b[H标题\r\n旧提问\r\n旧答复')
  const before = await env.manager.readOutput(SESSION, taskId, 0, undefined, 5_000, t.signal)
  const offset = before.nextOffset
  // ConPTY 移动光标跳过空格和已在屏幕上的字符，更新进度时只写一个字符。
  const down = '\x1b[K\r\x1b[1B'
  const prompt = '>\x1b[3G本次提问'
  env.child.stdin.once('data', () => {
    env.child.stdout.write('\x1b[H' + ['旧提问', '旧答复', prompt, '等待', '临时警告'].join(down))
    env.child.stdout.write('\x1b[H\x1b[3B!\x1b[H\x1b[3B*')
    env.child.stdout.write('\x1b[H' + ['旧答复', prompt, '处理中', '同名条目', '同名条目'].join(down))
    env.child.stdout.write('\x1b[H' + [prompt, 'answer:\x1b[9Gtest-model', '同名条目', '同名条目', ''].join(down) + '\x1b[K')
    env.finish(0)
  })
  const result = await manageCommand.execute({ action: 'write', taskId, input: '本次提问\r', waitMs: 5_000 }, ctx)
  const reread = await manageCommand.execute({ action: 'read', taskId }, ctx)
  const log = await readFile(env.log, 'utf8')
  assert.equal(log.split('本次提问').length - 1, 3)
  for (const { data } of [result, reread]) {
    assert.equal(data.split('本次提问').length - 1, 1, data)
    assert.equal(data.split('同名条目').length - 1, 2, data)
    assert.match(data, /> 本次提问\nanswer: test-model/)
    assert.doesNotMatch(data, /标题|旧提问|旧答复|临时警告|等待|处理中|重绘前|终端画面/)
    assert.ok(data.includes(`nextOffset: ${Buffer.byteLength(log)}\n`))
  }
  assert.equal((await env.manager.readOutput(SESSION, taskId, offset)).output, log.slice(before.output.length))
})

it('备用屏幕只改一处时仍按屏幕顺序保留可见的上文和更新后的整行', async t => {
  const env = await fixture(t, true)
  const { manageCommand } = createCommandTools(env.manager, SESSION)
  const ctx = { projectDir: env.root, additionalDirs: [], abortSignal: t.signal }
  const taskId = env.task.id
  env.child.stdout.write('\x1b[?1049h\x1b[H上次内容\r\nvalue: a-c')
  const before = await env.manager.readOutput(SESSION, taskId, 0, undefined, 5_000, t.signal)
  const sent = await manageCommand.execute({ action: 'write', taskId, input: 'go\r' }, ctx)
  const offset = Number(/nextOffset: (\d+)/.exec(sent.data)?.[1])
  assert.equal(offset, before.nextOffset)
  env.child.stdout.write('\x1b[2;9Hb')
  const change = await manageCommand.execute({ action: 'read', taskId, offset, endOffset: offset + 1, waitMs: 5_000 }, ctx)
  assert.ok(change.data.endsWith('\n\nb'), change.data)
  const result = await manageCommand.execute({ action: 'read', taskId }, ctx)
  assert.ok(result.data.endsWith('\n\n上次内容\nvalue: abc'), result.data)
  assert.doesNotMatch(result.data, /a-c/)
})

it('备用屏幕整屏重复刷新只返回一屏，保留同名字段，省略清除掉的文字', async t => {
  const env = await fixture(t, true)
  const tool = createCommandTools(env.manager, SESSION).manageCommand
  const ctx = { projectDir: env.root, additionalDirs: [], abortSignal: t.signal }
  const taskId = env.task.id
  env.child.stdout.write('\x1b[?1049h\x1b[H标题\r\n正文')
  let offset = (await env.manager.readOutput(SESSION, taskId, 0, undefined, 5_000, t.signal)).nextOffset
  const read = async (text: string) => {
    env.child.stdout.write(text)
    await env.manager.readOutput(SESSION, taskId, offset, undefined, 5_000, t.signal)
    const result = await tool.execute({ action: 'read', taskId }, ctx)
    offset = Number(/nextOffset: (\d+)/.exec(result.data)?.[1])
    return result.data
  }
  assert.equal((await read('\x1b[H标题\r\n正文'.repeat(3))).split('\n\n')[1], '标题\n正文')
  const pair = await read('\x1b[H\x1b[2Jdone\x1b[H\x1b[1;20Hdone')
  assert.equal(pair.split('done').length - 1, 2, pair)
  const overwritten = await read('\x1b[H\x1b[2J临时警告\r临时警告\r\x1b[K已完成'.repeat(3))
  assert.equal(overwritten.split('\n\n')[1], '已完成')
})

it('从普通终端进入备用屏幕时按列读屏，回看历史日志页不提前显示下一屏', async t => {
  const env = await fixture(t, true)
  const taskId = env.task.id
  const intro = '进入程序\r\n'
  const first = 'titlekey\r\n'
  const second = '下一页\r\n'
  env.child.stdout.write(intro + '\x1b[?1049h\x1b[Htitle\x1b[1;11Hkey\r\n')
  const current = await env.manager.readOutput(SESSION, taskId, { latestFrom: Buffer.byteLength(intro) }, 16, 5_000, t.signal)
  assert.equal(current.preview, 'title     key')
  env.child.stdout.write('\x1b[H\x1b[2J' + second)
  env.finish(0)
  await env.terminal.promise
  const page = await env.manager.readOutput(SESSION, taskId, Buffer.byteLength(intro), 16)
  assert.equal(page.output, first)
  assert.equal(page.preview, 'titlekey\n')
  assert.equal(page.nextOffset, current.nextOffset)
  assert.equal(page.hasMore, true)
  const next = await env.manager.readOutput(SESSION, taskId, page.nextOffset)
  assert.equal(next.output, second)
  assert.equal(next.preview, '下一页\n')
  assert.equal(next.hasMore, false)
  assert.equal(next.nextOffset, Buffer.byteLength(intro + first + second))
})

it('密集重绘超过一页，写后等到取样时刻，直接 read 返回同一屏，传入旧 offset 仍可翻页', async t => {
  const env = await fixture(t, true)
  const tool = createCommandTools(env.manager, SESSION).manageCommand
  const ctx = { projectDir: env.root, additionalDirs: [], abortSignal: t.signal }
  const taskId = env.task.id
  const reset = '\x1b[H\x1b[2J'
  const line = 'loading ' + '.'.repeat(90) + '\r\n'
  const updates = 400
  const pageSize = 32 * 1024
  const arrived = once(env.child.stdin, 'data')
  const write = tool.execute({ action: 'write', taskId, input: 'start\r', waitMs: 500 }, ctx)
  await arrived
  env.child.stdout.write('\x1b[?1049h' + (reset + line).repeat(updates))
  const page = await env.manager.readOutput(SESSION, taskId, 0, pageSize, { collectMs: 5_000 }, t.signal)
  assert.ok(page.hasMore)
  env.child.stdout.write(reset + '最终画面')
  const written = await write
  const direct = await tool.execute({ action: 'read', taskId }, ctx)
  const total = line.length * updates + Buffer.byteLength('最终画面')
  for (const { data } of [written, direct]) {
    assert.equal(data.split('\n\n')[1], '最终画面')
    assert.ok(data.includes('nextOffset: ' + total))
    assert.doesNotMatch(data, /hasMore: true|loading/)
  }
  const first = await tool.execute({ action: 'read', taskId, offset: 0 }, ctx)
  assert.match(first.data, /hasMore: true[\s\S]*loading/)
  assert.doesNotMatch(first.data, /最终画面/)
  assert.equal(await readFile(env.log, 'utf8'), line.repeat(updates) + '最终画面')
})

it('备用屏幕高频重绘只显示最后一屏，重复读取和退出后的预览一致', async t => {
  const env = await fixture(t, true)
  const taskId = env.task.id
  const frame = 'status\r\n'
  env.child.stdout.write('\x1b[?1049h' + ('\x1b[H\x1b[2J' + frame).repeat(150))
  await env.manager.readOutput(SESSION, taskId, 0, undefined, 5_000, t.signal)
  const first = await env.manager.readOutput(SESSION, taskId, { latestFrom: 0 })
  assert.equal((await env.manager.readOutput(SESSION, taskId)).output, frame.repeat(150))
  assert.equal(first.preview?.trim(), 'status')
  assert.equal((await env.manager.readOutput(SESSION, taskId, { latestFrom: 0 })).preview, first.preview)
  env.finish(0)
  await env.terminal.promise
  const last = await env.manager.readOutput(SESSION, taskId, { latestFrom: 0 })
  assert.equal(last.preview, first.preview)
  assert.equal(last.nextOffset, first.nextOffset)
})

it('其它会话陆续用满画面缓存时，仍在运行的终端继续读屏，最早结束的任务可读日志', async t => {
  const root = await mkdtemp(join(tmpdir(), 'whycode-screens-'))
  const storage = new CommandTaskStorage(root)
  const open = async (sessionId: string) => {
    const task = { sessionId, id: crypto.randomUUID(), tty: true as const, outputBytes: 0 }
    const output = await storage.createOutput(task, bytes => { task.outputBytes += bytes })
    const read = () => storage.readOutput(task, { offset: 0, maxBytes: 32 * 1024, latest: true })
    return { output, read }
  }
  const active = await open(SESSION)
  t.after(async () => {
    await finished(active.output.end())
    await rm(root, { recursive: true, force: true })
  })
  const refresh = '\x1b[?1049h\x1b[H加载中\x1b[H\x1b[2J就绪'
  await new Promise<void>((resolve, reject) => active.output.write(refresh, error => error ? reject(error) : resolve()))
  assert.equal((await active.read()).preview, '就绪')
  const first = await open('other')
  await finished(first.output.end(refresh))
  for (let i = 1; i < 16; i++) {
    const next = await open('other')
    await finished(next.output.end('结束'))
  }
  assert.equal((await active.read()).preview, '就绪')
  assert.equal((await first.read()).output, '加载中就绪')
})

it('跨块退出备用屏幕后，首屏只显示已恢复的普通终端内容', async t => {
  const { manager, workspaceIO, root, child, finish } = await processFixture(t, true)
  const { runCommand } = createCommandTools(manager, SESSION, workspaceIO)
  const frame = 'title\x1b[1;10Hvalue'
  child.once('spawn', () => {
    child.stdout.write('日志\r\n'.repeat(50) + '\x1b[H\x1b[2J\x1b[?1049h' + frame)
    const raw = ('\x1b[H\x1b[2J' + frame).repeat(2) + '\x1b[?1049l完成'
    for (const byte of Buffer.from(raw)) child.stdout.write(Buffer.of(byte))
    finish(0)
  })
  const result = await runCommand.execute({ command: 'test-process', runInBackground: true, tty: true },
    { projectDir: root, additionalDirs: [], abortSignal: t.signal })
  assert.equal(result.isError, false, result.data)
  assert.ok(result.data.endsWith('完成'), result.data)
  assert.doesNotMatch(result.data, /title|value|重绘前|终端画面/)
})

it('普通终端按当前画面处理上移和局部重绘，不带回短暂提示或中间修改', async t => {
  const env = await fixture(t, true)
  const { manageCommand } = createCommandTools(env.manager, SESSION)
  const ctx = { projectDir: env.root, additionalDirs: [], abortSignal: t.signal }
  const taskId = env.task.id
  const header = '正在运行\r\n等待输入\r\n'
  env.child.stdout.write('\x1b[H' + header + '提示' + ('\r\x1b[2A' + header + '就绪').repeat(5))
  await env.manager.readOutput(SESSION, taskId, 0, undefined, 5_000, t.signal)
  const first = await manageCommand.execute({ action: 'read', taskId }, ctx)
  assert.ok(first.data.endsWith('\n\n正在运行\n等待输入\n就绪'), first.data)
  assert.doesNotMatch(first.data, /提示|重绘前|终端画面/)

  const content = ('x'.repeat(100) + '\r\n').repeat(25)
  env.child.stdout.write('\x1b[H\x1b[2J' + content + '\x1b[Hy\x1b[Hz'.repeat(65))
  env.finish(0)
  await env.terminal.promise
  const next = await manageCommand.execute({ action: 'read', taskId }, ctx)
  assert.equal(next.data.split('\n\n')[1]?.trimEnd(), 'z' + content.slice(1).replaceAll('\r\n', '\n').trimEnd())
})

it('普通终端按列覆盖、擦除或跨块回车更新时，读屏只显示留下的文字，日志保留原文', async t => {
  for (const [before, update, visible, log] of [
    ['loading\r', '\x1b[32msuccess\x1b[0m', 'success', 'loading\rsuccess'],
    ['status: 13%', '\x1b[9G24%', 'status: 24%', 'status: 13%24%'],
    ['done...', '\x1b[5G\x1b[3X', 'done', 'done...'],
  ] as const) {
    const env = await fixture(t, true)
    const tool = createCommandTools(env.manager, SESSION).manageCommand
    const ctx = { projectDir: env.root, additionalDirs: [], abortSignal: t.signal }
    env.child.stdout.write(before)
    env.child.stdout.write(update)
    env.finish(0)
    await env.terminal.promise
    const result = await tool.execute({ action: 'read', taskId: env.task.id }, ctx)
    assert.equal(result.data.split('\n\n')[1], visible)
    assert.equal(await readFile(env.log, 'utf8'), log)
  }
})

it('普通终端清屏或行内擦除时，模型只能看到最后留下的文字', async t => {
  const env = await fixture(t, true)
  const { manageCommand } = createCommandTools(env.manager, SESSION)
  const ctx = { projectDir: env.root, additionalDirs: [], abortSignal: t.signal }
  const taskId = env.task.id
  env.child.stdout.write('\x1b[H准备\r\n上次记录')
  await env.manager.readOutput(SESSION, taskId, 0, undefined, 5_000, t.signal)
  env.child.stdout.write('\x1b[H本次结果'.repeat(5) + '\x1b[H\x1b[2J处理提示\r\x1b[K任务完成'.repeat(5))
  env.finish(0)
  await env.terminal.promise
  const result = await manageCommand.execute({ action: 'read', taskId }, ctx)
  assert.equal(result.data.split('\n\n')[1], '任务完成')
})

it('普通终端清屏后直接读当前画面，指定起点翻页不提前显示下一屏或吞掉普通滚屏', async t => {
  const env = await fixture(t, true)
  const { manageCommand } = createCommandTools(env.manager, SESSION)
  const ctx = { projectDir: env.root, additionalDirs: [], abortSignal: t.signal }
  const taskId = env.task.id
  const reset = '\x1b[1;1H\x1b[2J'
  const pageBytes = 32 * 1024
  const rows = '真实输出\r\n'.repeat(60)
  const fill = pageBytes - Buffer.byteLength(rows + 'A\r\n'.repeat(3))
  const begin = 'x'.repeat(fill - 2) + '\r\n'
  env.child.stdout.write(begin + reset + rows + (reset + 'A\r\n').repeat(3) + (reset + '下一屏\r\n').repeat(3))
  const total = pageBytes + Buffer.byteLength('下一屏\r\n'.repeat(3))
  await env.manager.readOutput(SESSION, taskId, 0, total, { collectMs: 5_000 }, t.signal)
  const current = await manageCommand.execute({ action: 'read', taskId }, ctx)
  assert.equal(current.data.split('\n\n')[1], '下一屏')
  assert.ok(current.data.includes('nextOffset: ' + total))
  const first = await manageCommand.execute({ action: 'read', taskId, offset: 0 }, ctx)
  assert.equal(first.data.split('真实输出').length - 1, 60)
  assert.ok(first.data.includes(`nextOffset: ${pageBytes}\nhasMore: true`))
  assert.doesNotMatch(first.data, /下一屏/)
  const next = await manageCommand.execute({ action: 'read', taskId, offset: pageBytes }, ctx)
  assert.equal(next.data.split('下一屏').length - 1, 3)
  assert.ok(next.data.includes(`nextOffset: ${total}\nhasMore: false`))
  assert.doesNotMatch(next.data, /真实输出/)
})

it('终端整页空白仍能续读下一页，管道输出保留所有空行', async t => {
  const lines = '\r\n'.repeat(16 * 1024)
  const pageBytes = Buffer.byteLength(lines)
  const tail = '下一页'
  for (const tty of [true, false]) {
    const env = await fixture(t, tty)
    const tool = createCommandTools(env.manager, SESSION).manageCommand
    const ctx = { projectDir: env.root, additionalDirs: [], abortSignal: t.signal }
    env.child.stdout.write(lines + tail)
    env.finish(0)
    await env.terminal.promise
    const input = { action: 'read', taskId: env.task.id }
    const result = await tool.execute(input, ctx)
    assert.ok(result.data.endsWith(`nextOffset: ${pageBytes}\nhasMore: true\n\n` + (tty ? '（仅有空白输出）' : lines)))
    const next = await tool.execute({ ...input, offset: pageBytes }, ctx)
    assert.ok(next.data.endsWith(`hasMore: false\n\n${tail}`))
    const end = await tool.execute({ ...input, offset: pageBytes + Buffer.byteLength(tail) }, ctx)
    assert.ok(end.data.endsWith('（本次没有新输出）'))
  }
})

it('管道可显式写后读取，响应早于写入回调也不遗漏，传 offset 能接续上次的输出', async t => {
  const env = await fixture(t)
  const tool = createCommandTools(env.manager, SESSION).manageCommand
  const ctx = { projectDir: env.root, additionalDirs: [], abortSignal: t.signal }
  const taskId = env.task.id
  const incoming = 'old\n'
  env.child.stdout.write(incoming)
  await env.manager.readOutput(SESSION, taskId, 0, undefined, 5_000, t.signal)
  t.mock.method(env.child.stdin, '_write', (...[chunk, _encoding, callback]: Parameters<Writable['_write']>) => {
    const text = chunk.toString()
    env.child.stdout.write(`\x1b[31m${text}\x1b[0m\n`)
    void env.manager.readOutput(SESSION, taskId, Buffer.byteLength(incoming), undefined, 5_000, t.signal)
      .then(() => callback(), callback)
  })
  const first = await tool.execute({ action: 'write', taskId, input: 'instant', waitMs: 0 }, ctx)
  assert.doesNotMatch(first.data, /old/)
  assert.ok(first.data.includes('\x1b[31minstant\x1b[0m'))
  const offset = Number(/nextOffset: (\d+)/.exec(first.data)?.[1])
  env.child.stdout.write('between\n')
  const second = await tool.execute({ action: 'write', taskId, input: 'later', offset, waitMs: 250 }, ctx)
  assert.match(second.data, /between[\s\S]*later/)
  assert.doesNotMatch(second.data, /instant/)
})

for (const truncated of [false, true]) {
  it(`直接返回终态时只在省略前文后提示读取完整日志，truncated=${truncated}`, async t => {
    const { manager, workspaceIO, root, child, finish } = await processFixture(t, true)
    const start = manager.start.bind(manager)
    t.mock.method(manager, 'start', async (input: Parameters<typeof start>[0]) => {
      const task = await start(input)
      if (truncated) child.stdout.write('x'.repeat(70_000))
      child.stdout.write('done')
      finish(7)
      await manager.shutdown()
      return (await manager.list(SESSION)).find(item => item.id === task.id)!
    })
    const { runCommand } = createCommandTools(manager, SESSION, workspaceIO)
    const result = await runCommand.execute({ command: 'test-process', runInBackground: true, tty: true },
      { projectDir: root, additionalDirs: [], abortSignal: t.signal })
    assert.equal(result.isError, true)
    assert.equal(result.data.includes('仅显示末尾输出'), truncated)
    assert.equal(result.data.includes('offset: '), truncated)
    assert.match(result.data, /退出码：7/)
    assert.doesNotMatch(result.data, /说明：退出码|test-process|命令输出（末尾/)
    assert.ok(result.data.endsWith('done'))
  })
}

it('首屏日志读取出错时仍交付已启动的任务、保留输入和默认通知', async t => {
  const env = await processFixture(t, true)
  const { runCommand } = createCommandTools(env.manager, SESSION, env.workspaceIO)
  t.mock.method(env.manager, 'readOutput', async () => { throw new Error('EIO') }, { times: 1 })
  const result = await runCommand.execute({ command: 'test-process', runInBackground: true, tty: true },
    { projectDir: env.root, additionalDirs: [], abortSignal: t.signal })
  const [task] = await env.manager.list(SESSION)
  assert.ok(task && result.data.includes(task.id))
  assert.equal(result.isError, false)
  assert.match(result.data, /预览.*EIO/)
  assert.equal(env.stops(), 0)
  await env.manager.writeInput(SESSION, task.id, 'hello')
  env.finish(0)
  assert.equal((await env.terminal.promise).task.id, task.id)
})

it('取消终端首屏预览后仍能拿到任务 ID 和默认完成通知', { timeout: 5_000 }, async t => {
  const { manager, workspaceIO, root, finish, terminal } = await processFixture(t, true)
  const { runCommand } = createCommandTools(manager, SESSION, workspaceIO)
  const abort = new AbortController()
  const read = manager.readOutput.bind(manager)
  t.mock.method(manager, 'readOutput', (...args: Parameters<typeof read>) => {
    const pending = read(...args)
    void setImmediate().then(() => abort.abort())
    return pending
  })
  const result = await runCommand.execute({
    command: 'test-process', runInBackground: true, tty: true,
  }, { projectDir: root, additionalDirs: [], abortSignal: abort.signal, turnId: 'turn' })
  const [task] = await manager.list(SESSION)
  assert.ok(task && result.data.includes(task.id))
  assert.match(result.data, /自然完成或失败后会通知你/)
  finish(0)
  assert.equal((await terminal.promise).task.id, task.id)
})

it('取消写后回读时保留已提交输入和后续的终态通知', async t => {
  const env = await fixture(t, true)
  const tool = createCommandTools(env.manager, SESSION).manageCommand
  const abort = new AbortController()
  const ctx = { projectDir: env.root, additionalDirs: [], abortSignal: abort.signal }
  const received = once(env.child.stdin, 'data')
  const writing = tool.execute({ action: 'write', taskId: env.task.id, input: 'once\r', waitMs: 30_000 }, ctx)
  assert.equal((await received)[0].toString(), 'once\r')
  await setImmediate()
  abort.abort()
  await assert.rejects(writing, /输入已写入.*不要重发/)
  env.finish(0)
  assert.equal((await env.terminal.promise).task.status, 'completed')
})

it('准备后台任务期间连接已更换，启动终端使用新连接且不重发命令', async t => {
  const env = await processFixture(t, true)
  const workspaceIO: WorkspaceIO = { ...localWorkspaceIO, spawnPty: () => assert.fail('不应再使用旧连接') }
  const opening = env.manager.start({ sessionId: SESSION, command: 'test', cwd: env.root, tty: true, workspaceIO })
  const launch = t.mock.fn(() => { queueMicrotask(() => env.child.emit('spawn')); return env.child })
  workspaceIO.spawnPty = launch
  const task = await opening
  assert.equal(task.status, 'running', task.failureReason)
  assert.equal(launch.mock.callCount(), 1)
})

it('准备日志时失去终端能力，不能把命令改用管道执行', async t => {
  const env = await processFixture(t, true)
  const workspaceIO: WorkspaceIO = {
    ...localWorkspaceIO,
    spawn: () => assert.fail('不能回退到管道'),
    spawnPty: () => assert.fail('不应使用旧终端'),
  }
  const opening = env.manager.start({ sessionId: SESSION, command: 'test', cwd: env.root, tty: true, workspaceIO })
  workspaceIO.spawnPty = undefined
  const task = await opening
  assert.equal(task.status, 'failed')
  assert.match(task.failureReason ?? '', /不支持交互式终端/)
})

async function processFixture(t: TestContext, tty: boolean) {
  const root = await mkdtemp(join(tmpdir(), 'whycode-command-log-'))
  const terminal = deferred<CommandTaskTerminalNotification>()
  let stops = 0
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    exitCode: null as number | null, signalCode: null as NodeJS.Signals | null,
    async terminate() { stops++; finish(143); return true },
  })
  const finish = (code: number) => {
    child.stdout.end()
    child.stderr.end()
    child.exitCode = code
    child.emit('close', code)
  }
  const manager = new CommandSessionManager(root, { onBackgroundTaskTerminal: terminal.resolve })
  t.after(async () => {
    if (child.exitCode === null) finish(143)
    await manager.shutdown()
    child.stdin.destroy()
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })
  const workspaceIO = { ...localWorkspaceIO, [tty ? 'spawnPty' : 'spawn']: () => { queueMicrotask(() => child.emit('spawn')); return child } }
  return { root, manager, child, finish, terminal, stops: () => stops, workspaceIO }
}

async function fixture(t: TestContext, tty = false) {
  const env = await processFixture(t, tty)
  const task = await env.manager.start({ sessionId: SESSION, command: 'test-process', cwd: env.root, tty, workspaceIO: env.workspaceIO })
  await env.manager.armTerminalNotification(SESSION, task.id)
  return { ...env, task, log: join(env.root, SESSION, `${task.id}.log`) }
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}
