import { z } from 'zod'
import type { CoreEvent } from '../events.ts'
import { sshServerKeySchema } from '../workspace/ssh.ts'
import {
  REASONING_EFFORT_LEVELS,
  type ModelRequestSettings,
} from '../providers/catalog.ts'
import type { ViewEvent } from '../session/view-events.ts'

export const SUBAGENT_SCHEMA_VERSION = 3
export const MAX_CONCURRENT_SUBAGENTS_PER_PARENT = 8
export const MAX_SUBAGENT_DESCRIPTION_CHARS = 120
export const MAX_SUBAGENT_PROMPT_CHARS = 64_000
export const MAX_SUBAGENT_PROMPT_PREVIEW_CHARS = 2_000

export const subagentProfileSchema = z.enum(['explore', 'reviewer', 'general'])
export const subagentNameSchema = z.string().max(64).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
export const subagentDefinitionScopeSchema = z.enum(['builtin', 'user', 'project'])
export const subagentOutcomeSchema = z.enum([
  'completed',
  'error',
  'aborted',
  'limit',
  'refusal',
])
export const subagentStatusSchema = z.enum([
  'running',
  'completed',
  'error',
  'aborted',
  'limit',
  'refusal',
])
export const subagentSettlementStateSchema = z.enum(['pending', 'delivered'])

export const subagentRefSchema = z.string().regex(/^A[1-9]\d*$/)
const idSchema = z.string().uuid()
const timestampSchema = z.string().datetime()
const toolNameSchema = z.string().regex(/^[A-Z][A-Za-z0-9]*$/)
const grantsSchema = z.object({
  additionalDirs: z.array(z.string().min(1)),
  sessionAllowedTools: z.array(toolNameSchema),
}).strict()
export const subagentTaskDescriptionSchema = z.string()
  .trim()
  .min(1)
  .max(MAX_SUBAGENT_DESCRIPTION_CHARS)

export const subagentTurnActivationSchema = z.object({
  subagentId: subagentRefSchema,
  activationId: idSchema,
  description: subagentTaskDescriptionSchema,
  outcome: subagentOutcomeSchema.optional(),
  settlement: subagentSettlementStateSchema.optional(),
}).strict().superRefine((activation, ctx) => {
  if ((activation.outcome === undefined) !== (activation.settlement === undefined)) {
    ctx.addIssue({ code: 'custom', message: '子代理 turn 激活的终态与交接状态必须同时存在' })
  }
})
export const subagentTurnStateSchema = z.object({
  parentTurnId: z.string().min(1),
  activations: z.array(subagentTurnActivationSchema),
}).strict()

export const subagentDefinitionSnapshotSchema = z.object({
  name: subagentNameSchema,
  description: z.string().min(1).max(1_024),
  profile: subagentProfileSchema,
  scope: subagentDefinitionScopeSchema,
  instructions: z.string().max(64 * 1_024),
  toolNames: z.array(toolNameSchema).max(32),
  sourcePath: z.string().min(1).optional(),
}).strict()

export const subagentActivationSchema = z.object({
  id: idSchema,
  sequence: z.number().int().positive(),
  parentTurnId: z.string().min(1),
  parentToolCallId: z.string().min(1),
  promptPreview: z.string().min(1).max(MAX_SUBAGENT_PROMPT_PREVIEW_CHARS),
  startedAt: timestampSchema,
  endedAt: timestampSchema.optional(),
  outcome: subagentOutcomeSchema.optional(),
  resultText: z.string().optional(),
  settlement: subagentSettlementStateSchema.optional(),
  deliveredToTurnId: z.string().min(1).optional(),
}).superRefine((activation, ctx) => {
  const terminalFields = [activation.endedAt, activation.outcome, activation.resultText]
  const terminalCount = terminalFields.filter((value) => value !== undefined).length
  if (terminalCount !== 0 && terminalCount !== terminalFields.length) {
    ctx.addIssue({ code: 'custom', message: '子代理激活终态字段必须同时存在' })
  }
  if (terminalCount === 0 && activation.settlement !== undefined) {
    ctx.addIssue({ code: 'custom', message: '运行中的子代理激活不能有 settlement 状态' })
  }
  if (terminalCount > 0 && activation.settlement === undefined) {
    ctx.addIssue({ code: 'custom', message: '子代理激活终态必须记录 settlement 状态' })
  }
  if (activation.deliveredToTurnId && activation.settlement !== 'delivered') {
    ctx.addIssue({ code: 'custom', message: '只有已交付结果可以记录接收回合' })
  }
})

