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
    ? userTerminal ? ['-NoLogo', '-NoProfile'] : powerShellCommandArgs(command, 'pipe', shell)
    : userTerminal ? [] : ['-c', command]
  // node-pty 在 CreateProcessW 之前开通管道。目录无效或命令过长会使启动抛错，留下未释放的 worker。
  if (!(await stat(cwd)).isDirectory()) throw new Error(`cwd 必须指向目录：${cwd}`)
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
    // 先按父子关系回收另开控制台的子进程，再关闭仍有进程附着的终端。
    // 中间进程已退出时，taskkill /T 看不到留在原控制台上的后代。
    // 杀树失败时保留终端和根进程，才能通过原任务 ID 重试。
    if (process.platform === 'win32' && !await terminateWindowsTree(this.pty.pid)) return false
    this.pty?.kill()
    return true
  }
}

export function spawnCommandPty(command: string, cwd: string): WorkspaceProcess {
  return new CommandPty(command, cwd)
}
