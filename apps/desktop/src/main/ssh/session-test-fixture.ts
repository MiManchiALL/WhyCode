import { randomUUID } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import {
  AgentSession, createCommandTools, SessionStore, type ApprovalRequest, type CommandSessionManager, type CommandShells, type CoreEvent,
} from '@whycode/core'
import type { SshWorkspace } from '@whycode/core/ssh'
import { DesktopSessionRuntime } from '../desktop-session-runtime.ts'
import { languageModel, modelEntry } from '../subagent-test-fixture.ts'
import { sshFixture } from './ssh-test-fixture.ts'
import { SshWorkspaces } from './workspaces.ts'

export async function sessionServers(t: TestContext, secondShells?: CommandShells) {
  const a = await sshFixture(t, 'protocol')
  const b = await sshFixture(t, 'protocol', secondShells)
  await Promise.all([a, b].map(env => writeFile(join(env.root, 'project/.git'), 'fixture')))
  const peer = await b.store.get(b.id)
  const second = await a.store.save({ ...peer.connection, name: 'rank1', id: undefined, secret: peer.secret })
  await a.connections.connect(a.id, a.fingerprint)
  await a.connections.connect(second.id, b.fingerprint)
  const ssh = new SshWorkspaces(a.connections)
  const first = { ...await ssh.select(a.connections.host(a.id).target, a.project), label: 'rank0' }
  const other = { ...await ssh.select(a.connections.host(second.id).target, b.project), scratchId: randomUUID() }
  const multi = { ...first, additional: [other] }
  const store = new SessionStore(join(a.root, 'sessions'))
  const journal = await store.create({ workspace: first, modelId: 'test:subagent' })
  const events: CoreEvent[] = []
  const approvals: ApprovalRequest[] = []
  function start(stream: Parameters<typeof languageModel>[0], recorder = journal, commands?: CommandSessionManager) {
    const runtime = new DesktopSessionRuntime({ workspace: recorder.metadataSnapshot.workspace, modelId: null, emit: () => {} })
    runtime.journal = recorder
    ssh.describe(runtime)
    const session = new AgentSession({
      ssh: runtime.ssh!.agent(), workspaceIO: runtime.workspaceIO, sessionRecorder: recorder,
      getCommandTools: commands && (() => createCommandTools(commands, recorder.sessionId, runtime.workspaceIO, true)),
      promptContext: { osPlatform: 'linux', projectDir: a.project },
      providerConfig: { apiKey: 'test' }, emit: event => events.push(event),
      requestApproval: async request => { approvals.push(request); return { approved: true, remember: true } },
      model: modelEntry(languageModel(stream)),
    })
    t.after(() => session.dispose())
    return { runtime, session, change: async (workspace: SshWorkspace) => {
      await recorder.updateSshWorkspace(workspace)
    } }
  }
  return { a, b, second, ssh, first, multi, other, store, journal, start, events, approvals }
}
