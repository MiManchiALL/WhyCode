import assert from 'node:assert/strict'
import { it } from 'node:test'
import ssh2 from 'ssh2'
import { BUILTIN_TOOLS, localWorkspaceIO } from '@whycode/core'
import { HostProcess } from './process.ts'

it('停止未确认后，SSH 迟到的启动错误仍由原调用接收，关闭后释放监听器', async t => {
  const client = new ssh2.Client()
  let rejectLaunch!: (error: Error) => void
  t.mock.method(client, 'exec', (_command: string, callback: (error: Error) => void) => {
    rejectLaunch = callback
    return client
  })
  const child = new HostProcess(client, { action: 'command' })
  const abort = new AbortController()
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const result = BUILTIN_TOOLS.find(tool => tool.name === 'RunCommand')!.execute({ command: 'echo ok' }, {
    projectDir: process.cwd(), additionalDirs: [], abortSignal: abort.signal,
    workspaceIO: { ...localWorkspaceIO, spawn: () => child },
  })
  abort.abort('user-cancel')
  t.mock.timers.tick(5000)
  assert.match((await result).data, /未能确认全部子进程均已终止/)
  assert.doesNotThrow(() => rejectLaunch(new Error('SSH channel refused')))
  assert.equal(child.listenerCount('error'), 0)
})
