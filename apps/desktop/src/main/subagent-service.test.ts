import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { createFixture, deferred, finalStream, listDirStream } from './subagent-test-fixture.ts'
import { SubagentStorage } from './subagent-storage.ts'

describe('子代理激活生命周期', { timeout: 90_000 }, () => {
  it('冷启动独立 transcript，结束即释放，并可用同一稳定 ID 继续', async () => {
    const fixture = await createFixture(['第一次调查完成。', '补充调查完成。'])
    const tools = fixture.service.createTools(
      fixture.runtime,
      fixture.parentJournal,
      fixture.projectDir,
    )

    const launched = await tools[0]!.execute(
      { action: 'spawn', name: 'explore', description: '核对调用链', prompt: '检查调用链并给出证据' },
      fixture.toolContext('turn-1', 'tool-1'),
    )
    assert.equal(launched.isError, false)
    const subagentId = launched.data.match(/subagent_id: (A\d+)/u)?.[1]
    assert.ok(subagentId)
    await fixture.waitForSettlements(1)

    assert.equal(fixture.runtime.busy, false)
    assert.equal(fixture.settlements[0]?.outcome, 'completed')
    assert.equal(fixture.settlements[0]?.parentTurnId, 'turn-1')
    assert.equal(fixture.settlements[0]?.resultText, '第一次调查完成。')
    const pendingTurnState = await fixture.service.turnState(
      fixture.parentJournal.sessionId,
      'turn-1',
    )
    assert.equal(pendingTurnState.activations[0]?.outcome, 'completed')
    assert.equal(pendingTurnState.activations[0]?.settlement, 'pending')
    await fixture.service.markSettlementDelivered(fixture.settlements[0]!, 'turn-1')
    const deliveredTurnState = await fixture.service.turnState(
      fixture.parentJournal.sessionId,
      'turn-1',
    )
    assert.equal(deliveredTurnState.activations[0]?.settlement, 'delivered')
    const firstState = await fixture.service.state(fixture.parentJournal.sessionId)
    assert.equal(subagentId, 'A1')
    assert.equal(fixture.settlements[0]?.subagentId, subagentId)
    assert.equal(pendingTurnState.activations[0]?.subagentId, subagentId)
    const childSessionId = fixture.settlements[0]!.childSessionId
    assert.equal(firstState.subagents[0]?.id, childSessionId)
    assert.ok(!launched.data.includes(childSessionId))
    assert.equal(firstState.subagents[0]?.activationCount, 1)
    assert.equal(firstState.subagents[0]?.status, 'completed')
    assert.equal(firstState.subagents[0]?.description, '核对调用链')
    const listed = await tools[0]!.execute({ action: 'list' }, fixture.toolContext('turn-list', 'tool-list'))
    assert.equal(listed.isError, false)
    assert.deepEqual(JSON.parse(listed.data).subagents, [{
      subagent_id: subagentId,
      description: '核对调用链',
      status: 'completed',
    }])

    const continuations = await Promise.all([
      tools[0]!.execute(
        { action: 'send', subagent_id: subagentId, prompt: '继续核对遗漏的边界' },
        fixture.toolContext('turn-2', 'tool-2'),
      ),
      tools[0]!.execute(
        { action: 'send', subagent_id: subagentId, prompt: '继核对同一个遗漏边界' },
        fixture.toolContext('turn-3', 'tool-3'),
      ),
    ])
    const continued = continuations.find((result) => !result.isError)
    const rejected = continuations.find((result) => result.isError)
    assert.ok(continued)
    assert.ok(rejected)
    assert.equal(continued.isError, false)
    assert.match(continued.data, new RegExp(subagentId, 'u'))
    assert.match(rejected.data, /仍在运行/)
    await fixture.waitForSettlements(2)

    const snapshot = await fixture.service.transcript(
      fixture.parentJournal.sessionId,
      childSessionId,
    )
    assert.equal(snapshot.subagent.activationCount, 2)
    assert.equal(snapshot.subagent.status, 'completed')
    const finishedDurations = snapshot.viewEvents.flatMap((event) =>
      event.type === 'core-event' && event.event.type === 'work-finished'
        ? [event.event.durationMs]
        : [])
    assert.equal(finishedDurations.length, 2)
    assert.equal(
      snapshot.subagent.completedDurationMs,
      finishedDurations.reduce((total, duration) => total + duration, 0),
    )
    const rapidSnapshots = await Promise.all(Array.from({ length: 12 }, () =>
      fixture.service.transcript(fixture.parentJournal.sessionId, childSessionId)))
    assert.deepEqual(
      rapidSnapshots.map((item) => item.viewEvents),
      Array.from({ length: 12 }, () => snapshot.viewEvents),
    )
    const transcript = await readFile(join(
      fixture.sessionsRoot,
      fixture.parentJournal.sessionId,
      'subagents',
      childSessionId,
      'transcript.jsonl',
    ), 'utf8')
    assert.match(transcript, /检查调用链并给出证据/)
    assert.match(transcript, /第一次调查完成。/)
    assert.match(transcript, /继续核对遗漏的边界/)
    assert.match(transcript, /补充调查完成。/)
    assert.doesNotMatch(transcript, /父会话普通历史/)

    const request = JSON.stringify(fixture.modelCalls[0])
    assert.match(request, /子代理身份：explore（A1）/)
    assert.ok(fixture.modelCalls[0]?.tools?.some(tool => tool.name === 'TaskPlan'))
    assert.match(request, /ReadFile/)
    assert.doesNotMatch(request, /AskUserQuestion/)
    assert.doesNotMatch(request, /RunCommand/)
    assert.ok(!fixture.modelCalls[0]?.tools?.some(tool => tool.name === 'Subagent'))
    await fixture.service.close()
  })

  it('新建时冻结选中的子代理模型，后续激活继续沿用同一模型', async () => {
    const fixture = await createFixture(
      ['首次完成。', '继续完成。'],
      undefined,
      () => ({ modelId: 'test:fixed-subagent', reasoningEffort: 'default' }),
    )
    const tools = fixture.service.createTools(
      fixture.runtime,
      fixture.parentJournal,
      fixture.projectDir,
    )
    const launched = await tools[0]!.execute(
      { action: 'spawn', name: 'explore', description: '验证固定模型', prompt: '完成首次任务' },
      fixture.toolContext('turn-model-1', 'tool-model-1'),
    )
    const subagentId = launched.data.match(/subagent_id: (A\d+)/u)?.[1]
    assert.ok(subagentId)
    await fixture.waitForSettlements(1)

    await tools[0]!.execute(
      { action: 'send', subagent_id: subagentId, prompt: '继续同一任务' },
      fixture.toolContext('turn-model-2', 'tool-model-2'),
    )
    await fixture.waitForSettlements(2)

    assert.deepEqual(fixture.resolvedModelIds, [
      'test:fixed-subagent',
      'test:fixed-subagent',
    ])
    await fixture.service.close()
  })

  it('每个父会话最多并发八个激活，但不占用户会话运行名额', async () => {
    const fixture = await createFixture(Array.from({ length: 8 }, (_, index) => `结果 ${index + 1}`))
    const tools = fixture.service.createTools(
      fixture.runtime,
      fixture.parentJournal,
      fixture.projectDir,
    )
    const results = await Promise.all(Array.from({ length: 9 }, (_, index) =>
      tools[0]!.execute(
        { action: 'spawn', name: 'explore', description: `并行调查 ${index + 1}`, prompt: `并行调查 ${index + 1}` },
        fixture.toolContext(`turn-${index}`, `tool-${index}`),
      )))

    assert.equal(results.filter((result) => !result.isError).length, 8)
    assert.equal(results.filter((result) => result.isError).length, 1)
    assert.match(results.find((result) => result.isError)?.data ?? '', /8 个/)
    assert.equal(fixture.runtime.userRunBusy, false)
    await fixture.waitForSettlements(8)
    const instances = await fixture.service.list(fixture.parentJournal.sessionId)
    assert.equal(new Set(instances.map(instance => instance.subagentId)).size, 8)
    assert.ok(instances.every(instance => instance.status === 'completed'))
    assert.equal(fixture.runtime.busy, false)
    await fixture.service.close()
  })

  it('单次激活超过八十个模型步骤后仍由模型自然结束', async () => {
    const fixture = await createFixture([], (index) =>
      index < 81 ? listDirStream(index) : finalStream('长任务自然完成。'))
    const tools = fixture.service.createTools(
      fixture.runtime,
      fixture.parentJournal,
      fixture.projectDir,
    )

    const launched = await tools[0]!.execute(
      { action: 'spawn', name: 'explore', description: '持续检查证据', prompt: '持续检查直到证据充分' },
      fixture.toolContext('turn-long', 'tool-long'),
    )

    assert.equal(launched.isError, false)
    await fixture.waitForSettlements(1)
    assert.equal(fixture.modelCalls.length, 82)
    assert.equal(fixture.settlements[0]?.outcome, 'completed')
    assert.equal(fixture.settlements[0]?.resultText, '长任务自然完成。')
    await fixture.service.close()
  })

  it('工具执行后模型失败，向父会话和冷重放交付实际失败原因', async () => {
    const fixture = await createFixture([], async (index) => {
      if (index === 0) return listDirStream(index)
      throw new Error('模型认证失败：测试凭据已失效')
    })
    const tools = fixture.service.createTools(fixture.runtime, fixture.parentJournal, fixture.projectDir)
    const launched = await tools[0]!.execute(
      { action: 'spawn', name: 'explore', description: '检查失败交付', prompt: '检查目录后给出结论' },
      fixture.toolContext('turn-error', 'tool-error'),
    )
    const subagentId = launched.data.match(/subagent_id: (A\d+)/u)?.[1]
    assert.ok(subagentId)
    await fixture.waitForSettlements(1)
    assert.equal(fixture.modelCalls.length, 2)
    assert.equal(fixture.settlements[0]?.outcome, 'error')
    assert.match(fixture.settlements[0]?.resultText ?? '', /模型认证失败：测试凭据已失效/u)
    const snapshot = await fixture.service.transcript(fixture.parentJournal.sessionId, fixture.settlements[0]!.childSessionId)
    const finished = snapshot.viewEvents.flatMap((entry) =>
      entry.type === 'core-event' && entry.event.type === 'work-finished' ? [entry.event] : []).at(-1)
    assert.equal(finished?.outcome, 'error')
    assert.match(finished?.error ?? '', /模型认证失败：测试凭据已失效/u)
    await fixture.service.close()
  })

  it('父会话停止会取消激活并保留待交付终态，不触发自动续轮', async () => {
    const started = deferred<void>()
    const release = deferred<void>()
    const fixture = await createFixture([], async () => {
      started.resolve()
      await release.promise
      return finalStream('不应交付的取消后结果。')
    })
    const tools = fixture.service.createTools(
      fixture.runtime,
      fixture.parentJournal,
      fixture.projectDir,
    )
    const launched = await tools[0]!.execute(
      { action: 'spawn', name: 'explore', description: '等待停止验证', prompt: '等待父会话停止' },
      fixture.toolContext('turn-stop', 'tool-stop'),
    )
    assert.equal(launched.isError, false)
    await started.promise

    const aborting = fixture.service.beginParentAbort(fixture.parentJournal.sessionId)
    assert.deepEqual(aborting.interruptedSubagents, [{
      subagentId: launched.data.match(/subagent_id: (A\d+)/u)?.[1],
      description: '等待停止验证',
    }])
    release.resolve()
    await aborting.done

    assert.equal(fixture.settlements.length, 0)
    const state = await fixture.service.turnState(
      fixture.parentJournal.sessionId,
      'turn-stop',
    )
    assert.equal(state.activations[0]?.outcome, 'aborted')
    assert.equal(state.activations[0]?.settlement, 'pending')
    await fixture.service.close()
  })

  it('应用关闭的来源传入子代理，并在重新打开记录时保留', async () => {
    const started = deferred<AbortSignal>()
    const fixture = await createFixture([], async (_index, { abortSignal }) => {
      assert.ok(abortSignal)
      return {
        stream: new ReadableStream({
          start(controller) {
            abortSignal.addEventListener('abort', () => controller.error(new Error('已取消')), { once: true })
            started.resolve(abortSignal)
          },
        }),
      }
    })
    const tools = fixture.service.createTools(fixture.runtime, fixture.parentJournal, fixture.projectDir)
    const launched = await tools[0]!.execute(
      { action: 'spawn', name: 'explore', description: '关闭时的调查', prompt: '检查当前项目' },
      fixture.toolContext('turn-shutdown', 'tool-shutdown'),
    )
    const subagentId = launched.data.match(/subagent_id: (A\d+)/u)?.[1]
    assert.ok(subagentId)
    const signal = await started.promise
    await fixture.service.close()
    assert.equal(signal.reason, 'process-interruption')
    const storage = new SubagentStorage(fixture.sessionsRoot)
    const manifest = await storage.manifestByRef(fixture.parentJournal.sessionId, subagentId)
    const journal = await storage.open(fixture.parentJournal.sessionId, manifest.id)
    const history = JSON.stringify(journal.initialMessages)
    assert.match(history, /whycode-turn-aborted.*process-interruption/)
    assert.doesNotMatch(history, /用户主动停止/)
    assert.equal(fixture.settlements.length, 0)
  })
})
