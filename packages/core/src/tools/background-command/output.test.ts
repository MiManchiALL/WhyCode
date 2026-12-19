import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough, type Writable } from 'node:stream'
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
  const written = await tool.execute({ action: 'write', taskId, input: 'go\r', offset: 0, waitMs: 0 }, ctx)
  assert.ok(written.data.endsWith(`nextOffset: ${Buffer.byteLength(first.output)}\n\n准备\n继续\n`))
  assert.doesNotMatch(written.data, /任务 ID|hasMore|输出字节/)
  const offset = Number(/nextOffset: (\d+)/.exec(written.data)?.[1])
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
    const result = await manageCommand.execute({ action: 'read', taskId, offset }, ctx)
    assert.equal(result.data.split(line).length - 1, count, result.data)
    offset = page.nextOffset
  }
})

it('终端写后读取同一屏的多次重绘，保留被覆盖的提示、屏内重复行和完整日志', async t => {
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
  assert.doesNotMatch(result.data, /准备输入|\x1b/)
  for (const text of ['交互程序      在线', '❯ 你好', '临时警告', '● 你好！']) {
    assert.equal(result.data.split(text).length - 1, 1, result.data)
  }
  assert.equal(result.data.split('同名条目').length - 1, 2)
  assert.ok(result.data.indexOf('临时警告') < result.data.indexOf('● 你好！'))
  const log = await readFile(env.log, 'utf8')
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

it('普通终端首屏还原光标定位的词间空格，保留换行和原始字节位置', async t => {
  const env = await fixture(t, true)
  const taskId = env.task.id
  env.child.stdout.write('\r\n\x1b[3GChoose\x1b[10')
  env.child.stdout.write('Gan\x1b[13Goption\r\n\r\n\x1b[3GYes\r\n')
  env.finish(0)
  await env.terminal.promise
  const page = await env.manager.readOutput(SESSION, taskId)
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
  const reread = await manageCommand.execute({ action: 'read', taskId, offset }, ctx)
  const log = await readFile(env.log, 'utf8')
  assert.equal(log.split('本次提问').length - 1, 3)
  for (const { data } of [result, reread]) {
    assert.equal(data.split('本次提问').length - 1, 1, data)
    assert.equal(data.split('同名条目').length - 1, 2, data)
    assert.match(data, /临时警告[\s\S]*> 本次提问\nanswer: test-model/)
    assert.doesNotMatch(data, /标题|旧提问|旧答复/)
    assert.ok(data.includes(`nextOffset: ${Buffer.byteLength(log)}\n`))
  }
  assert.equal((await env.manager.readOutput(SESSION, taskId, offset)).output, log.slice(before.output.length))
})

it('备用屏幕只改一处时返回改完的整行，省略未变化的上文', async t => {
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
  const result = await manageCommand.execute({ action: 'read', taskId, offset, waitMs: 5_000 }, ctx)
  assert.ok(result.data.endsWith('\n\nvalue: abc'), result.data)
  assert.doesNotMatch(result.data, /上次内容|a-c/)
})

it('备用屏幕不重复已读画面，同一行新增的同名字段只计一次，清除前的提示仍可见', async t => {
  const env = await fixture(t, true)
  const tool = createCommandTools(env.manager, SESSION).manageCommand
  const ctx = { projectDir: env.root, additionalDirs: [], abortSignal: t.signal }
  const taskId = env.task.id
  env.child.stdout.write('\x1b[?1049h\x1b[H标题\r\n正文')
  let offset = (await env.manager.readOutput(SESSION, taskId, 0, undefined, 5_000, t.signal)).nextOffset
  const read = async (text: string) => {
    env.child.stdout.write(text)
    const result = await tool.execute({ action: 'read', taskId, offset, waitMs: 5_000 }, ctx)
    offset = Number(/nextOffset: (\d+)/.exec(result.data)?.[1])
    return result.data
  }
  assert.doesNotMatch(await read('\x1b[H标题\r\n正文'.repeat(3)), /标题|正文/)
  const pair = await read('\x1b[H\x1b[2Jdone\x1b[H\x1b[1;20Hdone')
  assert.equal(pair.split('done').length - 1, 2, pair)
  const overwritten = await read('\x1b[H\x1b[2J临时警告\r临时警告\r\x1b[K已完成'.repeat(3))
  assert.equal(overwritten.split('临时警告').length - 1, 1, overwritten)
  assert.equal(overwritten.split('已完成').length - 1, 1, overwritten)
})

it('从普通终端进入备用屏幕时按列读屏，翻页不提前显示下一屏', async t => {
  const env = await fixture(t, true)
  const taskId = env.task.id
  const intro = '进入程序\r\n'
  const first = 'titlekey\r\n'
  const second = '下一页\r\n'
  env.child.stdout.write(intro + '\x1b[?1049h\x1b[Htitle\x1b[1;11Hkey\r\n\x1b[H\x1b[2J' + second)
  env.finish(0)
  await env.terminal.promise
  const page = await env.manager.readOutput(SESSION, taskId, Buffer.byteLength(intro), 16)
  assert.equal(page.output, first)
  assert.equal(page.preview, 'title     key')
  assert.equal(page.hasMore, true)
  const next = await env.manager.readOutput(SESSION, taskId, page.nextOffset)
  assert.equal(next.output, second)
  assert.equal(next.preview, '下一页')
  assert.equal(next.hasMore, false)
  assert.equal(next.nextOffset, Buffer.byteLength(intro + first + second))
})

it('备用屏幕超过历史缓存后，重复读取和退出后读取同一窗口的预览一致', async t => {
  const env = await fixture(t, true)
  const taskId = env.task.id
  const frame = 'status\r\n'
  env.child.stdout.write('\x1b[?1049h' + ('\x1b[H\x1b[2J' + frame).repeat(150))
  const first = await env.manager.readOutput(SESSION, taskId, 0, undefined, 5_000, t.signal)
  assert.equal(first.output, frame.repeat(150))
  assert.equal((await env.manager.readOutput(SESSION, taskId)).preview, first.preview)
  env.finish(0)
  await env.terminal.promise
  const last = await env.manager.readOutput(SESSION, taskId)
  assert.equal(last.preview, first.preview)
  assert.equal(last.nextOffset, first.nextOffset)
})

it('首屏按终端列定位，跨块切换备用屏幕时保留进入前和退出后的滚动输出', async t => {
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
  assert.ok(result.data.endsWith('日志\n'.repeat(50) + 'title    value\n完成'), result.data)
})

it('返回首行刷新多行内容时保留短暂提示，只改一个字符时不重复整屏', async t => {
  const env = await fixture(t, true)
  const { manageCommand } = createCommandTools(env.manager, SESSION)
  const ctx = { projectDir: env.root, additionalDirs: [], abortSignal: t.signal }
  const taskId = env.task.id
  const header = '正在运行\r\n等待输入\r\n'
  env.child.stdout.write('\x1b[H' + header + '提示' + ('\r\x1b[2A' + header + '就绪').repeat(5))
  const page = await env.manager.readOutput(SESSION, taskId, 0, undefined, 5_000, t.signal)
  const first = await manageCommand.execute({ action: 'read', taskId }, ctx)
  assert.ok(first.data.endsWith('提示\n（终端画面）\n正在运行\n等待输入\n就绪'), first.data)

  const content = ('x'.repeat(100) + '\r\n').repeat(25)
  env.child.stdout.write('\x1b[H\x1b[2J' + content + '\x1b[Hy\x1b[Hz'.repeat(65))
  env.finish(0)
  await env.terminal.promise
  const next = await manageCommand.execute({ action: 'read', taskId, offset: page.nextOffset }, ctx)
  assert.ok(next.data.endsWith('hasMore: false\n\n' + content.replaceAll('\r\n', '\n') + 'yz'.repeat(65)))
})

it('局部重绘不带回上次读过的行，同一屏内被清除的提示仍可读', async t => {
  const env = await fixture(t, true)
  const { manageCommand } = createCommandTools(env.manager, SESSION)
  const ctx = { projectDir: env.root, additionalDirs: [], abortSignal: t.signal }
  const taskId = env.task.id
  env.child.stdout.write('\x1b[H准备\r\n上次记录')
  const first = await env.manager.readOutput(SESSION, taskId, 0, undefined, 5_000, t.signal)
  env.child.stdout.write('\x1b[H本次结果'.repeat(5) + '\x1b[H\x1b[2J处理提示\r\x1b[K任务完成'.repeat(5))
  env.finish(0)
  await env.terminal.promise
  const result = await manageCommand.execute({ action: 'read', taskId, offset: first.nextOffset }, ctx)
  assert.doesNotMatch(result.data, /上次记录|准备/)
  for (const text of ['本次结果', '处理提示', '任务完成']) {
    assert.equal(result.data.split(text).length - 1, 1, result.data)
  }
})

it('终端预览仅替换读取窗口内的完整画面，翻页不提前显示下一屏或吞掉普通滚屏', async t => {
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
  const first = await manageCommand.execute({ action: 'read', taskId }, ctx)
  assert.equal(first.data.split('真实输出').length - 1, 60)
  assert.ok(first.data.includes(`nextOffset: ${pageBytes}\nhasMore: true`))
  assert.doesNotMatch(first.data, /下一屏/)
  const next = await manageCommand.execute({ action: 'read', taskId, offset: pageBytes }, ctx)
  assert.equal(next.data.split('下一屏').length - 1, 1)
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

it('取消终端首屏预览后仍能拿到任务 ID，并按请求接收完成通知', { timeout: 5_000 }, async t => {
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
    command: 'test-process', runInBackground: true, tty: true, wakeOnCompletion: true,
  }, { projectDir: root, additionalDirs: [], abortSignal: abort.signal, turnId: 'turn' })
  const [task] = await manager.list(SESSION)
  assert.ok(task && result.data.includes(task.id))
  assert.ok(manager.hasPendingCommandWake(SESSION, 'turn'))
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
