import { isRemoteWorkspace } from '../../shared/workspace.ts'
import { useEffect, useState } from 'react'
import { Folder, Layers, X } from 'lucide-react'
import type { SidebarProject } from '../../shared/projects.ts'
import type { SshConnectionSnapshot } from '../../shared/ssh.ts'
import type { StartSshSession } from './ssh-actions.tsx'
import { useSshDisplayGroup } from './ssh-groups.tsx'
import { SshProjectIcon } from './ssh-status.tsx'
import { connectionFor } from './use-ssh-workspace-connection.ts'
import { ProjectPicker } from './project-picker.tsx'
import { useConversationFeedback } from './conversation-feedback.tsx'
import { fileName, filePathKey } from './local-files.ts'
import {
  workspaceProjectDirectory,
  type RuntimeWorkspace,
  type WorkspaceCandidate,
} from '../../shared/workspace.ts'
import { WorkspaceStartControls } from './workspace-start-controls.tsx'

interface WorkspaceContextBarProps {
  runtimeId: string | null
  workspace: RuntimeWorkspace
  projects: readonly SidebarProject[]
  sshConnections: readonly SshConnectionSnapshot[]
  projectDir: string | null
  baseRef: string | null
  busy: boolean
  canChangeWorkspace: boolean
  onPickProject: (id?: string) => void
  onClearProject: () => void
  onStart: StartSshSession
}

export function WorkspaceContextBar(props: WorkspaceContextBarProps) {
  const [candidate, setCandidate] = useState<WorkspaceCandidate | null>(null)
  const feedback = useConversationFeedback()
  const projectSelected = props.workspace.mode !== 'pending-managed' && Boolean(props.projectDir)
  const ssh = props.workspace.mode === 'ssh' ? props.workspace : undefined
  const group = useSshDisplayGroup(props.workspace, props.runtimeId)
  const projectIcon = group ? <Layers size={14} />
    : ssh ? <SshProjectIcon size={14} status={connectionFor(props.sshConnections, ssh.target)?.status} /> : <Folder size={14} />
  const selectedDirectory = group ? null : workspaceProjectDirectory(props.workspace)
  const selectedProject = selectedDirectory
    ? props.projects.find(project => props.workspace.mode === 'ssh'
      ? project.remote?.target === props.workspace.target && project.directory === selectedDirectory
      : props.workspace.mode === 'host'
        ? project.host?.id === props.workspace.hostId && (props.workspace.managed
          ? project.host.managed
          : filePathKey(project.directory) === filePathKey(selectedDirectory))
        : !project.remote && !project.host && filePathKey(project.directory) === filePathKey(selectedDirectory))
    : undefined
  const picker = {
    projects: props.projects, sshConnections: props.sshConnections,
    selectedId: selectedProject?.id, selectedGroupId: group?.id,
    onSelect: props.onPickProject, onStart: props.onStart,
  }
  useEffect(() => {
    setCandidate(null)
    if (!props.runtimeId || !props.canChangeWorkspace || !selectedDirectory || isRemoteWorkspace(props.workspace)) return
    let active = true
    void window.whycode.inspectDraftWorkspace(props.runtimeId).then(result => {
      if (!active) return
      if (result.ok) setCandidate(result.value)
      else feedback('error', `工作文件夹检查失败：${result.error}`)
    }).catch(error => {
      if (active) feedback('error', `工作文件夹检查失败：${error instanceof Error ? error.message : String(error)}`)
    })
    return () => { active = false }
  }, [props.runtimeId, props.canChangeWorkspace, selectedDirectory, props.workspace.mode, feedback])
  return (
    <div className="mb-1.5 flex min-w-0 flex-wrap items-center gap-1.5 rounded-xl bg-black/[0.035] px-2 py-1.5">
      {projectSelected && props.projectDir ? (
        <div className={`flex min-w-0 max-w-[22rem] items-center rounded-lg wc-type-tiny text-[var(--wc-muted)] ${
          props.canChangeWorkspace
            ? 'group/project transition-colors hover:bg-white/70 hover:text-[var(--wc-ink)]'
            : ''
        }`}>
          {props.canChangeWorkspace ? (
            <button
              type="button"
              className="wc-focus-ring flex size-6 shrink-0 items-center justify-center rounded-full"
              disabled={props.busy}
              onClick={props.onClearProject}
              aria-label="移除当前项目"
              title="移除当前项目"
            >
              <span className="inline-flex group-hover/project:hidden">{projectIcon}</span>
              <span className="hidden size-3.5 items-center justify-center rounded-full bg-[var(--wc-faint)] text-white group-hover/project:flex">
                <X size={9} strokeWidth={2.5} />
              </span>
            </button>
          ) : (
            <span className="flex size-6 shrink-0 items-center justify-center" aria-hidden="true">
              {projectIcon}
            </span>
          )}
          {props.canChangeWorkspace ? (
            <ProjectPicker {...picker}>
              <button
                type="button"
                className="wc-focus-ring min-w-0 truncate rounded-lg py-1 pl-0.5 pr-1.5 text-left"
                disabled={props.busy}
                title={`更改项目：${group?.name ?? props.projectDir}`}
              >
                {group?.name ?? selectedProject?.name ?? fileName(props.projectDir)}
              </button>
            </ProjectPicker>
          ) : (
            <span
              className="min-w-0 truncate py-1 pl-0.5 pr-1.5"
              title={group?.name ?? props.projectDir}
            >
              {group?.name ?? (props.workspace.mode === 'host' && props.workspace.managed ? '默认工作文件夹' : fileName(props.projectDir))}
            </span>
          )}
        </div>
      ) : (
        <ProjectPicker {...picker}>
          <button
            type="button"
            className="wc-focus-ring flex min-w-0 max-w-[22rem] items-center gap-1.5 rounded-lg px-1.5 py-1 wc-type-tiny text-[var(--wc-muted)] hover:bg-white/70 hover:text-[var(--wc-ink)] disabled:cursor-default disabled:opacity-60"
            disabled={props.busy || !props.canChangeWorkspace}
            title="选择项目；Git 仓库可继续选择 Local 或 Worktree"
          >
            <Folder size={14} className="shrink-0" />
            <span className="truncate">选择项目</span>
          </button>
        </ProjectPicker>
      )}

      {props.workspace.mode === 'host' && <span className="truncate rounded-md bg-black/[0.04] px-2 py-1 text-xs text-[var(--wc-muted)]">主机 · {selectedProject?.host?.label ?? props.workspace.label}</span>}
      {ssh && !group && <span className="truncate rounded-md bg-black/[0.04] px-2 py-1 text-xs text-[var(--wc-muted)]" title={ssh.label}>SSH · {ssh.label}</span>}
      {props.canChangeWorkspace && projectSelected && candidate?.repositoryDirectory && (
        <WorkspaceStartControls
          candidate={candidate}
          mode={props.workspace.mode}
          baseRef={props.baseRef}
          busy={props.busy}
          onStart={props.onStart}
        />
      )}
    </div>
  )
}
