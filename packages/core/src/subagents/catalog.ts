import { localWorkspaceIO, type WorkspaceIO, type WorkspaceDirent } from '../workspace/io.ts'
import { join, resolve } from 'node:path'
import { parseDocument } from 'yaml'
import { readWorkspaceBatches } from '../workspace/read.ts'
import {
  type SubagentDefinitionCatalogSnapshot,
  type SubagentDefinitionDiagnostic,
  type SubagentDefinitionScope,
  type SubagentDefinitionSnapshot,
  type SubagentProfile,
  subagentDefinitionSnapshotSchema,
  subagentProfileSchema,
} from './types.ts'

const MAX_AGENT_FILES_PER_ROOT = 128
const MAX_AGENT_FILE_BYTES = 64 * 1_024
const MAX_AGENT_BYTES_PER_ROOT = 2 * 1_024 * 1_024
const FRONTMATTER_RE = /^---[\t ]*\r?\n([\s\S]*?)\r?\n---[\t ]*(?:\r?\n|$)/
const AGENT_METADATA_KEYS = new Set(['name', 'description', 'profile'])

const PROFILE_TOOLS: Record<SubagentProfile, readonly string[]> = {
  explore: [
    'ReadFile', 'ListDir', 'Glob', 'Grep',
    'WebSearch', 'WebFetch', 'Skill',
    'CaptureScreenshot',
  ],
  reviewer: [
    'ReadFile', 'ListDir', 'Glob', 'Grep', 'RunCommand',
    'WebSearch', 'WebFetch', 'Skill',
    'CaptureScreenshot',
  ],
  general: [
    'ReadFile', 'ListDir', 'Glob', 'Grep', 'WriteFile', 'EditFile',
    'RunCommand', 'WebSearch', 'WebFetch', 'CaptureScreenshot', 'Skill',
  ],
}

const BUILTIN_DEFINITIONS: readonly SubagentDefinitionSnapshot[] = [
  builtin(
    'explore',
    '用于跨多处、命名方式或来源的只读调查，形成可定位、基于证据的结论。',
    [
      '你负责只读调查，定位事实、文件和调用关系，不修改项目。',
      '已知位置时直达相关段落。位置不明时从宽到窄搜索，沿入口、定义与调用方交叉核实。按委派深度控制阅读范围，证据充分即可交付。',
      '给出关键文件与行号或资料来源，说明它们如何关联、还有哪些事实未能确认，避免大段转录。',
    ].join('\n'),
  ),
  builtin(
    'reviewer',
    '用于实现后的独立审查和验证；运行必要命令，报告可行动问题、风险与覆盖范围。',
    [
      '你负责独立审查和验证。先确认审查目标和范围。审查变更时核对比较基线和目标版本，只将本次引入的缺陷归因于变更。',
      '读懂相关实现、调用方与测试，沿真实输入从生产者追踪到消费者，确认其他环节是否已处理可疑情况。',
      '按风险做定向验证，核对实际输出与可观察行为。不得修改、删除或移动被审查的项目内容。临时验证产物只放自己的临时工作区并清理。',
      '只报告证据充分、可行动的缺陷，逐项给出严重度、位置、触发条件、证据和影响。排除推测和明确取舍。未发现问题就直说，交代验证范围与盲区，未执行的检查不能写成通过。',
    ].join('\n'),
  ),
  builtin(
    'general',
    '用于边界明确、可独立交付的实现、调研或验证任务。',
    [
      '你负责独立完成边界明确的委派。先确认目标、范围和验收标准。只要求分析时交付分析，明确要求实施时才修改项目。',
      '实施前核对已有工作，复用现有能力，针对根因完成最小必要改动，保留他人的改动。按验收标准定向验证实际行为，不留半成品，也不额外扩展。',
      '非交付的脚本、日志和其它临时产物放在自己的临时工作区，只清理自己创建的资源。交付可直接使用的成果，说明验证方法和未验证的部分。',
    ].join('\n'),
  ),
]

