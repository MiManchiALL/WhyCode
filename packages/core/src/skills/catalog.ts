import { createHash } from 'node:crypto'
import { lstat } from 'node:fs/promises'
import { renderSkillCatalog } from './catalog-context.ts'
import { discoverSkillFiles, discoveryRoots, indexSkillFiles, SKILL_IO_CONCURRENCY, skillPathKey } from './discovery.ts'
import { parseSkillDocument } from './parser.ts'
import { readBoundedWorkspaceFile } from '../workspace/read.ts'
import { localWorkspaceIO, type WorkspaceIO } from '../workspace/io.ts'
import {
  SKILL_MAX_DOCUMENT_BYTES,
  SKILL_MAX_SELECTIONS_PER_MESSAGE,
  skillLocatorSchema,
  type ActivatedSkill,
  type SkillCatalogSnapshot,
  type SkillDiagnostic,
  type SkillLocator,
  type SkillScope,
  type SkillTurnSnapshot,
  skillSummary,
} from './types.ts'

const MAX_PARSED_FILE_CACHE = 20_000
const DEFAULT_MAX_PARSED_CACHE_BYTES = 32 * 1_024 * 1_024
const DEFAULT_MAX_SNAPSHOT_BYTES = 32 * 1_024 * 1_024

interface CachedSkill {
  signature: string
  value: ActivatedSkill | null
  diagnostic?: string
  costBytes: number
}

export interface SkillCatalogOptions {
  homeDir?: string
  workspaceIO?: WorkspaceIO
  /** 测试/宿主可收紧；默认 32 MiB，避免大量合法大文件占满进程内存。 */
  maxParsedCacheBytes?: number
  /** 单个任务冻结的正文总量；达到后按发现优先级稳定截断。 */
  maxSnapshotBytes?: number
}

/**
 * Skill 磁盘事实源。每次根任务重新枚举目录，因此新增/删除下一轮必然可见；
 * 本地按文件身份和纳秒时间、远端按正文摘要复用解析结果，当前 turn 持有独立冻结快照。
 */
export class SkillCatalogService {
  private readonly io: WorkspaceIO
  private readonly homeDir: string | undefined
  private readonly parsedFiles = new Map<string, CachedSkill>()
  private readonly maxParsedCacheBytes: number
  private readonly maxSnapshotBytes: number
  private parsedCacheBytes = 0

  constructor(options: SkillCatalogOptions = {}) {
    this.io = options.workspaceIO ?? localWorkspaceIO
    this.homeDir = options.homeDir ? this.io.path.resolve(options.homeDir) : undefined
    this.maxParsedCacheBytes = positiveBudget(
      options.maxParsedCacheBytes,
      DEFAULT_MAX_PARSED_CACHE_BYTES,
    )
    this.maxSnapshotBytes = positiveBudget(
      options.maxSnapshotBytes,
      DEFAULT_MAX_SNAPSHOT_BYTES,
    )
  }

