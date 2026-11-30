import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it } from 'node:test'
import {
  AgentSession, BUILTIN_TOOLS, importFileAttachments, localWorkspace, localWorkspaceIO, restoreFileCopies, SessionStore,
  type CoreEvent, type SessionJournal,
} from '@whycode/core'
import { fileCopyPath, fileStorageName } from '@whycode/core/file-attachments'
import { SessionScratchManager } from './session-scratch.ts'
import { sshFixture } from './ssh/ssh-test-fixture.ts'
import { sshScratchPaths } from './ssh/workspaces.ts'
import { finalStream, languageModel, modelEntry, toolStream } from './subagent-test-fixture.ts'
import { prepareUserMessageAttachments } from './user-message-attachments.ts'

const signal = new AbortController().signal
const pdfProcessor = {
  async inspect(): Promise<never> { throw new Error('普通文件不应调用 PDF 处理器') },
  async readPages(): Promise<never> { throw new Error('普通文件不应调用 PDF 处理器') },
}

it('只发送文件时模型收到三个字段，ReadFile 能读副本，Fork 只继承回复边界之前的附件', async t => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'whycode-file-input-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const project = join(root, 'project')
  await mkdir(project)
  const store = new SessionStore(join(root, 'journals'))
  const journal = await store.create({ workspace: localWorkspace(project), modelId: 'test:subagent' })
  const scratch = new SessionScratchManager(join(root, 'scratch'))
  const firstScratch = await scratch.ensure(journal.sessionId)
  const target = { directory: journal.attachmentDirectory, scratch: firstScratch.mainDirectory, io: localWorkspaceIO }
  const source = join(root, '数据.txt')
  const body = 'CANARY_1437\n下一行'
  await writeFile(source, body)
  const prepared = await prepareUserMessageAttachments({
    command: { type: 'user-message', text: '', fileAttachments: [{ kind: 'path', path: source }] },
    journal, pdfProcessor, fileTarget: target, abortSignal: signal, imageInputMode: 'none', modelDisplayName: 'text',
  })
  const file = prepared.fileAttachments[0]!
  await rename(source, join(root, '已移动.txt'))
  const copy = fileCopyPath(join, target.scratch, file)
  assert.equal(await readFile(copy, 'utf8'), body)
  assert.equal((await stat(copy)).mode & 0o222, 0)
  const write = BUILTIN_TOOLS.find(tool => tool.name === 'WriteFile')!
  await assert.rejects(write.execute({ path: copy, content: '覆盖' }, {
    projectDir: project, additionalDirs: [target.scratch], scratchDirectory: target.scratch, abortSignal: signal,
  }), /只读副本/)

  let calls = 0
  let turnId = ''
  const expected = (path: string) => '附件（只读）\n' + JSON.stringify({ name: file.name, byteLength: Buffer.byteLength(body), path })
  const openAgent = (recorder: SessionJournal, paths: typeof firstScratch, response: Parameters<typeof languageModel>[0]) =>
    new AgentSession({
      model: modelEntry(languageModel(response)), providerConfig: { apiKey: 'test' }, sessionRecorder: recorder,
      promptContext: { osPlatform: process.platform, projectDir: project, scratch: { rootDir: paths.rootDirectory, workingDir: paths.mainDirectory } },
      requestApproval: async () => ({ approved: false }),
      emit: (event: CoreEvent) => { if (event.type === 'turn-start') turnId = event.turnId },
    })
  const session = openAgent(journal, firstScratch, async ({ prompt }) => {
    if (++calls === 1) {
      const parts = prompt.flatMap(message => message.role === 'user' ? message.content : [])
      assert.deepEqual(parts.filter(part => part.type === 'text' && part.text.includes('附件（只读）')), [{ type: 'text', text: expected(copy) }])
      assert.ok(!JSON.stringify(prompt).includes('CANARY_1437'))
      return toolStream('ReadFile', { path: copy })
    }
    assert.match(JSON.stringify(prompt), /CANARY_1437/)
    return finalStream('收到。')
  })
  const id = randomUUID()
  await journal.recordUserInputWithId(id, '', true, [], [], [], [], undefined, undefined, undefined, [file])
  assert.equal(await session.handleUserMessage('', false, [], id, [], [], 'native', undefined, [file]), 'completed')
  assert.equal(calls, 2)
  assert.equal(journal.metadataSnapshot.title, file.name)
  await journal.recordViewEvents([{ type: 'core-event', event: { type: 'work-finished', durationMs: 1, outcome: 'completed', forkTurnId: turnId } }])
  const second = join(root, '不继承.zip')
  await writeFile(second, Buffer.from([0, 4, 255]))
  const later = await importFileAttachments([second], target, signal)
  await journal.recordUserInput('之后的消息', true, [], [], [], undefined, later.files)
  const cold = await store.open(journal.sessionId)
  assert.equal(cold.initialFileAttachments.length, 2)
  const fork = await store.fork(cold, turnId, scratch.rootDirectory)
  const forkScratch = await scratch.snapshot(journal.sessionId, fork.sessionId)
  assert.deepEqual(fork.initialFileAttachments, [file])
  assert.deepEqual(await readdir(fork.attachmentDirectory), [fileStorageName(file)])
  const forkTarget = { directory: fork.attachmentDirectory, scratch: forkScratch.mainDirectory, io: localWorkspaceIO }
  await restoreFileCopies(forkTarget, fork.initialFileAttachments, signal)
  assert.deepEqual(await readdir(join(forkTarget.scratch, 'attachments')), [file.id])
  const forkCopy = fileCopyPath(join, forkTarget.scratch, file)
  assert.equal(await readFile(forkCopy, 'utf8'), body)
  const followup = openAgent(fork, forkScratch, async ({ prompt }) => {
    const parts = prompt.flatMap(message => message.role === 'user' ? message.content : [])
    assert.ok(parts.some(part => part.type === 'text' && part.text === expected(forkCopy)))
    return finalStream('继续。')
  })
  assert.equal(await followup.handleUserMessage('继续'), 'completed')
  await writeFile(join(journal.attachmentDirectory, fileStorageName(file)), Buffer.alloc(file.byteLength))
  await assert.rejects(store.open(journal.sessionId), /附件原件内容不匹配/)
})

