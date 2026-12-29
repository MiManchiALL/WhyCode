import type { ProviderMetadata } from 'ai'
import type { ModelCapabilities, ModelRequestSettings } from './catalog.ts'
import type { ModelEntry } from './registry.ts'

export function normalizeModelSettings(
  capabilities: ModelCapabilities,
  { reasoningEffort, fastMode }: ModelRequestSettings,
): ModelRequestSettings {
  return {
    reasoningEffort: reasoningEffort !== 'default' && capabilities.reasoningEffort?.supported.includes(reasoningEffort)
      ? reasoningEffort
      : 'default',
    ...(capabilities.supportsFastMode && fastMode === true && { fastMode: true }),
  }
}

/** 只覆盖用户明确选择的参数，保留目录中的其它 providerOptions。 */
export function providerOptionsForSelection(
  model: ModelEntry,
  { reasoningEffort, fastMode }: ModelRequestSettings,
): ProviderMetadata | undefined {
  const effort = reasoningEffort === 'default' ? undefined : reasoningEffort
  if (!effort && !fastMode) return model.providerOptions
  if (effort && !model.capabilities.reasoningEffort?.supported.includes(effort)) {
    throw new Error(`${model.displayName} 不支持推理强度 ${effort}`)
  }
  if (fastMode && (!model.capabilities.supportsFastMode || model.protocol !== 'openai-responses')) {
    throw new Error(`${model.displayName} 不支持快速模式`)
  }

  const providerKey = model.protocol === 'openai-responses'
    ? 'openai'
    : model.protocol === 'anthropic-messages'
      ? 'anthropic'
      : model.provider
  const inherited = model.providerOptions?.[providerKey] ?? {}
  const effortKey = model.protocol === 'anthropic-messages' ? 'effort' : 'reasoningEffort'
  return {
    ...model.providerOptions,
    [providerKey]: {
      ...inherited,
      ...(effort && { [effortKey]: effort }),
      ...(fastMode && { serviceTier: 'priority' }),
    },
  }
}
