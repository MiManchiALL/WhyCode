import {
  normalizeModelSettings,
  type AgentSession,
  type ModelEntry,
  type ModelRequestSettings,
  type SessionJournal,
} from '@whycode/core'
import { resolveDefaultModelId, type WhycodeConfig } from './config.ts'
import type { DesktopSessionRuntime } from './desktop-session-runtime.ts'
import { resolveModelConnection, type ResolvedModelConnection } from './model-connections.ts'
import type { SessionPreparations } from './session-preparation.ts'

type CreateSession = (journal: SessionJournal) => Promise<AgentSession>

/** 等已受理的发送或压缩交给 Agent 再切换。更改选项本身不占会话并发名额。 */
export async function selectRuntimeModel(
  runtime: DesktopSessionRuntime,
  { entry, providerConfig }: ResolvedModelConnection,
  preparations: SessionPreparations,
  change: { settings: ModelRequestSettings } | { createSession: CreateSession },
): Promise<void> {
  if (runtime.routingGate.busy) await runtime.routingGate.waitUntilDelivered()
  if (runtime.sessionInitialization) {
    const error = await runtime.sessionInitialization
    if (error) throw new Error(error)
  }
  if (!runtime.session && runtime.journal && 'createSession' in change) {
    return switchColdModel(runtime, runtime.journal, entry, change.createSession)
  }
  const settings: ModelRequestSettings = 'settings' in change
    ? checkedModelSettings(runtime, entry, change.settings)
    : { reasoningEffort: 'default' }
  if (runtime.session) {
    await runtime.session.setModelSelection(entry, providerConfig, settings)
  } else if (runtime.journal) {
    await runtime.journal.updateModelSelection(entry.id, settings)
  } else if (runtime.sessionId) {
    await preparations.updateModelSelection(runtime.sessionId, entry.id, settings)
  }
  runtime.modelId = entry.id
  runtime.modelSettings = settings
}

function checkedModelSettings(
  runtime: DesktopSessionRuntime,
  entry: ModelEntry,
  settings: ModelRequestSettings,
): ModelRequestSettings {
  if (runtime.modelId !== entry.id) throw new Error('当前模型已切换，请重新选择')
  if (!settings || typeof settings.reasoningEffort !== 'string'
    || (settings.fastMode !== undefined && typeof settings.fastMode !== 'boolean')) {
    throw new Error('模型选项无效')
  }
  const normalized = normalizeModelSettings(entry.capabilities, settings)
  if (normalized.reasoningEffort !== settings.reasoningEffort) {
    throw new Error(`${entry.displayName} 不支持推理强度 ${settings.reasoningEffort}`)
  }
  if (settings.fastMode && !normalized.fastMode) throw new Error(`${entry.displayName} 不支持快速模式`)
  return normalized
}

/** 冷会话切换型号前须用候选 Agent 校验容量。仅调整选项时无需启动 Agent。 */
async function switchColdModel(
  runtime: DesktopSessionRuntime,
  journal: SessionJournal,
  model: ModelEntry,
  createSession: CreateSession,
): Promise<void> {
  const pending = (async () => {
    const session = await createSession(journal)
    try {
      if (runtime.modelId !== model.id) await session.assertModelContextCapacity(model)
      await journal.updateModelSelection(model.id, { reasoningEffort: 'default' })
    } catch (error) {
      await session.dispose().catch(() => {})
      throw error
    }
    runtime.session = session
    runtime.modelId = model.id
    runtime.modelSettings = { reasoningEffort: 'default' }
    await session.initializeContextUsage()
    return null
  })()
  runtime.sessionInitialization = pending
  try {
    await pending
  } finally {
    if (runtime.sessionInitialization === pending) {
      runtime.sessionInitialization = null
      runtime.notifyStateChanged()
    }
  }
}

/** 连接配置只能更新凭据与能力；已有会话的模型身份由用户决定。 */
export async function synchronizeRuntimeModelSelection(
  runtime: DesktopSessionRuntime,
  config: WhycodeConfig,
  preferredModelId: string | null,
  fetchRequest?: typeof fetch,
): Promise<void> {
  const modelId = runtime.sessionId
    ? runtime.modelId
    : resolveDefaultModelId(config, runtime.modelId ?? preferredModelId)
  if (modelId !== runtime.modelId) runtime.modelSettings = { reasoningEffort: 'default' }
  runtime.modelId = modelId
  if (!modelId) return
  const resolved = resolveModelConnection(config, modelId, fetchRequest)
  if (!resolved.ok) return
  const { entry, providerConfig } = resolved.value
  const settings = normalizeModelSettings(entry.capabilities, runtime.modelSettings)
  await runtime.session?.setModelSelection(entry, providerConfig, settings)
  runtime.modelSettings = settings
}
