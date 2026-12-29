import { useRef } from 'react'
import { PERMISSION_MODES, type PermissionMode } from '@whycode/core/permissions'
import type {
  ContextUsageInfo,
  ModelRequestSettings,
  ReasoningEffort,
} from '@whycode/core'
import {
  Brain,
  Check,
  ChevronDown,
  ChevronRight,
  Plus,
  ShieldCheck,
  Sparkles,
  Users,
  Zap,
} from 'lucide-react'
import * as DropdownMenu from '@radix-ui/react-dropdown-menu'
import type { ModelListItem } from '../../shared/settings.ts'
import { ContextUsageMeter } from './context-usage-meter.tsx'
import { ComposerActionButton, type ComposerActionButtonProps } from './composer-action-button.tsx'

interface ConsensusControl {
  ready: boolean
  reason: string | null
  enabled: boolean
}

interface ComposerToolbarProps extends ComposerActionButtonProps {
  canAttachImages: boolean
  canAttachDocuments: boolean
  attachmentLocked: boolean
  configurationLocked: boolean
  permissionLocked: boolean
  permMode: PermissionMode
  consensus: ConsensusControl
  models: readonly ModelListItem[]
  modelId: string
  modelSettings: ModelRequestSettings
  contextUsage: ContextUsageInfo | null
  onFiles: (files: readonly File[]) => void
  onPermissionChange: (mode: PermissionMode) => void
  onToggleConsensus: () => void
  onModelChange: (modelId: string, settings?: ModelRequestSettings) => void
}

export function ComposerToolbar(props: ComposerToolbarProps) {
  return (
    <div className="wc-composer-toolbar">
      <div className="wc-composer-toolbar-leading">
        <AttachmentPicker {...props} />
        <PermissionMenu {...props} />
        <button
          type="button"
          className={`wc-composer-control wc-focus-ring flex h-8 items-center gap-1.5 rounded-xl px-2 transition-colors disabled:opacity-40 ${
            props.consensus.enabled
              ? 'bg-[var(--wc-sage)] text-[var(--wc-sage-ink)]'
              : 'text-[var(--wc-muted)] hover:bg-black/[0.045]'
          }`}
          disabled={props.configurationLocked || (!props.consensus.enabled && !props.consensus.ready)}
          onClick={props.onToggleConsensus}
          title={props.consensus.enabled
            ? '多 Agent 协商已开启'
            : props.consensus.reason ?? '开启多 Agent 协商'}
        >
          <Users size={14} />
          <span className="wc-composer-control-label">协商{props.consensus.enabled ? ' · 开' : ''}</span>
        </button>
      </div>
      <div className="wc-composer-toolbar-trailing">
        <ModelMenu {...props} />
        <ContextUsageMeter usage={props.contextUsage} />
        <ComposerActionButton {...props} />
      </div>
    </div>
  )
}

function AttachmentPicker(props: ComposerToolbarProps) {
  const input = useRef<HTMLInputElement>(null)
  const disabled = props.attachmentLocked || (!props.canAttachImages && !props.canAttachDocuments)
  return <>
    <input type="file" multiple ref={input} className="hidden" disabled={disabled}
      accept={props.canAttachDocuments ? undefined : 'image/png,image/jpeg,image/webp'}
      onChange={event => {
        props.onFiles(Array.from(event.currentTarget.files ?? []))
        event.currentTarget.value = ''
      }} />
    <button type="button" className="wc-icon-button" disabled={disabled} aria-label="添加附件" title="添加附件"
      onClick={() => input.current?.click()}><Plus size={18} /></button>
  </>
}

function PermissionMenu(props: ComposerToolbarProps) {
  const selected = PERMISSION_MODES.find((mode) => mode.id === props.permMode)
  return (
    <DropdownMenu.Root>
      <DropdownMenu.Trigger asChild>
        <button
          type="button"
          className="wc-composer-control wc-focus-ring flex h-8 items-center gap-1.5 rounded-xl px-2 text-[var(--wc-sand-ink)] transition-colors hover:bg-[var(--wc-sand)] disabled:opacity-40"
          disabled={props.permissionLocked}
          title="权限档位"
        >
          <ShieldCheck size={14} />
          <span className="wc-composer-control-label">{selected?.label ?? '权限'}</span>
          <ChevronDown size={12} className="wc-composer-control-chevron" />
        </button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content className="wc-menu-content" align="start" side="top" sideOffset={8}>
          <DropdownMenu.Label className="px-2 py-1 wc-type-tiny font-medium text-[var(--wc-faint)]">权限档位</DropdownMenu.Label>
          <DropdownMenu.RadioGroup value={props.permMode} onValueChange={(value) => props.onPermissionChange(value as PermissionMode)}>
            {PERMISSION_MODES.map((mode) => (
              <DropdownMenu.RadioItem key={mode.id} value={mode.id} className="wc-menu-item">
                <span className="flex size-4 items-center justify-center">
                  <DropdownMenu.ItemIndicator><Check size={14} /></DropdownMenu.ItemIndicator>
                </span>
                <div>
                  <div>{mode.label}</div>
                  <div className="wc-type-tiny text-[var(--wc-faint)]">{permissionDescription(mode.id)}</div>
                </div>
              </DropdownMenu.RadioItem>
            ))}
          </DropdownMenu.RadioGroup>
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  )
}

