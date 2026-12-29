import { randomUUID } from 'node:crypto'
import { lstat, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { z } from 'zod'
import {
  SESSION_SCHEMA_VERSION,
  sessionMetadataSchema,
  type SessionEntry,
  type SessionMetadata,
  type SessionSummary,
} from './types.ts'
import { workspaceBindingSchema, workspaceWorkingDirectory } from '../workspace/types.ts'

const TRANSCRIPT_FILE = 'transcript.jsonl'
const METADATA_FILE = 'metadata.json'
const CHECKPOINTS_DIR = 'checkpoints'
const ATTACHMENTS_DIR = 'attachments'
const UNAVAILABLE_SESSION_REASON = '会话版本不兼容或数据损坏，无法恢复；可以安全删除'
export const SESSION_DELETION_PENDING_REASON = '会话删除未完成，仅可重试删除'
const DELETION_MARKERS_DIR = '.deleting'
const pendingPathAccess = new Map<string, Promise<void>>()

const sessionMetadataCacheSchema = sessionMetadataSchema.extend({
  transcriptIdentity: z.string().min(1),
})

const looseSessionMetadataSchema = z.object({
  sessionId: z.string().uuid(),
  workspace: workspaceBindingSchema.optional(),
  modelId: z.string().min(1).optional(),
  referencedModelIds: z.array(z.string().min(1)).optional(),
  title: z.string().optional(),
  lastUserText: z.string().optional(),
  createdAt: z.string().datetime().optional(),
  updatedAt: z.string().datetime().optional(),
})

export interface SessionPaths {
  sessionDir: string
  transcript: string
  metadata: string
  checkpoints: string
  attachments: string
  webPages: string
  deletionMarkersDir: string
  deletionMarker: string
}

export function getSessionDeletionMarkersDir(rootDir: string): string {
  return join(rootDir, DELETION_MARKERS_DIR)
}

export function getSessionPaths(rootDir: string, sessionId: string): SessionPaths {
  const sessionDir = join(rootDir, sessionId)
  const deletionMarkersDir = getSessionDeletionMarkersDir(rootDir)
  return {
    sessionDir,
    transcript: join(sessionDir, TRANSCRIPT_FILE),
    metadata: join(sessionDir, METADATA_FILE),
    checkpoints: join(sessionDir, CHECKPOINTS_DIR),
    attachments: join(sessionDir, ATTACHMENTS_DIR),
    webPages: join(sessionDir, 'web-pages'),
    deletionMarkersDir,
    // marker 必须位于被删目录之外，避免递归删除部分失败后重新暴露成可恢复会话。
    deletionMarker: join(deletionMarkersDir, sessionId),
  }
}

export function metadataFromStart(
  entry: Extract<SessionEntry, { type: 'session-start' }>,
): SessionMetadata {
  return {
    schemaVersion: SESSION_SCHEMA_VERSION,
    sessionId: entry.sessionId,
    workspace: entry.workspace,
    modelId: entry.modelId,
    referencedModelIds: [entry.modelId],
    reasoningEffort: entry.reasoningEffort ?? 'default',
    fastMode: entry.fastMode,
    title: entry.title ?? '',
    lastUserText: '',
    hasPendingQuestions: false,
    createdAt: entry.forkOrigin?.createdAt ?? entry.timestamp,
    updatedAt: entry.forkOrigin?.createdAt ?? entry.timestamp,
    status: 'idle',
    forkOrigin: entry.forkOrigin,
  }
}

export async function writeMetadata(
  path: string,
  metadata: SessionMetadata,
): Promise<void> {
  const parsed = sessionMetadataSchema.parse(metadata)
  return withSessionPathAccess(path, async () => {
    const transcriptIdentity = await fileIdentity(join(dirname(path), TRANSCRIPT_FILE))
    const tempPath = `${path}.${process.pid}.${randomUUID()}.tmp`
    try {
      await writeFile(tempPath, `${JSON.stringify({ ...parsed, transcriptIdentity }, null, 2)}\n`, {
        encoding: 'utf8',
        mode: 0o600,
        flag: 'wx',
        flush: true,
      })
      await rename(tempPath, path)
    } finally {
      await rm(tempPath, { force: true })
    }
  })
}

export function removeMetadataCache(path: string): Promise<void> {
  return withSessionPathAccess(path, () => rm(path, { force: true }))
}

/** metadata 只是派生列表缓存；只在它精确对应当前 transcript 时采用。 */
export function readMetadataCache(
  paths: SessionPaths,
  expectedSessionId: string,
): Promise<SessionMetadata | null> {
  return withSessionPathAccess(paths.metadata, async () => {
    try {
      const parsed = sessionMetadataCacheSchema.safeParse(
        JSON.parse(await readFile(paths.metadata, 'utf8')),
      )
      if (
        !parsed.success
        || parsed.data.sessionId !== expectedSessionId
        || parsed.data.transcriptIdentity !== await fileIdentity(paths.transcript)
      ) return null
      return sessionMetadataSchema.parse(parsed.data)
    } catch {
      return null
    }
  })
}

export function resumableSessionSummary(metadata: SessionMetadata): SessionSummary {
  const { schemaVersion: _, ...summary } = metadata
  return { ...summary, resumable: true }
}

/**
 * 从不受当前持久化 schema 约束的旧 metadata 中提取展示字段。目录名已经由调用方
 * 校验为 UUID；这里绝不据此允许恢复，只为用户保留删除入口。
 */
export async function unavailableSessionSummary(
  paths: SessionPaths,
  sessionId: string,
  unavailableReason = UNAVAILABLE_SESSION_REASON,
): Promise<SessionSummary> {
  const directoryStat = await stat(paths.sessionDir).catch(() => null)
  const diskCreatedAt = directoryStat && directoryStat.birthtimeMs > 0
    ? directoryStat.birthtime.toISOString()
    : directoryStat?.mtime.toISOString() ?? new Date(0).toISOString()
  const diskUpdatedAt = directoryStat?.mtime.toISOString() ?? diskCreatedAt
  const loose = await readLooseMetadata(paths.metadata, sessionId)

  return {
    sessionId,
    ...(loose?.workspace ? { workspace: loose.workspace } : {}),
    modelId: loose?.modelId ?? null,
    referencedModelIds: loose?.referencedModelIds ?? (loose?.modelId ? [loose.modelId] : []),
    title: loose?.title?.trim() || '无法恢复的会话',
    lastUserText: loose?.lastUserText ?? '',
    createdAt: loose?.createdAt ?? diskCreatedAt,
    updatedAt: loose?.updatedAt ?? diskUpdatedAt,
    status: 'unavailable',
    resumable: false,
    unavailableReason,
  }
}

export async function hasSessionDeletionMarker(paths: SessionPaths): Promise<boolean> {
  try {
    // marker 的语义是目录项存在；dangling symlink 也必须可见并可被 rm 清理。
    await lstat(paths.deletionMarker)
    return true
  } catch (error) {
    if (isNotFound(error)) return false
    throw error
  }
}

export function validateSessionId(sessionId: string): void {
  if (!sessionMetadataSchema.shape.sessionId.safeParse(sessionId).success) {
    throw new Error(`无效会话 ID：${sessionId}`)
  }
}

export function isSessionId(value: string): boolean {
  return sessionMetadataSchema.shape.sessionId.safeParse(value).success
}

export function sameProject(
  workspace: SessionMetadata['workspace'],
  projectDir: string | null,
): boolean {
  const workingDirectory = workspaceWorkingDirectory(workspace)
  if (workingDirectory === null || projectDir === null) return workingDirectory === projectDir
  return normalizePath(workingDirectory) === normalizePath(projectDir)
}

function readLooseMetadata(
  path: string,
  expectedSessionId: string,
): Promise<z.infer<typeof looseSessionMetadataSchema> | null> {
  return withSessionPathAccess(path, async () => {
    try {
      const parsed = looseSessionMetadataSchema.safeParse(JSON.parse(await readFile(path, 'utf8')))
      return parsed.success && parsed.data.sessionId === expectedSessionId ? parsed.data : null
    } catch {
      return null
    }
  })
}

/** 多个 Store/Journal 也共享文件访问顺序，Windows 替换前须等读取句柄关闭。 */
export function withSessionPathAccess<T>(path: string, operation: () => Promise<T>): Promise<T> {
  const key = normalizePath(path)
  const result = (pendingPathAccess.get(key) ?? Promise.resolve()).then(operation)
  // 调用方仍收到原始失败；后续操作继续，空队列释放路径和闭包。
  const settled = result.then(() => {}, () => {}).then(() => {
    if (pendingPathAccess.get(key) === settled) pendingPathAccess.delete(key)
  })
  pendingPathAccess.set(key, settled)
  return result
}

function normalizePath(path: string): string {
  const normalized = resolve(path)
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

async function fileIdentity(path: string): Promise<string> {
  const value = await stat(path, { bigint: true })
  return [value.dev, value.ino, value.size, value.mtimeNs, value.ctimeNs].join(':')
}

function isNotFound(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')
}
