import { createHash } from 'node:crypto'
import { localWorkspaceIO, type WorkspaceIO } from '../workspace/io.ts'
import type { ModelMessage } from 'ai'
import { projectDirectories } from '../project-root.ts'
import { readBoundedWorkspaceFile, readWorkspaceBatches } from '../workspace/read.ts'

const PROJECT_INSTRUCTIONS_RE = /^<system-reminder>\n<whycode-project-instructions version="(sha256:[a-f0-9]{64})">\n([\s\S]*)\n<\/whycode-project-instructions>\n<\/system-reminder>$/
const DEFAULT_MAX_CONTENT_BYTES = 32 * 1024

interface InstructionSource {
  path: string
  content: string
}

export interface ProjectInstructionsSnapshot {
  version: string
  message: ModelMessage
}

export interface ProjectInstructionsUpdate {
  version: string | null
  message: ModelMessage | null
}

export async function loadProjectInstructions(
  input: {
    workspaceIO?: WorkspaceIO
    homeDir?: string
    projectDir: string | null
    maxContentBytes?: number
    signal?: AbortSignal
  },
): Promise<ProjectInstructionsSnapshot | null> {
  const io = input.workspaceIO ?? localWorkspaceIO
  const { signal } = input
  signal?.throwIfAborted()
  const maxContentBytes = input.maxContentBytes ?? DEFAULT_MAX_CONTENT_BYTES
  if (!Number.isSafeInteger(maxContentBytes) || maxContentBytes < 0) throw new Error('项目指令内容上限必须是非负安全整数')
  const { join, resolve } = io.path
  const selected = input.projectDir ? resolve(input.projectDir) : null
  const readDirectory = (dir: string) => readDirectoryInstructions(dir, io, maxContentBytes, signal)
  // 全局和当前目录不依赖 Git 根。只在确定仓库边界后读取上级目录的正文。
  const [global, chain, leaf] = await Promise.allSettled([
    input.homeDir ? readOptionalFile(join(resolve(input.homeDir), '.whycode', 'AGENTS.md'), io, maxContentBytes, signal) : null,
    selected ? projectDirectories(selected, io, signal) : [],
    selected ? readDirectory(selected) : null,
  ])
  signal?.throwIfAborted()
  if (global.status === 'rejected') throw global.reason
  if (chain.status === 'rejected') throw chain.reason
  if (leaf.status === 'rejected') throw leaf.reason

  const sources: InstructionSource[] = []
  if (global.value) sources.push(global.value)
  const ancestors = chain.value.slice(1).reverse()
  for await (const { result } of readWorkspaceBatches(ancestors, readDirectory, signal)) {
    if (result.status === 'rejected') throw result.reason
    if (result.value) sources.push(result.value)
  }
  if (leaf.value) sources.push(leaf.value)
  if (sources.length === 0) return null

  return projectSnapshot(renderSources(sources, maxContentBytes))
}

export function projectSnapshot(body: string): ProjectInstructionsSnapshot {
  const version = hash(body)
  return {
    version,
    message: {
      role: 'user',
      content: [
        '<system-reminder>',
        `<whycode-project-instructions version="${version}">`,
        body,
        '</whycode-project-instructions>',
        '</system-reminder>',
      ].join('\n'),
    },
  }
}

export function projectInstructionsBody(message: ModelMessage | null) {
  return message && typeof message.content === 'string' ? PROJECT_INSTRUCTIONS_RE.exec(message.content)?.[2] : undefined
}

export function projectInstructionsVersion(message: ModelMessage): string | null {
  if (message.role !== 'user' || typeof message.content !== 'string') return null
  const match = PROJECT_INSTRUCTIONS_RE.exec(message.content)
  if (!match || hash(match[2]!) !== match[1]) return null
  return match[1]
}

export function isProjectInstructionsMessage(message: ModelMessage): boolean {
  return projectInstructionsVersion(message) !== null
}

export function findProjectInstructionsMessage(
  messages: readonly ModelMessage[],
): ModelMessage | null {
  return messages.find(isProjectInstructionsMessage) ?? null
}

