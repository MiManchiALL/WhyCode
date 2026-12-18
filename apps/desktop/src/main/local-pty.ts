import { EventEmitter } from 'node:events'
import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import { PassThrough, Writable } from 'node:stream'
import type { IPty } from 'node-pty'
import { COMMAND_TERMINAL_SIZE, terminateWindowsTree, type ShellCommand, type WorkspaceProcess, type WorkspaceStopResult } from '@whycode/core'
import { TERMINAL_MAX_COLS } from '../shared/terminal.ts'

/** 用户终端和后台命令只共用本机启动配置，分别持有独立的伪终端。 */
export async function spawnTerminalPty(cwd: string, command?: ShellCommand): Promise<IPty> {
  const windows = process.platform === 'win32'
  const userTerminal = command === undefined
  const { file, args } = command ?? {
    file: windows ? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
      : process.env.SHELL || '/bin/sh',
    args: windows ? ['-NoLogo', '-NoProfile'] : [],
  }
  // node-pty 在 CreateProcessW 之前开通管道。目录无效或命令过长会使启动抛错，留下未释放的 worker。
  if (!(await stat(cwd)).isDirectory()) throw new Error(`cwd 必须指向目录：${cwd}`)
  const { spawn } = await import('node-pty')
  return spawn(file, args, {
    cwd, ...(userTerminal ? { cols: TERMINAL_MAX_COLS, rows: 24 } : COMMAND_TERMINAL_SIZE), name: 'xterm-256color',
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

  constructor(command: ShellCommand, cwd: string) {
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

  async terminate(): Promise<WorkspaceStopResult> {
    await this.opening
    if (!this.pty) return false
    const { pid } = this.pty
    // taskkill /T 覆盖另开控制台的子进程。根进程仍在或无法确认时保留终端，供原任务重试。
    const treeStopped = process.platform !== 'win32' || await terminateWindowsTree(pid)
    if (!this.pty) return treeStopped
    if (!treeStopped) {
      try {
        process.kill(pid, 0)
        return false
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') return false
      }
    }
    // 关闭 ConPTY 会回收仍附着的后代，无法确认另开控制台的进程已经退出。
    this.pty.kill()
    return treeStopped ? true : 'terminal-only'
  }
}

export function spawnCommandPty(command: ShellCommand, cwd: string): WorkspaceProcess {
  return new CommandPty(command, cwd)
}
