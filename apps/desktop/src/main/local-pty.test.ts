import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { CommandSessionManager, createCommandTools, localWorkspaceIO } from '@whycode/core'
import { spawnCommandPty } from './local-pty.ts'

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'whycode-command-pty-'))
  const workspaceIO = { ...localWorkspaceIO, spawnPty: spawnCommandPty }
  const ctx = { projectDir: root, additionalDirs: [], workspaceIO, abortSignal: t.signal }
  const manager = new CommandSessionManager(join(root, 'tasks'))
  t.after(async () => {
    await manager.shutdown()
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })
  const tools = createCommandTools(manager, 'session', workspaceIO)
  await writeFile(join(root, 'demo.cjs'), `
    if (!process.stdin.isTTY || !process.stdout.isTTY) process.exit(2)
    console.log("child=" + process.pid)
    const reader = require("node:readline").createInterface({ input: process.stdin, output: process.stdout })
    reader.question("first? ", first => reader.question("second? ", second => {
      console.log("answer=" + first + "/" + second)
      reader.close()
    }))
  `)
  const command = process.platform === 'win32' ? `& '${process.execPath.replaceAll("'", "''")}' demo.cjs` : 'node demo.cjs'
  const start = async () => {
    const result = await tools.runCommand.execute({ command, runInBackground: true, tty: true, timeoutMs: 20_000 }, ctx)
    assert.equal(result.isError, false, result.data)
    const [task] = await manager.list('session')
    assert.ok(task?.tty)
    assert.ok(result.data.includes(task.id))
    assert.match(result.data, /nextOffset:/)
    let offset = 0
    let transcript = ''
    while (!transcript.includes('first? ')) {
      const chunk = await manager.readOutput('session', task.id, offset, undefined, 5_000, t.signal)
      assert.equal(chunk.task.status, 'running', chunk.task.failureReason)
      transcript += chunk.output
      offset = chunk.nextOffset
    }
    return { taskId: task.id, offset, pid: Number(/child=(\d+)/.exec(transcript)?.[1]) }
  }
  return { manager, ctx, ...tools, start, root }
}

it('独立终端支持多次原样输入，合并回显和结果，最后一条输入后能直接得到退出码', { timeout: 30_000 }, async t => {
  const { start, manager, ctx, manageCommand, root } = await fixture(t)
  const { taskId, offset } = await start()
  assert.match((await manageCommand.execute({ action: 'list' }, ctx)).data, /running  tty/)
  assert.match((await manager.backgroundTasks('session')).tasks[0]!.label, /^交互终端/)
  await assert.rejects(manageCommand.execute({ action: 'close', taskId, input: 'unexpected\r' }, ctx), /不能单独关闭输入/)
  const first = await manageCommand.execute({ action: 'write', taskId, input: '中文😀\r', offset, waitMs: 750 }, ctx)
  assert.match(first.data, /中文😀[\s\S]*second\? /)
  assert.doesNotMatch(first.data, /first\? /)
  const second = await manageCommand.execute({ action: 'write', taskId, input: 'hello\r', waitMs: 5_000 }, ctx)
  assert.match(second.data, /状态：completed[\s\S]*退出码：0[\s\S]*answer=中文😀\/hello/)
  assert.doesNotMatch(second.data, /second\? /)
  const log = await readFile(join(root, 'tasks', 'session', taskId + '.log'), 'utf8')
  assert.doesNotMatch(log, /\x1b|unexpected|�/)
  assert.equal(Number(/nextOffset: (\d+)/.exec(second.data)?.[1]), Buffer.byteLength(log))
  assert.equal((await manager.readOutput('session', taskId, Buffer.byteLength(log))).output, '')
})

it('停止终端会回收命令子进程，工作目录错误保留启动诊断', { timeout: 30_000 }, async t => {
  const { start, ctx, runCommand, manageCommand } = await fixture(t)
  const { taskId, pid } = await start()
  assert.ok(pid > 0)
  const stopped = await manageCommand.execute({ action: 'stop', taskId }, ctx)
  assert.match(stopped.data, /状态：stopped/)
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
  const missing = await runCommand.execute({ command: 'pwd', runInBackground: true, tty: true, cwd: 'missing' }, ctx)
  assert.ok(missing.isError)
  assert.match(missing.data, /启动失败：工作目录不存在.*missing/)
})

it('Windows 在分配终端前拒绝编码后超长的命令', { skip: process.platform !== 'win32' }, async t => {
  const { ctx, runCommand } = await fixture(t)
  const result = await runCommand.execute({
    command: `Write-Output '${'中'.repeat(13_000)}'`, runInBackground: true, tty: true,
  }, ctx)
  assert.ok(result.isError)
  assert.match(result.data, /启动失败：.*命令行长度限制.*脚本保存到文件/)
})

it('停止 Windows 终端同时回收另开控制台的 PowerShell', { skip: process.platform !== 'win32', timeout: 25_000 }, async t => {
  const { manager, ctx, root } = await fixture(t)
  const task = await manager.start({
    sessionId: 'session', workspaceIO: ctx.workspaceIO, cwd: root, tty: true,
    command: [
      "$child = Start-Process -FilePath (Get-Process -Id $PID).Path -ArgumentList '-NoProfile','-NonInteractive','-Command','Start-Sleep -Seconds 15' -PassThru -WindowStyle Hidden",
      "Write-Output ('pid=' + $child.Id + '!')",
      'Wait-Process -Id $child.Id',
    ].join('\n'),
  })
  let log = ''
  while (!log.includes('!')) {
    const chunk = await manager.readOutput('session', task.id, Buffer.byteLength(log), undefined, 5_000, t.signal)
    assert.equal(chunk.task.status, 'running', chunk.task.failureReason)
    log += chunk.output
  }
  const pid = Number(/pid=(\d+)!/.exec(log)?.[1])
  assert.ok(pid > 0)
  assert.ok(process.kill(pid, 0))
  const stopped = await manager.stop('session', task.id, { source: 'user' })
  assert.equal(stopped.status, 'stopped')
  assert.equal(stopped.failureReason, '用户主动停止')
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
})

it('日志接收端在背压期间被销毁也能等到终端退出', { skip: process.platform !== 'win32', timeout: 15_000 }, async t => {
  const child = spawnCommandPty("[Console]::Write(('x' * 1800000)); Start-Sleep -Seconds 10", tmpdir())
  const closed = once(child, 'close', { signal: t.signal })
  t.after(async () => { if (child.exitCode === null) await child.terminate() })
  child.stderr.resume()
  while (child.stdout.readableLength < child.stdout.readableHighWaterMark) await delay(10, undefined, { signal: t.signal })
  child.stdout.destroy()
  assert.ok(await child.terminate())
  await closed
  assert.notEqual(child.exitCode, null)
})

it('本地 POSIX PTY 被信号终止时保留信号，命令不会记为成功', { skip: process.platform === 'win32', timeout: 10_000 }, async t => {
  const { runCommand, ctx } = await fixture(t)
  const result = await runCommand.execute({ command: 'kill -TERM $$', runInBackground: true, tty: true }, ctx)
  assert.ok(result.isError)
  assert.match(result.data, /信号 15/)
})