/** 将项目指令统一放到首条，并同步调整调用方持有的回合起点。 */
export function applyProjectInstructions(
  messages: readonly ModelMessage[],
  instruction: ModelMessage | null,
  turnStarts?: Iterable<{ messageCount: number }>,
): ModelMessage[] {
  const conversation: ModelMessage[] = instruction ? [instruction] : []
  const removed: number[] = []
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index]!
    if (isProjectInstructionsMessage(message)) removed.push(index)
    else conversation.push(message)
  }
  // 更新每个前缀内的指令占位，首次加入指令时也覆盖空前缀。
  if (turnStarts && (instruction || removed.length)) {
    for (const start of turnStarts) {
      let count = start.messageCount + (instruction ? 1 : 0)
      for (const index of removed) {
        if (index >= start.messageCount) break
        count--
      }
      start.messageCount = count
    }
  }
  return conversation
}

export function projectInstructionsUpdate(
  currentMessages: readonly ModelMessage[],
  snapshot: ProjectInstructionsSnapshot | null,
): ProjectInstructionsUpdate | null {
  const current = findProjectInstructionsMessage(currentMessages)
  const currentVersion = current ? projectInstructionsVersion(current) : null
  const desiredVersion = snapshot?.version ?? null
  return currentVersion === desiredVersion
    ? null
    : {
        version: desiredVersion,
        message: snapshot?.message ?? null,
      }
}

export function validateProjectInstructionsUpdate(
  update: ProjectInstructionsUpdate,
): boolean {
  return update.message === null
    ? update.version === null
    : update.version !== null
      && projectInstructionsVersion(update.message) === update.version
}

async function readDirectoryInstructions(
  directory: string, io: WorkspaceIO, maxBytes: number, signal?: AbortSignal,
): Promise<InstructionSource | null> {
  const overridePath = io.path.join(directory, 'AGENTS.override.md')
  const path = io.path.join(directory, 'AGENTS.md')
  if (io.identity === localWorkspaceIO.identity) {
    return await readOptionalFile(overridePath, io, maxBytes, signal) ?? readOptionalFile(path, io, maxBytes, signal)
  }
  // 远端空目录只等一次往返。普通文件先查元数据，覆盖文件存在时不读取其正文。
  const [override, regular] = await Promise.allSettled([
    readOptionalFile(overridePath, io, maxBytes, signal),
    io.fs.stat(path),
  ])
  if (override.status === 'rejected') throw override.reason
  if (override.value) return override.value
  if (regular.status === 'rejected') {
    if (isNotFound(regular.reason)) return null
    throw regular.reason
  }
  return readOptionalFile(path, io, maxBytes, signal)
}

async function readOptionalFile(
  path: string, io: WorkspaceIO, maxBytes: number, signal?: AbortSignal,
): Promise<InstructionSource | null> {
  try {
    // 多读一个完整码点，供合并时区分文件结束和预算截断。
    const bytes = await readBoundedWorkspaceFile(path, maxBytes + 4, io, signal, 'prefix')
    return { path, content: bytes.toString('utf8') }
  } catch (error) {
    if (isNotFound(error)) return null
    throw error
  }
}

function renderSources(sources: InstructionSource[], maxContentBytes: number): string {
  let remaining = maxContentBytes
  const rendered = new Array<string>(sources.length)
  for (let index = sources.length - 1; index >= 0; index--) {
    const source = sources[index]!
    const byteLength = Buffer.byteLength(source.content, 'utf8')
    const content = byteLength <= remaining
      ? source.content
      : utf8Prefix(source.content, remaining)
    remaining -= Buffer.byteLength(content, 'utf8')
    const renderedContent = source.content.length === 0
      ? '[文件为空]'
      : content.length === 0
        ? '[内容因项目指令总上限而省略]'
        : content.length === source.content.length
          ? content
          : `${content}\n[内容因项目指令总上限而截断]`
    rendered[index] = [
      `## Source: ${source.path}`,
      renderedContent,
    ].join('\n')
  }
  return [
    '以下是 WhyCode 从全局和当前项目发现的指令。直接用户要求优先；同目录 override 优先，目录越深优先级越高。',
    ...rendered,
  ].join('\n\n')
}

function utf8Prefix(value: string, maxBytes: number): string {
  if (maxBytes <= 0) return ''
  let bytes = 0
  let result = ''
  for (const character of value) {
    const size = Buffer.byteLength(character, 'utf8')
    if (bytes + size > maxBytes) break
    result += character
    bytes += size
  }
  return result
}

function hash(value: string): string {
  return `sha256:${createHash('sha256').update(value, 'utf8').digest('hex')}`
}

function isNotFound(error: unknown): boolean {
  return Boolean(
    error
    && typeof error === 'object'
    && 'code' in error
    && (error.code === 'ENOENT' || error.code === 'ENOTDIR'),
  )
}
