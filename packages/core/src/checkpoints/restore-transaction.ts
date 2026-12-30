import { workspacePathKey, type WorkspaceIO } from '../workspace/io.ts'
import {
  captureFileState,
  currentFileMatches,
  restoreFileState,
} from './file-history.ts'
import type { CheckpointManifest, FileState } from './types.ts'

/** 单次资源回滚事务。manifest 状态提交由上层负责，本类只处理文件系统的原子性。 */
export class ResourceRestoreTransaction {
  private readonly manifests: CheckpointManifest[]
  private readonly blobDir: string
  private readonly ioFor: (manifest: CheckpointManifest) => WorkspaceIO
  private readonly safety = new Map<string, { io: WorkspaceIO; state: FileState }>()
  private writing = false

  constructor(options: { manifests: CheckpointManifest[]; blobDir: string; ioFor: (manifest: CheckpointManifest) => WorkspaceIO }) {
    this.ioFor = options.ioFor
    this.manifests = options.manifests
    this.blobDir = options.blobDir
  }

  async apply(): Promise<void> {
    await this.captureSafety()
    await this.validate()
    this.writing = true
    await this.applyReverse()
    await this.verifyFinal()
  }

  /** 只读校验当前文件仍与 Agent 最后一次写入一致；不会创建备份或修改资源。 */
  async validate(): Promise<void> {
    const seen = new Set<string>()
    for (const manifest of [...this.manifests].reverse()) {
      const io = this.ioFor(manifest)
      for (const resource of [...manifest.resources].reverse()) {
        if (!resource.after) throw new Error('精确文件检查点损坏')
        const key = JSON.stringify([io.identity, workspacePathKey(io, resource.path)])
        if (seen.has(key)) continue
        seen.add(key)
        if (!await currentFileMatches(resource.after, io)) {
          throw new Error(`文件在 Agent 操作后又被修改，已拒绝覆盖：${resource.path}`)
        }
      }
    }
  }

  async compensate(): Promise<void> {
    if (!this.writing) return
    for (const { state, io } of this.safety.values()) {
      await restoreFileState(state, this.blobDir, io)
    }
  }

  private async captureSafety(): Promise<void> {
    for (const manifest of this.manifests) {
      const io = this.ioFor(manifest)
      for (const resource of manifest.resources) {
        const key = JSON.stringify([io.identity, workspacePathKey(io, resource.path)])
        if (!this.safety.has(key)) {
          this.safety.set(key, { io, state: await captureFileState(resource.path, this.blobDir, io) })
        }
      }
    }
  }

  private async applyReverse(): Promise<void> {
    for (const manifest of [...this.manifests].reverse()) {
      const io = this.ioFor(manifest)
      for (const resource of [...manifest.resources].reverse()) {
        await restoreFileState(resource.before, this.blobDir, io)
      }
    }
  }

  private async verifyFinal(): Promise<void> {
    const expected = new Map<string, { io: WorkspaceIO; state: FileState }>()
    for (const manifest of [...this.manifests].reverse()) {
      const io = this.ioFor(manifest)
      for (const resource of manifest.resources) {
        expected.set(JSON.stringify([io.identity, workspacePathKey(io, resource.path)]), { io, state: resource.before })
      }
    }
    for (const { state, io } of expected.values()) {
      if (!await currentFileMatches(state, io)) {
        throw new Error(`回滚校验失败：${state.path}`)
      }
    }
  }
}
