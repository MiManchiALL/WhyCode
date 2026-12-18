import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { CommandSessionManager, createCommandTools, localWorkspaceIO, shellCommand } from '@whycode/core'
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
  const readUntil = async (taskId: string, ready: (log: string) => boolean) => {
    let offset = 0
    let transcript = ''
    while (!ready(transcript)) {
      const chunk = await manager.readOutput('session', taskId, offset, undefined, 5_000, t.signal)
      assert.equal(chunk.task.status, 'running', chunk.task.failureReason)
      transcript += chunk.output
      offset = chunk.nextOffset
    }
    return { offset, transcript }
  }
  const start = async () => {
    const result = await tools.runCommand.execute({ command, runInBackground: true, tty: true, timeoutMs: 20_000 }, ctx)
    assert.equal(result.isError, false, result.data)
    const [task] = await manager.list('session')
    assert.ok(task?.tty)
    assert.ok(result.data.includes(task.id))
    assert.match(result.data, /nextOffset:/)
    const { offset, transcript } = await readUntil(task.id, log => log.includes('first? '))
    return { taskId: task.id, offset, pid: Number(/child=(\d+)/.exec(transcript)?.[1]) }
  }
  const assertWindowsStop = async (launch: string, { retry = false, detail = '用户主动停止' } = {}) => {
    const task = await manager.start({
      sessionId: 'session', workspaceIO, cwd: root, tty: true,
      command: `${launch}\nWrite-Output 'ready!'\nStart-Sleep -Seconds 15`,
    })
    const { transcript } = await readUntil(task.id, log => log.includes('ready!') && /pid=\d+!/.test(log))
    const pid = Number(/pid=(\d+)!/.exec(transcript)?.[1])
    assert.ok(pid > 0)
    assert.ok(process.kill(pid, 0))
    if (retry) {
      const original = process.env.PATH
      try {
        process.env.PATH = root
        await assert.rejects(manager.stop('session', task.id, { source: 'user' }), /未能确认后台命令已停止/)
        assert.equal((await manager.list('session'))[0]?.status, 'running')
        assert.ok(process.kill(pid, 0))
      } finally {
        if (original === undefined) delete process.env.PATH
        else process.env.PATH = original
      }
    }
    const stopped = await manager.stop('session', task.id, { source: 'user' })
    assert.equal(stopped.status, 'stopped')
    assert.equal(stopped.failureReason, detail)
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
  }
  return { manager, ctx, ...tools, start, assertWindowsStop, root }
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

it('交互 Bash 同一任务内保留变量，独立调用不继承，exit 结束任务', {
  skip: !localWorkspaceIO.commandShells?.bash, timeout: 30_000,
}, async t => {
  const { runCommand, manageCommand, manager, ctx } = await fixture(t)
  const shell = process.platform === 'win32' ? { shell: 'bash' } : {}
  const started = await runCommand.execute({
    ...shell, command: 'exec bash --noprofile --norc -i', runInBackground: true, tty: true, timeoutMs: 20_000,
  }, ctx)
  assert.equal(started.isError, false, started.data)
  const [task] = await manager.list('session')
  assert.ok(task?.canWrite)
  await manageCommand.execute({ action: 'write', taskId: task.id, input: 'export WHYCODE_PTY_TEST=retained\r' }, ctx)
  const other = await runCommand.execute({ ...shell, command: 'echo "${WHYCODE_PTY_TEST:-isolated}"' }, ctx)
  assert.equal(other.data.trim(), 'isolated')
  const result = await manageCommand.execute({
    action: 'write', taskId: task.id, input: 'echo "result=$WHYCODE_PTY_TEST"; exit\r', waitMs: 5_000,
  }, ctx)
  assert.match(result.data, /状态：completed（tty）[\s\S]*result=retained/)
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

it('Windows 杀树失败时保留终端，重试后同时回收另开控制台的 PowerShell', { skip: process.platform !== 'win32', timeout: 25_000 }, async t => {
  const { assertWindowsStop } = await fixture(t)
  await assertWindowsStop([
    "$child = Start-Process -FilePath (Get-Process -Id $PID).Path -ArgumentList '-NoProfile','-NonInteractive','-Command','Start-Sleep -Seconds 15' -PassThru -WindowStyle Hidden",
    "Write-Output ('pid=' + $child.Id + '!')",
  ].join('\n'), { retry: true })
})

it('中间进程退出后，停止 Windows 终端仍回收附着在原控制台的孙进程', { skip: process.platform !== 'win32', timeout: 25_000 }, async t => {
  const { assertWindowsStop, root } = await fixture(t)
  await writeFile(join(root, 'worker.cjs'), `
    if (!process.stdin.isTTY) process.exit(2)
    console.log("pid=" + process.pid + "!")
    setTimeout(() => {}, 15_000)
  `)
  // 中间 PowerShell 启动共享控制台的进程后立即退出，外层 Shell 仍在运行。
  const launcher = Buffer.from([
    `$info = [Diagnostics.ProcessStartInfo]::new('${process.execPath.replaceAll("'", "''")}', 'worker.cjs')`,
    '$info.UseShellExecute = $false',
    "$info.WindowStyle = 'Hidden'",
    '[void][Diagnostics.Process]::Start($info)',
  ].join('\n'), 'utf16le').toString('base64')
  await assertWindowsStop(`& (Get-Process -Id $PID).Path -NoProfile -NonInteractive -EncodedCommand ${launcher}`)
})

it('根进程已退出时回收仍附着的子进程，并说明无法确认整棵进程树已停止', { skip: process.platform !== 'win32', timeout: 25_000 }, async t => {
  const { assertWindowsStop, root } = await fixture(t)
  await writeFile(join(root, 'worker.cjs'), `
    if (!process.stdin.isTTY) process.exit(2)
    const parent = Number(process.argv[2])
    const check = setInterval(() => {
      try { process.kill(parent, 0) } catch (error) {
        if (error.code !== 'ESRCH') throw error
        clearInterval(check)
        console.log("ready! pid=" + process.pid + "!")
      }
    }, 20)
    setTimeout(() => process.exit(), 15_000)
  `)
  await assertWindowsStop(`Start-Process -NoNewWindow -FilePath '${process.execPath.replaceAll("'", "''")}' -ArgumentList 'worker.cjs',$PID; exit 0`, {
    detail: '用户主动停止；未能确认全部子进程均已终止',
  })
})

it('日志接收端在背压期间被销毁也能等到终端退出', { skip: process.platform !== 'win32', timeout: 15_000 }, async t => {
  const child = spawnCommandPty(shellCommand(localWorkspaceIO, "[Console]::Write(('x' * 1800000)); Start-Sleep -Seconds 10", 'pipe'), tmpdir())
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
