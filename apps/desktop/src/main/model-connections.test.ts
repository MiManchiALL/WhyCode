import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { describe, it } from 'node:test'
import {
  MODEL_CATALOG,
  providerOptionsForSelection,
} from '@whycode/core'
import { cliProxyModelId, type WhycodeConfig } from './config.ts'
import { getCliProxyEffectiveCapabilities, getDefaultCliProxyRoute } from './cli-proxy-models.ts'
import {
  listAuxiliaryVisionModelCandidates,
  listConfiguredModelCandidates,
  listModelConnections,
  pruneInvalidAuxiliaryModels,
  pruneInvalidConsensusAgents,
  resolveAuxiliaryVisionModel,
  resolveModelConnection,
  resolveSubagentModelSelection,
  type ResolvedModelConnection,
} from './model-connections.ts'

describe('模型连接解析', () => {
  it('没有当前模型时拒绝连接，不隐式选用其它已配置模型', () => {
    const value = config({ deepseek: { apiKey: 'key' } })
    assert.deepEqual(resolveModelConnection(value, null), {
      ok: false, error: '没有任何已配置 key 的模型可用',
    })
  })

  it('统一候选只包含当前可解析连接，并清理协商中的失效引用', () => {
    const value: WhycodeConfig = {
      providers: { deepseek: { apiKey: 'key' } },
      consensusAgents: {
        B: { modelId: 'deepseek:deepseek-flash' },
        C: { modelId: 'google:gemini-3.8-flash' },
      },
    }

    assert.deepEqual(listConfiguredModelCandidates(value), MODEL_CATALOG
      .filter((model) => value.providers[model.provider]?.apiKey)
      .map(({ id, displayName }) => ({ id, displayName })))
    assert.deepEqual(pruneInvalidConsensusAgents(value).consensusAgents, {
      B: { modelId: 'deepseek:deepseek-flash' },
    })
  })

  it('内置厂商的官方端点与协议兼容中转共用注册模型能力', () => {
    const official = resolveModelConnection(
      config({ anthropic: { apiKey: 'key' } }),
      'anthropic:claude-sonnet-4-6',
    )
    const relay = resolveModelConnection(
      config({ anthropic: { apiKey: 'key', baseURL: 'http://127.0.0.1:8080/v1' } }),
      'anthropic:claude-sonnet-4-6',
    )
    assert.equal(official.ok && official.value.entry.capabilities.supportsImageInput, true)
    assert.equal(relay.ok && relay.value.entry.capabilities.supportsImageInput, true)
  })

  it('CLIProxyAPI 使用独立连接身份并按路由约束合成有效画像', () => {
    const value = withCliProxy(
      ['openai:gpt-6.2-sol'],
      { openai: { apiKey: 'official-key' } },
    )
    const proxyId = cliProxyModelId('openai:gpt-6.2-sol')
    const result = resolveModelConnection(value, proxyId)
    assert.equal(result.ok, true)
    if (result.ok) {
      assert.equal(result.value.entry.id, proxyId)
      assert.equal(result.value.entry.displayName, 'GPT-6.2 Sol（CLIProxyAPI）')
      assert.deepEqual(result.value.entry.capabilities,
        getCliProxyEffectiveCapabilities('openai:gpt-6.2-sol', 'gpt-6.2-sol'))
      assert.deepEqual(result.value.providerConfig, {
        apiKey: 'proxy-key',
        baseURL: 'http://127.0.0.1:8317/v1',
      })
      assert.throws(
        () => providerOptionsForSelection(result.value.entry, { reasoningEffort: 'none' }),
        /不支持推理强度 none/,
      )
      const created = result.value.entry.create(result.value.providerConfig)
      assert.notEqual(typeof created, 'string')
      if (typeof created !== 'string') assert.equal(created.modelId, 'gpt-6.2-sol')
    }

    const connections = listModelConnections(value)
      .filter((item) => item.id.endsWith('openai:gpt-6.2-sol'))
    assert.deepEqual(connections.map(item => item.displayName), ['GPT-6.2 Sol', 'GPT-6.2 Sol（CLIProxyAPI）'])
    assert.deepEqual(connections.map(item => item.supportsFastMode), [true, true])
    value.cliProxyApi!.modelRoutes = {}
    const missing = listModelConnections(value, proxyId).find(item => item.id === proxyId)
    assert.equal(missing?.available, false)
    assert.equal(missing?.supportsFastMode, undefined)
  })

  it('CLIProxyAPI 的三种协议统一映射 AgentSession 身份，官方连接不透传', async () => {
    const transportSessionId = '11111111-1111-4111-8111-111111111111'
    const cases = [
      ['anthropic:claude-sonnet-4-6', { anthropic: { apiKey: 'official-key' } }],
      ['google:gemini-3.8-flash', { google: { apiKey: 'official-key' } }],
      ['openai:gpt-6.2-sol', { openai: { apiKey: 'official-key' } }],
    ] as const

    for (const [profileId, providers] of cases) {
      const proxy = resolveModelConnection(
        withCliProxy([profileId]),
        cliProxyModelId(profileId),
      )
      const official = resolveModelConnection(config(providers), profileId)
      assert.equal(proxy.ok, true, profileId)
      assert.equal(official.ok, true, profileId)
      if (!proxy.ok || !official.ok) continue

      const fastMode = profileId === 'openai:gpt-6.2-sol'
      const proxied = await captureRequest(proxy.value, transportSessionId, fastMode)
      const direct = await captureRequest(official.value, transportSessionId, fastMode)
      assert.equal(proxied.sessionId, transportSessionId, profileId)
      assert.equal(direct.sessionId, undefined, profileId)
      for (const { body } of [proxied, direct]) {
        assert.equal(body.service_tier, fastMode ? 'priority' : undefined, profileId)
        if (fastMode) assert.deepEqual(body.reasoning, { summary: 'auto' })
      }
    }
  })

  it('CLIProxyAPI 不接受未启用或未注册的模型', () => {
    const value = withCliProxy(
      ['google:gemini-4-argon', 'openai:gpt-6.2-sol'],
      {},
      {
        'anthropic:claude-sonnet-4-6': 'claude-sonnet-4-6',
        'openai:gpt-6.2-sol': 'gpt-6.2-sol',
      },
    )
    const disabled = resolveModelConnection(
      value,
      cliProxyModelId('anthropic:claude-sonnet-4-6'),
    )
    assert.equal(disabled.ok, false)
    if (!disabled.ok) assert.match(disabled.error, /尚未启用 Claude Sonnet 4.6/)

    const unpublished = resolveModelConnection(
      value,
      cliProxyModelId('google:gemini-4-argon'),
    )
    assert.equal(unpublished.ok, false)
    if (!unpublished.ok) assert.match(unpublished.error, /实例没有公布 Gemini 4 Argon/)

    const otherProvider = resolveModelConnection(
      value,
      cliProxyModelId('deepseek:deepseek-v4-pro'),
    )
    assert.equal(otherProvider.ok, false)
    if (!otherProvider.ok) assert.match(otherProvider.error, /尚未适配 DeepSeek V4 Pro/)

    const unknown = resolveModelConnection(value, cliProxyModelId('unknown:model'))
    assert.equal(unknown.ok, false)
    if (!unknown.ok) assert.match(unknown.error, /已不再支持模型/)
  })

  it('退役模型保留历史原名并拦截发送，不修改选择或混入可用候选', () => {
    for (const retiredId of ['test:retired-model', cliProxyModelId('test:retired-model')]) {
      const value: WhycodeConfig = {
        providers: { google: { apiKey: 'key' } },
        defaultModel: retiredId,
        retiredModelLabels: { [retiredId]: '历史测试型号' },
      }
      const before = JSON.stringify(value)
      const resolution = resolveModelConnection(value, retiredId)
      assert.equal(resolution.ok, false)
      if (!resolution.ok) assert.match(resolution.error, /请先切换到当前可用模型再发送/)
      const item = listModelConnections(value, retiredId).at(-1)!
      assert.equal(item.id, retiredId)
      assert.equal(item.displayName, '历史测试型号')
      assert.equal(item.retired, true)
      assert.equal(item.available, false)
      assert.equal(listConfiguredModelCandidates(value).some((model) => model.id === retiredId), false)
      assert.equal(listModelConnections(value, 'google:gemini-4-argon')
        .some((model) => model.id === retiredId), false)
      assert.equal(JSON.stringify(value), before)
    }
  })

  it('当前仍受支持但未启用的 CLIProxyAPI 历史不是退役型号', () => {
    const modelId = cliProxyModelId('google:gemini-4-argon')
    const item = listModelConnections(config({}), modelId).at(-1)
    assert.equal(item?.displayName, 'Gemini 4 Argon（CLIProxyAPI）')
    assert.equal(item?.available, false)
    assert.equal(item?.retired, false)
    assert.match(item?.unavailableReason ?? '', /尚未启用/)
  })

  it('CLIProxyAPI 使用官方目录登记的 Gemini 3.8 Antigravity 路由', () => {
    const profileId = 'google:gemini-3.8-flash'
    const modelId = cliProxyModelId(profileId)
    const value = withCliProxy(
      [profileId],
      {},
      { [profileId]: 'gemini-3.8-flash-high' },
    )
    const resolution = resolveModelConnection(value, modelId)
    assert.equal(resolution.ok, true)
    if (resolution.ok) {
      const created = resolution.value.entry.create(resolution.value.providerConfig)
      assert.notEqual(typeof created, 'string')
      if (typeof created !== 'string') {
        assert.equal(created.modelId, 'gemini-3.8-flash-high')
      }
    }

    const item = listModelConnections(value).find((model) => model.id === modelId)
    assert.equal(item?.displayName, 'Gemini 3.8 Flash（CLIProxyAPI）')
    assert.equal(item?.available, true)
    assert.equal(item?.retired, false)
    assert.equal(item?.reasoningEffort?.default, 'high')
  })

  it('模型列表只暴露逐型号验证过的推理档位', () => {
    const item = listModelConnections(
      withCliProxy(['google:gemini-4-argon']),
    ).find((candidate) => candidate.id === cliProxyModelId('google:gemini-4-argon'))
    assert.deepEqual(item?.reasoningEffort, {
      supported: ['low', 'medium', 'high'],
      default: 'medium',
    })
  })

  it('CLIProxyAPI 连接按所选型号和协议生成实际推理参数', () => {
    const cases = [
      ['anthropic:claude-sonnet-4-6', 'max', 'anthropic', 'effort'],
      ['google:gemini-4-argon', 'high', 'google', 'reasoningEffort'],
      ['google:gemini-3.8-flash', 'medium', 'google', 'reasoningEffort'],
      ['openai:gpt-6.2-sol', 'xhigh', 'openai', 'reasoningEffort'],
    ] as const
    const value = withCliProxy(cases.map(([modelId]) => modelId))

    for (const [baseModelId, effort, providerKey, optionKey] of cases) {
      const result = resolveModelConnection(value, cliProxyModelId(baseModelId))
      assert.equal(result.ok, true, baseModelId)
      if (!result.ok) continue
      const options = providerOptionsForSelection(result.value.entry, { reasoningEffort: effort })
      assert.equal(options?.[providerKey]?.[optionKey], effort, baseModelId)
    }
  })

  it('普通模型下拉列表只返回已经配置并可用的连接', () => {
    const models = listModelConnections(config({ google: { apiKey: 'key' } }))
    assert.deepEqual(models.map((model) => model.id), MODEL_CATALOG
      .filter((model) => model.provider === 'google').map((model) => model.id))
    assert.equal(models.every((model) => model.available), true)
    assert.ok(models.every(model => !model.supportsFastMode))
  })

  it('辅助识图让文字模型获得独立图片路由，视觉模型仍保持原生路由', () => {
    const value: WhycodeConfig = {
      providers: {
        deepseek: { apiKey: 'text-key' },
        google: { apiKey: 'vision-key' },
      },
      auxiliaryModels: {
        visionModelId: 'google:gemini-3.8-flash',
        subagentModelId: 'deepseek:deepseek-v4-pro',
      },
    }
    assert.deepEqual(listAuxiliaryVisionModelCandidates(value).map((model) => model.id), MODEL_CATALOG
      .filter((model) => value.providers[model.provider]?.apiKey && model.capabilities.supportsImageInput)
      .map((model) => model.id))
    assert.equal(resolveAuxiliaryVisionModel(value)?.entry.id, 'google:gemini-3.8-flash')
    const models = listModelConnections(value)
    assert.equal(
      models.find((model) => model.id === 'deepseek:deepseek-v4-pro')?.imageInputMode,
      'auxiliary',
    )
    assert.equal(models.find((model) => model.id === 'deepseek:deepseek-flash')?.imageInputMode, 'native')
    assert.equal(
      models.find((model) => model.id === 'google:gemini-3.8-flash')?.imageInputMode,
      'native',
    )

    delete value.providers.google
    assert.equal(resolveAuxiliaryVisionModel(value), null)
    assert.deepEqual(pruneInvalidAuxiliaryModels(value).auxiliaryModels, {
      subagentModelId: 'deepseek:deepseek-v4-pro',
    })
    assert.equal(
      listModelConnections(value).find((model) => model.id === 'deepseek:deepseek-v4-pro')?.imageInputMode,
      'none',
    )
  })

  it('子代理默认继承父模型，固定连接时冻结目标模型并规范化推理档位', () => {
    const value: WhycodeConfig = {
      providers: {
        deepseek: { apiKey: 'deepseek-key' },
        google: { apiKey: 'google-key' },
      },
    }
    assert.deepEqual(resolveSubagentModelSelection(value, {
      modelId: 'deepseek:deepseek-flash',
      reasoningEffort: 'high',
    }), {
      modelId: 'deepseek:deepseek-flash',
      reasoningEffort: 'high',
    })

    const parent = { modelId: 'openai:gpt-6.2-sol', reasoningEffort: 'high', fastMode: true } as const
    value.providers.openai = { apiKey: 'test' }
    assert.deepEqual(resolveSubagentModelSelection(value, parent), parent)
    value.auxiliaryModels = { subagentModelId: 'openai:gpt-6.2-astra' }
    assert.equal(resolveSubagentModelSelection(value, parent)?.fastMode, undefined)
    value.auxiliaryModels = { subagentModelId: 'google:gemini-3.8-flash' }
    assert.deepEqual(resolveSubagentModelSelection(value, {
      modelId: 'deepseek:deepseek-flash',
      reasoningEffort: 'max',
    }), {
      modelId: 'google:gemini-3.8-flash',
      reasoningEffort: 'default',
    })

    delete value.providers.google
    assert.equal(resolveSubagentModelSelection(value, {
      modelId: 'deepseek:deepseek-flash',
      reasoningEffort: 'high',
    }), null)
    assert.equal(pruneInvalidAuxiliaryModels(value).auxiliaryModels, undefined)
  })
})

