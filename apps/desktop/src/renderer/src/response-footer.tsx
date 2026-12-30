import type { Block } from '../../shared/conversation-state.ts'
import type { ResponsePresentation } from './response-presentation.ts'
import { memo, useContext } from 'react'
import type { RightPanelPage } from './right-panel-state.ts'
import { MessageActions } from './message-actions.tsx'
import { PresentedFiles } from './presented-files.tsx'
import { ResponseFileChanges } from './response-file-changes.tsx'
import { SourceCapsule } from './source-capsules.tsx'
import { copyResponseText, ResponseSourcesContext } from './response-presentation.ts'

export const ResponseFooter = memo(function ResponseFooter({ runtimeId, remote, projectDir, activity, final, presentation, onOpenFile, onOpenChanges, onRevealRestore, onFork }: {
  remote?: boolean
  runtimeId: string
  projectDir: string | null
  activity: readonly Block[]
  final: readonly Block[]
  presentation: ResponsePresentation | null
  onOpenFile?: (page: Extract<RightPanelPage, { kind: 'file' }>) => void
  onOpenChanges?: (page: Extract<RightPanelPage, { kind: 'changes' }>) => void
  onRevealRestore?: () => void
  onFork?: () => void
}) {
  const response = useContext(ResponseSourcesContext)
  const last = final.findLast(block => block.kind === 'text')
  if (!last || !response) return null
  return <div className="px-1 pb-2" data-response-footer>
    {presentation?.files.length ? <PresentedFiles ssh={presentation.ssh} remote={remote} files={presentation.files} runtimeId={runtimeId} onOpenFile={onOpenFile} /> : null}
    {onOpenChanges && <ResponseFileChanges runtimeId={runtimeId} projectDir={projectDir} activity={activity} onOpenChanges={onOpenChanges} onRevealRestore={onRevealRestore} />}
    {response.sources.length ? (
      <div className="wc-source-list" role="list" aria-label="来源">
        {response.sources.map(source => <div className="wc-source-item" role="listitem" key={source.url}>
          <SourceCapsule source={source} />
        </div>)}
      </div>
    ) : null}
    <MessageActions timestamp={last.timestamp}
      text={copyResponseText(response, presentation)}
      className="mt-2" onFork={onFork} />
  </div>
})
