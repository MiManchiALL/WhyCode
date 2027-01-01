import {
  AgentSession,
  type CoreEvent,
  type ModelEntry,
  type PrepareSkillRuntime,
  type PdfProcessor,
  type ProviderConfig,
  type ScreenshotCaptureHandler,
  type SessionJournal,
  type SkillCatalogService,
  type SubagentManifest,
  type SubagentPermissionSnapshot,
  type ToolDefinition,
} from '@whycode/core'
import type { DesktopSessionRuntime } from './desktop-session-runtime.ts'
import type { HostOperationScheduler } from './host-operation-scheduler.ts'
import type { SessionScratchManager } from './session-scratch.ts'

export interface ResolvedSubagentModel {
  entry: ModelEntry
  providerConfig: ProviderConfig
}

interface SubagentSessionFactoryOptions {
  parentRuntime: DesktopSessionRuntime
  projectDir: string
  manifest: SubagentManifest
  journal: SessionJournal
  scratch: SessionScratchManager
  skills: SkillCatalogService
  webSearchTool: ToolDefinition
  createWebFetch: (journal: SessionJournal) => ToolDefinition
  resolveModel: (modelId: string) => ResolvedSubagentModel | null
  pdfProcessor: PdfProcessor
  prepareSkillRuntime: PrepareSkillRuntime
  captureScreenshot: ScreenshotCaptureHandler | undefined
  hostOperations: HostOperationScheduler
  emit: (event: CoreEvent) => void
}

function inheritedGrants(parent: SubagentPermissionSnapshot, child: SubagentPermissionSnapshot) {
  type Grants = Pick<SubagentPermissionSnapshot, 'additionalDirs' | 'sessionAllowedTools'>
  const merge = (a?: Grants, b?: Grants) => ({
    additionalDirs: [...new Set([...a?.additionalDirs ?? [], ...b?.additionalDirs ?? []])],
    sessionAllowedTools: [...new Set([...a?.sessionAllowedTools ?? [], ...b?.sessionAllowedTools ?? []])],
  })
  const keys = Object.keys({ ...parent.ssh, ...child.ssh })
  return {
    ...merge(parent, child),
    ...(keys.length && { ssh: Object.fromEntries(keys.map(id => [id, merge(parent.ssh?.[id], child.ssh?.[id])])) }),
  }
}

/** 用冻结定义装配一次冷激活；父工具、MCP、提问和后台命令不会进入工具集。 */
export async function createSubagentAgentSession(
  options: SubagentSessionFactoryOptions,
): Promise<AgentSession> {
  const resolved = options.resolveModel(options.manifest.modelId)
  if (!resolved) throw new Error(`子代理模型连接不可用：${options.manifest.modelId}`)
  const io = options.parentRuntime.workspaceIO
  const remoteScratch = options.parentRuntime.workspaceScratch
  const scratch = remoteScratch && io
    ? { ...remoteScratch, subagentDirectory: io.path.join(remoteScratch.subagentsDirectory, options.manifest.id) }
    : await options.scratch.ensureSubagent(options.manifest.parentSessionId, options.manifest.id)
  const ssh = options.parentRuntime.ssh?.agent(options.manifest.id)
  if (remoteScratch && io && !ssh) {
    await io.fs.mkdir(scratch.subagentDirectory, { recursive: true })
    if ((await io.fs.lstat(scratch.subagentDirectory)).isSymbolicLink()) throw new Error('子代理临时目录不能是符号链接')
  }
  const parentPermission = options.parentRuntime.session?.permissionSnapshot
  if (!parentPermission) throw new Error('父会话权限上下文已释放')
  const mainTools = [
    options.webSearchTool,
    options.createWebFetch(options.journal),
  ]
  return new AgentSession({
    workspaceIO: io, ssh,
    model: resolved.entry,
    providerConfig: resolved.providerConfig,
    reasoningEffort: options.manifest.reasoningEffort,
    fastMode: options.manifest.fastMode,
    promptContext: {
      projectDir: options.projectDir,
      osPlatform: io?.platform ?? process.platform,
      scratch: {
        rootDir: scratch.subagentDirectory,
        workingDir: scratch.subagentDirectory,
      },
      subagent: {
        id: options.manifest.ref,
        name: options.manifest.definition.name,
        description: options.manifest.definition.description,
        instructions: options.manifest.definition.instructions,
        toolNames: [...options.manifest.definition.toolNames],
      },
    },
    mainTools,
    skillCatalog: remoteScratch ? options.parentRuntime.skillCatalog : options.skills,
    prepareSkillRuntime: options.prepareSkillRuntime,
    sessionRecorder: options.journal,
    pdfProcessor: options.pdfProcessor,
    captureScreenshot: options.captureScreenshot,
    initialPermission: {
      mode: options.parentRuntime.permissionMode,
      ...inheritedGrants(parentPermission, options.manifest.permission),
    },
    userQuestionsEnabled: false,
    scheduleProjectMutation: (mutation, abortSignal, operation) =>
      mutation.type === 'tool' && mutation.server
        ? options.hostOperations.runServerWrites([mutation.server], abortSignal, operation)
        : options.hostOperations.runProjectWrite(options.projectDir, abortSignal, operation, io?.identity),
    emit: options.emit,
    requestApproval: (request, signal) => options.parentRuntime.requestApproval(request, signal),
  })
}