function ModelMenu(props: ComposerToolbarProps) {
  const selectedModel = props.models.find((model) => model.id === props.modelId)
  const available = selectedModel?.available && !selectedModel.retired
  const effort = available ? selectedModel.reasoningEffort : undefined
  const { reasoningEffort, fastMode } = props.modelSettings
  const selectedEffort = effort?.supported.find(level => level === reasoningEffort) ?? effort?.default
  const supportsFastMode = available && selectedModel.supportsFastMode
  const fast = supportsFastMode && fastMode === true
  const availableModels = props.models.filter((model) => model.available && !model.retired)
  const label = selectedModel?.displayName ?? '选择模型'
  return (
    <DropdownMenu.Root>
      <DropdownMenu.Trigger asChild>
        <button
          type="button"
          className="wc-composer-control wc-composer-model-trigger wc-focus-ring flex h-8 min-w-0 max-w-[18rem] items-center gap-1 overflow-hidden rounded-xl px-2 text-[var(--wc-muted)] transition-colors hover:bg-black/[0.045] disabled:opacity-40"
          disabled={props.configurationLocked}
          title={`${label}${selectedEffort ? ` · 推理 ${reasoningEffortLabel(selectedEffort)}` : ''}${fast ? ' · 快速模式' : ''}`}
        >
          <span className="min-w-0 truncate">{label}</span>
          {selectedEffort && <span className="shrink-0 text-[var(--wc-faint)]">{reasoningEffortLabel(selectedEffort)}</span>}
          {fast && <Zap size={13} className="shrink-0 text-[var(--wc-sand-ink)]" fill="currentColor" aria-label="快速模式已开启" />}
          <ChevronDown size={13} className="shrink-0" />
        </button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content className="wc-menu-content min-w-56" align="end" side="top" sideOffset={8}>
          <DropdownMenu.Sub>
            <DropdownMenu.SubTrigger className="wc-menu-item">
              <Sparkles size={15} />
              <span className="flex-1">模型</span>
              <span className="max-w-32 truncate text-[var(--wc-faint)]">{label}</span>
              <ChevronRight size={14} />
            </DropdownMenu.SubTrigger>
            <DropdownMenu.Portal>
              <DropdownMenu.SubContent className="wc-menu-content min-w-64" sideOffset={8}>
                <DropdownMenu.RadioGroup value={props.modelId} onValueChange={props.onModelChange}>
                  {availableModels.map((model) => (
                    <DropdownMenu.RadioItem key={model.id} value={model.id} className="wc-menu-item">
                      <span className="flex size-4 items-center justify-center">
                        <DropdownMenu.ItemIndicator><Check size={14} /></DropdownMenu.ItemIndicator>
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="truncate">{model.displayName}</div>
                        <div className="wc-type-tiny text-[var(--wc-faint)]">
                          {model.imageInputMode === 'native' ? '原生图片' : model.imageInputMode === 'auxiliary' ? '辅助识图' : '文本'}
                        </div>
                      </div>
                    </DropdownMenu.RadioItem>
                  ))}
                </DropdownMenu.RadioGroup>
              </DropdownMenu.SubContent>
            </DropdownMenu.Portal>
          </DropdownMenu.Sub>
          <DropdownMenu.Sub>
            <DropdownMenu.SubTrigger className="wc-menu-item" disabled={!effort}>
              <Brain size={15} />
              <span className="flex-1">推理强度</span>
              <span className="text-[var(--wc-faint)]">{selectedEffort ? reasoningEffortLabel(selectedEffort) : '默认'}</span>
              <ChevronRight size={14} />
            </DropdownMenu.SubTrigger>
            {effort && (
              <DropdownMenu.Portal>
                <DropdownMenu.SubContent className="wc-menu-content min-w-44" sideOffset={8}>
                  <DropdownMenu.RadioGroup
                    value={selectedEffort}
                    onValueChange={value => {
                      const level = effort.supported.find(item => item === value)
                      if (level) props.onModelChange(props.modelId, { ...props.modelSettings, reasoningEffort: level })
                    }}
                  >
                    {effort.supported.map((level) => (
                      <DropdownMenu.RadioItem key={level} value={level} className="wc-menu-item">
                        <span className="flex size-4 items-center justify-center">
                          <DropdownMenu.ItemIndicator><Check size={14} /></DropdownMenu.ItemIndicator>
                        </span>
                        {reasoningEffortLabel(level)}
                      </DropdownMenu.RadioItem>
                    ))}
                  </DropdownMenu.RadioGroup>
                </DropdownMenu.SubContent>
              </DropdownMenu.Portal>
            )}
          </DropdownMenu.Sub>
          {supportsFastMode && (
            <DropdownMenu.CheckboxItem
              className="wc-menu-item"
              checked={fast}
              onCheckedChange={checked => props.onModelChange(props.modelId, { ...props.modelSettings, fastMode: checked })}
            >
              <Zap size={15} />
              <span className="flex-1">
                快速模式
                <span className="wc-type-tiny block text-[var(--wc-faint)]">可能增加费用或用量</span>
              </span>
              <span aria-hidden="true" className="wc-settings-switch"><span /></span>
            </DropdownMenu.CheckboxItem>
          )}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  )
}

function permissionDescription(mode: PermissionMode): string {
  if (mode === 'readonly') return '只读探索，写入与执行直接停止'
  if (mode === 'default') return '编辑和命令按边界询问'
  if (mode === 'acceptEdits') return '自动接受项目内文件编辑'
  return '在既定安全边界内自动执行'
}

function reasoningEffortLabel(level: ReasoningEffort): string {
  return {
    none: '关闭',
    minimal: '最少',
    low: '低',
    medium: '中',
    high: '高',
    xhigh: '极高',
    max: '最高',
  }[level]
}
