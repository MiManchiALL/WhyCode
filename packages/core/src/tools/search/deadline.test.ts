import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { tmpdir } from 'node:os'
import { posix } from 'node:path'
import { it } from 'node:test'
import { localWorkspaceIO, type WorkspaceIO } from '../../workspace/io.ts'
import type { WorkspaceProcess } from '../../workspace/process.ts'
import { globTool } from '../list-glob/index.ts'
import { grepTool } from '../grep/index.ts'
import { SEARCH_TIMEOUT_MS, withSearchDeadline } from './deadline.ts'

class SearchProcess extends EventEmitter implements WorkspaceProcess {
  stdin = new PassThrough()
  stdout = new PassThrough()
  stderr = new PassThrough()
  exitCode: number | null = null
  signalCode = null
  stopped = false
  async terminate() {
    this.stopped = true
    this.stdout.end(); this.stderr.end()
    this.emit('close', 143)
    return true
  }
}

for (const [name, output, diagnostic] of [
  ['二进制警告', 'other.ts: binary file matches\n', /other\.ts: binary file matches/],
  ['未换行的超长输出', 'x'.repeat(64 * 1024 + 1), /搜索输出单行超过限制/],
] as const) {
  it(`Grep 遇到${name}时等待进程关闭，再返回原始诊断`, async t => {
    const child = new SearchProcess()
    const events: string[] = []
    child.terminate = async () => {
      events.push('terminate')
      // 终止请求已受理，进程稍后才关闭，期间仍有在途输出。
      setImmediate(() => {
        child.stdout.end('late diagnostic\n')
        child.stderr.end()
        events.push('close')
        child.emit('close', 143)
      })
      return true
    }
    const io: WorkspaceIO = { ...localWorkspaceIO, ripgrep: () => {
      queueMicrotask(() => child.stdout.write(output))
      return child
    } }
    const result = grepTool.execute({ pattern: 'match' }, {
      projectDir: tmpdir(), workspaceIO: io, additionalDirs: [], abortSignal: t.signal,
    })
    await assert.rejects(result.finally(() => events.push('result')), diagnostic)
    assert.deepEqual(events, ['terminate', 'close', 'result'])
  })
}

it('Glob 跳过超过 1 MiB 的已读前缀后仍给出当前页和正确续页位置', async () => {
  const name = (n: number) => String(n).padStart(5, '0') + '-' + 'a'.repeat(210) + '.txt'
  const io: WorkspaceIO = { ...localWorkspaceIO, ripgrep: () => {
    const child = new SearchProcess()
    setImmediate(() => {
      child.stdout.end(Array.from({ length: 6_000 }, (_, n) => name(n)).join('\n'))
      if (!child.stopped) child.emit('close', 0)
    })
    return child
  } }
  const result = await globTool.execute({ pattern: '*.txt', offset: 5_200 }, {
    projectDir: tmpdir(), workspaceIO: io, additionalDirs: [], abortSignal: new AbortController().signal,
  })
  const rows = result.data.split('\n')
  const continuation = rows.pop()
  assert.ok(Buffer.byteLength(result.data) <= 32 * 1024)
  assert.ok(rows.length > 0 && rows.length < 200)
  assert.deepEqual(rows, Array.from({ length: rows.length }, (_, n) => name(5_200 + n)))
  assert.equal(continuation, `[用 offset=${5_200 + rows.length} 继续]`)
})

for (const tool of [globTool, grepTool]) {
  it(`${tool.name} 整次执行超时会停止远端进程并返回错误，后续搜索仍可用`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const parent = new AbortController()
    const child = new SearchProcess()
    let started!: () => void
    const ready = new Promise<void>(resolve => { started = resolve })
    const io: WorkspaceIO = {
      ...localWorkspaceIO, path: posix, platform: 'linux', identity: 'ssh:test',
      fs: {
        ...localWorkspaceIO.fs, realpath: async path => path,
        stat: async () => ({ size: 0, mode: 0, isDirectory: () => true, isFile: () => false, isSymbolicLink: () => false }),
        readdir: async () => assert.fail('远端搜索不能遍历 SFTP 目录'),
        readFile: async () => assert.fail('远端搜索不能下载源文件'),
      },
      ripgrep: () => { started(); return child },
    }
    const ctx = { workspaceIO: io, projectDir: '/project', additionalDirs: [], abortSignal: parent.signal }
    const result = tool.execute({ pattern: 'needle' }, ctx)
    await ready
    t.mock.timers.tick(SEARCH_TIMEOUT_MS)
    assert.deepEqual(await result, { data: '搜索超时（30 秒）；请缩小搜索目录或匹配范围后重试', isError: true })
    assert.equal(child.stopped, true)
    assert.equal(parent.signal.aborted, false)

    io.ripgrep = () => {
      const next = new SearchProcess()
      setImmediate(() => { next.stdout.end(); next.stderr.end(); next.emit('close', 1) })
      return next
    }
    assert.equal((await tool.execute({ pattern: 'needle' }, ctx)).isError, false)
  })
}

it('路径检查和无进程回退也受同一个总超时约束', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let release!: () => void
  const io = { ...localWorkspaceIO, fs: { ...localWorkspaceIO.fs, realpath: async (path: string) => {
    await new Promise<void>(resolve => { release = resolve }); return path
  } } }
  const result = globTool.execute({ pattern: '*.ts' }, { workspaceIO: io, projectDir: '/project', additionalDirs: [], abortSignal: new AbortController().signal })
  t.mock.timers.tick(SEARCH_TIMEOUT_MS)
  assert.equal((await result).isError, true)
  release()
})

it('用户停止和搜索超时保持不同语义', async () => {
  const parent = new AbortController()
  const reason = new Error('用户停止')
  const result = withSearchDeadline({ projectDir: '.', additionalDirs: [], abortSignal: parent.signal }, async () => {
    parent.abort(reason)
    return { data: '', isError: false }
  })
  await assert.rejects(result, reason)
})
