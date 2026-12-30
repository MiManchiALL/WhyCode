import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { access, cp, mkdir, readFile, readdir, symlink, writeFile } from 'node:fs/promises'
import { join, posix } from 'node:path'
import { it, type TestContext } from 'node:test'
import { AgentSession, CheckpointManager, SessionStore, SkillCatalogService, createReadFileTool, createSkillTool, inspectLatestTurnEdit,
  type PdfProcessor, type ToolContext, type WorkspaceIO } from '@whycode/core'
import { skillToolIds } from '@whycode/core/skills'
import { readBoundedWorkspaceFile } from '../../../../../packages/core/src/workspace/read.ts'
import { sshFixture } from './ssh-test-fixture.ts'
import { WorkspaceFiles } from '../workspace-files.ts'
import { languageModel, modelEntry, finalStream, toolStream } from '../subagent-test-fixture.ts'

async function withWorkspace(t: TestContext, run: (env: Awaited<ReturnType<typeof sshFixture>>, io: WorkspaceIO, ctx: ToolContext) => Promise<void>) {
  const env = await sshFixture(t)
  await env.store.trust(env.id, env.fingerprint)
  await writeFile(join(env.root, 'project/.git'), 'fixture')
  await env.connections.withFiles(env.id, async fs => {
    const io: WorkspaceIO = { identity: 'fixture-ssh', path: posix, platform: 'linux', fs }
    await run(env, io, { workspaceIO: io, projectDir: env.project, additionalDirs: [], abortSignal: new AbortController().signal })
  })
}

it('SSH Markdown 预览从文档所在目录通过 SFTP 读取配图', async t => {
  await withWorkspace(t, async (env, io) => {
    const docs = join(env.root, 'project', 'docs')
    await mkdir(join(docs, 'img'), { recursive: true })
    await writeFile(join(docs, 'README.md'), '![标志](img/logo.svg)')
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="12"/>'
    await writeFile(join(docs, 'img', 'logo.svg'), svg)
    const files = new WorkspaceFiles()
    const view = await files.open(1, { kind: 'file', runtimeId: 'test', path: env.project + '/docs/README.md' }, env.project, () => {}, io)
    try {
      assert.ok(view.kind === 'file' && view.remote && view.url)
      const response = await files.response(new Request(new URL('img/logo.svg', view.url)))
      assert.equal(response.headers.get('content-type'), 'image/svg+xml')
      assert.equal(await response.text(), svg)
      assert.equal((await files.response(new Request(new URL('img/missing.svg', view.url)))).status, 404)
    } finally { files.close(1, view.id) }
  })
})

it('SSH 会话按模型收到的行列提示续读超长文本', async t => {
  await withWorkspace(t, async (env, io) => {
    const path = 'records.txt'
    await writeFile(join(env.root, 'project', path), `首行\r\n${'中😀'.repeat(32_000)}行尾标记\r\n末行`)
    let calls = 0
    const session = new AgentSession({
      workspaceIO: io, promptContext: { projectDir: env.project, osPlatform: 'linux' },
      providerConfig: { apiKey: 'test' }, emit: () => {}, requestApproval: async () => ({ approved: true }),
      model: modelEntry(languageModel(async ({ prompt }) => {
        calls++
        if (calls === 1) return toolStream('ReadFile', { path, offset: 1, limit: 2 }, 'read-page')
        const result = JSON.stringify(prompt.findLast(message => message.role === 'tool')?.content)
        if (calls === 2) {
          assert.match(result, /首行/)
          const line = /offset=(\d+)/u.exec(result)
          assert.ok(line)
          return toolStream('ReadFile', { path, offset: Number(line[1]), limit: 1 }, 'read-long-line')
        }
        if (calls === 3) {
          const cursor = /offset=(\d+), column=(\d+)/u.exec(result)
          assert.ok(cursor)
          return toolStream('ReadFile', { path, offset: Number(cursor[1]), column: Number(cursor[2]) }, 'read-fragment')
        }
        assert.match(result, /行尾标记/)
        assert.match(result, /末行/)
        return finalStream('已读到末行')
      })),
    })
    try {
      assert.equal(await session.handleUserMessage('读取 records.txt'), 'completed')
      assert.equal(calls, 4)
    } finally {
      await session.dispose()
    }
  })
})

