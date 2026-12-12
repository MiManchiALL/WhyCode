import assert from 'node:assert/strict'
import { appendFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it, type TestContext } from 'node:test'
import { modelMessageSchema, type ModelMessage } from 'ai'
import { localWorkspace } from '../workspace/types.ts'
import { getSessionPaths } from './metadata.ts'
import { sessionModelMessageSchema } from './model-message.ts'
import { SessionStore } from './store.ts'
import { SessionCorruptError } from './types.ts'

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'whycode-transcript-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const store = new SessionStore(root)
  const journal = await store.create({ workspace: localWorkspace(null), modelId: 'test:model' })
  return { store, journal, path: getSessionPaths(root, journal.sessionId).transcript }
}

it('持久化按角色校验与 SDK 保留相同的消息内容，拒绝错配角色和损坏的工具结果', () => {
  const call = { type: 'tool-call', toolName: 'ReadFile', toolCallId: 'a', input: { path: 'a.txt' } } as const
  const result = { type: 'tool-result', toolName: 'ReadFile', toolCallId: 'a', output: { type: 'text', value: '内容' } } as const
  const samples = {
    system: { role: 'system', content: '系统指令' },
    user: { role: 'user', content: [{ type: 'text', text: '检查' }] },
    assistant: { role: 'assistant', content: [{ type: 'reasoning', text: '读取文件' }, call] },
    tool: { role: 'tool', content: [result], providerOptions: { test: { stamp: 1 } } },
  } satisfies Record<ModelMessage['role'], ModelMessage>
  for (const message of Object.values(samples)) {
    assert.deepEqual(sessionModelMessageSchema.parse(message), modelMessageSchema.parse(message))
  }
  for (const message of [
    { role: 'invalid', content: '消息' },
    { role: 'user', content: [call] },
    { role: 'tool', content: [{ ...result, output: { type: 'text', value: 42 } }] },
  ]) {
    assert.equal(modelMessageSchema.safeParse(message).success, false)
    assert.equal(sessionModelMessageSchema.safeParse(message).success, false)
  }
})

it('重复展示文本只写引用，压缩和 Fork 后保留原消息、可见尾部、正文分块和时间线', async t => {
  const { store, journal, path } = await fixture(t)
  await journal.recordUserInput('检查', true)
  await journal.recordTurnStart('t', [{ role: 'user', content: '检查' }])
  const output = '开始\n' + '内容😀\u2028'.repeat(20_000) + '\n结尾'
  await journal.recordStep('t', [{ role: 'assistant', content: [
    { type: 'tool-call', toolCallId: 'a', toolName: 'ReadFile', input: {} },
  ] }])
  await journal.recordStep('t', [{ role: 'tool', content: [
    { type: 'tool-result', toolCallId: 'a', toolName: 'ReadFile', output: { type: 'text', value: output } },
  ] }])
  await journal.recordViewEvents([
    { type: 'core-event', event: { type: 'tool-start', toolUseId: 'a', toolName: 'ReadFile', input: {} } },
    { type: 'core-event', event: { type: 'tool-end', toolUseId: 'a', isError: false, result: output } },
  ])
  const reasoning = '核对细节'.repeat(200)
  const text = '最终答复\n'.repeat(2_000)
  await journal.recordStep('t', [{ role: 'assistant', content: [
    { type: 'reasoning', text: reasoning }, { type: 'text', text },
  ] }])
  await journal.recordViewEvents([
    { type: 'core-event', event: { type: 'thinking-delta', text: reasoning } },
    { type: 'core-event', event: { type: 'text-delta', text, textBlock: 1 } },
  ])
  await journal.recordTurnEnd('t', 'completed')
  await journal.recordViewEvents([{ type: 'core-event', event: {
    type: 'work-finished', durationMs: 12, outcome: 'completed', forkTurnId: 't',
  } }])
  const messages = journal.initialMessages
  const raw = await readFile(path, 'utf8')
  assert.equal(raw.match(/"textFrom"/g)?.length, 3)
  assert.match(raw, /"deflate"/)
  assert.ok(Buffer.byteLength(raw) < Buffer.byteLength(output) / 2)
  const reopened = await store.open(journal.sessionId)
  assert.deepEqual(reopened.initialMessages, messages)
  assert.deepEqual(reopened.initialViewEvents, journal.initialViewEvents)
  assert.deepEqual(reopened.initialViewEventTimestamps, journal.initialViewEventTimestamps)
  await reopened.recordSnapshot('compact', [{ role: 'user', content: '摘要' }])
  const fork = await store.fork(reopened, 't')
  const restored = await store.open(fork.sessionId)
  assert.deepEqual(restored.initialMessages, messages)
  assert.deepEqual(restored.initialViewEvents, journal.initialViewEvents)
})

