import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { AgentSession, localWorkspace, toViewEvent, type CoreEvent } from '@whycode/core'
import { applyCoreEvent, createConversationState } from '../shared/conversation-state.ts'
import { pendingManagedWorkspace, pendingWorktreeWorkspace } from '../shared/workspace.ts'
import { DesktopSessionRuntime } from './desktop-session-runtime.ts'
import { routeUserMessage } from './user-message-routing.ts'
import { deferred, languageModel, modelEntry } from './subagent-test-fixture.ts'

describe('提交期间停止', () => {
  for (const stopped of [true, false]) it(`手动压缩在准备前显示，准备${stopped ? '取消' : '失败'}收束同一横条`, async () => {
    const events: CoreEvent[] = []
    const runtime = new DesktopSessionRuntime({
      workspace: localWorkspace('C:\\WhyCode'), modelId: 'test:model', emit: (_runtime, event) => events.push(event),
    })
    runtime.session = new AgentSession({
      model: modelEntry(languageModel(async () => assert.fail('准备未完成不应请求模型'))),
      providerConfig: { apiKey: 'test' }, promptContext: { projectDir: 'C:\\WhyCode', osPlatform: 'win32' },
      requestApproval: async () => ({ approved: true }), emit: event => runtime.emit(event),
    })
    const prepared = deferred<string | null>()
    const compacting = runtime.compact(() => prepared.promise)
    assert.equal(runtime.busy, true)
    const progress = () => events.filter(event => event.type === 'context-compaction')
    assert.deepEqual(progress().map(event => event.status), ['running'])
    const stopping = stopped ? runtime.abort() : undefined
    prepared.resolve('准备失败')
    assert.deepEqual(await compacting, stopped ? { ok: true } : { ok: false, error: '准备失败' })
    await stopping
    assert.deepEqual(progress().map(event => event.status), ['running', stopped ? 'stopped' : 'failed'])
    assert.equal(progress()[0]!.compactionId, progress()[1]!.compactionId)
    assert.equal(runtime.busy, false)
    assert.equal(runtime.status, 'idle')
    await runtime.dispose()
  })

  it('会话尚未初始化时的停止等待消息交付，不会被随后启动的 Agent 遗漏', async () => {
    const events: CoreEvent[] = []
    const calls: string[] = []
    const runtime = new DesktopSessionRuntime({
      workspace: localWorkspace('C:\\WhyCode'), modelId: 'test:model',
      emit: (_runtime, event) => events.push(event),
    })
    const reservation = runtime.routingGate.reserve()
    const stopping = runtime.abort()
    let stopped = false
    void stopping.then(() => { stopped = true })
    await Promise.resolve()
    assert.equal(stopped, false)

    runtime.beginWork()
    runtime.session = {
      abort: (reason: string) => {
        calls.push(reason)
        runtime.emit({ type: 'agent-status', status: 'idle' }, false)
      },
    } as AgentSession
    await routeUserMessage('请求', false, {
      isBusy: () => false,
      reserve: () => runtime.routingGate.reserve(),
      record: async () => { calls.push('record') },
      acceptRoot: () => {},
      deliver: () => { calls.push('deliver') },
    }, reservation)
    await stopping
    assert.deepEqual(calls, ['record', 'deliver', 'user-cancel'])
    const finished = events.find(event => event.type === 'work-finished')
    assert.equal(finished?.type === 'work-finished' && finished.outcome, 'stopped')
  })

  it('附件处理立即收到取消；准备失败释放占位后停止也能完成', async () => {
    const runtime = new DesktopSessionRuntime({
      workspace: localWorkspace('C:\\WhyCode'), modelId: 'test:model', emit: () => {},
    })
    const reservation = runtime.routingGate.reserve()
    const signal = runtime.beginAttachmentPreparation()
    const stopping = runtime.abort()
    assert.equal(signal.aborted, true)
    runtime.endAttachmentPreparation()
    reservation.release()
    await stopping
    assert.equal(runtime.busy, false)
  })
})

