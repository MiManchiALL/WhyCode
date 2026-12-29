import {
  normalizeModelSettings,
  type AgentSession,
  type ModelEntry,
  type ModelRequestSettings,
  type ProviderConfig,
  type SessionJournal,
} from '@whycode/core'
import { resolveDefaultModelId, type WhycodeConfig } from './config.ts'
import type { DesktopSessionRuntime } from './desktop-session-runtime.ts'
import { resolveModelConnection, type ResolvedModelConnection } from './model-connections.ts'

/** 校验和历史写入成功后才发布选择；冷会话不能先改模型再检查其上下文。 */
export async function selectRuntimeModel(
  runtime: DesktopSessionRuntime,
  model: ModelEntry,
  providerConfig: ProviderConfig,
  createSession: (journal: SessionJournal) => Promise<AgentSession>,
): Promise<void> {
  if (runtime.sessionInitialization) {
    const error = await runtime.sessionInitialization
    if (error) throw new Error(error)
  }
  if (runtime.session) {
    await runtime.session.setModelSelection(model, providerConfig)
  } else if (runtime.journal) {
    const journal = runtime.journal
    const pending = (async () => {
      const session = await createSession(journal)
      try {
        if (runtime.modelId !== model.id) await session.assertModelContextCapacity(model)
        await journal.updateModelSelection(model.id, { reasoningEffort: 'default' })
        runtime.session = session
      } catch (error) {
        await session.dispose().catch(() => {})
        throw error
      }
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
    return
  }
  runtime.modelId = model.id
  runtime.modelSettings = { reasoningEffort: 'default' }
}

/** 模型选项只应用于打开菜单时的连接，冷会话也需要先写入历史。 */
export async function updateRuntimeModelSettings(
  runtime: DesktopSessionRuntime,
  { entry, providerConfig }: ResolvedModelConnection,
  settings: ModelRequestSettings,
): Promise<void> {
  if (runtime.sessionInitialization) {
    const error = await runtime.sessionInitialization
    if (error) throw new Error(error)
  }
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
  if (runtime.session) {
    await runtime.session.setModelSelection(entry, providerConfig, normalized)
  } else {
    await runtime.journal?.updateModelSelection(entry.id, normalized)
  }
  runtime.modelSettings = normalized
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
