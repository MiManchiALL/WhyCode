import { sshDirectoryPathSchema, sshServerNameSchema, type SshWorkspace } from '@whycode/core/ssh'
import { z } from 'zod'
import type { SidebarProject } from './projects.ts'
import type { SshReleaseOptions, SshSkillJob, SshSkillListing } from './ssh-skills.ts'

export const sshConnectionInputSchema = z.object({
  id: z.string().uuid().optional(),
  name: sshServerNameSchema,
  host: z.string().trim().min(1).max(253).regex(/^[^\s\0/@]+$/u),
  port: z.number().int().min(1).max(65535).default(22),
  username: z.string().trim().min(1).max(100).regex(/^[^\s\0]+$/u),
  authentication: z.enum(['password', 'key', 'agent']),
  privateKeyPath: z.string().max(4096).optional(),
  secret: z.string().max(16384).optional(),
  rememberSecret: z.boolean().default(false),
})
export type SshConnectionInput = z.infer<typeof sshConnectionInputSchema>
export interface SshConnection extends Omit<SshConnectionInput, 'id' | 'secret'> {
  id: string
  fingerprint?: string
  home?: string
  hasSecret: boolean
}
export type SshConnectionStatus = 'disconnected' | 'connecting' | 'connected' | 'interrupted' | 'releasing'
export interface SshConnectionSnapshot extends SshConnection { target?: string; status: SshConnectionStatus }

export function sshConnectionBusy(status: SshConnectionStatus): boolean {
  return status === 'connecting' || status === 'releasing'
}

/** 已连接时复用通道。私钥是否需要口令，只有 Main 读取后才能确定。 */
export function sshManagementNeedsPassword(connection: SshConnectionSnapshot): boolean {
  return connection.status !== 'connected' && connection.authentication === 'password' && !connection.hasSecret
}

export type SshConnectResult =
  | { status: 'connected'; home: string }
  | { status: 'trust-required'; fingerprint: string; host: string }
export interface SshDirectory { path: string; directories: string[] }

// 单项清理允许识别后缀长度异常的旧目录，不能把 Renderer 提供的路径交给远端。
export const scratchSelectionSchema = z.object({
  name: z.string().regex(/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{1,64}$/u),
  revision: z.string().regex(/^[a-f0-9]{64}$/u),
})
export type SshScratchSelection = z.infer<typeof scratchSelectionSchema>
export type SshScratchEntry = { name: string; files?: number; bytes?: number } & (
  | { status: 'referenced' | 'protected'; reason: string }
  | { status: 'unreferenced' | 'irregular'; revision: string; files: number; bytes: number }
)
export interface SshScratchListing { directory: string; entries: SshScratchEntry[] }

export const sshSelectionSchema = z.strictObject({
  target: z.string().min(1).max(4096), label: sshServerNameSchema.optional(), selectedDirectory: sshDirectoryPathSchema,
})
export const sshSelectionsSchema = z.array(sshSelectionSchema).min(1)
export type SshSelection = z.infer<typeof sshSelectionSchema>
export const sshGroupSchema = z.strictObject({
  id: z.string().uuid(), name: z.string().trim().min(1).max(100), members: sshSelectionsSchema.min(2),
})
export const sshGroupInputSchema = sshGroupSchema.partial({ id: true })
export type SshGroup = z.infer<typeof sshGroupSchema>
export type SshGroupInput = z.infer<typeof sshGroupInputSchema>

export type SshRequest =
  | { action: 'session-add'; runtimeId: string; members: SshSelection[] }
  | { action: 'session-usage'; runtimeId: string; target: string }
  | { action: 'session-remove'; runtimeId: string; target: string; keepFiles?: boolean }
  | { action: 'groups' }
  | { action: 'group-save'; group: SshGroupInput }
  | { action: 'group-remove'; id: string }
  | { action: 'list' }
  | { action: 'save'; connection: SshConnectionInput }
  | { action: 'connect'; id: string; fingerprint?: string; secret?: string }
  | { action: 'disconnect' | 'remove-local'; id: string }
  | ({ action: 'remove'; id: string } & SshReleaseOptions)
  | { action: 'skills-list' | 'skills-status'; id: string }
  | { action: 'skills-sync'; id: string; skills: string[] }
  | { action: 'skills-clean'; id: string; skills: string[]; allowModified: string[] }
  | { action: 'directory'; id: string; path?: string }
  | { action: 'project'; id: string; path: string }
  | { action: 'mcp-list'; id: string; directory?: string }
  | { action: 'mcp-remove'; id: string; projects: import('./ssh-mcp.ts').RemoteMcpSelection[] }
  | { action: 'scratch-list'; id: string }
  | { action: 'scratch-cancel' }
  | { action: 'scratch-remove'; id: string; selection: SshScratchSelection }

export type SshResult = { ok: false; error: string; cleanupFailed?: boolean; credentialsRequired?: boolean; modifiedSkills?: string[] } | {
  ok: true
  workspace?: SshWorkspace
  warning?: string
  usage?: { tasks: number; terminals: number }
  groups?: SshGroup[]
  connections?: SshConnectionSnapshot[]
  connection?: SshConnectionSnapshot
  connect?: SshConnectResult
  directory?: SshDirectory
  project?: SidebarProject
  skills?: SshSkillListing
  skillJob?: SshSkillJob
  preservedSkills?: string[]
  mcpProjects?: import('./ssh-mcp.ts').RemoteMcpProject[]
  scratch?: SshScratchListing
}
