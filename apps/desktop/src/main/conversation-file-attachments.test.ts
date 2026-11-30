import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it } from 'node:test'
import {
  AgentSession, localWorkspace, referenceLocalFiles, restoreMissingUploads, SessionStore, uploadedFiles, uploadFileAttachments,
  type CoreEvent, type SessionJournal,
} from '@whycode/core'
import { uploadedFilePath, fileStorageName } from '@whycode/core/file-attachments'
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

it('本地附件只传原路径和元数据，工具读写项目外原件，Fork 和删除会话保留原路径', async t => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'whycode-file-input-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const project = join(root, 'project')
  await mkdir(project)
  const store = new SessionStore(join(root, 'journals'))
  const journal = await store.create({ workspace: localWorkspace(project), modelId: 'test:subagent' })
  const scratch = new SessionScratchManager(join(root, 'scratch'))
  const firstScratch = await scratch.ensure(journal.sessionId)
  const source = join(root, '数据.txt')
  const body = 'CANARY_1437\n下一行'
  await writeFile(source, body)
  const prepared = await prepareUserMessageAttachments({
    command: { type: 'user-message', text: '', fileAttachments: [{ kind: 'path', path: source }] },
    journal, pdfProcessor, abortSignal: signal, imageInputMode: 'none', modelDisplayName: 'text',
  })
  const file = prepared.fileAttachments[0]!
  assert.equal(file.kind, 'local')
  assert.equal(file.path, source)
  assert.equal(prepared.rollbackUploads, undefined)
  await assert.rejects(stat(join(journal.attachmentDirectory, fileStorageName(file))), { code: 'ENOENT' })
  assert.deepEqual(await readdir(firstScratch.mainDirectory), [])
  await writeFile(source, 'LIVE_CONTENT')

  let calls = 0
  let turnId = ''
  const expected = '附件\n' + JSON.stringify({ name: file.name, byteLength: Buffer.byteLength(body), path: source })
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
      assert.deepEqual(parts.filter(part => part.type === 'text' && part.text.startsWith('附件')), [{ type: 'text', text: expected }])
      assert.ok(!JSON.stringify(prompt).includes('CANARY_1437'))
      return toolStream('ReadFile', { path: source }, 'read-original')
    }
    if (calls === 2) {
      assert.match(JSON.stringify(prompt), /LIVE_CONTENT/)
      return toolStream('WriteFile', { path: source, content: '模型修改了原件' }, 'write-original')
    }
    return finalStream('收到。')
  })
  session.setPermissionMode('auto')
  const id = randomUUID()
  await journal.recordUserInputWithId(id, '', true, [], [], [], [], undefined, undefined, undefined, [file])
  assert.equal(await session.handleUserMessage('', false, [], id, [], [], 'native', undefined, [file]), 'completed')
  assert.equal(calls, 3)
  assert.equal(await readFile(source, 'utf8'), '模型修改了原件')
  assert.equal(journal.metadataSnapshot.title, file.name)
  await journal.recordViewEvents([{ type: 'core-event', event: { type: 'work-finished', durationMs: 1, outcome: 'completed', forkTurnId: turnId } }])
  const second = join(root, '工具.exe')
  await writeFile(second, Buffer.from([0, 4, 255]))
  const later = await referenceLocalFiles([second])
  await journal.recordUserInput('之后的消息', true, [], [], [], undefined, later)
  const moved = join(root, '已移动.txt')
  await rename(source, moved)
  const cold = await store.open(journal.sessionId)
  assert.equal(cold.initialFileAttachments.length, 2)
  const fork = await store.fork(cold, turnId, scratch.rootDirectory)
  const forkScratch = await scratch.snapshot(journal.sessionId, fork.sessionId)
  assert.deepEqual(fork.initialFileAttachments, [file])
  await assert.rejects(stat(join(fork.attachmentDirectory, fileStorageName(file))), { code: 'ENOENT' })
  const followup = openAgent(fork, forkScratch, async ({ prompt }) => {
    const parts = prompt.flatMap(message => message.role === 'user' ? message.content : [])
    assert.ok(parts.some(part => part.type === 'text' && part.text === expected))
    return finalStream('继续。')
  })
  assert.equal(await followup.handleUserMessage('继续'), 'completed')
  assert.equal(await store.delete(journal.sessionId), true)
  assert.equal(await readFile(moved, 'utf8'), '模型修改了原件')
  assert.deepEqual(await readFile(second), Buffer.from([0, 4, 255]))
})

it('队列取回保留原路径和新旧文件顺序，只能使用所选输入的附件', async t => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'whycode-restored-files-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const store = new SessionStore(join(root, 'sessions'))
  const journal = await store.create({ workspace: localWorkspace(root), modelId: 'test:text' })
  const settings = { journal, pdfProcessor, abortSignal: signal, imageInputMode: 'none' as const, modelDisplayName: 'text' }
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
  await writeFile(doc, '原文件已更新')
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
  const restored = next.fileAttachments[1]!
  assert.equal(restored.kind, 'local')
  assert.equal(restored.path, doc)
  assert.equal(await readFile(restored.path, 'utf8'), '原文件已更新')
  assert.equal(next.importedFiles, false)
})