it('SSH Skill 从项目与两个远端用户目录发现、选择和读取资源，同名来源独立且等长修改立即更新', async t => {
  await withWorkspace(t, async (env, io, ctx) => {
    const root = join(env.root, 'project/.agents/skills/review')
    await mkdir(root, { recursive: true })
    const content = '---\nname: review\ndescription: Review remote code\n---\nFirst instruction.'
    await writeFile(join(root, 'SKILL.md'), content)
    await writeFile(join(root, 'notes.md'), 'Remote reference')
    for (const base of ['.whycode', '.agents']) {
      const userRoot = join(env.root, base, 'skills/review')
      await mkdir(userRoot, { recursive: true })
      await writeFile(join(userRoot, 'SKILL.md'), content)
      await writeFile(join(userRoot, 'notes.md'), `${base} remote reference`)
    }
    const catalog = new SkillCatalogService({ homeDir: env.remoteRoot, workspaceIO: io })
    const snapshot = await catalog.snapshot(env.project)
    assert.deepEqual(snapshot.entries.map(skill => skill.path), [
      `${env.project}/.agents/skills/review/SKILL.md`,
      `${env.remoteRoot}/.whycode/skills/review/SKILL.md`,
      `${env.remoteRoot}/.agents/skills/review/SKILL.md`,
    ])
    assert.equal(new Set(snapshot.entries.map(skill => skill.id)).size, 3)
    const skill = snapshot.entries[0]!
    assert.equal(skill.path, `${env.project}/.agents/skills/review/SKILL.md`)
    assert.equal((await catalog.activate({ id: skill.id, path: skill.path }, env.project)).content, content)
    const otherHost = new SkillCatalogService({ homeDir: env.remoteRoot, workspaceIO: { ...io, identity: 'another-server' } })
    assert.notEqual((await otherHost.list(env.project)).skills[0]!.id, skill.id)
    await assert.rejects(otherHost.activate({ id: skill.id, path: skill.path }, env.project), /不属于当前工作区/)
    const tool = createSkillTool(snapshot)
    const ids = skillToolIds(snapshot.entries)
    const skillId = ids.get(skill.id)!
    assert.match(skillId, /^review@[0-9a-f]{4,}$/u)
    for (const userSkill of snapshot.entries.slice(1)) {
      assert.equal(userSkill.scope, 'user')
      assert.equal((await catalog.activate({ id: userSkill.id, path: userSkill.path }, env.project)).content, content)
      const reference = await tool.execute({ skillId: ids.get(userSkill.id)!, resourcePath: 'notes.md' }, ctx)
      assert.equal(reference.isError, false)
      assert.match(reference.data, /remote reference/)
    }
    assert.match((await tool.execute({ skillId, resourcePath: 'notes.md' }, ctx)).data, /Remote reference/)
    assert.equal((await tool.execute({ skillId, resourcePath: '../notes.md' }, ctx)).isError, true)
    await symlink(join(env.root, 'project'), join(root, 'escape'), process.platform === 'win32' ? 'junction' : 'dir')
    assert.equal((await tool.execute({ skillId, resourcePath: 'escape/.git' }, ctx)).isError, true)
    await writeFile(join(root, 'SKILL.md'), content.replace('First', 'Other'))
    assert.match((await catalog.snapshot(env.project)).entries[0]!.content, /Other instruction/)
    assert.match(snapshot.entries[0]!.content, /First instruction/)
  })
})

it('SSH 图片和 PDF 通过 SFTP 读取、由本机处理；读取失败和取消释放临时文件', async t => {
  await withWorkspace(t, async (env, io, ctx) => {
    const sessionId = randomUUID()
    const attachmentDirectory = join(env.root, 'attachments')
    const jpeg = Buffer.from('/9j/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAAEAAQDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAf/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFAEBAAAAAAAAAAAAAAAAAAAAAP/EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/AL+AD//Z', 'base64')
    await writeFile(join(env.root, 'project/photo.jpg'), jpeg)
    const image = createReadFileTool({ image: { attachmentDirectory, sessionId } })
    const result = await image.execute(image.inputSchema.parse({ path: 'photo.jpg' }), ctx)
    assert.equal(result.isError, false)
    assert.equal(result.attachments?.[0]?.name, 'photo.jpg')
    assert.deepEqual(await readFile(join(attachmentDirectory, result.attachments![0]!.storageName)), jpeg)
    await assert.rejects(image.execute(image.inputSchema.parse({ path: '../identity' }), ctx), /超出允许范围/)
    await assert.rejects(readBoundedWorkspaceFile(`${env.project}/photo.jpg`, 1, io), /超过/)
    const abort = new AbortController(); abort.abort()
    await assert.rejects(readBoundedWorkspaceFile(`${env.project}/photo.jpg`, jpeg.length, io, abort.signal), /abort/i)

    await writeFile(join(env.root, 'project/report.pdf'), '%PDF fixture')
    let staged = ''
    let fail = false
    const processor: PdfProcessor = {
      inspect: async () => ({ pageCount: 1, byteLength: 12 }),
      readPages: async path => {
        staged = path
        assert.notEqual(path, `${env.project}/report.pdf`)
        assert.equal(await readFile(path, 'utf8'), '%PDF fixture')
        if (fail) throw new Error('invalid PDF')
        return { mode: 'text', pageCount: 1, pages: [{ pageNumber: 1, text: 'Remote PDF content' }] }
      },
    }
    const pdf = createReadFileTool({ pdf: { attachmentDirectory, sessionId, processor, supportsVisual: false, resolveAttachment: () => null } })
    const input = pdf.inputSchema.parse({ path: 'report.pdf' ,})
    assert.match((await pdf.execute(input, ctx)).data, /Remote PDF content/)
    await assert.rejects(access(staged), { code: 'ENOENT' })
    fail = true
    await assert.rejects(pdf.execute(input, ctx), /invalid PDF/)
    await assert.rejects(access(staged), { code: 'ENOENT' })
  })
})

