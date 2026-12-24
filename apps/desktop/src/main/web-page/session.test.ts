import assert from 'node:assert/strict'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it } from 'node:test'
import { AgentSession, SessionStore, createWebFetchTool, localWorkspace } from '@whycode/core'
import { languageModel, modelEntry, toolCallsStream, toolStream } from '../subagent-test-fixture.ts'
import { extractWebPage } from './extract.ts'
import { createWebPageReader } from './reader.ts'

it('中止并行侧对话时只回收未提交步骤新建的网页，已交付的相同副本重开后仍可读取', { timeout: 10_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'whycode-btw-web-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const store = new SessionStore(root)
  const journal = await store.create({ workspace: localWorkspace(null), modelId: 'test:subagent' })
  const url = 'https://example.com/guide'
  const reader = createWebPageReader({
    artifactDirectory: journal.webPageDirectory,
    fetchLinkedMarkdown: async () => assert.fail(),
    importPdfDocument: async () => assert.fail(),
    extractDocument: async document => extractWebPage(document),
    fetchDocument: async (target, signal) => {
      if (target.endsWith('/slow')) {
        return new Promise<never>((_, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true })
        })
      }
      return {
        kind: 'text', requestedUrl: target, finalUrl: target, contentType: 'text/plain',
        text: target + '\n正文'.repeat(300),
      }
    },
  })
  let calls = 0
  const session = new AgentSession({
    model: modelEntry(languageModel(async () => {
      if (++calls === 1) return toolStream('WebFetch', { url }, 'first')
      assert.equal(calls, 2)
      return toolCallsStream([
        { toolName: 'WebFetch', input: { url }, toolCallId: 'repeat' },
        { toolName: 'WebFetch', input: { url: url + '/new', pattern: '正文' }, toolCallId: 'new' },
        { toolName: 'WebFetch', input: { url: url + '/slow' }, toolCallId: 'slow' },
      ])
    })),
    mainTools: [createWebFetchTool(reader)],
    providerConfig: { apiKey: 'test' }, sessionRecorder: journal,
    promptContext: { projectDir: root, osPlatform: process.platform },
    requestApproval: async () => ({ approved: true }), emit: () => {},
  })
  t.after(() => session.dispose())
  session.setPermissionMode('auto')
  const context = await journal.recordBtwInput('btw', '查看文档')
  const pages = new Map<string, string>()
  const outcome = await session.handleBtwMessage(context, {
    emit(event) {
      if (event.type !== 'tool-end' || event.toolUseId === 'slow') return
      pages.set(event.toolUseId, String(event.result))
      if (pages.has('repeat') && pages.has('new')) session.abort()
    },
    onSettled: async result => { await journal.recordBtwResponse(context, result) },
  })
  assert.equal(outcome, 'aborted')
  assert.match(pages.get('first')!, /webfetch:\/\/1、offset=301 /u)
  assert.equal(pages.get('repeat'), pages.get('first'))
  assert.match(pages.get('new')!, /webfetch:\/\/2、offset=21 /u)
  const reopened = await store.open(journal.sessionId)
  assert.equal(reopened.latestBtwTurn?.toolSteps?.length, 1)
  assert.equal((await readdir(reopened.webPageDirectory)).length, 1)
  const kept = await reader.fetchPage({ url: 'webfetch://1', limit: 1 }, new AbortController().signal)
  assert.ok(kept.kind === 'page')
  assert.deepEqual(kept.lines, [url])
})
