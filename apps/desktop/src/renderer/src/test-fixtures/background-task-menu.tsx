import { flushSync } from 'react-dom'
import { createRoot } from 'react-dom/client'
import type { BackgroundTaskSummary } from '@whycode/core/background-command'
import { TaskHeader } from '../task-header.tsx'
import { ConversationFeedbackContext } from '../conversation-feedback.tsx'
import { ConversationPresentationCache } from '../conversation-presentation.ts'
import '../styles.css'

const root = createRoot(document.getElementById('root')!)
const cache = new ConversationPresentationCache()
export const stopCalls: string[] = []
export const feedback: { tone: string; message: string; floating?: boolean }[] = []
export let rejectStop: (reason: Error) => void

export function show(sessionId: string, statuses: Record<string, BackgroundTaskSummary['status']>) {
  const tasks = Object.entries(statuses).map(([id, status]): BackgroundTaskSummary => ({
    id, status, sessionId, label: id, kind: 'command', startedAt: new Date(0).toISOString(),
  }))
  flushSync(() => root.render(
    <ConversationFeedbackContext value={(tone, message, floating) => { feedback.push({ tone, message, floating }) }}>
      <TaskHeader
        sessionId={sessionId} title={sessionId} projectDir={null} workspaceMode="local"
        backgroundTasks={tasks} presentationCache={cache} rightPanelOpen={false}
        onStopBackgroundTask={task => {
          stopCalls.push(task.id)
          return new Promise<void>((_, reject) => { rejectStop = reject })
        }}
        onRename={async () => true} onOpenWorkspaceFolder={() => {}} onToggleRightPanel={() => {}}
      />
    </ConversationFeedbackContext>,
  ))
}
