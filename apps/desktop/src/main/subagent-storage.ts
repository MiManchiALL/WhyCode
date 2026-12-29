import { randomUUID } from 'node:crypto'
import {
  copyFile,
  lstat,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises'
import { join, resolve } from 'node:path'
import {
  SessionStore,
  getSessionPaths,
  subagentManifestSchema,
  validateSessionId,
  type PdfProcessor,
  type SessionCreateInput,
  type SessionJournal,
  type SubagentManifest,
} from '@whycode/core'

const MANIFEST_FILE = 'subagent.json'

/** 子代理 transcript 与 manifest 的单一磁盘入口；目录严格嵌套在父会话之下。 */
export class SubagentStorage {
  private readonly sessionsRoot: string
  private readonly pdfProcessor: PdfProcessor | undefined

  constructor(sessionsRoot: string, pdfProcessor?: PdfProcessor) {
    this.sessionsRoot = resolve(sessionsRoot)
    this.pdfProcessor = pdfProcessor
  }

  async create(
    parentSessionId: string,
    input: SessionCreateInput,
  ): Promise<SessionJournal> {
    const store = this.sessionStore(parentSessionId)
    return store.create(input)
  }

  async open(parentSessionId: string, subagentId: string): Promise<SessionJournal> {
    return this.sessionStore(parentSessionId).open(subagentId)
  }

  async attachmentDirectory(parentSessionId: string, subagentId: string): Promise<string> {
    await this.readManifest(parentSessionId, subagentId)
    return getSessionPaths(this.subagentsDirectory(parentSessionId), subagentId).attachments
  }

  async remove(parentSessionId: string, subagentId: string): Promise<void> {
    await this.sessionStore(parentSessionId).delete(subagentId)
  }

  async readManifest(parentSessionId: string, subagentId: string): Promise<SubagentManifest> {
    validateSessionId(parentSessionId)
    validateSessionId(subagentId)
    const parsed = subagentManifestSchema.safeParse(JSON.parse(
      await readFile(this.manifestPath(parentSessionId, subagentId), 'utf8'),
    ))
    if (!parsed.success) throw new Error('子代理 manifest 无效')
    if (parsed.data.parentSessionId !== parentSessionId || parsed.data.id !== subagentId) {
      throw new Error('子代理 manifest 所有权不匹配')
    }
    return parsed.data
  }

  async writeManifest(manifest: SubagentManifest): Promise<void> {
    const parsed = subagentManifestSchema.parse(manifest)
    const directory = this.subagentDirectory(parsed.parentSessionId, parsed.id)
    await mkdir(directory, { recursive: true, mode: 0o700 })
    const info = await lstat(directory)
    if (!info.isDirectory() || info.isSymbolicLink()) {
      throw new Error('子代理目录不是普通目录')
    }
    const target = join(directory, MANIFEST_FILE)
    const temporary = `${target}.${randomUUID()}.tmp`
    await writeFile(temporary, JSON.stringify(parsed, null, 2), {
      encoding: 'utf8',
      mode: 0o600,
      flush: true,
    })
    try {
      await rename(temporary, target)
    } catch (error) {
      if (!isWindowsReplaceError(error)) throw error
      await copyFile(temporary, target)
      await rm(temporary, { force: true })
    }
  }

  async manifestByRef(parentSessionId: string, ref: string): Promise<SubagentManifest> {
    for await (const manifest of this.manifests(parentSessionId)) {
      if (manifest.ref === ref) return manifest
    }
    throw new Error('当前会话不存在该子代理，可用 list 查看保留的实例。')
  }

  async listManifests(parentSessionId: string): Promise<SubagentManifest[]> {
    const manifests: SubagentManifest[] = []
    for await (const manifest of this.manifests(parentSessionId)) manifests.push(manifest)
    return manifests.sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
  }

  async *manifests(parentSessionId: string): AsyncGenerator<SubagentManifest> {
    validateSessionId(parentSessionId)
    const root = this.subagentsDirectory(parentSessionId)
    const entries = await readdir(root, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      try {
        validateSessionId(entry.name)
        yield await this.readManifest(parentSessionId, entry.name)
      } catch {}
    }
  }

  async *allManifests(): AsyncGenerator<SubagentManifest> {
    const parents = await readdir(this.sessionsRoot, { withFileTypes: true }).catch(() => [])
    for (const parent of parents) {
      if (!parent.isDirectory()) continue
      try {
        validateSessionId(parent.name)
      } catch {
        continue
      }
      yield* this.manifests(parent.name)
    }
  }

  private sessionStore(parentSessionId: string): SessionStore {
    return new SessionStore(this.subagentsDirectory(parentSessionId), {
      pdfProcessor: this.pdfProcessor,
    })
  }

  private subagentsDirectory(parentSessionId: string): string {
    validateSessionId(parentSessionId)
    return join(this.sessionsRoot, parentSessionId, 'subagents')
  }

  private subagentDirectory(parentSessionId: string, subagentId: string): string {
    validateSessionId(subagentId)
    return join(this.subagentsDirectory(parentSessionId), subagentId)
  }

  private manifestPath(parentSessionId: string, subagentId: string): string {
    return join(this.subagentDirectory(parentSessionId, subagentId), MANIFEST_FILE)
  }
}

function isWindowsReplaceError(error: unknown): boolean {
  if (process.platform !== 'win32' || !(error instanceof Error)) return false
  return 'code' in error && (error.code === 'EPERM' || error.code === 'EEXIST')
}