it('SSH 用 SFTP 将同名文件分别传到远端，取消传输时回收同批原件和副本', async t => {
  const env = await sshFixture(t, 'protocol')
  await env.connections.connect(env.id, env.fingerprint)
  const host = env.connections.host(env.id)
  await host.io.fs.mkdir(`${env.project}/.git`)
  const store = new SessionStore(join(env.root, 'journals'))
  const journal = await store.create({ workspace: { mode: 'ssh', target: host.target, label: '测试', workingDirectory: env.project }, modelId: 'test:text' })
  const remoteScratch = sshScratchPaths(host.home, journal.sessionId)
  const scratch = remoteScratch.mainDirectory
  const target = { directory: journal.attachmentDirectory, scratch, io: host.io }
  const name = '测试 数据.xlsx'
  const source = join(env.root, name)
  const other = join(env.root, 'project', name)
  const bytes = Buffer.from([0x50, 0x4b, 3, 4, 0, 255])
  await writeFile(source, bytes)
  await writeFile(other, '')
  const progress: number[] = []
  const settings = { journal, pdfProcessor, abortSignal: signal, imageInputMode: 'none' as const, modelDisplayName: 'text',
    command: { type: 'user-message' as const, text: '', fileAttachments: [source, other].map(path => ({ kind: 'path' as const, path })) } }
  await assert.rejects(prepareUserMessageAttachments(settings), /远端附件目录/)
  const prepared = await prepareUserMessageAttachments({ ...settings, uploadTarget: target, onFileProgress: (_path, percent) => progress.push(percent) })
  const files = uploadedFiles(prepared.fileAttachments)
  await journal.recordUserInput('', true, [], [], [], undefined, files)
  await prepared.rollbackUploads!(journal.initialFileAttachments)
  assert.deepEqual(files.map(file => file.byteLength), [bytes.length, 0])
  assert.deepEqual(progress.filter(percent => percent === 100), [100, 100])
  const first = uploadedFilePath(scratch, files[0]!)
  const second = uploadedFilePath(scratch, files[1]!)
  assert.ok(first.startsWith(host.home + '/.cache/whycode-scratch/'))
  assert.notEqual(first, second)
  assert.deepEqual(await host.io.fs.readFile(first), bytes)
  assert.ok((await host.io.fs.stat(first)).mode & 0o200)
  let calls = 0
  const errors: string[] = []
  const session = new AgentSession({
    model: modelEntry(languageModel(async ({ prompt }) => {
      if (++calls > 1) return finalStream('已修改。')
      const parts = prompt.flatMap(message => message.role === 'user' ? message.content : [])
      const expected = ['附件', JSON.stringify({ name, byteLength: bytes.length, path: first }),
        JSON.stringify({ name, byteLength: 0, path: second })].join('\n')
      assert.deepEqual(parts.filter(part => part.type === 'text' && part.text.startsWith('附件')), [{ type: 'text', text: expected }])
      return toolStream('WriteFile', { path: first, content: '远端编辑' })
    })),
    providerConfig: { apiKey: 'test' }, workspaceIO: host.io,
    promptContext: { osPlatform: 'linux', homeDir: host.home, projectDir: env.project, scratch: { rootDir: remoteScratch.rootDirectory, workingDir: scratch } },
    requestApproval: async () => ({ approved: false }), emit: event => { if (event.type === 'error') errors.push(event.message) },
  })
  session.setPermissionMode('acceptEdits')
  assert.equal(await session.handleUserMessage('', false, [], undefined, [], [], 'native', undefined, files), 'completed', errors.join('\n'))
  assert.equal(calls, 2)
  assert.deepEqual(await readFile(source), bytes)
  await host.io.fs.rm(second, { force: false })
  await restoreMissingUploads(target, uploadedFiles((await store.open(journal.sessionId)).initialFileAttachments), signal)
  assert.equal(await host.io.fs.readFile(first, 'utf8'), '远端编辑')
  assert.deepEqual(await host.io.fs.readFile(second), Buffer.alloc(0))

  const large = join(env.root, 'data.zip')
  await writeFile(large, Buffer.alloc(512 * 1024, 7))
  const controller = new AbortController()
  await assert.rejects(uploadFileAttachments([source, large], target, controller.signal, (path, percent) => {
    if (path === large && percent > 0) controller.abort()
  }), { name: 'AbortError' })
  assert.deepEqual((await readdir(target.directory)).sort(), files.map(fileStorageName).sort())
  assert.deepEqual((await host.io.fs.readdir(scratch + '/attachments', { withFileTypes: true })).map(entry => entry.name).sort(), files.map(file => file.id).sort())
  await writeFile(join(target.directory, fileStorageName(files[0]!)), Buffer.alloc(bytes.length))
  await assert.rejects(store.open(journal.sessionId), /附件原件内容不匹配/)
})
