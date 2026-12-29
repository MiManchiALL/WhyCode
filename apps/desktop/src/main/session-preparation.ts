import { randomUUID } from 'node:crypto'
import { access, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import {
  getSessionPaths,
  hasSessionDeletionMarker,
  REASONING_EFFORT_LEVELS,
  validateSessionId,
  type ModelRequestSettings,
} from '@whycode/core'
import type { DesktopSessionSummary } from '../shared/session.ts'
import type { RuntimeWorkspace } from '../shared/workspace.ts'
import { parseNewSessionState } from './new-session-state.ts'

export interface SessionPreparation extends ModelRequestSettings {
  sessionId: string
  workspace: RuntimeWorkspace
  modelId: string
  createdAt: string
  lastUserText: string
}

/** Journal 只能记录已经存在的工作区；创建前的登记与它共享目录、身份和删除边界。 */
export class SessionPreparations {
  private readonly root: string
  private readonly pending = new Map<string, Promise<void>>()

  constructor(root: string) { this.root = root }

  read(sessionId: string): Promise<SessionPreparation | null> {
    return this.enqueue(sessionId, () => this.readRecord(sessionId))
  }

  private async readRecord(sessionId: string): Promise<SessionPreparation | null> {
    validateSessionId(sessionId)
    const paths = getSessionPaths(this.root, sessionId)
    if (await hasSessionDeletionMarker(paths)) return null
    try {
      await access(paths.transcript)
      return null
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    try {
      const value = JSON.parse(await readFile(join(paths.sessionDir, 'preparation.json'), 'utf8'))
      const { workspace } = parseNewSessionState({ runtimeId: sessionId, workspace: value.workspace })
      if (value.sessionId !== sessionId || typeof value.modelId !== 'string'
        || !value.modelId || typeof value.createdAt !== 'string'
        || !Number.isFinite(Date.parse(value.createdAt)) || typeof value.lastUserText !== 'string'
        || !['default', ...REASONING_EFFORT_LEVELS].includes(value.reasoningEffort)
        || (value.fastMode !== undefined && typeof value.fastMode !== 'boolean')) {
        throw new Error('会话准备记录无效')
      }
      return { ...value, workspace }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw error
    }
  }

  async discardInterruptedImports(): Promise<void> {
    await mkdir(this.root, { recursive: true, mode: 0o700 })
    for (const entry of await readdir(this.root, { withFileTypes: true })) {
      if (entry.isDirectory() && /^\.input-[a-zA-Z0-9]{6}$/.test(entry.name)) {
        await rm(join(this.root, entry.name), { recursive: true })
      }
    }
  }

  register(input: Omit<SessionPreparation, 'createdAt'>, prepare?: (directory: string) => Promise<void>): Promise<string> {
    return this.enqueue(input.sessionId, async () => {
      validateSessionId(input.sessionId)
      const paths = getSessionPaths(this.root, input.sessionId)
      await mkdir(this.root, { recursive: true, mode: 0o700 })
      // 首条附件与登记一起发布。准备失败时保留草稿身份，列表不会读到半成品。
      const staging = await mkdtemp(join(this.root, '.input-'))
      try {
        await prepare?.(join(staging, basename(paths.attachments)))
        await this.write({ ...input, createdAt: new Date().toISOString() }, staging)
        await rename(staging, paths.sessionDir)
        return paths.attachments
      } catch (error) {
        await rm(staging, { recursive: true, force: true })
        throw error
      }
    })
  }

  updateWorkspace(sessionId: string, workspace: RuntimeWorkspace): Promise<void> {
    return this.update(sessionId, { workspace })
  }

  updateModelSelection(
    sessionId: string,
    modelId: string,
    { reasoningEffort, fastMode = false }: ModelRequestSettings,
  ): Promise<void> {
    return this.update(sessionId, { modelId, reasoningEffort, fastMode })
  }

  private update(
    sessionId: string,
    change: { workspace: RuntimeWorkspace } | ({ modelId: string } & Required<ModelRequestSettings>),
  ): Promise<void> {
    return this.enqueue(sessionId, async () => {
      const record = await this.readRecord(sessionId)
      if (!record) throw new Error('会话准备记录不存在')
      await this.write({ ...record, ...change })
    })
  }

  finish(sessionId: string): Promise<void> {
    return this.enqueue(sessionId, async () => {
      validateSessionId(sessionId)
      await rm(join(getSessionPaths(this.root, sessionId).sessionDir, 'preparation.json'), { force: true })
    })
  }

  /** Windows 替换文件前必须等列表读取关闭句柄；同一记录的读取、更新和移除共用队列。 */
  private enqueue<T>(sessionId: string, operation: () => Promise<T>): Promise<T> {
    const result = (this.pending.get(sessionId) ?? Promise.resolve()).then(operation)
    // 向调用方保留失败，同时让后续操作可继续；空队列不持有会话或文件内容。
    const settled = result.then(() => {}, () => {}).then(() => {
      if (this.pending.get(sessionId) === settled) this.pending.delete(sessionId)
    })
    this.pending.set(sessionId, settled)
    return result
  }

  private async write(record: SessionPreparation, directory = getSessionPaths(this.root, record.sessionId).sessionDir): Promise<void> {
    const path = join(directory, 'preparation.json')
    const temporary = `${path}.${randomUUID()}.tmp`
    try {
      await writeFile(temporary, JSON.stringify(record), { flag: 'wx', mode: 0o600, flush: true })
      await rename(temporary, path)
    } finally {
      await rm(temporary, { force: true })
    }
  }
}

export function preparationSummary(record: SessionPreparation): DesktopSessionSummary {
  return {
    ...record,
    title: record.lastUserText.slice(0, 100) || '新会话',
    updatedAt: record.createdAt,
    referencedModelIds: [record.modelId],
    resumable: true,
    preparing: true,
    status: 'interrupted',
  }
}