it('从队列取回文件后使用既有副本，仅允许所选输入的附件，并保留新旧文件顺序', async t => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'whycode-restored-files-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const store = new SessionStore(join(root, 'sessions'))
  const journal = await store.create({ workspace: localWorkspace(root), modelId: 'test:text' })
  const fileTarget = { scratch: join(root, 'Main'), io: localWorkspaceIO }
  const settings = { journal, pdfProcessor, fileTarget, abortSignal: signal, imageInputMode: 'none' as const, modelDisplayName: 'text' }
  const doc = join(root, '说明.docx')
  await writeFile(doc, '发送时的内容')
  const first = await prepareUserMessageAttachments({ ...settings,
    command: { type: 'user-message', text: '', fileAttachments: [{ kind: 'path', path: doc }] },
  })
  const file = first.fileAttachments[0]!
  const inputId = randomUUID()
  await journal.recordUserInputWithId(inputId, '', false, [], [], [], [], undefined, undefined, undefined, [file])
  await assert.rejects(journal.recordUserInput('冲突', false, [], [], [], undefined, [{ ...file, name: '其他.docx' }]), /元数据冲突/)
  await journal.markUserInputsRestored([inputId])
  await first.rollbackFileCopies!([file])
  await rm(doc)
  const reopened = await store.open(journal.sessionId)
  assert.deepEqual(reopened.pendingUserInputs[0]?.fileAttachments, [file])
  const stored = { kind: 'stored' as const, attachmentId: file.id }
  const addStored = { type: 'user-message' as const, text: '', fileAttachments: [stored] }
  await assert.rejects(prepareUserMessageAttachments({ ...settings, journal: reopened, command: addStored }), /不属于所选输入/)
  const extra = join(root, '报告.pptx')
  await writeFile(extra, '新附件')
  const next = await prepareUserMessageAttachments({ ...settings, journal: reopened, command: {
    ...addStored, restoredInputIds: [inputId], fileAttachments: [{ kind: 'path', path: extra }, stored],
  } })
  assert.deepEqual(next.fileAttachments.map(attachment => attachment.name), ['报告.pptx', '说明.docx'])
  assert.equal(await readFile(fileCopyPath(join, fileTarget.scratch, next.fileAttachments[1]!), 'utf8'), '发送时的内容')
  await next.rollbackFileCopies!([file])
  assert.deepEqual(await readdir(journal.attachmentDirectory), [fileStorageName(file)])
})

it('SSH 用 SFTP 将同名文件分别传到远端，取消传输时回收同批原件和副本', async t => {
  const env = await sshFixture(t, 'protocol')
  await env.connections.connect(env.id, env.fingerprint)
  const host = env.connections.host(env.id)
  const scratch = sshScratchPaths(host.home, randomUUID()).mainDirectory
  const target = { directory: join(env.root, 'journals'), scratch, io: host.io }
  const name = '测试 数据.xlsx'
  const source = join(env.root, name)
  const other = join(env.root, 'project', name)
  const bytes = Buffer.from([0x50, 0x4b, 3, 4, 0, 255])
  await writeFile(source, bytes)
  await writeFile(other, '')
  const progress: number[] = []
  const { files } = await importFileAttachments([source, other], target, signal, (_path, percent) => progress.push(percent))
  assert.deepEqual(files.map(file => file.byteLength), [bytes.length, 0])
  assert.deepEqual(progress.filter(percent => percent === 100), [100, 100])
  const first = fileCopyPath(host.io.path.join, scratch, files[0]!)
  const second = fileCopyPath(host.io.path.join, scratch, files[1]!)
  assert.ok(first.startsWith(host.home + '/.cache/whycode-scratch/'))
  assert.notEqual(first, second)
  assert.deepEqual(await host.io.fs.readFile(first), bytes)
  assert.equal((await host.io.fs.stat(first)).mode & 0o222, 0)
  await restoreFileCopies(target, files, signal)
  await host.io.fs.chmod(first, 0o600)
  await host.io.fs.writeFile(first, '短')
  await restoreFileCopies(target, files, signal)
  assert.deepEqual(await host.io.fs.readFile(first), bytes)

  const large = join(env.root, 'data.zip')
  await writeFile(large, Buffer.alloc(512 * 1024, 7))
  const controller = new AbortController()
  await assert.rejects(importFileAttachments([source, large], target, controller.signal, (path, percent) => {
    if (path === large && percent > 0) controller.abort()
  }), { name: 'AbortError' })
  assert.deepEqual((await readdir(target.directory)).sort(), files.map(fileStorageName).sort())
  assert.deepEqual((await host.io.fs.readdir(scratch + '/attachments', { withFileTypes: true })).map(entry => entry.name).sort(), files.map(file => file.id).sort())
})
