import { useState } from 'react'
import * as DropdownMenu from '@radix-ui/react-dropdown-menu'
import { ArrowLeft, FileJson, Folder, MoreHorizontal, Plus } from 'lucide-react'
import type {
  AddMcpServerRequest,
  McpOAuthRequest,
  McpSettingsItem,
  McpSettingsProject,
  McpSettingsTarget,
  SaveMcpSecretHeaderRequest,
  SetMcpServerEnabledRequest,
} from '../../shared/settings.ts'
import { McpAddServer } from './mcp-add-server.tsx'
import { McpOAuthEditor } from './mcp-oauth.tsx'
import { McpSecretHeaderEditor } from './mcp-secret-header.tsx'
import { SettingsButton, SettingsPanel, SettingsSection, SettingsSwitch } from './settings-layout.tsx'

interface McpSettingsEditorProps {
  settings: McpSettingsItem | null
  project: McpSettingsProject | null
  target: McpSettingsTarget
  failed: boolean
  disabled: boolean
  onManageProject?: (runtimeId: string | null) => void
  onSetEnabled: (request: SetMcpServerEnabledRequest) => Promise<boolean>
  onAddServer: (request: AddMcpServerRequest) => Promise<boolean>
  onSaveSecretHeader: (request: SaveMcpSecretHeaderRequest) => Promise<boolean>
  onAuthorizeOAuth: (request: McpOAuthRequest) => Promise<boolean>
  onDisconnectOAuth: (request: McpOAuthRequest) => Promise<boolean>
  onOpenConfig: () => Promise<void>
}

export function McpSettingsEditor(props: McpSettingsEditorProps) {
  const [adding, setAdding] = useState(false)
  const { settings, project, target, disabled } = props
  const managing = target.scope === 'project'
  return (
    <SettingsSection
      title={managing ? '当前项目' : 'MCP 服务'}
      description={managing ? project?.label ?? '' : '配置变更将在新会话中生效。'}
      actions={managing ? (
        <div className="flex flex-wrap items-center gap-2">
          <SettingsButton disabled={!props.onManageProject} onClick={() => props.onManageProject?.(null)}>
            <ArrowLeft size={14} />返回全局
          </SettingsButton>
          <SettingsButton disabled={disabled} onClick={() => void props.onOpenConfig()}>
            <FileJson size={14} />编辑项目配置
          </SettingsButton>
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          {!adding && <SettingsButton disabled={disabled} onClick={() => setAdding(true)}>
            <Plus size={14} />添加 MCP 服务
          </SettingsButton>}
          <DropdownMenu.Root>
            <DropdownMenu.Trigger asChild>
              <button type="button" className="wc-icon-button wc-focus-ring size-8" aria-label="更多 MCP 操作" disabled={disabled}>
                <MoreHorizontal size={18} />
              </button>
            </DropdownMenu.Trigger>
            <DropdownMenu.Portal>
              <DropdownMenu.Content className="wc-menu-content" align="end" sideOffset={5}>
                <DropdownMenu.Item className="wc-menu-item" onSelect={() => void props.onOpenConfig()}>
                  <FileJson size={15} />编辑全局配置
                </DropdownMenu.Item>
                {project && <DropdownMenu.Item className="wc-menu-item" onSelect={() => props.onManageProject?.(project.runtimeId)}>
                  <Folder size={15} />管理当前项目 MCP
                </DropdownMenu.Item>}
              </DropdownMenu.Content>
            </DropdownMenu.Portal>
          </DropdownMenu.Root>
        </div>
      )}
    >
      {adding && <McpAddServer project={project} disabled={disabled} onAdd={props.onAddServer} onClose={() => setAdding(false)} />}
      {!settings && (props.failed || managing) && (
        <p role="status" className="wc-type-caption text-[var(--wc-muted)]">
          {props.failed ? '设置暂不可用，请重新进入后重试。' : '正在读取项目配置…'}
        </p>
      )}
      {settings?.diagnostics.map(({ server, message }, index) => (
        <p key={index} className="wc-type-caption text-[var(--wc-danger)] [overflow-wrap:anywhere]">
          {server && `${server} · `}{message}
        </p>
      ))}
      {settings && !settings.servers.length && !settings.diagnostics.length && (
        <p className="wc-type-caption text-[var(--wc-muted)]">{managing ? '当前项目尚未配置 MCP 服务。' : '尚未配置全局 MCP 服务。'}</p>
      )}
      {settings && settings.servers.length > 0 && (
        <SettingsPanel padded={false} className="[overflow-wrap:anywhere]">
          {settings.servers.map((server, index) => (
            <section key={server.name} className={index ? 'border-t border-[var(--wc-line-strong)]' : undefined}>
              <header className="flex min-w-0 items-center justify-between gap-3 px-4 py-3">
                <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                  <p className="text-sm font-medium text-neutral-900">{server.name}</p>
                  <Badge text={server.transport === 'http' ? 'Streamable HTTP' : 'stdio'} />
                  {server.builtinId && <Badge text="内置默认" />}
                </div>
                <SettingsSwitch
                  checked={server.enabled}
                  onCheckedChange={enabled => void props.onSetEnabled({ ...target, name: server.name, enabled })}
                  disabled={disabled}
                  ariaLabel={`${server.name} MCP 服务`}
                />
              </header>
              {!managing && server.transport === 'http' && (
                <div className="px-4 pb-3">
                  <McpSecretHeaderEditor server={server} disabled={disabled} onSave={props.onSaveSecretHeader} />
                  <McpOAuthEditor server={server} disabled={disabled} onAuthorize={props.onAuthorizeOAuth} onDisconnect={props.onDisconnectOAuth} />
                </div>
              )}
            </section>
          ))}
        </SettingsPanel>
      )}
    </SettingsSection>
  )
}

function Badge({ text }: { text: string }) {
  return <span className="whitespace-nowrap rounded bg-neutral-100 px-1.5 py-0.5 wc-type-tiny text-neutral-600">{text}</span>
}
