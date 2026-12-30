import { randomUUID } from 'node:crypto'
import { sshServers, sshWorkspaceSchema, type SshWorkspace } from '../workspace/ssh.ts'
import { fileStorageName, uploadedFiles } from '../attachments/files.ts'
import { access, copyFile, cp, mkdir } from 'node:fs/promises'
import path, { join } from 'node:path'
import { CheckpointManifestStore } from '../checkpoints/manifest-store.ts'
import type { CheckpointManifest, FileState } from '../checkpoints/types.ts'
import type { LoadedSession, SessionEntry } from './types.ts'
import type { SessionPaths } from './metadata.ts'
import { copyToolNumbers } from './tool-numbers.ts'
import { webPageFiles } from './web-pages.ts'

export async function copyForkAttachments(
  source: SessionPaths,
  target: SessionPaths,
  loaded: LoadedSession,
): Promise<void> {
  const storageNames = new Set([
    ...uploadedFiles(loaded.fileAttachments).map(fileStorageName),
    ...loaded.imageAttachments.map((attachment) => attachment.storageName),
    ...loaded.pdfAttachments.map((attachment) => attachment.storageName),
  ])
  if (storageNames.size === 0) return
  await mkdir(target.attachments, { recursive: true, mode: 0o700 })
  await copyToolNumbers(source.attachments, target.attachments)
  await writeForkResources([...storageNames], storageName =>
    cp(join(source.attachments, storageName), join(target.attachments, storageName), { recursive: true }))
}

export async function copyForkWebPages(source: SessionPaths, target: SessionPaths, ids: ReadonlySet<string>) {
  if (!ids.size) return
  const files = await webPageFiles(source.webPages)
  await mkdir(target.webPages, { recursive: true, mode: 0o700 })
  await writeForkResources([...ids], async id => {
    const name = files.get(id)
    if (!name) throw new Error(`会话缺少网页副本 ${id}`)
    await copyFile(join(source.webPages, name), join(target.webPages, name))
  })
}

export async function copyForkCheckpoints(
  source: SessionPaths,
  target: SessionPaths,
  entries: readonly SessionEntry[],
  targetSessionId: string,
  rebase: (path: string) => string,
  ssh?: ForkSshWorkspace,
): Promise<void> {
  const turnIds = new Set(entries.flatMap((entry) =>
    entry.type === 'turn-start' ? [entry.turnId] : []))
  try {
    await access(join(source.checkpoints, 'manifests'))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  const sourceStore = new CheckpointManifestStore(source.checkpoints)
  const manifests = (await sourceStore.list()).filter((manifest) =>
    manifest.status !== 'pending' && turnIds.has(manifest.turnId))
  if (manifests.length === 0) return

  const targetStore = new CheckpointManifestStore(target.checkpoints)
  const blobHashes = new Set<string>()
  await writeForkResources(manifests, manifest => {
    collectManifestBlobs(manifest, blobHashes)
    return targetStore.put(rehomeCheckpointManifest(manifest, targetSessionId, rebase, ssh))
  })
  if (blobHashes.size === 0) return
  await mkdir(targetStore.blobDir, { recursive: true, mode: 0o700 })
  await writeForkResources([...blobHashes], hash =>
    copyFile(join(sourceStore.blobDir, hash), join(targetStore.blobDir, hash)))
}

// 限制同时写入的文件数，出错时等本批关闭文件后再回收暂存目录。
async function writeForkResources<T>(items: readonly T[], write: (item: T) => Promise<void>): Promise<void> {
  const batchSize = 8
  for (let i = 0; i < items.length; i += batchSize) {
    const results = await Promise.allSettled(items.slice(i, i + batchSize).map(write))
    const failure = results.find(result => result.status === 'rejected')
    if (failure) throw failure.reason
  }
}

function rehomeCheckpointManifest(
  manifest: CheckpointManifest,
  targetSessionId: string,
  rebase: (path: string) => string,
  ssh?: ForkSshWorkspace,
): CheckpointManifest {
  return {
    ...manifest,
    ...(manifest.server?.scratchId && ssh && { server: { ...manifest.server, scratchId: ssh.mapId(manifest.server.scratchId) } }),
    sessionId: targetSessionId,
    resources: manifest.resources.map((resource) => ({
      ...resource,
      path: rebase(resource.path),
      before: rehomeFileState(resource.before, rebase),
      ...(resource.after
        ? { after: rehomeFileState(resource.after, rebase) }
        : {}),
    })),
  }
}

function rehomeFileState(
  state: FileState,
  rebase: (path: string) => string,
): FileState {
  return {
    ...state,
    path: rebase(state.path),
    missingParents: state.missingParents.map(rebase),
  }
}

export interface ForkScratchCopy {
  source: string
  target: string
}

export interface ForkSshWorkspace {
  workspace: SshWorkspace
  copies: ForkScratchCopy[]
  mapId: (id: string) => string
  multi: boolean
}

/** 分支继承当前授权，不接手来源会话已移除的成员或清理责任。 */
export function forkSshWorkspace(
  workspace: SshWorkspace, multi: boolean, sourceId: string, targetId: string,
  parent?: string | ((home: string) => string),
): ForkSshWorkspace {
  const copies: ForkScratchCopy[] = []
  const mappings = new Map<string, string>()
  const members = sshServers(workspace).map(member => {
    const nextId = member.scratchId ? randomUUID() : targetId
    if (member.scratchId) mappings.set(member.scratchId, nextId)
    if (parent) {
      const directory = typeof parent === 'string' ? parent : parent(member.home)
      copies.push({
        source: path.posix.join(directory, member.scratchId ?? sourceId),
        target: path.posix.join(directory, nextId),
      })
    }
    return member.scratchId ? { ...member, scratchId: nextId } : member
  })
  const [first, ...additional] = members
  return {
    workspace: sshWorkspaceSchema.parse({ mode: 'ssh', ...first, ...(additional.length && { additional }) }),
    copies, mapId: id => mappings.get(id) ?? id, multi,
  }
}

/** Fork 共享项目路径，只重定位明确复制的会话临时目录。 */
export function forkScratchPathMapper(copy?: ForkScratchCopy | ForkScratchCopy[], paths = path): (path: string) => string {
  if (!copy) return path => path
  const copies = Array.isArray(copy) ? copy : [copy]
  const { isAbsolute, relative, resolve, sep } = paths
  return path => {
    if (!isAbsolute(path)) return path
    for (const entry of copies) {
      const child = relative(resolve(entry.source), resolve(path))
      if (child !== '..' && !child.startsWith(`..${sep}`) && !isAbsolute(child)) return resolve(entry.target, child)
    }
    return path
  }
}

function collectManifestBlobs(manifest: CheckpointManifest, hashes: Set<string>): void {
  for (const resource of manifest.resources) {
    collectStateBlob(resource.before, hashes)
    if (resource.after) collectStateBlob(resource.after, hashes)
  }
}

function collectStateBlob(state: FileState, hashes: Set<string>): void {
  if (state.blobHash) hashes.add(state.blobHash)
}