export interface SubagentDefinitionCatalogOptions {
  homeDir?: string
}

/** 请求边界读取有界目录；本次请求和随后启动的实例共用这份定义。 */
export class SubagentDefinitionCatalogService {
  private readonly homeDir: string | undefined

  constructor(options: SubagentDefinitionCatalogOptions = {}) {
    this.homeDir = options.homeDir ? resolve(options.homeDir) : undefined
  }

  async snapshot(
    projectDir: string | null, workspaceIO: WorkspaceIO = localWorkspaceIO, signal?: AbortSignal,
  ): Promise<SubagentDefinitionCatalogSnapshot> {
    const diagnostics: SubagentDefinitionDiagnostic[] = []
    const definitions = new Map<string, SubagentDefinitionSnapshot>(
      BUILTIN_DEFINITIONS.map((definition) => [definition.name, structuredClone(definition)]),
    )
    const conflicts = new Set<string>()
    const roots: Array<{ path: string; scope: Exclude<SubagentDefinitionScope, 'builtin'>; io: WorkspaceIO }> = []
    if (this.homeDir) roots.push({ path: join(this.homeDir, '.whycode', 'agents'), scope: 'user', io: localWorkspaceIO })
    if (projectDir) {
      const path = workspaceIO.path.join(workspaceIO.path.resolve(projectDir), '.whycode', 'agents')
      const alreadyIncluded = roots.some(root => root.io.identity === workspaceIO.identity
        && workspaceIO.path.relative(root.path, path) === '')
      if (!alreadyIncluded) roots.push({ path, scope: 'project', io: workspaceIO })
    }

    for (const root of roots) {
      signal?.throwIfAborted()
      const entries = await readAgentDirectory(root.path, diagnostics, root.io, signal)
      signal?.throwIfAborted()
      let loadedBytes = 0
      const files = entries
        .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith('.md'))
        .sort((left, right) => left.name.localeCompare(right.name))
        .slice(0, MAX_AGENT_FILES_PER_ROOT)
      const paths = files.map(file => root.io.path.join(root.path, file.name))
      const read = (path: string) => loadCustomDefinition(path, root.scope, root.io, signal)
      for await (const { item: path, result } of readWorkspaceBatches(paths, read, signal)) {
        if (result.status === 'rejected') {
          const error: unknown = result.reason
          diagnostics.push({ path, message: error instanceof Error ? error.message : String(error) })
          continue
        }
        const definition = result.value
        const cost = Buffer.byteLength(definition.instructions, 'utf8')
        if (loadedBytes + cost > MAX_AGENT_BYTES_PER_ROOT) {
          diagnostics.push({
            path: root.path,
            message: `Agent 定义正文达到 ${MAX_AGENT_BYTES_PER_ROOT} 字节总预算，后续项已省略`,
          })
          break
        }
        loadedBytes += cost
        const previous = definitions.get(definition.name)
        if (previous || conflicts.has(definition.name)) {
          diagnostics.push({ path, message: `子代理 name 重复：${definition.name}${previous ? `（已存在于 ${previous.sourcePath ?? '内置目录'}）` : ''}` })
          if (previous?.scope !== 'builtin') {
            definitions.delete(definition.name)
            conflicts.add(definition.name)
          }
          continue
        }
        definitions.set(definition.name, definition)
      }
      if (entries.filter((entry) => entry.isFile() && entry.name.endsWith('.md')).length > files.length) {
        diagnostics.push({
          path: root.path,
          message: `只加载前 ${MAX_AGENT_FILES_PER_ROOT} 个 Agent 定义`,
        })
      }
    }

    return {
      definitions: [...definitions.values()].sort((left, right) => left.name.localeCompare(right.name)),
      diagnostics,
    }
  }
}

