import type { ProviderMetadata } from 'ai'

export type BuiltInProviderId =
  | 'anthropic'
  | 'deepseek'
  | 'google'
  | 'mimo'
  | 'minimax'
  | 'openai'
  | 'zhipu'
export type ProviderProtocol = 'anthropic-messages' | 'openai-chat' | 'openai-responses'

export const REASONING_EFFORT_LEVELS = [
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
] as const
export type ReasoningEffort = (typeof REASONING_EFFORT_LEVELS)[number]
export type ReasoningEffortSelection = 'default' | ReasoningEffort

export interface ModelRequestSettings {
  reasoningEffort: ReasoningEffortSelection
  /** 仅显式开启时请求更高费用的快速模式。 */
  fastMode?: boolean
}

export interface ReasoningEffortCapability {
  /** 端点接受的显式档位；顺序同时是 UI 展示顺序。 */
  supported: readonly ReasoningEffort[]
  /** 厂商文档明确给出的默认档位。 */
  default: ReasoningEffort
}

export interface ModelCapabilities {
  /** 原生 function calling 是否可靠可用（false 时不能作为完整 Agent 使用）。 */
  supportsNativeTools: boolean
  /** 是否允许在 user message 中发送图片；未知或未验证的接入一律关闭。 */
  supportsImageInput: boolean
  /** WhyCode 已验证该接入可接收不缩放（仍受 20 MB 安全上限）的图片。 */
  supportsOriginalImageDetail?: boolean
  /** 厂商暴露推理过程的协议形态。 */
  reasoningExposure: 'block' | 'field' | 'summary' | 'none'
  /** 可由 WhyCode 显式控制的推理强度；未声明时 UI 不猜测。 */
  reasoningEffort?: ReasoningEffortCapability
  supportsFastMode?: boolean
  /** 结构化输出最高档位。 */
  structuredOutput: 'json-schema' | 'tool-based' | 'json-object' | 'prompt'
  /** 厂商 prompt cache 行为。 */
  promptCaching: 'explicit' | 'auto' | 'none'
  contextWindow: number
  maxOutput: number
}

export interface BuiltInProviderProfile {
  id: BuiltInProviderId
  displayName: string
  protocol: ProviderProtocol
  defaultBaseURL: string
}

export interface ModelProfile {
  /** WhyCode 稳定模型 ID。 */
  id: string
  /** 发给厂商 API 的模型 ID。 */
  modelId: string
  displayName: string
  provider: BuiltInProviderId
  capabilities: ModelCapabilities
  providerOptions?: ProviderMetadata
}

export const BUILTIN_PROVIDERS: readonly BuiltInProviderProfile[] = [
  {
    id: 'anthropic',
    displayName: 'Anthropic',
    protocol: 'anthropic-messages',
    defaultBaseURL: 'https://api.anthropic.com/v1',
  },
  {
    id: 'deepseek',
    displayName: 'DeepSeek',
    protocol: 'openai-chat',
    defaultBaseURL: 'https://api.deepseek.com/v1',
  },
  {
    id: 'google',
    displayName: 'Google Gemini',
    protocol: 'openai-chat',
    defaultBaseURL: 'https://generativelanguage.googleapis.com/v1beta/openai',
  },
  {
    id: 'mimo',
    displayName: '小米 MiMo',
    protocol: 'openai-chat',
    defaultBaseURL: 'https://api.xiaomimimo.com/v1',
  },
  {
    id: 'minimax',
    displayName: 'MiniMax',
    protocol: 'openai-chat',
    defaultBaseURL: 'https://api.minimax.cn/v1',
  },
  {
    id: 'openai',
    displayName: 'OpenAI',
    protocol: 'openai-responses',
    defaultBaseURL: 'https://api.openai.com/v1',
  },
  {
    id: 'zhipu',
    displayName: '智谱 GLM',
    protocol: 'openai-chat',
    defaultBaseURL: 'https://open.bigmodel.cn/api/paas/v4',
  },
] as const

const GOOGLE_THINKING_SUMMARY_OPTIONS = {
  google: {
    extra_body: {
      google: {
        thinking_config: { include_thoughts: true },
      },
    },
  },
} satisfies ProviderMetadata

const DEEPSEEK_THINKING_OPTIONS = {
  deepseek: { thinking: { type: 'enabled' } },
} satisfies ProviderMetadata