describe('会话工作计时', () => {
  it('排队消息开新回合时分别保存两次最终回复、用时与 Fork 边界', t => {
    const events: CoreEvent[] = []
    const runtime = new DesktopSessionRuntime({
      workspace: localWorkspace('C:\\WhyCode'), modelId: 'test:model',
      emit: (_runtime, event) => events.push(event),
    })
    let now = 1000
    t.mock.method(Date, 'now', () => now)
    const finishTurn = (turnId: string, reply: string) => {
      runtime.emit({ type: 'text-delta', text: reply })
      runtime.emit({ type: 'step-committed' })
      runtime.emit({ type: 'turn-end', turnId, stopReason: 'completed',
        usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, costUsd: 0 } })
    }
    runtime.beginWork()
    runtime.emit({ type: 'user-message-accepted', inputId: 'first', text: '第一项', startsTurn: true })
    runtime.emit({ type: 'turn-start', turnId: 'turn-1' })
    runtime.emit({ type: 'message-queued', id: 'second', text: '第二项' })
    now += 50
    finishTurn('turn-1', '第一项完成')
    runtime.beginQueuedTurn()
    runtime.emit({ type: 'message-injected', id: 'second', text: '第二项', startsTurn: true })
    runtime.emit({ type: 'turn-start', turnId: 'turn-2' })
    now += 80
    finishTurn('turn-2', '第二项完成')
    runtime.emit({ type: 'agent-status', status: 'idle' })

    assert.deepEqual(events.flatMap(event => event.type === 'work-finished' ? [[event.forkTurnId, event.durationMs]] : []),
      [['turn-1', 50], ['turn-2', 80]])
    assert.equal(events.filter(event => event.type === 'work-started').length, 2)
    const view = events.reduce((state, event) => applyCoreEvent(state, event), createConversationState())
    assert.deepEqual(view.blocks.flatMap(block => block.kind === 'text' && block.phase === 'final' ? [block.text] : []),
      ['第一项完成', '第二项完成'])
  })

  for (const status of ['idle', 'error'] as const) {
    it(`未接受的输入以 ${status} 收尾时撤销计时，不生成实时或持久完成记录`, () => {
      const events: CoreEvent[] = []
      const runtime = new DesktopSessionRuntime({
        workspace: localWorkspace('C:\\WhyCode'), modelId: 'test:model',
        emit: (_runtime, event) => events.push(event),
      })
      // 连续重试失败也不能积累空的“已处理”分组。
      for (let attempt = 0; attempt < 2; attempt++) {
        runtime.beginWork('preparing')
        runtime.emit({ type: 'error', message: '消息准备失败', recoverable: true })
        runtime.emit({ type: 'agent-status', status }, false)
        assert.equal(runtime.workStartedAt, null)
      }
      assert.equal(events.filter(event => event.type === 'work-discarded').length, 2)
      assert.equal(events.some(event => event.type === 'work-finished'), false)
      const live = events.reduce((state, event) => applyCoreEvent(state, event), createConversationState())
      const restored = createConversationState(events.flatMap(event => toViewEvent(event) ?? []))
      assert.deepEqual(live.blocks, [])
      assert.deepEqual(restored.blocks, [])
    })
  }

  it('输入落盘失败不接受消息，直接重试成功后沿用准备起点并只记录一次完成', async t => {
    const events: CoreEvent[] = []
    const runtime = new DesktopSessionRuntime({
      workspace: localWorkspace('C:\\WhyCode'), modelId: 'test:model',
      emit: (_runtime, event) => events.push(event),
    })
    let now = 1_000
    t.mock.method(Date, 'now', () => now)
    runtime.beginWork('preparing')
    await assert.rejects(routeUserMessage('请求', false, {
      isBusy: () => runtime.executionBusy,
      reserve: () => runtime.routingGate.reserve(),
      record: async () => { throw new Error('磁盘写入失败') },
      acceptRoot: () => assert.fail('未保存的输入不能被接受'),
      deliver: () => assert.fail('未保存的输入不能交给模型'),
    }), /磁盘写入失败/)
    runtime.emit({ type: 'agent-status', status: 'idle' }, false)

    now = 2_000
    runtime.beginWork('preparing')
    await routeUserMessage('请求', false, {
      isBusy: () => runtime.executionBusy,
      reserve: () => runtime.routingGate.reserve(),
      record: async () => { now = 3_000 },
      acceptRoot: (inputId, text) => {
        runtime.beginWork()
        runtime.emit({ type: 'user-message-accepted', inputId, text, startsTurn: true }, false)
      },
      deliver: () => {
        assert.equal(runtime.workStartedAt, 2_000)
        now = 4_000
        runtime.emit({ type: 'agent-status', status: 'idle' }, false)
      },
    })
    assert.equal(events.filter(event => event.type === 'work-started').length, 2)
    assert.equal(events.filter(event => event.type === 'work-discarded').length, 1)
    const finished = events.filter(event => event.type === 'work-finished')
    assert.deepEqual(finished, [{ type: 'work-finished', durationMs: 2_000, outcome: 'completed', forkTurnId: null }])
    assert.equal(runtime.workStartedAt, null)
  })

  it('停止尚未发送的附件准备不产生完成记录，也不影响下一次工作', async () => {
    const events: CoreEvent[] = []
    const runtime = new DesktopSessionRuntime({
      workspace: localWorkspace('C:\\WhyCode'), modelId: 'test:model',
      emit: (_runtime, event) => events.push(event),
    })
    const reservation = runtime.routingGate.reserve()
    runtime.beginWork('preparing')
    const signal = runtime.beginAttachmentPreparation()
    const stopping = runtime.abort()
    assert.equal(signal.aborted, true)
    runtime.endAttachmentPreparation()
    reservation.release()
    runtime.emit({ type: 'agent-status', status: 'idle' }, false)
    await stopping
    assert.equal(events.some(event => event.type === 'work-finished'), false)
    assert.equal(runtime.workStartedAt, null)
    runtime.beginWork()
    runtime.emit({ type: 'agent-status', status: 'idle' }, false)
    assert.equal(events.find(event => event.type === 'work-finished')?.outcome, 'completed')
  })

  it('运行中后续输入的准备失败不会撤销已接受的工作或重置计时', () => {
    const events: CoreEvent[] = []
    const runtime = new DesktopSessionRuntime({
      workspace: localWorkspace('C:\\WhyCode'), modelId: 'test:model',
      emit: (_runtime, event) => events.push(event),
    })
    runtime.beginWork()
    const startedAt = runtime.workStartedAt
    runtime.beginWork('preparing')
    runtime.emit({ type: 'error', message: '后续图片无法读取', recoverable: true })
    assert.equal(runtime.workStartedAt, startedAt)
    assert.equal(events.some(event => event.type === 'work-discarded'), false)
    runtime.emit({ type: 'agent-status', status: 'idle' }, false)
    assert.equal(events.filter(event => event.type === 'work-finished').length, 1)
  })

  it('失败原因随工作终点保留，之后成功或停止的工作不继承旧错误', () => {
    const events: CoreEvent[] = []
    const runtime = new DesktopSessionRuntime({
      workspace: localWorkspace('C:\\WhyCode'), modelId: 'test:model',
      emit: (_runtime, event) => events.push(event),
    })
    runtime.beginWork()
    runtime.emit({ type: 'error', message: '上游服务暂时异常（HTTP 502）；已重试 3 次，可稍后继续。', recoverable: true })
    runtime.emit({
      type: 'turn-end', turnId: 'failed', stopReason: 'error',
      usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, costUsd: 0 },
    })
    runtime.emit({ type: 'agent-status', status: 'error' })
    const failed = events.find(event => event.type === 'work-finished')
    assert.ok(failed?.type === 'work-finished')
    assert.equal(failed.outcome, 'error')
    assert.equal(failed.error, '上游服务暂时异常（HTTP 502）；已重试 3 次，可稍后继续。')
    runtime.beginWork()
    runtime.emit({ type: 'agent-status', status: 'idle' })
    const next = events.filter(event => event.type === 'work-finished').at(-1)!
    assert.equal(next.outcome, 'completed')
    assert.equal(next.error, undefined)
  })

  it('BTW 失败使用失败终态与原因，不显示为用户停止', () => {
    const events: CoreEvent[] = []
    const runtime = new DesktopSessionRuntime({
      workspace: localWorkspace('C:\\WhyCode'), modelId: 'test:model',
      emit: (_runtime, event) => events.push(event),
    })
    runtime.beginBtwWork()
    runtime.emit({ type: 'error', message: '连接中断', recoverable: true })
    runtime.finishBtwWork({ conversationId: 'btw', turnIndex: 1 }, {
      durationMs: 1000, outcome: 'error', continuesWithMainWork: false, continuationAvailable: false,
    })
    const finished = events.find(event => event.type === 'work-finished')
    assert.ok(finished?.type === 'work-finished')
    assert.equal(finished.outcome, 'error')
    assert.equal(finished.error, '连接中断')
  })
  it('根工作只启动一次，并在终态前固定持续时间', () => {
    const events: CoreEvent[] = []
    const runtime = new DesktopSessionRuntime({
      workspace: localWorkspace('C:\\WhyCode'),
      modelId: 'test:model',
      emit: (_runtime, event) => events.push(event),
    })

    runtime.beginWork()
    const startedAt = runtime.workStartedAt
    runtime.beginWork()
    runtime.emit({ type: 'agent-status', status: 'working' }, false)
    runtime.emit({
      type: 'turn-end',
      turnId: 'turn-completed',
      usage: { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0, costUsd: 0 },
      stopReason: 'completed',
    }, false)
    runtime.emit({ type: 'agent-status', status: 'idle' }, false)

    assert.equal(typeof startedAt, 'number')
    assert.equal(events.filter((event) => event.type === 'work-started').length, 1)
    const finished = events.find((event) => event.type === 'work-finished')
    assert.ok(finished?.type === 'work-finished' && finished.durationMs >= 0)
    assert.equal(finished?.type === 'work-finished' && finished.outcome, 'completed')
    assert.equal(finished?.type === 'work-finished' && finished.forkTurnId, 'turn-completed')
    assert.ok(
      events.findIndex((event) => event.type === 'work-finished')
      < events.findIndex((event) => event.type === 'agent-status' && event.status === 'idle'),
    )
    assert.equal(runtime.workStartedAt, null)
  })

  it('交付异常可幂等结束工作计时', () => {
    const events: CoreEvent[] = []
    const runtime = new DesktopSessionRuntime({
      workspace: localWorkspace('C:\\WhyCode'),
      modelId: 'test:model',
      emit: (_runtime, event) => events.push(event),
    })

    runtime.beginWork()
    runtime.finishWork()
    runtime.finishWork()

    assert.equal(events.filter((event) => event.type === 'work-finished').length, 1)
    assert.equal(runtime.workStartedAt, null)
  })

  it('用户停止与宿主关闭使用不同的工作终态', async () => {
    const events: CoreEvent[] = []
    const runtime = new DesktopSessionRuntime({
      workspace: localWorkspace('C:\\WhyCode'),
      modelId: 'test:model',
      emit: (_runtime, event) => events.push(event),
    })

    runtime.beginWork()
    await runtime.abort('user')
    runtime.emit({ type: 'agent-status', status: 'idle' }, false)
    const stopped = events.find((event) => event.type === 'work-finished')
    assert.equal(stopped?.type === 'work-finished' && stopped.outcome, 'stopped')
    assert.equal(stopped?.type === 'work-finished' && stopped.forkTurnId, null)

    runtime.beginWork()
    await runtime.abort('shutdown')
    runtime.emit({ type: 'agent-status', status: 'idle' }, false)
    const finished = events.filter((event) => event.type === 'work-finished').at(-1)
    assert.equal(finished?.type === 'work-finished' && finished.outcome, 'completed')
  })

  it('等待用户的回复不标记为解锁 BTW 的正常完成回合', () => {
    const events: CoreEvent[] = []
    const runtime = new DesktopSessionRuntime({
      workspace: localWorkspace('C:\\WhyCode'),
      modelId: 'test:model',
      emit: (_runtime, event) => events.push(event),
    })

    runtime.beginWork()
    runtime.emit({
      type: 'turn-end',
      turnId: 'turn-waiting',
      usage: { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0, costUsd: 0 },
      stopReason: 'waiting-user',
    }, false)
    runtime.emit({ type: 'agent-status', status: 'idle' }, false)

    const finished = events.find((event) => event.type === 'work-finished')
    assert.equal(finished?.type === 'work-finished' && finished.forkTurnId, null)
  })

  it('后续执行异常会清除先前的完整回复边界', () => {
    const events: CoreEvent[] = []
    const runtime = new DesktopSessionRuntime({
      workspace: localWorkspace('C:\\WhyCode'),
      modelId: 'test:model',
      emit: (_runtime, event) => events.push(event),
    })

    runtime.beginWork()
    runtime.emit({
      type: 'turn-end',
      turnId: 'turn-before-error',
      usage: { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0, costUsd: 0 },
      stopReason: 'completed',
    }, false)
    runtime.emit({ type: 'agent-status', status: 'error' }, false)

    const finished = events.find((event) => event.type === 'work-finished')
    assert.equal(finished?.type === 'work-finished' && finished.forkTurnId, null)
  })

  it('协作或宿主错误事件同样会废弃先前的 Fork 边界', () => {
    const events: CoreEvent[] = []
    const runtime = new DesktopSessionRuntime({
      workspace: localWorkspace('C:\\WhyCode'),
      modelId: 'test:model',
      emit: (_runtime, event) => events.push(event),
    })

    runtime.beginWork()
    runtime.emit({
      type: 'turn-end',
      turnId: 'turn-before-core-error',
      usage: { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0, costUsd: 0 },
      stopReason: 'completed',
    }, false)
    runtime.emit({ type: 'error', message: '后续协作失败', recoverable: true }, false)
    runtime.emit({ type: 'agent-status', status: 'idle' }, false)

    const finished = events.find((event) => event.type === 'work-finished')
    assert.equal(finished?.type === 'work-finished' && finished.forkTurnId, null)
  })

  it('BTW 使用独立终点，并在排队 Main 真正开始时重建计时', () => {
    const events: CoreEvent[] = []
    const runtime = new DesktopSessionRuntime({
      workspace: localWorkspace('C:\\WhyCode'),
      modelId: 'test:model',
      emit: (_runtime, event) => events.push(event),
    })

    runtime.beginBtwWork()
    runtime.emit({ type: 'agent-status', status: 'idle' }, false)
    assert.equal(events.some((event) => event.type === 'work-finished'), false)

    runtime.finishBtwWork({ conversationId: '11111111-1111-4111-8111-111111111111', turnIndex: 1 }, {
      durationMs: 125, outcome: 'completed', continuesWithMainWork: true, continuationAvailable: true,
    })
    const finished = events.find((event) => event.type === 'work-finished')
    assert.deepEqual(finished, {
      type: 'work-finished',
      durationMs: 125,
      outcome: 'completed',
      forkTurnId: null,
      btw: {
        conversationId: '11111111-1111-4111-8111-111111111111',
        turnIndex: 1,
        continuationAvailable: true,
      },
    })
    assert.equal(events.filter((event) => event.type === 'work-started').length, 2)
    assert.equal(typeof runtime.workStartedAt, 'number')
  })
})

