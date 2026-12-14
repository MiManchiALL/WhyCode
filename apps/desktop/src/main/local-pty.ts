import { EventEmitter } from 'node:events'
import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import { PassThrough, Writable } from 'node:stream'
import type { IPty } from 'node-pty'
import { powerShellCommandArgs, terminateWindowsTree, type WorkspaceProcess } from '@whycode/core'
import { TERMINAL_MAX_COLS } from '../shared/terminal.ts'

/** 用户终端和后台命令只共用本机启动配置，分别持有独立的伪终端。 */
export async function spawnTerminalPty(cwd: string, command?: string): Promise<IPty> {
  const windows = process.platform === 'win32'
  const userTerminal = command === undefined
  const shell = windows
    ? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    : userTerminal ? process.env.SHELL || '/bin/sh' : '/bin/sh'
  const args = windows
    ? userTerminal ? ['-NoLogo', '-NoProfile'] : powerShellCommandArgs(command)
    : userTerminal ? [] : ['-c', command]
  // node-pty 在 CreateProcessW 之前开通管道。目录无效或命令过长会使启动抛错，留下未释放的 worker。
  if (!(await stat(cwd)).isDirectory()) throw new Error(`cwd 必须指向目录：${cwd}`)
  if (windows && !userTerminal) {
    // 固定引导程序与 Base64 正文均无双引号。计入空格参数的外层引号、分隔空格及末尾 NUL。
    const length = [shell, ...args].reduce((n, arg) => n + arg.length + 1 + (/[ \t]/.test(arg) ? 2 : 0), 0)
    if (length > 32_767) throw new Error('交互命令超过 Windows 命令行长度限制，请将脚本保存到文件后运行')
  }
  const { spawn } = await import('node-pty')
  return spawn(shell, args, {
    cwd, cols: userTerminal ? TERMINAL_MAX_COLS : 120, rows: userTerminal ? 24 : 30, name: 'xterm-256color',
    env: { ...process.env, TERM: 'xterm-256color',
      ...(userTerminal ? { COLORTERM: 'truecolor' } : { NO_COLOR: '1', PAGER: 'cat', GIT_PAGER: 'cat' }) },
    useConpty: true,
    useConptyDll: true,
  })
}

class CommandPty extends EventEmitter implements WorkspaceProcess {
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  readonly stdin = new Writable({
    write: (data: Buffer, _encoding, done) => {
      if (!this.pty) return done(new Error('交互终端未运行'))
      try {
        this.pty.write(data.toString('utf8'))
      } catch (error) {
        return done(error instanceof Error ? error : new Error(String(error)))
      }
      done()
    },
  })
  exitCode: number | null = null
  signalCode: number | null = null
  private readonly opening: Promise<IPty>
  private pty?: IPty

  constructor(command: string, cwd: string) {
    super()
    this.opening = spawnTerminalPty(cwd, command)
    void this.opening.then(pty => {
      this.pty = pty
      let awaitingDeviceQuery = process.platform === 'win32'
      const data = pty.onData(chunk => {
        // 无 xterm 渲染器代答设备属性时，ConPTY 会停顿约三秒再启动程序。
        if (awaitingDeviceQuery && chunk.includes('\x1b[c')) {
          awaitingDeviceQuery = false
          pty.write('\x1b[?1;2c')
        }
        if (!this.stdout.destroyed && !this.stdout.write(chunk)) pty.pause()
      })
      this.stdout.on('drain', () => this.pty?.resume())
      // 写盘失败后接收端会被销毁，不再发出 drain。ConPTY 仍需排空输出才会交付退出事件。
      this.stdout.once('close', () => this.pty?.resume())
      const exit = pty.onExit(({ exitCode, signal }) => {
        data.dispose()
        exit.dispose()
        this.pty = undefined
        this.signalCode = signal || null
        this.finish(signal ? null : exitCode)
      })
      this.emit('spawn')
    }, error => {
      this.emit('error', error)
      this.finish(null)
    })
  }

  private finish(code: number | null): void {
    this.exitCode = code
    this.stdin.destroy()
    this.stdout.end()
    this.stderr.end()
    this.emit('close', code, this.signalCode)
  }

  async terminate(): Promise<boolean> {
    await this.opening
    if (!this.pty) return false
    // 先保留 Shell 的父子关系，才能停止另开控制台的子进程。失败时管理器可用同一任务重试。
    if (process.platform === 'win32') return terminateWindowsTree(this.pty.pid)
    this.pty.kill()
    return true
  }
}

export function spawnCommandPty(command: string, cwd: string): WorkspaceProcess {
  return new CommandPty(command, cwd)
}