it('展示内容不同则独立保存，错误结果的引用不能指向其他调用', async t => {
  const { store, journal, path } = await fixture(t)
  const result = '文件不可读'.repeat(100)
  await journal.recordTurnStart('t', [{ role: 'user', content: '打开' }])
  await journal.recordStep('t', [{ role: 'tool', content: [
    { type: 'tool-result', toolCallId: 'a', toolName: 'ReadFile', output: { type: 'error-text', value: result } },
  ] }])
  await journal.recordViewEvents([
    { type: 'core-event', event: { type: 'tool-end', toolUseId: 'a', isError: true, result } },
    { type: 'core-event', event: { type: 'tool-end', toolUseId: 'b', isError: true, result } },
    { type: 'core-event', event: { type: 'text-delta', text: '单独显示的内容' } },
  ])
  const raw = await readFile(path, 'utf8')
  assert.equal(raw.match(/"textFrom"/g)?.length, 1)
  assert.deepEqual((await store.open(journal.sessionId)).initialViewEvents, journal.initialViewEvents)
  const broken = raw.replace('"toolUseId":"a"', '"toolUseId":"b"')
  await writeFile(path, broken)
  await assert.rejects(store.open(journal.sessionId), SessionCorruptError)
  assert.equal(await readFile(path, 'utf8'), broken)
})

it('并发提交按入队顺序写稳，展示批次只引用本批之前仍保留的消息', async t => {
  const { store, journal, path } = await fixture(t)
  const parts = Array.from({ length: 33 }, (_, i) => ({ type: 'text' as const, text: String(i).padEnd(500, '字') }))
  const first = parts[0]!.text
  const last = parts.at(-1)!.text
  await journal.recordTurnStart('t', [{ role: 'user', content: '检查' }])
  await Promise.all([
    journal.recordStep('t', [{ role: 'assistant', content: parts }]),
    journal.recordViewEvents([
      { type: 'core-event', event: { type: 'text-delta', text: first } },
      { type: 'core-event', event: { type: 'text-delta', text: last } },
    ]),
    journal.recordViewEvents([{ type: 'core-event', event: { type: 'text-delta', text: last } }]),
  ])
  const raw = await readFile(path, 'utf8')
  assert.equal(raw.match(/"textFrom"/g)?.length, 1)
  assert.ok(raw.includes(first))
  assert.ok(raw.includes(last))
  const reopened = await store.open(journal.sessionId)
  assert.deepEqual(reopened.initialMessages, journal.initialMessages)
  assert.deepEqual(reopened.initialViewEvents, journal.initialViewEvents)
})

it('UTF-8 字符跨读取块时只修剪未写完的末行，按原字节保留完整记录', async t => {
  const { store, journal, path } = await fixture(t)
  await journal.recordUserInput('🌍中文\u2029末尾', true)
  const raw = await readFile(path, 'utf8')
  const padding = 128 * 1024 - 1 - Buffer.byteLength(raw.slice(0, raw.indexOf('🌍')))
  const prefix = raw.replace('\n', '\n' + ' '.repeat(padding))
  await writeFile(path, prefix)
  await appendFile(path, Buffer.from('{"text":"未完').subarray(0, -1))
  const reopened = await store.open(journal.sessionId)
  assert.deepEqual(reopened.initialViewEvents, journal.initialViewEvents)
  assert.equal(await readFile(path, 'utf8'), prefix)
})

it('压缩记录含非法 Base64 字符或第二条压缩流时拒绝恢复，保留原文件', async t => {
  const { store, journal, path } = await fixture(t)
  await journal.recordUserInput('测试压缩记录'.repeat(2_000), true)
  const raw = await readFile(path, 'utf8')
  const encoded = /"deflate":"([^"]+)"/.exec(raw)?.[1]
  assert.ok(encoded)
  const bytes = Buffer.from(encoded, 'base64')
  for (const damaged of [
    raw.replace(encoded, encoded.slice(0, 4) + '!' + encoded.slice(4)),
    raw.replace(encoded, Buffer.concat([bytes, bytes]).toString('base64')),
  ]) {
    await writeFile(path, damaged)
    await assert.rejects(store.open(journal.sessionId), SessionCorruptError)
    assert.equal(await readFile(path, 'utf8'), damaged)
  }
})

it('已换行的坏 JSON 和完整但解压失败的末行拒绝打开，不当作崩溃残片删除', async t => {
  const { store, journal, path } = await fixture(t)
  const raw = await readFile(path, 'utf8')
  for (const suffix of ['{bad\n', '{"deflate":"eJw="}']) {
    await writeFile(path, raw + suffix)
    await assert.rejects(store.open(journal.sessionId), SessionCorruptError)
    assert.equal(await readFile(path, 'utf8'), raw + suffix)
  }
})