const OPENAI_REASONING_SUMMARY_OPTIONS = {
  openai: {
    // 路由别名不一定以 gpt-5 开头；画像已经确认其为推理模型，不能让 SDK 再按名字猜。
    forceReasoning: true,
    reasoningSummary: 'auto',
    // WhyCode owns durable history. Keep Responses stateless and replay encrypted
    // reasoning locally instead of depending on provider-side item persistence.
    store: false,
  },
} satisfies ProviderMetadata

const OPENAI_REASONING_CAPABILITIES = {
  supportsNativeTools: true,
  supportsImageInput: true,
  // https://developers.openai.com/api/docs/guides/fast-mode（2026-12-29）。
  supportsFastMode: true,
  reasoningExposure: 'summary',
  reasoningEffort: {
    supported: ['low', 'medium', 'high', 'xhigh', 'max'],
    default: 'medium',
  },
  structuredOutput: 'json-schema',
  promptCaching: 'auto',
  contextWindow: 1_050_000,
  maxOutput: 128_000,
} satisfies ModelCapabilities

/**
 * 模型固有信息目录。官方端点与中转 BaseURL 共用同一注册型号和能力契约。
 */
export const MODEL_CATALOG: readonly ModelProfile[] = [
  {
    id: 'anthropic:claude-sonnet-4-6',
    modelId: 'claude-sonnet-4-6',
    displayName: 'Claude Sonnet 4.6',
    provider: 'anthropic',
    capabilities: {
      supportsNativeTools: true,
      supportsImageInput: true,
      reasoningExposure: 'block',
      reasoningEffort: {
        supported: ['low', 'medium', 'high', 'max'],
        default: 'high',
      },
      structuredOutput: 'json-schema',
      promptCaching: 'explicit',
      contextWindow: 1_000_000,
      maxOutput: 64_000,
    },
    providerOptions: {
      anthropic: {
        cacheControl: { type: 'ephemeral' },
        thinking: { type: 'adaptive' },
      },
    },
  },
  {
    // 版本号仅用于展示，API ID 不变。https://api-docs.deepseek.com/zh-cn/news/news261214/
    // https://api-docs.deepseek.com/api/list-models/（2026-12-15）。
    id: 'deepseek:deepseek-flash',
    modelId: 'deepseek-flash',
    displayName: 'DeepSeek-V4.1-Flash-1214',
    provider: 'deepseek',
    capabilities: {
      supportsNativeTools: true,
      supportsImageInput: true,
      reasoningExposure: 'field',
      reasoningEffort: {
        supported: ['low', 'high', 'max'],
        default: 'high',
      },
      structuredOutput: 'json-object',
      promptCaching: 'auto',
      contextWindow: 1_048_576,
      maxOutput: 393_216,
    },
    providerOptions: DEEPSEEK_THINKING_OPTIONS,
  },
  {
    id: 'deepseek:deepseek-v4-pro',
    modelId: 'deepseek-v4-pro',
    displayName: 'DeepSeek V4 Pro',
    provider: 'deepseek',
    capabilities: {
      supportsNativeTools: true,
      supportsImageInput: false,
      reasoningExposure: 'field',
      reasoningEffort: {
        supported: ['high', 'max'],
        default: 'high',
      },
      structuredOutput: 'json-object',
      promptCaching: 'auto',
      contextWindow: 1_000_000,
      maxOutput: 384_000,
    },
    providerOptions: DEEPSEEK_THINKING_OPTIONS,
  },
  {
    // https://ai.google.dev/gemini-api/docs/models/gemini-4-argon（2026-10-29）。
    id: 'google:gemini-4-argon',
    modelId: 'gemini-4-argon',
    displayName: 'Gemini 4 Argon',
    provider: 'google',
    capabilities: {
      supportsNativeTools: true,
      supportsImageInput: true,
      reasoningExposure: 'summary',
      reasoningEffort: {
        supported: ['low', 'medium', 'high'],
        default: 'medium',
      },
      structuredOutput: 'json-schema',
      promptCaching: 'auto',
      contextWindow: 1_048_576,
      // 当前 Chat 流式入口使用同步上限；1M long decode 需要 Interactions 后台执行。
      maxOutput: 65_536,
    },
    providerOptions: GOOGLE_THINKING_SUMMARY_OPTIONS,
  },
  {
    id: 'google:gemini-3.8-flash',
    modelId: 'gemini-3.8-flash',
    displayName: 'Gemini 3.8 Flash',
    provider: 'google',
    capabilities: {
      supportsNativeTools: true,
      supportsImageInput: true,
      reasoningExposure: 'summary',
      reasoningEffort: {
        supported: ['low', 'medium', 'high'],
        default: 'medium',
      },
      structuredOutput: 'json-schema',
      promptCaching: 'auto',
      contextWindow: 1_048_576,
      maxOutput: 65_536,
    },
    providerOptions: GOOGLE_THINKING_SUMMARY_OPTIONS,
  },
  {
    id: 'mimo:mimo-v2.5',
    modelId: 'mimo-v2.5',
    displayName: 'MiMo V2.5',
    provider: 'mimo',
    capabilities: {
      supportsNativeTools: true,
      supportsImageInput: true,
      supportsOriginalImageDetail: true,
      reasoningExposure: 'field',
      structuredOutput: 'json-object',
      promptCaching: 'auto',
      contextWindow: 1_048_576,
      maxOutput: 131_072,
    },
    providerOptions: { mimo: { thinking: { type: 'enabled' } } },
  },
  {
    // https://platform.minimax.cn/docs/api-reference/text-chat-openai（2026-12-09）。
    id: 'minimax:MiniMax-M4',
    modelId: 'MiniMax-M4',
    displayName: 'MiniMax-M4',
    provider: 'minimax',
    capabilities: {
      supportsNativeTools: true,
      supportsImageInput: true,
      reasoningExposure: 'field',
      reasoningEffort: {
        supported: ['low', 'medium', 'high', 'xhigh', 'max'],
        default: 'max',
      },
      structuredOutput: 'tool-based',
      promptCaching: 'auto',
      contextWindow: 1_000_000,
      maxOutput: 262_144,
    },
  },
  {
    // https://docs.bigmodel.cn/cn/guide/models/glm-5.4（2026-12-09）。
    id: 'zhipu:glm-5.4',
    modelId: 'glm-5.4',
    displayName: 'GLM-5.4',
    provider: 'zhipu',
    capabilities: {
      supportsNativeTools: true,
      supportsImageInput: true,
      reasoningExposure: 'field',
      reasoningEffort: {
        supported: ['low', 'high', 'max'],
        default: 'max',
      },
      structuredOutput: 'json-object',
      promptCaching: 'auto',
      contextWindow: 1_000_000,
      maxOutput: 131_072,
    },
    providerOptions: { zhipu: { tool_stream: true } },
  },
  {
    // https://developers.openai.com/api/docs/models/gpt-6.2-sol（2026-12-09）。
    id: 'openai:gpt-6.2-sol',
    modelId: 'gpt-6.2-sol',
    displayName: 'GPT-6.2 Sol',
    provider: 'openai',
    capabilities: OPENAI_REASONING_CAPABILITIES,
    providerOptions: OPENAI_REASONING_SUMMARY_OPTIONS,
  },
  {
    // https://developers.openai.com/api/docs/models/gpt-6.1-terra（2026-10-29）。
    id: 'openai:gpt-6.1-terra',
    modelId: 'gpt-6.1-terra',
    displayName: 'GPT-6.1 Terra',
    provider: 'openai',
    capabilities: {
      ...OPENAI_REASONING_CAPABILITIES,
      reasoningEffort: {
        supported: ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
        default: 'medium',
      },
    },
    providerOptions: OPENAI_REASONING_SUMMARY_OPTIONS,
  },
  {
    // https://developers.openai.com/api/docs/models/gpt-6.2-astra（2026-12-09）。
    id: 'openai:gpt-6.2-astra',
    modelId: 'gpt-6.2-astra',
    displayName: 'GPT-6.2 Astra',
    provider: 'openai',
    capabilities: OPENAI_REASONING_CAPABILITIES,
    providerOptions: OPENAI_REASONING_SUMMARY_OPTIONS,
  },
] as const

export function getModelProfile(profileId: string): ModelProfile {
  const profile = MODEL_CATALOG.find((candidate) => candidate.id === profileId)
  if (!profile) throw new Error(`未维护的模型画像：${profileId}`)
  return profile
}

export function getBuiltInProvider(providerId: BuiltInProviderId): BuiltInProviderProfile {
  return BUILTIN_PROVIDERS.find((provider) => provider.id === providerId)!
}
