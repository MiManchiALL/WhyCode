import { StrictMode, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { ConversationFeedbackContext, ConversationFeedbackToast, useConversationFeedbackState } from '../conversation-feedback.tsx'
import { ConnectionSettingsPanel } from '../connection-settings-panel.tsx'
import { RetainedWorkspaceCleanup } from '../retained-workspace-cleanup.ts'
import { SessionDeleteDialog } from '../session-delete-dialog.tsx'
import { SshActionsProvider, type StartSshSession } from '../ssh-actions.tsx'
import { SshSettings } from '../ssh-settings.tsx'
import { RightPanelSessionStore } from '../right-panel-state.ts'
import { TaskInspector } from '../task-inspector.tsx'
import { sshWorkspaceView } from '../../../shared/workspace.ts'
import type { SessionListItem } from '../../../shared/session.ts'
import type { SshConnectionSnapshot } from '../../../shared/ssh.ts'
import type { SshWorkspace } from '@whycode/core/ssh'
import { AppSidebar } from '../app-sidebar.tsx'
import { WorkspaceContextBar } from '../workspace-context-bar.tsx'
import { usePanelLayout } from '../use-panel-layout.ts'
import { TaskHeader } from '../task-header.tsx'
import { ConversationPresentationCache } from '../conversation-presentation.ts'
import { useSshConnections } from '../use-ssh-workspace-connection.ts'
import { ComposerInput } from '../composer-input.tsx'
import { ComposerText } from '../composer-text.ts'
import { composerServers, ComposerServersContext } from '../server-picker.tsx'
import { UserMessageBubble } from '../user-message-card.tsx'
import '../styles.css'

export { SessionViews } from '../session-views.ts'

const root = createRoot(document.getElementById('root')!)

const fail = (message: string) => { throw new Error(message) }
function SshHeader({ target, onStart }: { target: string; onStart?: StartSshSession }) {
  const { connections } = useSshConnections(true, fail)
  const hosts = Array.isArray(connections) ? connections : []
  const [changed, setWorkspace] = useState<SshWorkspace>()
  const workspace: SshWorkspace = changed ?? {
    mode: 'ssh', target, label: hosts.find(item => item.target === target)?.name ?? '第一台',
    home: '/home/fixture', workingDirectory: '/home/fixture/project',
  }
  const [panels] = useState(() => new RightPanelSessionStore(null))
  const [cache] = useState(() => new ConversationPresentationCache())
  const [view, setView] = useState(() => panels.get('fixture'))
  const [input] = useState(() => new ComposerText())
  const [sent, setSent] = useState('')
  const selected = view.serverKey ?? 'initial'
  const activeWorkspace = sshWorkspaceView(workspace, selected)
  const title = target === 'host0' ? '你好' : '比较训练结果'
  return <div className="flex h-screen">
    {onStart && <SshSidebar title={title} workspace={workspace} connections={hosts} onStart={onStart} />}
    <section className="flex min-w-0 flex-1 flex-col">
      <TaskHeader title={title} sessionId={target} projectDir={activeWorkspace.workingDirectory}
        workspaceMode="ssh" presentationCache={cache} backgroundTasks={[]} rightPanelOpen={false}
        onStopBackgroundTask={async () => {}} onOpenWorkspaceFolder={() => {}} onToggleRightPanel={() => {}} onRename={async () => true}
        ssh={{ runtimeId: target, workspace, connections: hosts, loading: connections === 'loading',
          onChanged: next => {
            setView(panels.selectServer('fixture', view, next))
            setWorkspace(next)
          },
        }} />
      {workspace.additional && <div className="ml-auto h-96 w-72">
        <TaskInspector runtimeId="fixture" workspace={activeWorkspace} conversationStarted
          servers={{ workspace, selected, onSelect: key => setView(panels.selectServer('fixture', view, workspace, key)) }} view="plan" activeSkills={[]} plan={null} subagents={[]} gitAccess="disabled"
          gitData={{ snapshot: null, loading: false, error: null, unavailableReason: null, refresh() {} }}
          onViewChange={() => {}} onOpenGit={() => {}} onOpenSubagents={() => {}} />
      </div>}
      {onStart && <div className="mt-auto p-3">
        {sent && <UserMessageBubble text={sent} />}
        <ComposerServersContext value={composerServers(workspace, hosts)}>
          <div className="wc-composer p-2">
            <ComposerInput text={input} runtimeId={target} scopeKey={target} className="wc-composer-text p-1"
              onKeyDown={event => {
                if (event.key !== 'Enter') return
                event.preventDefault()
                setSent(input.getSnapshot())
                input.set('')
              }} />
          </div>
        </ComposerServersContext>
        <WorkspaceContextBar runtimeId={target} workspace={workspace} projects={[]} sshConnections={hosts}
          projectDir={workspace.workingDirectory} baseRef={null} busy={false} canChangeWorkspace
          onPickProject={() => {}} onClearProject={() => {}} onStart={onStart} />
      </div>}
    </section>
  </div>
}

function SshSidebar({ title, workspace, connections, onStart }: {
  title: string; workspace: SshWorkspace; connections: SshConnectionSnapshot[]; onStart: StartSshSession
}) {
  const layout = usePanelLayout(false, () => {})
  const now = new Date().toISOString()
  const session: SessionListItem = {
    sessionId: workspace.target, workspace, title, lastUserText: title, createdAt: now, updatedAt: now, status: 'idle',
    modelId: 'fixture', reasoningEffort: 'default', referencedModelIds: [], resumable: true,
    isCurrent: true, running: false, pinned: false, hasUnreadCompletion: false,
  }
  const projects = connections.filter(host => host.target === 'host0' || host.target === 'host2').map(host => ({
    id: host.id, name: 'project', directory: '/home/fixture/project', remote: { target: host.target!, label: host.name },
    sessionIds: host.target === workspace.target ? [session.sessionId] : [],
  }))
  return <AppSidebar layout={layout} collapsed={false} sessions={[session]} projects={projects} sshConnections={connections}
    onStartSession={onStart} selectedSessionId={session.sessionId} error={null} busy={false} navigationLocked={false}
    deletingSessionIds={new Set()} onCollapsedChange={() => {}} onNewSession={() => {}} onSelectProject={() => {}}
    onRenameProject={async () => false} onRemoveProject={() => {}} onResume={() => {}} onPinnedChange={() => {}}
    onRename={async () => false} onDelete={async () => null} onError={fail} onOpenSettings={() => {}} />
}

export function clearSettings() {
  root.render(null)
}

export function showProjectPicker(onStart: StartSshSession) {
  root.render(<ConversationFeedbackContext value={fail}>
    <SshActionsProvider>
      <div className="flex h-screen flex-col justify-end p-4">
        <WorkspaceContextBar runtimeId="draft" workspace={{ mode: 'pending-managed', id: 'draft', workingDirectory: '/draft' }}
          projects={[{ id: 'local', name: '示例项目', directory: '/example', sessionIds: [] }]} sshConnections={[]}
          projectDir={null} baseRef={null} busy={false} canChangeWorkspace onStart={onStart}
          onPickProject={() => fail('误选了普通项目')} onClearProject={() => {}} />
      </div>
    </SshActionsProvider>
  </ConversationFeedbackContext>)
}

export function showSettings(headerTarget?: string, onSelectProject: StartSshSession = async () => false) {
  root.render(<StrictMode><SshSettingsFixture target={headerTarget} onStart={onSelectProject} /></StrictMode>)
}

function SshSettingsFixture({ target, onStart }: { target?: string; onStart: StartSshSession }) {
  const { conversationFeedback, showConversationFeedback, dismissConversationFeedback } = useConversationFeedbackState()
  return <ConversationFeedbackContext value={showConversationFeedback}>
    <SshActionsProvider>
      {target ? <SshHeader target={target} onStart={onStart} /> : <div className="wc-settings-sections">
        <SshSettings onSelectProject={onStart} />
      </div>}
      {conversationFeedback?.floating && <ConversationFeedbackToast key={conversationFeedback.id} feedback={conversationFeedback}
        floating onDismiss={dismissConversationFeedback} />}
    </SshActionsProvider>
  </ConversationFeedbackContext>
}

function SshNavigation() {
  const [settings, setSettings] = useState(true)
  const [target, setTarget] = useState<string | null>(null)
  const [cleanup] = useState(() => new RetainedWorkspaceCleanup(async () => {}, fail))
  const { conversationFeedback, showConversationFeedback, dismissConversationFeedback, clearSessionFeedback } = useConversationFeedbackState()
  return <ConversationFeedbackContext value={showConversationFeedback}>
    <SshActionsProvider>
      <main>
        {!settings && <button onClick={() => setSettings(true)}>打开设置</button>}
        <button onClick={() => { clearSessionFeedback(); setTarget(target ? null : 'fixture') }}>切换会话</button>
        {target ? <SshHeader target={target} /> : <p>当前对话</p>}
      </main>
      {settings && <ConnectionSettingsPanel initialSection="ssh" mcpProject={null} workspaceCleanup={cleanup}
        conversationFontSize={14} onConversationFontSizeChange={() => {}}
        completionSound={{ enabled: false, setEnabled: () => {}, preview: () => {} }}
        onError={fail} onClose={() => setSettings(false)} onChanged={() => {}} onStartSession={async () => false} />}
      {conversationFeedback && <ConversationFeedbackToast key={conversationFeedback.id} feedback={conversationFeedback}
        floating={settings || conversationFeedback.floating} onDismiss={dismissConversationFeedback} />}
    </SshActionsProvider>
  </ConversationFeedbackContext>
}

export function showSshNavigation() {
  root.render(<StrictMode><SshNavigation /></StrictMode>)
}

export function showFailedDeletion(sessionId: string) {
  root.render(<SessionDeleteDialog sessionId={sessionId} workspaceMode="ssh" remoteFailure="failed" error="服务器未响应"
    onDelete={window.whycode.deleteSession} onClose={() => root.render(null)} onError={fail} />)
}
