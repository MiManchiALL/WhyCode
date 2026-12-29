import { createRoot } from 'react-dom/client'
import type { ModelRequestSettings } from '@whycode/core'
import type { ContextUsageInfo } from '@whycode/core/events'
import { ComposerToolbar } from '../composer-toolbar.tsx'
import '../styles.css'
import '../popup-focus.ts'

const root = createRoot(document.getElementById('root')!)

export function mount(
  mode: 'append' | 'replace' | null = 'append',
  modelId = 'normal',
  modelSettings: ModelRequestSettings = { reasoningEffort: 'default' },
) {
  const usage: ContextUsageInfo = {
    usedTokens: mode === 'replace' ? 20_000 : 24_000, contextWindow: 200_000, autoCompactThreshold: 160_000,
    breakdown: { systemPromptTokens: mode === 'replace' ? 1_000 : 5_000, toolTokens: 4_000, messageTokens: 15_000 },
    details: {
      system: { builtIn: mode === 'replace' ? 0 : 4_000, custom: 1_000, mode: mode ?? 'off' },
      tools: { builtIn: mode === 'replace' ? 4_000 : 3_000, mcp: mode === 'replace' ? 0 : 1_000 },
      messages: { agents: 1_200, subagents: 600, skills: 1_500, context: 11_700 },
    },
  }
  root.render(<main data-mode={mode}>
    <button type="button" id="outside" style={{ margin: 24 }}>外部按钮</button>
    <div style={{ position: 'absolute', left: 24, right: 24, bottom: 48 }}>
      <ComposerToolbar
        runtimeId="test" workStartedAt={null} runningSubagentCount={0} primaryAction="send"
        stopping={false} stopDisabled={false} sendDisabled={false} onSend={() => {}} onStop={() => {}}
        canAttachImages={false} canAttachDocuments={false} attachmentLocked={false} onFiles={() => {}}
        configurationLocked={false} permissionLocked={false} permMode="default" onPermissionChange={() => {}}
        consensus={{ enabled: false, ready: false, reason: null }} onToggleConsensus={() => {}}
        models={['normal', 'fast'].map(id => ({
          id, displayName: id === 'fast' ? '测试模型（CLIProxyAPI）' : '普通模型',
          available: true, retired: false, hasKey: true, supportsImageInput: true, imageInputMode: 'native',
          reasoningEffort: { supported: ['low', 'high'], default: 'low' }, supportsFastMode: id === 'fast',
        }))}
        modelId={modelId} modelSettings={modelSettings} onModelChange={(id, settings) => mount(mode, id, settings)}
        contextUsage={mode === null ? null : usage}
      />
    </div>
  </main>)
}