function config(providers: WhycodeConfig['providers']): WhycodeConfig {
  return { providers }
}

function withCliProxy(
  modelIds: string[],
  providers: WhycodeConfig['providers'] = {},
  modelRoutes: Record<string, string> = Object.fromEntries(
    modelIds.flatMap((modelId) => {
      const route = getDefaultCliProxyRoute(modelId)
      return route ? [[modelId, route]] : []
    }),
  ),
): WhycodeConfig {
  return {
    providers,
    cliProxyApi: {
      apiKey: 'proxy-key',
      baseURL: 'http://127.0.0.1:8317/v1',
      modelIds,
      modelRoutes,
    },
  }
}

async function captureRequest(
  { entry, providerConfig }: ResolvedModelConnection,
  transportSessionId: string,
  fastMode: boolean,
) {
  let sessionId: string | undefined
  let body: Record<string, unknown> = {}
  const server = createServer(async (request, response) => {
    const value = request.headers['x-session-id']
    sessionId = Array.isArray(value) ? value[0] : value
    let raw = ''
    for await (const chunk of request) raw += chunk
    body = JSON.parse(raw)
    response.writeHead(400, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ error: { message: 'request captured', type: 'test' } }))
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  try {
    const address = server.address() as AddressInfo
    const model = entry.create({
      ...providerConfig,
      baseURL: `http://127.0.0.1:${address.port}/v1`,
    }, { transportSessionId })
    assert.ok(typeof model !== 'string' && model.specificationVersion === 'v4')
    await assert.rejects(async () => model.doGenerate({
      providerOptions: providerOptionsForSelection(entry, { reasoningEffort: 'default', fastMode }),
      prompt: [{
        role: 'user',
        content: [{ type: 'text', text: 'hello' }],
      }],
    }), { statusCode: 400 })
    return { sessionId, body }
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve())
    })
  }
}
