import assert from 'node:assert/strict'
import { once } from 'node:events'
import { readFile, unlink } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { it } from 'node:test'
import { AgentSession, SessionStore, type CoreEvent } from '@whycode/core'
import { DesktopSessionRuntime } from '../desktop-session-runtime.ts'
import { finalStream, languageModel, modelEntry, toolStream } from '../subagent-test-fixture.ts'
import { SshConnections } from './connections.ts'
import { SshWorkspaces } from './workspaces.ts'
import { sshFixture } from './ssh-test-fixture.ts'

it('单机 SSH 冷恢复和主动断开可以继续对话，只有请求文件时才报告未连接', { timeout: 60_000 }, async t => {
  const env = await sshFixture(t, 'protocol')
  await env.store.trust(env.id, env.fingerprint)
  const store = new SessionStore(join(env.root, 'sessions'))
  const workspace = {
    mode: 'ssh' as const, label: '计算节点', home: env.remoteRoot, workingDirectory: env.project,
    target: await env.connections.verifiedTarget(env.id),
  }
  const journal = await store.create({ workspace, modelId: 'test:subagent' })
  const runtime = new DesktopSessionRuntime({ workspace, modelId: null, emit: () => {} })
  runtime.journal = await store.open(journal.sessionId)
  const workspaces = new SshWorkspaces(env.connections)
  workspaces.describe(runtime)
  const ssh = runtime.ssh!.agent()
  const events: CoreEvent[] = []
  let steps = 0
  const agent = new AgentSession({
    ssh, sessionRecorder: runtime.journal, workspaceIO: runtime.workspaceIO,
    promptContext: { osPlatform: 'linux', projectDir: env.project },
    providerConfig: { apiKey: 'test' }, emit: event => events.push(event), requestApproval: async () => ({ approved: false }),
    model: modelEntry(languageModel(async ({ tools }) => {
      assert.doesNotMatch(JSON.stringify(tools), /ListServers|"server"/u)
      if (++steps === 2) return toolStream('ReadFile', { path: 'README.md' })
      return finalStream('继续讨论已有结果')
    })),
  })
  t.after(() => agent.dispose())
  assert.equal(await agent.handleUserMessage('解释之前的结果'), 'completed')
  assert.equal(await agent.handleUserMessage('读取文件'), 'completed')
  const end = events.find(event => event.type === 'tool-end')
  assert.ok(end?.isError)
  assert.equal(end.result, '服务器 计算节点 当前未连接，本次操作未执行。请等待用户重新连接。')
  assert.equal(env.commands.length, 0)

  const signal = new AbortController().signal
  const connecting = env.connections.connect(env.id)
  await assert.rejects(ssh.prepare(workspace, signal), /当前未连接/)
  await connecting
  const host = env.connections.host(env.id)
  const closed = once(host.client, 'close')
  host.client.end()
  await closed
  assert.equal(env.connections.status(env.id), 'interrupted')
  const executable = join(env.root, '.cache/whycode-remote', basename(host.executable))
  await unlink(executable)
  assert.equal(await agent.handleUserMessage('先不访问服务器'), 'completed')
  assert.equal(env.connections.status(env.id), 'interrupted')
  await ssh.prepare(workspace, signal)
  assert.deepEqual(await readFile(executable), await readFile(join(env.connections.resources, 'whycode-remote-linux-x64')))
  assert.equal(env.connections.status(env.id), 'connected')

  env.connections.disconnect(env.id)
  await assert.rejects(ssh.prepare(workspace, signal), /当前未连接/)
  const restarted = new SshWorkspaces(new SshConnections(env.store, join(env.root, 'resources')))
  const cold = new DesktopSessionRuntime({ workspace, modelId: null, emit: () => {} })
  restarted.describe(cold)
  await assert.rejects(cold.ssh!.agent().prepare(workspace, signal), /当前未连接/)
  await env.connections.remove(env.id)
  assert.equal(await agent.handleUserMessage('继续对话'), 'completed')
  await assert.rejects(ssh.prepare(workspace, signal), /当前未连接/)
})