describe('会话授权入口', () => {
  it('步骤取消只关闭所属审批，迟到批准无效且不影响其它请求', async () => {
    const runtime = new DesktopSessionRuntime({
      workspace: localWorkspace('C:\\WhyCode'), modelId: 'test:model', emit: () => {},
    })
    const controller = new AbortController()
    const cancelled = runtime.requestApproval({ requestId: 'cancelled', toolName: 'WriteFile', input: {}, reason: '写入审批' }, controller.signal)
    const another = runtime.requestApproval({ requestId: 'another', toolName: 'RunCommand', input: {}, reason: '命令审批' })
    controller.abort('interrupt')
    assert.deepEqual(await cancelled, { approved: false })
    assert.equal(runtime.respondApproval('cancelled', { approved: true, remember: true }), false)
    assert.equal(runtime.approval?.requestId, 'another')
    assert.equal(runtime.respondApproval('another', { approved: true }), true)
    assert.deepEqual(await another, { approved: true })
    assert.equal(runtime.approval, null)
  })

  const request = {
    requestId: '11111111-1111-4111-8111-111111111111',
    toolName: 'RunCommand',
    input: { command: 'pnpm test' },
    reason: '需要确认',
  }

  it('全自动档不产生授权事件，并自动通过任何残留中的请求', async () => {
    const events: CoreEvent[] = []
    const runtime = new DesktopSessionRuntime({
      workspace: localWorkspace('C:\\WhyCode'),
      modelId: 'test:model',
      emit: (_runtime, event) => events.push(event),
    })

    const pending = runtime.requestApproval(request)
    assert.equal(runtime.approval?.requestId, request.requestId)
    runtime.setPermissionMode('auto')

    assert.deepEqual(await pending, { approved: true })
    assert.equal(runtime.approval, null)
    assert.deepEqual(await runtime.requestApproval({ ...request, requestId: 'next' }), {
      approved: true,
    })
    assert.equal(events.filter((event) => event.type === 'approval-request').length, 1)
  })

  it('切入只读档会拒绝并清空旧档位下仍在等待的授权', async () => {
    const events: CoreEvent[] = []
    const runtime = new DesktopSessionRuntime({
      workspace: localWorkspace('C:\\WhyCode'),
      modelId: 'test:model',
      emit: (_runtime, event) => events.push(event),
    })

    const pending = runtime.requestApproval(request)
    assert.equal(runtime.approval?.requestId, request.requestId)
    runtime.setPermissionMode('readonly')

    assert.deepEqual(await pending, { approved: false })
    assert.equal(runtime.approval, null)
    assert.equal(events.filter((event) => event.type === 'approval-request').length, 1)
  })

  it('默认与自动编辑档不会替用户处理仍在等待的授权', async () => {
    const runtime = new DesktopSessionRuntime({
      workspace: localWorkspace('C:\\WhyCode'),
      modelId: 'test:model',
      emit: () => {},
    })

    const pending = runtime.requestApproval(request)
    runtime.setPermissionMode('acceptEdits')
    assert.equal(runtime.approval?.requestId, request.requestId)
    assert.equal(runtime.respondApproval(request.requestId, { approved: false }), true)
    assert.deepEqual(await pending, { approved: false })
  })
})

