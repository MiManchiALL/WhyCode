import { join } from 'node:path'
import { app, BrowserWindow, ipcMain, type WebContents } from 'electron'
import { z } from 'zod'
import { IPC } from '../../shared/ipc.ts'
import { scratchSelectionSchema, sshConnectionInputSchema, sshGroupInputSchema, sshSelectionsSchema, type SshRequest, type SshResult } from '../../shared/ssh.ts'
import type { ProjectStore } from '../project-store.ts'
import { onRendererPageEnd } from '../renderer-page-lifecycle.ts'
import type { SshWorkspaces } from './workspaces.ts'
import { SshGroups } from './groups.ts'
import { SshCredentialsRequiredError, targetIdentity } from './connections.ts'
import { SshSkillSync } from './skill-sync.ts'
import { ModifiedSshSkillsError } from './skill-remote.ts'
import { sshSkillIdSchema, sshSkillSelectionSchema } from '../../shared/ssh-skills.ts'
import { remoteMcpSelectionSchema, remoteMcpProjectPathSchema } from '../../shared/ssh-mcp.ts'
import type { SshMcpProjects } from './mcp-projects.ts'
import type { SettingsMutationResult } from '../../shared/settings.ts'

const requestSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('list') }),
  z.object({ action: z.literal('groups') }),
  z.object({ action: z.literal('group-save'), group: sshGroupInputSchema }),
  z.object({ action: z.literal('group-remove'), id: z.string().uuid() }),
  z.object({ action: z.literal('session-add'), runtimeId: z.string().uuid(), members: sshSelectionsSchema }),
  z.object({ action: z.literal('session-usage'), runtimeId: z.string().uuid(), target: z.string().min(1).max(4096) }),
  z.object({ action: z.literal('session-remove'), runtimeId: z.string().uuid(), target: z.string().min(1).max(4096), keepFiles: z.boolean().optional() }),
  z.object({ action: z.literal('save'), connection: sshConnectionInputSchema }),
  z.object({ action: z.literal('connect'), id: z.string().uuid(), fingerprint: z.string().optional(), secret: z.string().max(16384).optional() }),
  z.object({ action: z.enum(['disconnect', 'remove-local']), id: z.string().uuid() }),
  z.object({ action: z.literal('remove'), id: z.string().uuid(), allowModified: z.array(sshSkillIdSchema).max(2000).optional(), keepModified: z.array(sshSkillIdSchema).max(2000).optional() }),
  z.object({ action: z.enum(['skills-list', 'skills-status']), id: z.string().uuid() }),
  z.object({ action: z.literal('skills-sync'), id: z.string().uuid(), skills: sshSkillSelectionSchema.max(200) }),
  z.object({ action: z.literal('skills-clean'), id: z.string().uuid(), skills: sshSkillSelectionSchema, allowModified: z.array(sshSkillIdSchema).max(2000) }),
  z.object({ action: z.literal('directory'), id: z.string().uuid(), path: z.string().max(4096).optional() }),
  z.object({ action: z.literal('project'), id: z.string().uuid(), path: z.string().max(4096) }),
  z.object({ action: z.literal('mcp-list'), id: z.string().uuid(), directory: remoteMcpProjectPathSchema.optional() }),
  z.object({ action: z.literal('mcp-remove'), id: z.string().uuid(), projects: z.array(remoteMcpSelectionSchema).min(1).max(1000) }),
  z.object({ action: z.literal('scratch-list'), id: z.string().uuid() }),
  z.object({ action: z.literal('scratch-cancel') }),
  z.object({ action: z.literal('scratch-remove'), id: z.string().uuid(), selection: scratchSelectionSchema }),
])
export function registerSshIpc(
  workspaces: SshWorkspaces, projects: ProjectStore, onSkillsChanged: () => void, mcp: SshMcpProjects,
  mutateSettings: (operation: () => Promise<void>) => Promise<SettingsMutationResult<undefined>>,
  manageServers: (request: Extract<SshRequest, { runtimeId: string }>) => Promise<SshResult>,
): void {
  const { connections, scratch } = workspaces
  const groups = new SshGroups(join(app.getPath('userData'), 'ssh-groups.json'), connections)
  const scans = new WeakMap<WebContents, AbortController>()
  const skills = new SshSkillSync(connections, app.getPath('home'), onSkillsChanged)
  connections.on('connected', id => { void skills.initialize(id) })
  ipcMain.handle(IPC.ssh, async (event, value: unknown): Promise<SshResult> => {
    try {
      if (!BrowserWindow.fromWebContents(event.sender) || event.senderFrame !== event.sender.mainFrame) throw new Error('仅主页面可管理 SSH 连接')
      const request = requestSchema.parse(value)
      switch (request.action) {
        case 'session-add': case 'session-usage': case 'session-remove': return await manageServers(request)
        case 'groups': return { ok: true, groups: await groups.list() }
        case 'group-save': return { ok: true, groups: await groups.save(request.group) }
        case 'group-remove': return { ok: true, groups: await groups.remove(request.id) }
        case 'list': return { ok: true, connections: (await connections.store.list()).map(connection => ({
          ...connection, status: connections.status(connection.id),
          ...(connection.fingerprint ? { target: targetIdentity(connection, connection.fingerprint) } : {}),
        })) }
        case 'save': {
          const connection = await connections.save(request.connection)
          return { ok: true, connection: { ...connection, status: connections.status(connection.id) } }
        }
        case 'connect': return { ok: true, connect: await connections.connect(request.id, request.fingerprint, request.secret) }
        case 'directory': return { ok: true, directory: await connections.directory(request.id, request.path) }
        case 'disconnect': connections.disconnect(request.id); return { ok: true }
        case 'remove': {
          const preservedSkills = await connections.remove(request.id, request)
          skills.forget(request.id); return { ok: true, preservedSkills }
        }
        case 'remove-local': await connections.removeLocal(request.id); skills.forget(request.id); return { ok: true }
        case 'skills-status': return { ok: true, skillJob: skills.job(request.id) }
        case 'scratch-list': {
          const owner = event.sender
          scans.get(owner)?.abort()
          const scan = new AbortController()
          scans.set(owner, scan)
          const release = onRendererPageEnd(owner, () => scan.abort())
          try { return { ok: true, scratch: await scratch.list(request.id, scan.signal) } }
          finally {
            release()
            if (scans.get(owner) === scan) scans.delete(owner)
          }
        }
        case 'scratch-cancel': scans.get(event.sender)?.abort(); return { ok: true }
        case 'scratch-remove': await scratch.remove(request.id, request.selection); return { ok: true }
        case 'mcp-list': return { ok: true, mcpProjects: await mcp.list(request.id, request.directory) }
        case 'mcp-remove': {
          const result = await mutateSettings(() => mcp.remove(request.id, request.projects))
          if (!result.ok) return { ok: false, error: result.error ?? '删除失败' }
          return { ok: true }
        }
        case 'skills-list': return { ok: true, skills: await skills.list(request.id) }
        case 'skills-sync': return { ok: true, skillJob: await skills.sync(request.id, [...new Set(request.skills)]) }
        case 'skills-clean': return { ok: true, skillJob: await skills.clean(request.id, [...new Set(request.skills)], request.allowModified) }
        case 'project': {
          const binding = await workspaces.select(connections.host(request.id).target, request.path)
          return { ok: true, project: await projects.addRemote(binding) }
        }
      }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error),
        ...(error instanceof SshCredentialsRequiredError ? { credentialsRequired: true } : {}),
        ...(error instanceof ModifiedSshSkillsError ? { modifiedSkills: error.skills } : {}) }
    }
  })
}
