import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { ModelMessage } from 'ai'
import type { ImageAttachment } from '../attachments/types.ts'
import type { PdfAttachment } from '../pdf/types.ts'
import { withoutProviderUsage } from '../context/provider-usage.ts'
import { completedResponse, workForkTurnId } from '../events.ts'
import { clearMcpProjectTrust } from '../mcp/state.ts'
import { isServerUpdate } from '../context/ssh-servers.ts'
import { sshServers } from '../workspace/ssh.ts'
import type { WorkspaceBinding } from '../workspace/types.ts'
import { copyToolNumbers } from './tool-numbers.ts'
import { TranscriptCodec } from './transcript-codec.ts'
import { buildLoadedSession } from './chain.ts'
import { copyForkAttachments, copyForkCheckpoints, copyForkWebPages, forkScratchPathMapper, type ForkScratchCopy, type ForkSshWorkspace } from './fork-resources.ts'
import { forkFileReferences } from './fork-file-references.ts'
import { getSessionPaths, writeMetadata, type SessionPaths } from './metadata.ts'
import {
  SESSION_SCHEMA_VERSION,
  sessionEntrySchema,
  type LoadedSession,
  type PendingUserInput,
  type SessionEntry,
  type SessionForkOrigin,
} from './types.ts'
import type { ViewEvent } from './view-events.ts'

interface CreateSessionForkInput {
  rootDir: string
  sourcePaths: SessionPaths
  sourceEntries: SessionEntry[]
  sourceTurnId: string
  targetSessionId: string
  title: string
  origin: SessionForkOrigin
  scratchCopy?: ForkScratchCopy
  ssh?: ForkSshWorkspace
}

export async function createSessionFork(
  input: CreateSessionForkInput,
): Promise<LoadedSession> {
  const prefix = forkPrefix(input.sourceEntries, input.sourceTurnId)
  const { metadata: { workspace: sourceWorkspace }, pendingUserInputs } = await buildLoadedSession(prefix)
  const sourcePrefix = withoutPendingInputs(prefix, pendingUserInputs)
  const rebase = forkScratchPathMapper(input.ssh?.copies ?? input.scratchCopy, sourceWorkspace.mode === 'ssh' ? path.posix : sourceWorkspace.mode === 'host' ? path.win32 : path)
  const presentations = forkFileReferences(rebase, input.ssh?.mapId)
  const lastStep = input.ssh?.multi ? sourcePrefix.findLast(entry => entry.type === 'messages') : undefined
  const entries = sourcePrefix.map((entry) =>
    rehomeEntry(
      entry,
      input.targetSessionId,
      input.title,
      input.origin,
      input.ssh?.workspace ?? sourceWorkspace,
      presentations,
      entry === lastStep,
    ))
  const loaded = await buildLoadedSession(entries)
  if (loaded.metadata.status !== 'idle' && loaded.metadata.status !== 'waiting-user') {
    throw new Error('模型回复之后仍有未完成的会话事务，不能创建分支')
  }

  const targetPaths = getSessionPaths(input.rootDir, input.targetSessionId)
  const stagingPaths = getSessionPaths(input.rootDir, `.fork-${input.targetSessionId}`)
  await rm(stagingPaths.sessionDir, { recursive: true, force: true })
  await mkdir(stagingPaths.sessionDir, { recursive: false, mode: 0o700 })
  try {
    await writeFile(
      stagingPaths.transcript,
      forkTranscript(entries),
      { encoding: 'utf8', mode: 0o600, flush: true },
    )
    await writeMetadata(stagingPaths.metadata, loaded.metadata)
    await copyToolNumbers(input.sourcePaths.sessionDir, stagingPaths.sessionDir)
    await copyForkAttachments(input.sourcePaths, stagingPaths, loaded)
    await copyForkWebPages(input.sourcePaths, stagingPaths, presentations.webPageIds)
    await copyForkCheckpoints(
      input.sourcePaths,
      stagingPaths,
      entries,
      input.targetSessionId,
      rebase,
      input.ssh,
    )
    await rename(stagingPaths.sessionDir, targetPaths.sessionDir)
    return loaded
  } catch (error) {
    await rm(stagingPaths.sessionDir, { recursive: true, force: true }).catch(() => {})
    throw error
  }
}

/** 分批写出分支，按重定位后的消息重新建立展示文本引用。 */
async function* forkTranscript(entries: readonly SessionEntry[]): AsyncGenerator<string> {
  const codec = new TranscriptCodec()
  let batch = ''
  for (const entry of entries) {
    batch += await codec.encodeLine(entry)
    codec.committed(entry)
    if (batch.length >= 128 * 1024) {
      yield batch
      batch = ''
    }
  }
  if (batch) yield batch
}