it('SSH 历史支持编辑和冲突保护，Fork 重定位 POSIX 临时文件与检查点，保存到本机不改变服务器文件', async t => {
  await withWorkspace(t, async (env, io) => {
    const store = new SessionStore(join(env.root, 'sessions'))
    const workspace = { mode: 'ssh' as const, target: io.identity, label: 'fixture', home: env.remoteRoot, workingDirectory: env.project }
    const journal = await store.create({ workspace, modelId: 'test:subagent' })
    const scratchParent = `${env.remoteRoot}/scratch`
    const scratch = `${scratchParent}/${journal.sessionId}`
    await io.fs.mkdir(`${scratch}/Main`, { recursive: true })
    const file = `${scratch}/Main/report.txt`
    await io.fs.writeFile(file, 'before')
    const id = randomUUID()
    await journal.recordUserInputWithId(id, 'original question', true)
    await journal.recordTurnStart('turn', [{ role: 'user', content: 'original question' }], [], id)
    await journal.recordViewEvents([{ type: 'core-event', event: { type: 'turn-start', turnId: 'turn' } }])
    const checkpoints = new CheckpointManager({ sessionId: journal.sessionId, sessionDir: journal.checkpointDirectory, workspaceIO: io })
    const prepared = await checkpoints.prepare('write', 'turn', { kind: 'exact-files', paths: [file] })
    await io.fs.writeFile(file, 'after')
    await checkpoints.finalize(prepared!)
    await journal.recordStep('turn', [{ role: 'assistant', content: 'original answer' }])
    await journal.recordTurnEnd('turn', 'completed')
    await journal.recordViewEvents([{ type: 'core-event', event: { type: 'work-finished', durationMs: 1, outcome: 'completed', forkTurnId: 'turn' } }])

    const fork = await store.fork(journal, 'turn', scratchParent)
    const forkScratch = `${scratchParent}/${fork.sessionId}`
    // 这个 SFTP 夹具在宿主目录准备分支内容；Linux 组件的服务器内复制另有真实 SSH 用例。
    await cp(join(env.root, 'scratch', journal.sessionId), join(env.root, 'scratch', fork.sessionId), { recursive: true })
    const forkCheckpoints = new CheckpointManager({ sessionId: fork.sessionId, sessionDir: fork.checkpointDirectory, workspaceIO: io })
    assert.equal((await forkCheckpoints.restore('write', 'files')).ok, true)
    assert.equal(await io.fs.readFile(`${forkScratch}/Main/report.txt`, 'utf8'), 'before')
    assert.equal(await io.fs.readFile(file, 'utf8'), 'after')
    await assert.rejects(io.fs.mkdir(forkScratch))

    assert.deepEqual(await inspectLatestTurnEdit(await store.open(journal.sessionId), 'turn'), {
      hasFileChanges: true, hasUntrackedEffects: false,
    })

    const session = new AgentSession({ model: modelEntry(languageModel(async () => finalStream('edited answer'))), providerConfig: { apiKey: 'test' },
      workspaceIO: io, sessionRecorder: journal, promptContext: { projectDir: env.project, osPlatform: 'linux' },
      requestApproval: async () => ({ approved: true }), emit: () => {},
    })
    assert.deepEqual(await session.inspectLatestTurnEdit('turn'), { hasFileChanges: true, hasUntrackedEffects: false })
    await io.fs.writeFile(file, 'external change')
    await assert.rejects(session.prepareLatestTurnEdit('turn', 'edited question', true), /已拒绝覆盖/)
    assert.match(JSON.stringify(journal.initialMessages), /original answer/)
    await io.fs.writeFile(file, 'after')
    await session.prepareLatestTurnEdit('turn', 'edited question', true)
    assert.equal(await io.fs.readFile(file, 'utf8'), 'before')
    assert.doesNotMatch(JSON.stringify(journal.initialMessages), /original answer/)
    await session.dispose()

    const files = new WorkspaceFiles()
    const view = await files.open(1, { runtimeId: 'test', kind: 'file', path: file }, env.project, () => {}, io)
    const destination = join(env.root, 'download.txt')
    await writeFile(destination, 'old local content')
    await files.save(1, view.id, destination)
    assert.equal(await readFile(destination, 'utf8'), 'before')
    assert.equal(await io.fs.readFile(file, 'utf8'), 'before')
    await assert.rejects(files.save(2, view.id, destination), /已关闭/)
    files.close(1, view.id)
    await assert.rejects(files.save(1, view.id, destination), /已关闭/)
    assert.ok(!(await readdir(env.root)).some(name => name.endsWith('.download')))
  })
})
