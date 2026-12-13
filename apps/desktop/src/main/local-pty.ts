import { EventEmitter } from 'node:events'
import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import { PassThrough, Writable } from 'node:stream'
import type { IPty } from 'node-pty'
import { powerShellCommandArgs, type WorkspaceProcess } from '@whycode/core'
import { TERMINAL_MAX_COLS } from '../shared/terminal.ts'

/** 用户终端和后台命令只共用本机启动配置，分别持有独立的伪终端。 */
export async function spawnTerminalPty(cwd: string, command?: string): Promise<IPty> {
  const { spawn } = await import('node-pty')
  const windows = process.platform === 'win32'
  const userTerminal = command === undefined
  const shell = windows
    ? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    : userTerminal ? process.env.SHELL || '/bin/sh' : '/bin/sh'
  const args = windows
    ? userTerminal ? ['-NoLogo', '-NoProfile'] : powerShellCommandArgs(command)
    : userTerminal ? [] : ['-c', command]
  // node-pty 在创建进程前就开通管道。Windows 工作目录无效时原生启动会抛错，留下未释放的 worker。
  if (!(await stat(cwd)).isDirectory()) throw new Error(`cwd 必须指向目录：${cwd}`)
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
  signalCode: NodeJS.Signals | null = null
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
        if (!this.stdout.write(chunk)) pty.pause()
      })
      this.stdout.on('drain', () => this.pty?.resume())
      const exit = pty.onExit(({ exitCode }) => {
        data.dispose()
        exit.dispose()
        this.pty = undefined
        this.finish(exitCode)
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
    this.emit('close', code)
  }

  async terminate(): Promise<boolean> {
    await this.opening
    this.pty?.kill()
    return true
  }
}

export function spawnCommandPty(command: string, cwd: string): WorkspaceProcess {
  return new CommandPty(command, cwd)
}