function forkPrefix(entries: readonly SessionEntry[], sourceTurnId: string): SessionEntry[] {
  const matchingEnds = entries.flatMap((entry, index) =>
    entry.type === 'turn-end' && entry.turnId === sourceTurnId ? [index] : [])
  if (matchingEnds.length !== 1) throw new Error('找不到唯一的模型回复边界')
  const turnEndIndex = matchingEnds[0]!
  const selectedEnd = entries[turnEndIndex]!
  const response = selectedEnd.type === 'turn-end' && completedResponse(selectedEnd)
  if (!response) throw new Error('只能从完整结束的模型回复创建分支')
  const finalStep = entries.slice(0, turnEndIndex).findLast((entry) =>
    entry.type === 'messages' && entry.turnId === sourceTurnId)
  if (
    finalStep?.type !== 'messages'
    || !finalStep.messages.some(hasAssistantText)
    || finalStep.messages.some(hasAssistantToolCall)
  ) {
    throw new Error('只能从包含最终文本的完整模型回复创建分支')
  }

  // 待答回复的身份来自 turn-end，只能与同一段工作的成功终点配对。
  boundary: for (let index = turnEndIndex + 1; index < entries.length; index++) {
    const entry = entries[index]!
    if (entry.type === 'turn-start' || entry.type === 'btw-input' || (entry.type === 'user-input' && entry.startsTurn)) break
    if (entry.type !== 'view-events') continue
    for (const [end, item] of entry.events.entries()) {
      if (item.type !== 'core-event') continue
      if (item.event.type === 'error') break boundary
      if (item.event.type !== 'work-finished') continue
      if (workForkTurnId(item.event, response.waitingTurnId) !== sourceTurnId) break boundary
      const prefix = entries.slice(0, index)
      prefix.push({ ...entry, events: entry.events.slice(0, end + 1) })
      return prefix
    }
  }
  throw new Error('所选回复不是完整对话的 Fork 边界')
}

function hasAssistantText(message: ModelMessage): boolean {
  if (message.role !== 'assistant') return false
  if (typeof message.content === 'string') return message.content.trim().length > 0
  return message.content.some((part) =>
    part.type === 'text' && part.text.trim().length > 0)
}

function hasAssistantToolCall(message: ModelMessage): boolean {
  return message.role === 'assistant'
    && Array.isArray(message.content)
    && message.content.some((part) => part.type === 'tool-call')
}

function rehomeEntry(
  entry: SessionEntry,
  sessionId: string,
  title: string,
  origin: SessionForkOrigin,
  workspace: WorkspaceBinding,
  presentations: ReturnType<typeof forkFileReferences>,
  setBaseline: boolean,
): SessionEntry {
  const common = { ...entry, schemaVersion: SESSION_SCHEMA_VERSION, sessionId }
  const mainMessages = (messages: readonly ModelMessage[], starts?: { messageCount: number }[]) => {
    if (workspace.mode === 'ssh') {
      const removed: number[] = []
      messages = messages.filter((message, index) => {
        if (!isServerUpdate(message)) return true
        removed.push(index)
        return false
      })
      for (const start of starts ?? []) start.messageCount -= removed.filter(index => index < start.messageCount).length
    }
    return clearMcpProjectTrust(presentations.messages(messages).map(withoutProviderUsage))
  }
  switch (entry.type) {
    case 'project-instructions':
      return sessionEntrySchema.parse({ ...common, ...presentations.project(entry.message) })
    case 'ssh-scratch':
    case 'ssh-workspace':
      // 来源的临时目录键不属于分支，复制时由分支登记自己的目录。
      return sessionEntrySchema.parse({ ...common, type: 'ssh-workspace', workspace })
    case 'session-start':
      return sessionEntrySchema.parse({ ...common, workspace, title, forkOrigin: origin })
    case 'user-input':
      return sessionEntrySchema.parse({
        ...common,
        ...(entry.fileAttachments && { fileAttachments: entry.fileAttachments.map(presentations.upload) }),
        ...(entry.attachments
          ? { attachments: entry.attachments.map((value) => rehomeImage(value, sessionId)) }
          : {}),
        ...(entry.pdfAttachments
          ? { pdfAttachments: entry.pdfAttachments.map((value) => rehomePdf(value, sessionId)) }
          : {}),
      })
    case 'btw-input':
      return sessionEntrySchema.parse({
        ...common,
        ...(entry.attachments
          ? { attachments: entry.attachments.map((value) => rehomeImage(value, sessionId)) }
          : {}),
      })
    case 'btw-response':
      return sessionEntrySchema.parse({
        ...common,
        ...(entry.toolSteps ? {
          toolSteps: entry.toolSteps.map((step) => ({
            ...step,
            messages: presentations.messages(step.messages),
            ...(step.pdfAttachments ? {
              pdfAttachments: step.pdfAttachments.map((value) => rehomePdf(value, sessionId)),
            } : {}),
          })),
        } : {}),
      })
    case 'messages':
      return sessionEntrySchema.parse({
        ...common,
        sshBaseline: setBaseline && workspace.mode === 'ssh' ? sshServers(workspace) : undefined,
        messages: mainMessages(entry.messages),
        ...(entry.attachments
          ? { attachments: entry.attachments.map((value) => rehomeImage(value, sessionId)) }
          : {}),
        ...(entry.pdfAttachments
          ? { pdfAttachments: entry.pdfAttachments.map((value) => rehomePdf(value, sessionId)) }
          : {}),
      })
    case 'consensus-task-end':
      return sessionEntrySchema.parse({
        ...common,
        rollbackMessages: entry.rollbackMessages
          ? mainMessages(entry.rollbackMessages)
          : null,
      })
    case 'snapshot': {
      const turnStarts = entry.turnStarts.map(start => ({ ...start }))
      return sessionEntrySchema.parse({
        ...common, turnStarts, sshBaseline: undefined,
        messages: mainMessages(entry.messages, turnStarts),
        pendingUserInputs: entry.pendingUserInputs.map((input) =>
          rehomePendingInput({ ...input, fileAttachments: input.fileAttachments?.map(presentations.upload) }, sessionId)),
        activeConsensusBaseMessages: entry.activeConsensusBaseMessages
          ? mainMessages(entry.activeConsensusBaseMessages)
          : null,
      })
    }
    case 'view-events':
      return sessionEntrySchema.parse({
        ...common,
        events: entry.events.map((event) => rehomeViewEvent(presentations.view(event), sessionId)),
      })
    default:
      return sessionEntrySchema.parse(common)
  }
}

