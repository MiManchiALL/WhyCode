import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it } from 'node:test'
import { estimateMessageTokens } from '../context/tokens.ts'
import type { CoreEvent } from '../events.ts'
import { COMPACT_SYSTEM_PROMPT } from '../prompts/compact.ts'
import { getModelEntry } from '../providers/registry.ts'
import { SessionStore } from '../session/store.ts'
import { localWorkspace } from '../workspace/types.ts'
import { AgentSession, type AgentSessionOptions } from './session.ts'

for (const completionTokens of [undefined, null, 0, 137]) {
  it(`兼容 Chat 返回 completion_tokens=${completionTokens} 时，重开后编辑按保留回复的用量判断压缩`, async t => {
    const directory = await mkdtemp(join(tmpdir(), 'whycode-chat-usage-'))
    t.after(() => rm(directory, { recursive: true, force: true }))
    const model = getModelEntry('mimo:mimo-v2.5')
    const store = new SessionStore(directory)
    const journal = await store.create({ workspace: localWorkspace(directory), modelId: model.id })
    const events: CoreEvent[] = []
    const requests: number[] = []
    let answer = 'x'.repeat(60_000)
    let stopOnStart: (() => void) | undefined
    const options: AgentSessionOptions = {
      model: { ...model, capabilities: { ...model.capabilities, contextWindow: 93_000, maxOutput: 20_000 } },
      sessionRecorder: journal,
      providerConfig: { apiKey: 'test', fetch: async (_url, init) => {
        const usage = events.findLast(event => event.type === 'context-usage')?.usage
        assert.ok(usage)
        requests.push(usage.usedTokens)
        assert.ok(typeof init?.body === 'string')
        const request = JSON.parse(init.body)
        assert.equal(request.stream, true)
        const content = request.messages[0].content === COMPACT_SYSTEM_PROMPT
          ? '<summary>早期工作已完成。</summary>'
          : answer
        const chunk = { choices: [{ index: 0, delta: { content }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 50_000, completion_tokens: completionTokens } }
        return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } })
      } },
      promptContext: { projectDir: directory, osPlatform: 'win32' },
      requestApproval: async () => ({ approved: false }),
      emit: event => {
        events.push(event)
        if (event.type === 'turn-start') stopOnStart?.()
      },
    }
    const session = new AgentSession(options)
    t.after(() => session.dispose())
    assert.equal(await session.handleUserMessage('a'.repeat(24_000)), 'completed')
    const reply = session.captureMessageSnapshot().at(-1)!
    assert.equal(reply.role, 'assistant')

    const inputId = crypto.randomUUID()
    await journal.recordUserInputWithId(inputId, '待编辑的消息', true)
    stopOnStart = () => session.abort()
    assert.equal(await session.handleUserMessage('待编辑的消息', false, [], inputId), 'aborted')
    stopOnStart = undefined
    const start = events.findLast(event => event.type === 'turn-start')!
    await journal.recordViewEvents([{ type: 'core-event', event: start }])
    const reopened = new AgentSession({ ...options, sessionRecorder: await store.open(journal.sessionId) })
    t.after(() => reopened.dispose())

    answer = '完成'
    requests.length = 0
    const edit = await reopened.prepareLatestTurnEdit(start.turnId, '改')
    assert.equal(await edit.startMain(), 'completed')
    const expected = 50_000 + (completionTokens ?? estimateMessageTokens(reply)) + estimateMessageTokens({ role: 'user', content: '改' })
    assert.deepEqual({
      used: requests[0],
      compacted: events.some(event => event.type === 'context-compacted' && event.level === 'full'),
    }, { used: expected, compacted: completionTokens == null })
  })
}