  async snapshot(
    projectDir: string | null,
    contextWindow?: number,
    signal?: AbortSignal,
  ): Promise<SkillTurnSnapshot> {
    signal?.throwIfAborted()
    const diagnostics: SkillDiagnostic[] = []
    const roots = await discoveryRoots(projectDir, this.homeDir, this.io, signal)
    const index = await indexSkillFiles(roots, this.io, this.maxSnapshotBytes, this.parsedFiles.size === 0, signal)
    const entries: ActivatedSkill[] = []
    const seenPaths = new Set<string>()
    let snapshotBytes = 0

    rootLoop: for (const root of roots) {
      signal?.throwIfAborted()
      const indexed = index?.get(root.path)
      const discovered = indexed ? [...indexed.keys()] : await discoverSkillFiles(root.path, diagnostics, undefined, this.io, signal)
      const paths = discovered.filter(path => {
        const key = skillPathKey(path, this.io)
        if (seenPaths.has(key)) return false
        seenPaths.add(key)
        return true
      })
      for (let start = 0; start < paths.length; start += SKILL_IO_CONCURRENCY) {
        signal?.throwIfAborted()
        const batch = paths.slice(start, start + SKILL_IO_CONCURRENCY)
        const results = await Promise.all(batch.map(async path => {
          const errors: SkillDiagnostic[] = []
          return { parsed: await this.loadSkill(path, root.scope, errors, indexed?.get(path), signal), errors }
        }))
        // 只预读一批最多 8 个有界文件；完成顺序不改变目录优先级和总预算。
        for (let index = 0; index < batch.length; index++) {
          const { parsed, errors } = results[index]!
          diagnostics.push(...errors)
          if (!parsed) continue
          const contentBytes = Buffer.byteLength(parsed.content, 'utf8')
          if (snapshotBytes + contentBytes > this.maxSnapshotBytes) {
            diagnostics.push({
              path: batch[index]!,
              message: `任务 Skill 正文达到 ${this.maxSnapshotBytes} 字节总预算，后续项已省略`,
            })
            break rootLoop
          }
          snapshotBytes += contentBytes
          entries.push(parsed)
        }
      }
    }

    signal?.throwIfAborted()
    // loadSkill 已从缓存复制；本地数组本身就是当前任务唯一冻结快照。
    const frozen = entries
    const summaries = frozen.map(skillSummary)
    const rendered = renderSkillCatalog(summaries, contextWindow)
    return {
      revision: catalogRevision(frozen),
      skills: summaries,
      entries: frozen,
      diagnostics,
      modelContext: rendered.text,
      omittedCount: rendered.omittedCount,
    }
  }

  async list(
    projectDir: string | null,
    contextWindow?: number,
  ): Promise<SkillCatalogSnapshot> {
    const { entries: _entries, ...catalog } = await this.snapshot(projectDir, contextWindow)
    return catalog
  }

  async activate(
    locator: SkillLocator,
    projectDir: string | null,
    contextWindow?: number,
  ): Promise<ActivatedSkill> {
    return (await this.activateMany([locator], projectDir, contextWindow))[0]!
  }

  async activateMany(
    locators: readonly SkillLocator[],
    projectDir: string | null,
    contextWindow?: number,
  ): Promise<ActivatedSkill[]> {
    const parsedLocators = skillLocatorSchema.array()
      .max(SKILL_MAX_SELECTIONS_PER_MESSAGE)
      .parse(locators)
    const snapshot = await this.snapshot(projectDir, contextWindow)
    const selected = new Set<string>()
    return parsedLocators.map((locator) => {
      const requestedPath = skillPathKey(locator.path, this.io)
      const skill = snapshot.entries.find((entry) =>
        entry.id === locator.id && skillPathKey(entry.path, this.io) === requestedPath)
      if (!skill) throw new Error('所选 Skill 已移动、删除或不属于当前工作区')
      if (selected.has(skill.id)) throw new Error(`不能重复选择 Skill：${skill.name}`)
      selected.add(skill.id)
      return structuredClone(skill)
    })
  }

  invalidate(): void {
    this.parsedFiles.clear()
    this.parsedCacheBytes = 0
  }

  private async readSkillSource(path: string, signal?: AbortSignal): Promise<string | Buffer> {
    const metadata = this.io.identity === 'local'
      ? await lstat(path, { bigint: true }) : await this.io.fs.lstat(path)
    if (metadata.isSymbolicLink() || !metadata.isFile()) {
      throw new Error('SKILL.md 必须是普通文件且不能是符号链接')
    }
    if (metadata.size > SKILL_MAX_DOCUMENT_BYTES) {
      throw new Error(`SKILL.md 超过 ${SKILL_MAX_DOCUMENT_BYTES} 字节上限`)
    }
    if ('mtimeNs' in metadata) {
      return [metadata.dev, metadata.ino, metadata.size, metadata.mtimeNs, metadata.ctimeNs].join(':')
    }
    // SFTP v3 的时间戳只有秒精度；同一秒的等长修改必须按内容识别。
    return readBoundedWorkspaceFile(path, SKILL_MAX_DOCUMENT_BYTES, this.io, signal)
  }

