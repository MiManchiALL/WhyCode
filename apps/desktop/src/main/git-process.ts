import { spawn } from 'node:child_process'
import { stopWorkspaceProcess, type WorkspaceIO, type WorkspaceProcess } from '@whycode/core'
import { quoteShell } from './ssh/provision.ts'

const DEFAULT_TIMEOUT_MS = 30_000
const DEFAULT_OUTPUT_LIMIT = 1024 * 1024
const GIT_NOT_FOUND_MARKER = '\nwhycode:git-not-found\n'

export class GitNotFoundError extends Error {
  constructor(options?: ErrorOptions) {
    super('未检测到 Git，未安装或不在 PATH 中', options)
    this.name = 'GitNotFoundError'
  }
}

export interface GitCommandResult {
  code: number | null
  stdout: string
  stderr: string
  outputTruncated: boolean
  timedOut: boolean
}

export interface GitWorkspaceIO extends WorkspaceIO {
  spawnGit?: (args: readonly string[], cwd: string, env: string[]) => WorkspaceProcess
}

export interface GitCommandOptions {
  timeoutMs?: number
  outputLimit?: number
  readOnly?: boolean
  io?: GitWorkspaceIO
  encoding?: 'utf8' | 'base64'
}

function startGit(workingDirectory: string, args: readonly string[], options: GitCommandOptions) {
  const environment = {
    GIT_TERMINAL_PROMPT: '0', GIT_PAGER: 'cat', PAGER: 'cat', NO_COLOR: '1', LC_ALL: 'C',
    ...(options.readOnly ? { GIT_OPTIONAL_LOCKS: '0' } : {}),
  }
  const { io } = options
  const env = Object.entries(environment).map(([key, value]) => `${key}=${value}`)
  if (io?.spawnGit) return io.spawnGit(args, workingDirectory, env)
  if (io?.spawn) {
    return io.spawn([
      `env ${env.join(' ')} git ${args.map(quoteShell).join(' ')}`,
      'whycode_git_exit=$?',
      `if [ "$whycode_git_exit" -eq 127 ] && ! command -v git >/dev/null 2>&1; then printf '%s' ${quoteShell(GIT_NOT_FOUND_MARKER)} >&2; fi`,
      'exit "$whycode_git_exit"',
    ].join('\n'), workingDirectory)
  }
  return spawn('git', ['-C', workingDirectory, ...args], {
    detached: process.platform !== 'win32',
    env: { ...process.env, ...environment },
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
}

export function runGit(
  workingDirectory: string,
  args: readonly string[],
  options: GitCommandOptions = {},
): Promise<GitCommandResult> {
  const outputLimit = options.outputLimit ?? DEFAULT_OUTPUT_LIMIT
  const remote = Boolean(options.io?.spawnGit || options.io?.spawn)
  const child = startGit(workingDirectory, args, options)
  if ('terminate' in child) child.once('spawn', () => child.stdin.end())

  return new Promise((resolve, reject) => {
    const stdout: Buffer[] = []
    const stderr: Buffer[] = []
    let stdoutBytes = 0
    let stderrBytes = 0
    let outputTruncated = false
    let timedOut = false
    let settled = false

    const append = (target: Buffer[], chunk: Buffer, currentBytes: number): number => {
      const remaining = outputLimit - currentBytes
      if (remaining <= 0) {
        outputTruncated = true
        return currentBytes
      }
      const accepted = chunk.subarray(0, remaining)
      target.push(accepted)
      if (accepted.length < chunk.length) outputTruncated = true
      return currentBytes + accepted.length
    }

    child.stdout.on('data', (chunk: Buffer) => {
      stdoutBytes = append(stdout, chunk, stdoutBytes)
    })
    child.stderr.on('data', (chunk: Buffer) => {
      stderrBytes = append(stderr, chunk, stderrBytes)
    })

    const timer = setTimeout(() => {
      timedOut = true
      void stopWorkspaceProcess(child).catch(() => undefined)
    }, options.timeoutMs ?? DEFAULT_TIMEOUT_MS)
    timer.unref()

    child.once('error', (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(!remote && 'code' in error && error.code === 'ENOENT'
        ? new GitNotFoundError({ cause: error })
        : new Error(`Git 进程启动失败：${error.message}`, { cause: error }))
    })
    child.once('close', (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      const errorOutput = Buffer.concat(stderr).toString('utf8')
      if (remote && !timedOut && code === 127 && errorOutput.endsWith(GIT_NOT_FOUND_MARKER)) {
        reject(new GitNotFoundError({ cause: new Error(errorOutput.slice(0, -GIT_NOT_FOUND_MARKER.length).trim()) }))
        return
      }
      resolve({
        code,
        stdout: Buffer.concat(stdout).toString(options.encoding ?? 'utf8'),
        stderr: errorOutput,
        outputTruncated,
        timedOut,
      })
    })
  })
}

export function requireGitSuccess(result: GitCommandResult, action: string): string {
  if (result.timedOut) throw new Error(`${action}超时`)
  if (result.code !== 0) {
    const detail = result.stderr.trim() || result.stdout.trim() || `退出码 ${result.code ?? '未知'}`
    throw new Error(`${action}失败：${detail}`)
  }
  return result.stdout
}
