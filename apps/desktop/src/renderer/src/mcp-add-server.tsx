import { useState } from 'react'
import type { AddMcpServerRequest, McpSettingsProject } from '../../shared/settings.ts'
import { SelectMenu } from './select-menu.tsx'
import {
  SettingsActionRow,
  SettingsButton,
  SettingsPanel,
  SettingsRow,
} from './settings-layout.tsx'

interface McpAddServerProps {
  project: McpSettingsProject | null
  onClose: () => void
  disabled: boolean
  onAdd: (request: AddMcpServerRequest) => Promise<boolean>
}

export function McpAddServer(props: McpAddServerProps) {
  const [scope, setScope] = useState<'global' | 'project'>('global')
  const [transport, setTransport] = useState<'http' | 'stdio'>('http')
  const [name, setName] = useState('')
  const [url, setUrl] = useState('')
  const [command, setCommand] = useState('')
  const [args, setArgs] = useState('')
  const [cwd, setCwd] = useState('')

  const submit = async () => {
    if (scope === 'project' && !props.project) return
    const server = transport === 'http'
      ? { transport, url }
      : {
          transport,
          command,
          args: args.split(/\r?\n/u).filter((argument) => argument.trim()),
          ...(cwd.trim() ? { cwd } : {}),
        }
    const target = scope === 'project' && props.project
      ? { scope, runtimeId: props.project.runtimeId } : { scope: 'global' as const }
    if (await props.onAdd({ ...target, name, server })) props.onClose()
  }

  return (
    <SettingsPanel padded={false}>
      <div className="px-4 py-3">
        <p className="text-sm font-medium text-[var(--wc-ink)]">添加 MCP 服务</p>
      </div>
      <SettingsRow label="名称" description="在配置和工具目录中使用的稳定名称。">
        <input
          className="wc-settings-input"
          value={name}
          onChange={(event) => setName(event.target.value)}
          placeholder="例如 github"
          disabled={props.disabled}
        />
      </SettingsRow>
      <SettingsRow label="作用域" className="[overflow-wrap:anywhere]" description={scope === 'project' ? props.project?.label ?? '当前项目不可用' : undefined}>
        <SelectMenu
          value={scope}
          options={[
            { value: 'global', label: '全局' },
            ...(props.project ? [{ value: 'project', label: '当前项目' }] : []),
          ]}
          onValueChange={(value) => setScope(value as 'global' | 'project')}
          ariaLabel="MCP 服务作用域"
          disabled={props.disabled}
          className="w-full"
        />
      </SettingsRow>
      <SettingsRow label="连接类型">
        <div className="flex flex-wrap gap-1.5 sm:justify-end">
          {(['http', 'stdio'] as const).map((value) => (
            <SettingsButton
              key={value}
              variant={transport === value ? 'primary' : 'secondary'}
              aria-pressed={transport === value}
              onClick={() => setTransport(value)}
              disabled={props.disabled}
            >
              {value === 'http' ? 'Streamable HTTP' : 'stdio'}
            </SettingsButton>
          ))}
        </div>
      </SettingsRow>

      {transport === 'http' ? (
        <SettingsRow label="服务 URL">
          <input
            className="wc-settings-input"
            value={url}
            onChange={(event) => setUrl(event.target.value)}
            placeholder="https://example.com/mcp"
            disabled={props.disabled}
          />
        </SettingsRow>
      ) : (
        <>
          <SettingsRow label="启动命令">
            <input
              className="wc-settings-input"
              value={command}
              onChange={(event) => setCommand(event.target.value)}
              placeholder="node"
              disabled={props.disabled}
            />
          </SettingsRow>
          <SettingsRow label="工作目录" description="可选；留空时使用默认工作目录。">
            <input
              className="wc-settings-input"
              value={cwd}
              onChange={(event) => setCwd(event.target.value)}
              disabled={props.disabled}
            />
          </SettingsRow>
          <SettingsRow label="参数" description="每行一个；参数内的空格会原样保留。">
            <textarea
              className="wc-settings-input min-h-20 resize-y"
              value={args}
              onChange={(event) => setArgs(event.target.value)}
              placeholder={'-y\n@example/mcp-server'}
              disabled={props.disabled}
            />
          </SettingsRow>
        </>
      )}

      <SettingsActionRow>
        <SettingsButton
          onClick={props.onClose}
          disabled={props.disabled}
        >
          取消
        </SettingsButton>
        <SettingsButton
          variant="primary"
          onClick={() => void submit()}
          disabled={props.disabled || (scope === 'project' && !props.project) || !name.trim() || (
            transport === 'http' ? !url.trim() : !command.trim()
          )}
        >
          添加并启用
        </SettingsButton>
      </SettingsActionRow>
    </SettingsPanel>
  )
}