export const subagentManifestSchema = z.object({
  schemaVersion: z.literal(SUBAGENT_SCHEMA_VERSION),
  id: idSchema,
  ref: subagentRefSchema,
  parentSessionId: idSchema,
  createdByTurnId: z.string().min(1),
  createdByToolCallId: z.string().min(1),
  taskDescription: subagentTaskDescriptionSchema,
  definition: subagentDefinitionSnapshotSchema,
  modelId: z.string().min(1),
  reasoningEffort: z.enum(['default', ...REASONING_EFFORT_LEVELS]),
  fastMode: z.boolean().optional(),
  permission: grantsSchema.extend({
    mode: z.enum(['readonly', 'default', 'acceptEdits', 'auto']),
    ssh: z.record(sshServerKeySchema, grantsSchema).optional(),
  }),
  createdAt: timestampSchema,
  updatedAt: timestampSchema,
  activations: z.array(subagentActivationSchema).min(1),
}).strict()

export type SubagentProfile = z.infer<typeof subagentProfileSchema>
export type SubagentDefinitionScope = z.infer<typeof subagentDefinitionScopeSchema>
export type SubagentOutcome = z.infer<typeof subagentOutcomeSchema>
export type SubagentStatus = z.infer<typeof subagentStatusSchema>
export type SubagentDefinitionSnapshot = z.infer<typeof subagentDefinitionSnapshotSchema>
export type SubagentActivation = z.infer<typeof subagentActivationSchema>
export type SubagentManifest = z.infer<typeof subagentManifestSchema>
export type SubagentTurnActivation = z.infer<typeof subagentTurnActivationSchema>
export type SubagentTurnState = z.infer<typeof subagentTurnStateSchema>

export interface SubagentDefinitionDiagnostic {
  path: string
  message: string
}

export interface SubagentDefinitionCatalogSnapshot {
  definitions: SubagentDefinitionSnapshot[]
  diagnostics: SubagentDefinitionDiagnostic[]
}

/** 父会话和 Renderer 共享的有界摘要；完整 prompt、结果和事件只在子会话目录中。 */
export interface SubagentSummary {
  id: string
  parentSessionId: string
  name: string
  description: string
  profile: SubagentProfile
  status: SubagentStatus
  activationCount: number
  /** 已结束 activation 的累计时长；当前运行轮次由 startedAt 实时补入。 */
  completedDurationMs: number
  createdAt: string
  updatedAt: string
  startedAt: string
  endedAt?: string
}

export interface SubagentState {
  parentSessionId: string
  revision: number
  subagents: SubagentSummary[]
}

export interface SubagentTranscriptSnapshot {
  subagent: SubagentSummary
  viewEvents: ViewEvent[]
  committedEventCount: number
  viewEventTimestamps: string[]
  eventSequence: number
}

export interface SubagentEventEnvelope {
  parentSessionId: string
  subagentId: string
  sequence: number
  occurredAt: string
  event: CoreEvent
}

export type SubagentPermissionSnapshot = SubagentManifest['permission']

export interface SubagentLaunchRequest {
  definition: SubagentDefinitionSnapshot
  taskDescription: string
  prompt: string
  parentTurnId: string
  parentToolCallId: string
}

export interface SubagentContinueRequest {
  subagentId: string
  prompt: string
  parentTurnId: string
  parentToolCallId: string
}

export interface SubagentLaunchResult {
  ok: boolean
  subagentId?: string
  description?: string
  error?: string
}

/** 提供给父模型的最小发现投影；不暴露 prompt、结果或 transcript。 */
export interface SubagentListEntry {
  subagentId: string
  description: string
  status: SubagentStatus
}

export interface SubagentSettlementNotification {
  parentSessionId: string
  childSessionId: string
  parentTurnId: string
  subagentId: string
  activationId: string
  description: string
  outcome: SubagentOutcome
  resultText: string
}

export interface SubagentModelSnapshot extends ModelRequestSettings {
  modelId: string
}
