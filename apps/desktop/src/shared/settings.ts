import type {
  BuiltInProviderId,
  McpConfigDiagnostic,
  McpConfigScope,
  McpServerStatus,
  ModelCapabilities,
  ReasoningEffortCapability,
} from '@whycode/core'
import { sshConnectionBusy, type SshConnectionSnapshot } from './ssh.ts'
import { runtimeWorkspaceBinding, workspaceDisplayDirectory, type RuntimeWorkspace } from './workspace.ts'

export type McpConnectionStatus = Pick<McpServerStatus, 'name' | 'scope' | 'state' | 'toolCount' | 'error' | 'diagnostics'>

export interface McpStatusSnapshot {
  servers: McpConnectionStatus[]
  diagnostics: McpConfigDiagnostic[]
}

export interface ModelListItem {
  id: string
  displayName: string
  hasKey: boolean
  available: boolean
  unavailableReason?: string
  supportsImageInput: boolean
  /** native=主模型直接看图；auxiliary=通过已配置辅助模型；none=当前不可发送图片。 */
  imageInputMode: ImageInputMode
  reasoningEffort?: ReasoningEffortCapability
  supportsFastMode?: boolean
  retired: boolean
}

export type ImageInputMode = 'native' | 'auxiliary' | 'none'

export interface ProviderSettingsItem {
  id: BuiltInProviderId
  displayName: string
  protocolLabel: string
  defaultBaseURL: string
  baseURL?: string
  hasKey: boolean
  models: Array<{
    id: string
    displayName: string
    capabilities: ModelCapabilities
  }>
}

export interface CliProxyApiSettingsItem {
  displayName: 'CLIProxyAPI'
  baseURL?: string
  hasKey: boolean
  models: Array<{
    id: string
    displayName: string
    enabled: boolean
    unavailableReason?: string
    capabilities: ModelCapabilities
  }>
}

export interface ConnectionSettingsSnapshot {
  providers: ProviderSettingsItem[]
  cliProxyApi: CliProxyApiSettingsItem
  auxiliaryModels: AuxiliaryModelsSettingsItem
  consensusModels: ConsensusModelsSettingsItem
  webSearch: WebSearchSettingsItem
  webFetch: WebFetchSettingsItem
}

export interface AuxiliaryModelsSettingsItem {
  visionModelId: string | null
  subagentModelId: string | null
  visionModels: Array<{
    id: string
    displayName: string
  }>
  subagentModels: Array<{
    id: string
    displayName: string
  }>
}

export interface SaveAuxiliaryModelSettingsRequest {
  visionModelId: string | null
  subagentModelId: string | null
}

export interface ConsensusModelsSettingsItem {
  agentBModelId: string | null
  agentCModelId: string | null
  models: Array<{
    id: string
    displayName: string
  }>
}

export interface SaveConsensusModelSettingsRequest {
  agentBModelId: string | null
  agentCModelId: string | null
}

export type WebSearchProviderId = 'perplexity' | 'tavily' | 'deepseek'
export type WebFetchProviderId = 'builtin' | 'deepseek'
export interface WebFetchSettingsItem {
  provider: WebFetchProviderId
}
export type SaveWebFetchSettingsRequest = WebFetchSettingsItem
export type TavilySearchDepth = 'basic' | 'advanced'

export interface WebSearchSettingsItem {
  activeProvider: WebSearchProviderId
  providers: Array<{
    id: WebSearchProviderId
    displayName: string
    hasKey: boolean
    searchDepth?: TavilySearchDepth
  }>
}

export interface SaveProviderSettingsRequest {
  providerId: BuiltInProviderId
  apiKey?: string
  clearApiKey?: boolean
  /** 空字符串恢复内置默认端点。 */
  baseURL?: string
}

export interface SaveCliProxyApiSettingsRequest {
  baseURL: string
  apiKey?: string
  clearApiKey?: boolean
  modelIds: string[]
}

export interface SaveWebSearchSettingsRequest {
  provider: WebSearchProviderId
  apiKey?: string
  clearApiKey?: boolean
  setActive?: boolean
  searchDepth?: TavilySearchDepth
}

export type McpSettingsTarget = { scope: 'global' } | { scope: 'project'; runtimeId: string }

export interface McpSettingsProject { runtimeId: string; label: string }

export function mcpSettingsProject(runtimeId: string, workspace: RuntimeWorkspace, ssh: SshConnectionSnapshot | null): McpSettingsProject | null {
  const binding = runtimeWorkspaceBinding(workspace)
  if (!runtimeId || !binding || binding.mode === 'host') return null
  const directory = workspaceDisplayDirectory(binding)
  if (!directory) return null
  if (binding.mode !== 'ssh') return { runtimeId, label: directory }
  if (!ssh || sshConnectionBusy(ssh.status)) return null
  return { runtimeId, label: `${ssh.name} · ${directory}` }
}

export interface McpSettingsItem {
  servers: Array<{
    name: string
    scope: McpConfigScope
    transport: 'stdio' | 'http'
    enabled: boolean
    builtinId?: 'context7' | 'github'
    secretHeaderNames: string[]
    suggestedSecretHeaderName?: string
    suggestedSecretKind?: 'api-key' | 'github-pat'
    oauth?: {
      status: 'connected' | 'available' | 'client-registration-required' | 'unavailable'
      message?: string
    }
  }>
  diagnostics: McpConfigDiagnostic[]
}

export type SetMcpServerEnabledRequest = McpSettingsTarget & {
  name: string
  enabled: boolean
}

export type AddMcpServerRequest = McpSettingsTarget & {
  name: string
  server: {
    transport: 'http'
    url: string
  } | {
    transport: 'stdio'
    command: string
    args: string[]
    cwd?: string
  }
}

export interface SaveMcpSecretHeaderRequest {
  scope: McpConfigScope
  serverName: string
  headerName: string
  secret?: string
  clearSecret?: boolean
}

export interface McpOAuthRequest {
  scope: McpConfigScope
  serverName: string
}

export interface OpenMcpConfigResult {
  ok: boolean
  error?: string
  document?: import('./ssh-mcp.ts').RemoteMcpDocument
}

export interface SettingsMutationResult<T = ConnectionSettingsSnapshot> {
  ok: boolean
  error?: string
  snapshot?: T
}