/**
 * 恢复草稿与未送达 steering 从未进入模型上下文，不属于 Fork。保留已经被后续
 * 根输入消费的历史身份，否则会破坏当前 schema 的原子消费校验。
 */
function withoutPendingInputs(entries: SessionEntry[], pending: readonly PendingUserInput[]): SessionEntry[] {
  const pendingIds = new Set(pending.map(input => input.id))
  if (pendingIds.size === 0) return entries

  // 未送达的输入可能来自重新编辑。移除它时，也移除只有它消费过的旧草稿。
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index]!
    if (entry.type === 'user-input' && pendingIds.has(entry.uuid)) {
      for (const id of entry.consumesInputIds ?? []) pendingIds.add(id)
    }
  }
  const redirectedParents = new Map<string, string | null>()
  const resolveParent = (parentUuid: string | null): string | null => {
    let current = parentUuid
    while (current && redirectedParents.has(current)) {
      current = redirectedParents.get(current) ?? null
    }
    return current
  }
  const retained: SessionEntry[] = []
  for (const entry of entries) {
    const parentUuid = resolveParent(entry.parentUuid)
    if (entry.type === 'user-input' && pendingIds.has(entry.uuid)) {
      redirectedParents.set(entry.uuid, parentUuid)
      continue
    }
    if (entry.type === 'user-input-restored') {
      const inputIds = entry.inputIds.filter((inputId) => !pendingIds.has(inputId))
      if (inputIds.length === 0) {
        redirectedParents.set(entry.uuid, parentUuid)
        continue
      }
      retained.push(sessionEntrySchema.parse({ ...entry, parentUuid, inputIds }))
      continue
    }
    if (entry.type === 'snapshot') {
      retained.push(sessionEntrySchema.parse({
        ...entry,
        parentUuid,
        pendingUserInputs: entry.pendingUserInputs.filter((input) => !pendingIds.has(input.id)),
      }))
      continue
    }
    retained.push(sessionEntrySchema.parse({ ...entry, parentUuid }))
  }
  return retained
}

function rehomeViewEvent(event: ViewEvent, sessionId: string): ViewEvent {
  if (event.type === 'user-message') {
    return {
      ...event,
      ...(event.attachments
        ? { attachments: event.attachments.map((value) => rehomeImage(value, sessionId)) }
        : {}),
      ...(event.pdfAttachments
        ? { pdfAttachments: event.pdfAttachments.map((value) => rehomePdf(value, sessionId)) }
        : {}),
    }
  }
  if (event.type !== 'core-event' || event.event.type !== 'image-viewed') return structuredClone(event)
  return {
    type: 'core-event',
    event: {
      ...event.event,
      attachments: event.event.attachments.map((value) => rehomeImage(value, sessionId)),
    },
  }
}

function rehomeImage(value: ImageAttachment, sessionId: string): ImageAttachment {
  return { ...value, sessionId }
}

function rehomePdf(value: PdfAttachment, sessionId: string): PdfAttachment {
  return { ...value, sessionId }
}

function rehomePendingInput(
  input: PendingUserInput,
  sessionId: string,
): PendingUserInput {
  return {
    ...input,
    ...(input.attachments
      ? { attachments: input.attachments.map((value) => rehomeImage(value, sessionId)) }
      : {}),
    ...(input.pdfAttachments
      ? { pdfAttachments: input.pdfAttachments.map((value) => rehomePdf(value, sessionId)) }
      : {}),
  }
}