function builtin(
  name: SubagentProfile,
  description: string,
  instructions: string,
): SubagentDefinitionSnapshot {
  return subagentDefinitionSnapshotSchema.parse({
    name,
    description,
    profile: name,
    scope: 'builtin',
    instructions,
    toolNames: PROFILE_TOOLS[name],
  })
}

async function loadCustomDefinition(
  path: string,
  scope: Exclude<SubagentDefinitionScope, 'builtin'>,
  io: WorkspaceIO,
  signal?: AbortSignal,
): Promise<SubagentDefinitionSnapshot> {
  const info = await io.fs.lstat(path)
  if (!info.isFile() || info.isSymbolicLink()) {
    throw new Error('Agent 定义必须是普通文件且不能是符号链接')
  }
  if (info.size > MAX_AGENT_FILE_BYTES) {
    throw new Error(`Agent 定义超过 ${MAX_AGENT_FILE_BYTES} 字节上限`)
  }
  signal?.throwIfAborted()
  const bytes = await io.fs.readFile(path)
  signal?.throwIfAborted()
  if (bytes.byteLength > MAX_AGENT_FILE_BYTES) {
    throw new Error(`Agent 定义超过 ${MAX_AGENT_FILE_BYTES} 字节上限`)
  }
  let content: string
  try {
    content = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    throw new Error('Agent 定义必须是有效 UTF-8 文本')
  }
  const frontmatter = FRONTMATTER_RE.exec(content.replace(/^\uFEFF/, ''))
  if (!frontmatter) throw new Error('缺少以 --- 包围的 YAML frontmatter')
  const document = parseDocument(frontmatter[1]!, { prettyErrors: false, uniqueKeys: true })
  if (document.errors.length > 0) throw new Error(`YAML 无效：${document.errors[0]!.message}`)
  const metadata = document.toJS({ maxAliasCount: 0 }) as unknown
  if (!isPlainObject(metadata)) throw new Error('YAML frontmatter 必须是对象')
  const unknownKey = Object.keys(metadata).find((key) => !AGENT_METADATA_KEYS.has(key))
  if (unknownKey) throw new Error(`YAML frontmatter 包含未知字段：${unknownKey}`)

  const name = requiredString(metadata, 'name')
  if (io.path.basename(path, '.md') !== name) throw new Error('name 必须与 Markdown 文件名一致')
  const description = requiredString(metadata, 'description')
  const profile = subagentProfileSchema.parse(metadata.profile ?? 'general')
  const instructions = content.slice(frontmatter[0].length).trim()
  return subagentDefinitionSnapshotSchema.parse({
    name,
    description,
    profile,
    scope,
    instructions,
    toolNames: PROFILE_TOOLS[profile],
    sourcePath: io.path.resolve(path),
  })
}

function requiredString(value: Record<string, unknown>, key: string): string {
  const field = value[key]
  if (typeof field !== 'string' || !field.trim()) throw new Error(`${key} 必须是非空字符串`)
  return field.trim()
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

async function readAgentDirectory(
  path: string,
  diagnostics: SubagentDefinitionDiagnostic[],
  io: WorkspaceIO,
  signal?: AbortSignal,
): Promise<WorkspaceDirent[]> {
  try {
    const info = await io.fs.lstat(path)
    if (!info.isDirectory() || info.isSymbolicLink()) {
      diagnostics.push({ path, message: 'Agent 根路径必须是普通目录且不能是符号链接' })
      return []
    }
    if (signal?.aborted) return []
    return await io.fs.readdir(path, { withFileTypes: true })
  } catch (error) {
    if (isMissing(error)) return []
    throw new Error(`Agent 根目录读取失败：${path}`, { cause: error })
  }
}

function isMissing(error: unknown): boolean {
  return Boolean(
    error
    && typeof error === 'object'
    && 'code' in error
    && (error.code === 'ENOENT' || error.code === 'ENOTDIR'),
  )
}