describe('上下文用量运行态', () => {
  it('保存最新 Core 估算并允许模型切换时清空', () => {
    const runtime = new DesktopSessionRuntime({
      workspace: localWorkspace('C:\\WhyCode'),
      modelId: 'test:model',
      emit: () => {},
    })
    const usage = {
      usedTokens: 12_000,
      contextWindow: 100_000,
      autoCompactThreshold: 80_000,
      breakdown: {
        systemPromptTokens: 1_000,
        toolTokens: 2_000,
        messageTokens: 9_000,
      },
      details: {
        system: { builtIn: 1_000, custom: 0, mode: 'off' as const },
        tools: { builtIn: 1_500, mcp: 500 },
        messages: { agents: 1_000, subagents: 500, skills: 500, context: 7_000 },
      },
    }

    runtime.emit({ type: 'context-usage', usage })
    assert.deepEqual(runtime.contextUsage, usage)
    usage.details.messages.context = 0
    assert.equal(runtime.contextUsage?.details.messages.context, 7_000, '明细随运行态快照隔离')
    runtime.emit({ type: 'context-usage', usage: null })
    assert.equal(runtime.contextUsage, null)
  })
})

describe('运行时 Worktree 状态转换', () => {
  it('默认草稿在首条消息前只展示计划路径，绑定后才成为可执行目录', () => {
    const runtimeId = '11111111-1111-4111-8111-111111111111'
    const directory = `C:\\WhyCode Workspace\\${runtimeId}`
    const runtime = new DesktopSessionRuntime({
      runtimeId,
      workspace: pendingManagedWorkspace(runtimeId, directory),
      modelId: null,
      emit: () => {},
    })

    assert.equal(runtime.projectDir, null)
    runtime.bindPendingManaged({
      mode: 'managed',
      id: runtimeId,
      workingDirectory: directory,
      createdAt: '2026-08-05T00:00:00.000Z',
    })
    assert.equal(runtime.projectDir, directory)
  })

  it('首条消息前没有执行目录，绑定精确创建结果后才暴露 Worktree', () => {
    const runtimeId = '11111111-1111-4111-8111-111111111111'
    const baseCommit = '1'.repeat(40)
    const runtime = new DesktopSessionRuntime({
      runtimeId,
      workspace: pendingWorktreeWorkspace({
        mode: 'worktree',
        selectedDirectory: 'C:\\source',
        baseRef: 'main',
        expectedBaseCommit: baseCommit,
        acknowledgeUncommittedChangesExcluded: false,
      }),
      modelId: 'test:model',
      emit: () => {},
    })

    assert.equal(runtime.projectDir, null)
    assert.equal(runtime.workspaceBinding, null)
    runtime.bindPendingWorktree({
      mode: 'worktree',
      id: runtimeId,
      repositoryDirectory: 'C:\\source',
      worktreeDirectory: 'C:\\managed\\worktree',
      relativeWorkingDirectory: '.',
      baseCommit,
      baseRef: 'main',
      createdAt: '2026-08-01T00:00:00.000Z',
    })

    assert.equal(runtime.workspace.mode, 'worktree')
    assert.equal(runtime.projectDir, 'C:\\managed\\worktree')
  })

  it('拒绝绑定其它运行时或其它基线的创建结果', () => {
    const runtime = new DesktopSessionRuntime({
      runtimeId: '11111111-1111-4111-8111-111111111111',
      workspace: pendingWorktreeWorkspace({
        mode: 'worktree',
        selectedDirectory: 'C:\\source',
        baseRef: 'main',
        expectedBaseCommit: '1'.repeat(40),
        acknowledgeUncommittedChangesExcluded: false,
      }),
      modelId: null,
      emit: () => {},
    })

    assert.throws(() => runtime.bindPendingWorktree({
      mode: 'worktree',
      id: '22222222-2222-4222-8222-222222222222',
      repositoryDirectory: 'C:\\source',
      worktreeDirectory: 'C:\\managed\\other',
      relativeWorkingDirectory: '.',
      baseCommit: '1'.repeat(40),
      baseRef: 'main',
      createdAt: '2026-08-01T00:00:00.000Z',
    }), /创建结果与待创建 Worktree 选择不一致/)
    assert.equal(runtime.workspace.mode, 'pending-worktree')
  })
})
