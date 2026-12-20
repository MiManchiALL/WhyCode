import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { checkToolPermission } from '../../permissions/engine.ts'
import { createPermissionContext } from '../../permissions/types.ts'
import { localWorkspaceIO } from '../../workspace/io.ts'
import { validateToolInput } from '../tool.ts'
import { CommandSessionManager, createCommandTools } from '../background-command/index.ts'
import { runCommandTool, scanCommandPaths } from './index.ts'
import { readCommandOutputResult } from './output-result.ts'

const delay = (ms: number) => new Promise((resolveDelay) => setTimeout(resolveDelay, ms))

function failAfter(ms: number, message = 'RunCommand 未及时返回'): Promise<never> {
  return new Promise((_, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms)
    timer.unref()
  })
}

function isProcessRunning(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function forceKill(pid: number): Promise<void> {
  if (!isProcessRunning(pid)) return
  if (process.platform === 'win32') {
    const killer = spawn('taskkill.exe', ['/pid', String(pid), '/t', '/f'], {
      stdio: 'ignore',
      windowsHide: true,
    })
    await once(killer, 'close')
    return
  }
  process.kill(pid, 'SIGKILL')
}

function nodeCommand(script: string): string {
  // Windows PowerShell 5.1 会剥掉原生参数中的嵌套引号，测试脚本先编码再传递。
  const encoded = Buffer.from(script, 'utf8').toString('base64')
  const runner = 'eval(Buffer.from(process.argv[1],process.argv[2]).toString())'
  if (process.platform === 'win32') {
    const executable = process.execPath.replaceAll("'", "''")
    return `& '${executable}' -e '${runner}' '${encoded}' base64`
  }
  const executable = process.execPath.replaceAll("'", "'\\''")
  return `'${executable}' -e '${runner}' '${encoded}' base64`
}

function descendantCommand(): string {
  return nodeCommand('console.log(process.pid); setInterval(() => {}, 1000)')
}

describe('RunCommand 路径扫描', () => {
  it('输出路径字面量不触发共享目录限制，真实访问和复合命令仍检查', {
    skip: process.platform !== 'win32',
  }, async () => {
    const context = createPermissionContext(process.cwd())
    context.mode = 'auto'
    const permission = (command: string, cwd?: string) => checkToolPermission(runCommandTool, { command, cwd }, context)
    const output = "Write-Output '//example.com/path'"
    assert.equal((await permission(output)).behavior, 'allow')
    assert.equal((await permission('echo "\\\\nas\\share\\file"')).behavior, 'allow')
    assert.equal((await permission(output, '//example.com/path')).behavior, 'deny')
    for (const command of [
      "Get-Content '//example.com/path'",
      output + ' | Get-Content',
      "Write-Host 'ok' > '//example.com/path'",
      "Write-Output \"$(Get-Content '//example.com/path')\"",
    ]) {
      assert.equal((await permission(command)).behavior, 'deny', command)
    }
    context.mode = 'default'
    assert.equal((await permission(output)).behavior, 'ask')
  })

  it('识别带引号的长路径、网络共享和裸路径，忽略网址', () => {
    const command = 'Get-Item "\\\\?\\C:\\Long Name\\file", \\\\nas\\share\\file, "//nas/team files/a"; echo https://example.org/a'
    assert.deepEqual(scanCommandPaths(command), [
      '\\\\?\\C:\\Long Name\\file', '//nas/team files/a', '\\\\nas\\share\\file',
    ])
  })

  it('路径过滤正则中的反斜杠和分支不构成共享路径，同条命令中的真实路径仍要检查', () => {
    const filter = String.raw`Where-Object { $_.FullName -notmatch '\\(cache|\.git|build)(\\|$)' }`
    assert.deepEqual(scanCommandPaths(filter), [])
    assert.deepEqual(scanCommandPaths(String.raw`$path -imatch "\\(cache|\.git)(\\|$)"`), [])
    assert.deepEqual(scanCommandPaths(String.raw`$path -creplace "\\(cache|\.git)\\$", ''`), [])
    assert.deepEqual(scanCommandPaths(String.raw`Get-Item '\\docs|archive\path'`), [String.raw`\\docs|archive\path`])
    assert.deepEqual(scanCommandPaths(String.raw`Get-ChildItem 'C:\work' | ${filter} | Out-File '\\nas\team files\result'`),
      [String.raw`C:\work`, String.raw`\\nas\team files\result`])
    assert.deepEqual(scanCommandPaths(String.raw`Write-Output -match '\\nas\share\file' | Get-Content`),
      [String.raw`\\nas\share\file`])
    const dynamic = String.raw`\\$(Write-Output nas | Select-Object -First 1)\share\file`
    assert.deepEqual(scanCommandPaths(`Get-Content "${dynamic}"`), [dynamic])
    assert.deepEqual(scanCommandPaths('Get-Content "//docs|archive/path"', 'powershell', false), ['//docs|archive/path'])
  })

  it('识别 PowerShell 环境变量展开后的项目外路径', () => {
    const name = 'WHYCODE_TEST_HOME'
    const previous = process.env[name]
    process.env[name] = 'C:\\Users\\WhyCode Test'
    try {
      const paths = scanCommandPaths(
        'Set-Content -Path "$env:WHYCODE_TEST_HOME\\Desktop\\hello.txt" -Value hello',
      )

      assert.deepEqual(paths, ['C:\\Users\\WhyCode Test\\Desktop\\hello.txt'])
    } finally {
      if (previous === undefined) delete process.env[name]
      else process.env[name] = previous
    }
  })

  it('环境变量赋值与路径列表不误报数据流，单个路径仍需检查', { skip: process.platform !== 'win32' }, async () => {
    const context = createPermissionContext(process.cwd())
    context.mode = 'auto'
    const permission = (command: string) => checkToolPermission(runCommandTool, { command }, context)
    const key = 'WHYCODE_TEST_SEARCH_PATH'
    const previous = process.env[key]
    try {
      process.env[key] = 'C:\\Windows;D:\\Tools'
      assert.deepEqual(scanCommandPaths('Write-Output "$env:WHYCODE_TEST_SEARCH_PATH"'), [])
      assert.equal((await permission('Write-Output $env:WHYCODE_TEST_SEARCH_PATH')).behavior, 'allow')
      process.env[key] = 'C:\\dir;name\\file:stream'
      assert.deepEqual(scanCommandPaths("$env:WHYCODE_TEST_SEARCH_PATH = 'value'"), [])
      assert.equal((await permission('Get-Content $env:WHYCODE_TEST_SEARCH_PATH')).behavior, 'deny')
      assert.equal((await permission("$env:Path = Get-Content 'C:\\folder\\file:stream'")).behavior, 'deny')
      assert.equal((await permission("Get-Content 'C:\\folder\\file' -Stream sample")).behavior, 'allow')
    } finally {
      if (previous === undefined) delete process.env[key]
      else process.env[key] = previous
    }
  })
})

describe('RunCommand 模型契约', () => {
  it('只在普通会话的统一入口暴露后台参数', async () => {
    const foreground = await validateToolInput(runCommandTool, {
      command: 'echo ok',
      runInBackground: true,
    })
    assert.equal(foreground.success, false)

    const mainTool = createCommandTools(new CommandSessionManager('unused'), 'session').runCommand
    assert.match(mainTool.prompt, /前台等待 2 分钟.*自动转入后台/)
    assert.doesNotMatch(runCommandTool.prompt, /转入后台|ManageCommand/)
    for (const tool of [runCommandTool, mainTool]) {
      for (const input of [{ command: '  \t\n' }, { command: 'echo ok', workdir: 'sub' }]) {
        assert.equal((await validateToolInput(tool, input)).success, false)
      }
      const script = '  echo ok\n'
      const parsed = await validateToolInput(tool, { command: script, cwd: 'sub' })
      assert.ok(parsed.success)
      assert.equal(parsed.value.command, script)
    }
    const main = await validateToolInput(mainTool, {
      command: 'echo ok',
      runInBackground: true,
    })
    assert.equal(main.success, true)
    if (main.success) {
      assert.equal(main.value.runInBackground, true)
    }

    const invalid = await validateToolInput(mainTool, {
      command: 'echo ok', runInBackground: true, wakeOnCompletion: true,
    })
    assert.equal(invalid.success, false)
    assert.match(mainTool.prompt, /后台命令自然完成或失败后会通知你/)
  })
})

describe('RunCommand 中止', () => {
  for (const reason of ['user-cancel', 'process-interruption'] as const) {
    it(`停止时终止命令进程树并返回实际原因：${reason}`, async () => {
      const abortController = new AbortController()
      let progress = ''
      let descendantPid: number | null = null
      const aborted = once(abortController.signal, 'abort')

      const execution = runCommandTool.execute(
        { command: descendantCommand(), timeoutMs: 30_000 },
        {
          projectDir: process.cwd(),
          additionalDirs: [],
          abortSignal: abortController.signal,
          onProgress(output) {
            progress += output
            const match = progress.match(/\b(\d+)\b/)
            if (!match || abortController.signal.aborted) return
            descendantPid = Number(match[1])
            abortController.abort(reason)
          },
        },
      )

      try {
        // 启动 Shell 和后代进程的耗时不属于中止延迟。收到 PID 后再考核停止期限。
        await Promise.race([execution, aborted, failAfter(15_000, '命令未及时输出后代进程 PID')])
        const result = await Promise.race([
          execution,
          failAfter(4_000),
        ])

        assert.equal(result.isError, true)
        if (reason === 'user-cancel') assert.match(result.data, /用户已停止/)
        else {
          assert.match(result.data, /应用关闭或进程中断/)
          assert.doesNotMatch(result.data, /用户/)
        }
        assert.match(result.data, /结果未知/)
        assert.ok(descendantPid, '命令应输出后代进程 PID')
        await delay(100)
        assert.equal(isProcessRunning(descendantPid), false, '中止后不应残留后代进程')
      } finally {
        abortController.abort('test-cleanup')
        if (descendantPid) await forceKill(descendantPid)
      }
    })
  }
})

describe('RunCommand 结果', () => {
  it('Windows 命令默认使用 UTF-8 的 WSL 诊断并尊重已有设置', { skip: process.platform !== 'win32' }, async t => {
    const previous = process.env.WSL_UTF8
    try {
      for (const value of [undefined, '0']) {
        if (value === undefined) delete process.env.WSL_UTF8
        else process.env.WSL_UTF8 = value
        const ctx = { projectDir: process.cwd(), additionalDirs: [], abortSignal: t.signal }
        const result = await runCommandTool.execute({ command: 'Write-Output $env:WSL_UTF8' }, ctx)
        assert.equal(result.data.trim(), value ?? '1')
        if (localWorkspaceIO.commandShells?.bash) {
          const bash = await runCommandTool.execute({ shell: 'bash', command: 'printenv WSL_UTF8' }, ctx)
          assert.equal(bash.data.trim(), value ?? '1')
        }
      }
    } finally {
      if (previous === undefined) delete process.env.WSL_UTF8
      else process.env.WSL_UTF8 = previous
    }
  })

  it('启动失败时区分工作目录缺失和误传文件', async t => {
    const projectDir = await mkdtemp(join(tmpdir(), 'whycode-run-command-cwd-'))
    t.after(() => rm(projectDir, { recursive: true, force: true }))
    const ctx = { projectDir, additionalDirs: [], abortSignal: new AbortController().signal }
    for (const [cwd, reason] of [['missing', /工作目录不存在/], [import.meta.filename, /cwd 必须指向目录/]] as const) {
      const result = await runCommandTool.execute({ command: 'echo ok', cwd }, ctx)
      assert.ok(result.isError)
      assert.match(result.data, reason)
    }
  })

  it('真实命令的长日志可读取中间内容，停止后返回已关闭的完整日志', async () => {
    const root = await mkdtemp(join(tmpdir(), 'whycode-run-command-log-'))
    const abort = new AbortController()
    let progressTail = ''
    const expected = Array.from({ length: 4000 }, (_, i) => `line-${i}: 中文😀`).join('\n') + '\n'
    try {
      const result = await runCommandTool.execute({ command: nodeCommand(
        "process.stdout.write(Array.from({length:4000}, (_, i) => `line-${i}: 中文😀`).join(String.fromCharCode(10)) + String.fromCharCode(10)); console.log('OUTPUT-READY'); setInterval(() => {}, 1000)",
      ) }, {
        projectDir: root, scratchDirectory: root, additionalDirs: [root], abortSignal: abort.signal,
        onProgress(text) {
          progressTail = (progressTail + text).slice(-64)
          if (progressTail.includes('OUTPUT-READY')) abort.abort('user-cancel')
        },
      })
      assert.equal(result.isError, true)
      const saved = readCommandOutputResult(result.data)!
      assert.ok(saved, result.data)
      assert.ok(saved.fullOutputPath, result.data)
      assert.match(saved.diagnostic!, /用户已停止/)
      const full = (await readFile(saved.fullOutputPath, 'utf8')).replaceAll('\r\n', '\n')
      assert.equal(full, expected + 'OUTPUT-READY\n')
      assert.match(full, /line-2000: 中文😀/)
      assert.doesNotMatch(saved.output, /�/)
      assert.match(saved.output, /line-3999: 中文😀/)
    } finally {
      abort.abort('test-cleanup')
      await rm(root, { recursive: true, force: true })
    }
  })

  it('关闭 stdin，让等待输入结束的命令立即收到 EOF', async () => {
    const abortController = new AbortController()
    const execution = runCommandTool.execute(
      {
        command: nodeCommand(
          'process.stdin.resume(); process.stdin.on("end", () => console.log("stdin-closed"))',
        ),
        timeoutMs: 30_000,
      },
      {
        projectDir: process.cwd(),
        additionalDirs: [],
        abortSignal: abortController.signal,
      },
    )

    try {
      const result = await Promise.race([
        execution,
        failAfter(4_000, 'RunCommand 没有向等待输入的命令发送 EOF'),
      ])
      assert.equal(result.isError, false, result.data)
      assert.match(result.data, /stdin-closed/)
    } finally {
      abortController.abort('test-cleanup')
    }
  })

  it('Windows 前台命令也在启动前报告编码后超长', { skip: process.platform !== 'win32' }, async () => {
    const result = await runCommandTool.execute({ command: 'a'.repeat(13_000) }, {
      projectDir: process.cwd(), additionalDirs: [], abortSignal: new AbortController().signal,
    })
    assert.ok(result.isError)
    assert.match(result.data, /命令行长度限制.*脚本保存到文件/)
  })

  it('Windows PowerShell 交互提示快速失败而不是等待命令超时', {
    skip: process.platform !== 'win32',
  }, async () => {
    const result = await Promise.race([
      runCommandTool.execute(
        { command: "Read-Host 'confirm'", timeoutMs: 30_000 },
        {
          projectDir: process.cwd(),
          additionalDirs: [],
          abortSignal: new AbortController().signal,
        },
      ),
      failAfter(8_000, 'PowerShell 交互提示没有快速失败'),
    ])

    assert.equal(result.isError, true)
    assert.match(result.data, /NonInteractive|ReadHostCommand/)
    assert.doesNotMatch(result.data, /命令超时/)
  })

  it('没有 stdout 时明确区分命令成功和失败', async () => {
    const context = {
      projectDir: process.cwd(),
      additionalDirs: [],
      abortSignal: new AbortController().signal,
    }
    const success = await runCommandTool.execute(
      { command: nodeCommand('void 0') },
      context,
    )
    const failure = await runCommandTool.execute(
      { command: nodeCommand('process.exit(2)') },
      context,
    )

    assert.equal(success.isError, false)
    assert.equal(success.data, '（命令成功，无标准输出）')
    assert.equal(failure.isError, true)
    assert.match(failure.data, /\[退出码 2\]/)
    assert.doesNotMatch(failure.data, /命令成功/)

    if (process.platform === 'win32') {
      const cmdletFailure = await runCommandTool.execute(
        {
          command: `${nodeCommand('process.exit(0)')}; Get-Item -LiteralPath 'whycode-missing-command-result' -ErrorAction SilentlyContinue`,
        },
        context,
      )
      assert.equal(cmdletFailure.isError, true)
      assert.match(cmdletFailure.data, /\[退出码 1\]/)
    }
  })
})
