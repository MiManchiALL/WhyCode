import { createContext, useContext, useId, useState } from 'react'
import type { LexicalEditor } from 'lexical'
import { serverViewKey, sshServers, type SshServer } from '@whycode/core/ssh'
import type { SshConnectionSnapshot, SshConnectionStatus } from '../../shared/ssh.ts'
import type { RuntimeWorkspace } from '../../shared/workspace.ts'
import { $insertServerReference } from './composer-input-state.ts'
import { ComposerOption, ComposerOptions } from './composer-options.tsx'
import { findServerTrigger, handlePickerKey } from './composer-picker.ts'
import { SshStatusDot } from './ssh-status.tsx'
import { connectionFor } from './use-ssh-workspace-connection.ts'

type ServerOption = Pick<SshServer, 'label' | 'scratchId'> & { status?: SshConnectionStatus }

export const ComposerServersContext = createContext<readonly ServerOption[]>([])

export function composerServers(workspace: RuntimeWorkspace, connections: readonly SshConnectionSnapshot[]): ServerOption[] {
  if (workspace.mode !== 'ssh' || !workspace.additional) return []
  return sshServers(workspace).map(({ target, label, scratchId }) => ({
    label, scratchId, status: connectionFor(connections, target)?.status,
  }))
}

export function useServerPicker(editor: LexicalEditor, disabled?: boolean) {
  const servers = useContext(ComposerServersContext)
  const [trigger, setTrigger] = useState<ReturnType<typeof findServerTrigger>>(null)
  const [index, setIndex] = useState(0)
  const id = useId()
  const matches = trigger && !disabled
    ? servers.filter(server => server.label.toLocaleLowerCase().includes(trigger.query)) : []
  const activeIndex = Math.min(index, matches.length - 1)
  const close = () => setTrigger(null)
  const select = (server: ServerOption) => {
    if (!trigger) return
    editor.update(() => $insertServerReference(trigger.start, server))
    close()
  }
  return {
    update(text: string, cursor: number | null) {
      if (!servers.length || disabled) return
      setTrigger(findServerTrigger(text, cursor))
      setIndex(0)
    },
    close,
    onKeyDown: (event: KeyboardEvent) => matches.length > 0 && handlePickerKey(event, {
      items: matches, activeIndex, setActiveIndex: setIndex, select, close, tab: true,
    }),
    menuId: matches.length ? id : undefined,
    activeId: matches.length ? `${id}-${activeIndex}` : undefined,
    menu: matches.length > 0 && (
      <div className="wc-slash-menu wc-menu-content wc-server-picker">
        <div className="wc-slash-group-label">会话服务器</div>
        <ComposerOptions id={id} label="会话服务器" activeIndex={activeIndex}>
          {matches.map((server, index) => (
            <ComposerOption key={serverViewKey(server)} id={id} index={index} activeIndex={activeIndex}
              title={server.label} onActivate={setIndex} onSelect={() => select(server)}>
              <SshStatusDot status={server.status} />
              <span className="truncate">{server.label}</span>
            </ComposerOption>
          ))}
        </ComposerOptions>
      </div>
    ),
  }
}