  private async loadSkill(
    path: string,
    scope: SkillScope,
    diagnostics: SkillDiagnostic[],
    indexed?: string | Buffer,
    signal?: AbortSignal,
  ): Promise<ActivatedSkill | null> {
    const key = skillPathKey(path, this.io)
    let source: string | Buffer
    try {
      // 摘要只用于命中当前文件的缓存。未命中时按实际读到的字节重新计算，文件可能已变化。
      source = Buffer.isBuffer(indexed) || (indexed !== undefined && this.parsedFiles.get(key)?.signature === indexed)
        ? indexed : await this.readSkillSource(path, signal)
    } catch (error) {
      diagnostics.push({
        path,
        message: error instanceof Error ? error.message : String(error),
      })
      return null
    }
    const signature = typeof source === 'string' ? source : createHash('sha256').update(source).digest('hex')
    const cached = this.parsedFiles.get(key)
    if (cached?.signature === signature) {
      this.parsedFiles.delete(key)
      this.parsedFiles.set(key, cached)
      if (cached.diagnostic) diagnostics.push({ path, message: cached.diagnostic })
      return cached.value ? { ...structuredClone(cached.value), scope } : null
    }
    try {
      const bytes = typeof source === 'string' ? await readBoundedWorkspaceFile(path, SKILL_MAX_DOCUMENT_BYTES, this.io, signal) : source
      let content: string
      try {
        content = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
      } catch {
        throw new Error('SKILL.md 必须是有效 UTF-8 文本')
      }
      const value = parseSkillDocument({ path, scope, content, workspaceIO: this.io })
      this.cacheFile(key, {
        signature,
        value,
        costBytes: cachedSkillCost(value),
      })
      return structuredClone(value)
    } catch (error) {
      // 同批文件仍要关闭句柄。由快照统一响应取消，不把中止原因当成文件解析错误缓存。
      if (signal?.aborted) return null
      const message = error instanceof Error ? error.message : String(error)
      this.cacheFile(key, {
        signature,
        value: null,
        diagnostic: message,
        costBytes: Buffer.byteLength(`${path}\n${message}`, 'utf8') + 128,
      })
      diagnostics.push({
        path,
        message,
      })
      return null
    }
  }

  private cacheFile(key: string, cached: CachedSkill): void {
    const previous = this.parsedFiles.get(key)
    if (previous) {
      this.parsedCacheBytes -= previous.costBytes
      this.parsedFiles.delete(key)
    }
    if (cached.costBytes > this.maxParsedCacheBytes) return
    while (
      this.parsedFiles.size >= MAX_PARSED_FILE_CACHE
      || this.parsedCacheBytes + cached.costBytes > this.maxParsedCacheBytes
    ) {
      if (!this.evictOldest()) break
    }
    this.parsedFiles.set(key, cached)
    this.parsedCacheBytes += cached.costBytes
  }

  private evictOldest(): boolean {
    const oldest = this.parsedFiles.keys().next().value
    if (typeof oldest !== 'string') return false
    const cached = this.parsedFiles.get(oldest)
    this.parsedFiles.delete(oldest)
    if (cached) this.parsedCacheBytes -= cached.costBytes
    return true
  }
}

function catalogRevision(skills: readonly ActivatedSkill[]): string {
  const value = skills
    .map((skill) => `${skill.id}:${skill.scope}:${skill.digest}`)
    .join('\n')
  return `sha256:${createHash('sha256').update(value, 'utf8').digest('hex')}`
}

function cachedSkillCost(skill: ActivatedSkill): number {
  return Buffer.byteLength([
    skill.path,
    skill.rootPath,
    skill.name,
    skill.description,
    skill.content,
  ].join('\n'), 'utf8') + 256
}

function positiveBudget(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
    ? value
    : fallback
}
