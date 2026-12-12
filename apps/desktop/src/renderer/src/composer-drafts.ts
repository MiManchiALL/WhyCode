import type { BtwMode } from '@whycode/core'
import type { SkillSummary } from '@whycode/core/skills'
import { releaseImageDrafts, type ImageDraft } from './image-draft.ts'
import type { DocumentDraft } from './document-draft.ts'
import { storedCodeReferences, type CodeReference } from './code-reference.ts'

export interface QuestionDraft {
  currentId?: string
  collapsed?: boolean
  answers: Record<string, string | null>
}

export interface ComposerDraft {
  question?: QuestionDraft
  text: string
  images: ImageDraft[]
  pdfs: DocumentDraft[]
  files?: DocumentDraft[]
  skills: SkillSummary[]
  codeReferences?: CodeReference[]
  btwMode: BtwMode | null
  restoredInputIds: string[]
}

type StoredImage = ImageDraft extends infer T
  ? T extends ImageDraft ? Omit<T, 'previewUrl' | 'file'> : never : never
interface StoredDraft extends Omit<ComposerDraft, 'images'> { images: StoredImage[] }

const DRAFT_PREFIX = 'draft:'

export function composerDraftKey(runtimeId: string, sessionId: string | null): string {
  return sessionId ?? DRAFT_PREFIX + runtimeId
}

function hasDraftState(draft: ComposerDraft): boolean {
  // 已取回的消息可以改成空白，切回会话仍需保留这次编辑的身份。
  return Boolean(draft.question || draft.restoredInputIds.length || draft.text || draft.images.length || draft.pdfs.length || draft.files?.length
    || draft.skills.length || draft.codeReferences?.length || draft.btwMode)
}

/** IndexedDB 持有持久草稿与 File；内存仅缓存最近切走的 32 份预览，淘汰不删除草稿。 */
export class ComposerDraftStore {
  private database: Promise<IDBDatabase> | null = null
  private readonly cached = new Map<string, ComposerDraft>()
  private readonly loading = new Map<string, { promise: Promise<void>; valid: boolean }>()

  private open(): Promise<IDBDatabase> {
    if (!this.database) {
      this.database = new Promise((resolve, reject) => {
        const request = indexedDB.open('whycode-composer', 1)
        request.onupgradeneeded = () => {
          request.result.createObjectStore('drafts')
          request.result.createObjectStore('images')
        }
        request.onsuccess = () => resolve(request.result)
        request.onerror = () => reject(request.error)
      })
    }
    return this.database
  }

  get(key: string): ComposerDraft | undefined { return this.cached.get(key) }

  cache(key: string, draft: ComposerDraft): void {
    this.invalidate(key)
    const previous = this.cached.get(key)
    if (previous && previous !== draft) releaseImageDrafts(previous.images)
    this.cached.delete(key)
    if (hasDraftState(draft)) this.cached.set(key, draft)
    else releaseImageDrafts(draft.images)
    while (this.cached.size > 32) {
      const oldest = this.cached.keys().next().value!
      releaseImageDrafts(this.cached.get(oldest)!.images)
      this.cached.delete(oldest)
    }
  }

  take(key: string): ComposerDraft | undefined {
    this.invalidate(key)
    const draft = this.cached.get(key)
    this.cached.delete(key)
    return draft
  }

  load(key: string): Promise<void> {
    if (this.cached.has(key)) return Promise.resolve()
    const pending = this.loading.get(key)
    if (pending) return pending.promise
    const request = { promise: Promise.resolve(), valid: true }
    const loading = this.read(key).then((loaded) => {
      if (!loaded || !request.valid || this.cached.has(key)) return
      this.cache(key, {
        ...loaded.stored,
        images: loaded.stored.images.map((image): ImageDraft => image.kind === 'stored'
          ? { ...image, previewUrl: `whycode-attachment://${image.sessionId}/${encodeURIComponent(image.storageName)}` }
          : { ...image, file: loaded.files.get(image.id)!, previewUrl: URL.createObjectURL(loaded.files.get(image.id)!) }),
      })
    }).finally(() => { if (this.loading.get(key) === request) this.loading.delete(key) })
    request.promise = loading
    this.loading.set(key, request)
    return loading
  }

  private async read(key: string): Promise<{ stored: StoredDraft; files: Map<string, File> } | undefined> {
    const database = await this.open()
    const transaction = database.transaction(['drafts', 'images'])
    let stored: StoredDraft | undefined
    const files = new Map<string, File>()
    const request = transaction.objectStore('drafts').get(key)
    request.onsuccess = () => {
      stored = request.result
      for (const image of stored?.images ?? []) {
        if (image.kind === 'stored') continue
        const file = transaction.objectStore('images').get([key, image.id])
        file.onsuccess = () => { if (file.result instanceof File) files.set(image.id, file.result) }
      }
    }
    await completed(transaction)
    if (!stored) return undefined
    if (stored.codeReferences !== undefined) stored.codeReferences = storedCodeReferences.parse(stored.codeReferences)
    if (stored.images.some((image) => image.kind !== 'stored' && !files.has(image.id))) {
      throw new Error('草稿图片数据不完整')
    }
    return { stored, files }
  }

  save(key: string, draft: ComposerDraft): Promise<void> {
    return this.write(key, hasDraftState(draft) ? draft : null)
  }

  delete(key: string): Promise<void> {
    const draft = this.take(key)
    if (draft) releaseImageDrafts(draft.images)
    return this.write(key, null)
  }

  /** 单个会话确认登记时，在同一事务内决定归属并清掉原键。 */
  async recover(sessionId: string): Promise<void> {
    const database = await this.open()
    const transaction = database.transaction(['drafts', 'images'], 'readwrite', { durability: 'strict' })
    const target = transaction.objectStore('drafts').getKey(sessionId)
    target.onsuccess = () => recoverStoredDraft(transaction, sessionId, target.result !== undefined)
    await completed(transaction)
  }

  /** 启动时按键清理，只读出首次登记后尚未移交的草稿及其图片。 */
  async prune(retained: ReadonlySet<string>): Promise<void> {
    const database = await this.open()
    const transaction = database.transaction(['drafts', 'images'], 'readwrite', { durability: 'strict' })
    const drafts = transaction.objectStore('drafts')
    const images = transaction.objectStore('images')
    const owners = new Set<string>()
    const pending: string[] = []
    const keys = drafts.openKeyCursor()
    keys.onsuccess = () => {
      const cursor = keys.result
      if (cursor) {
        const key = cursor.key
        const id = typeof key === 'string' && key.startsWith(DRAFT_PREFIX) ? key.slice(DRAFT_PREFIX.length) : null
        if (typeof key === 'string' && retained.has(key)) owners.add(key)
        else if (typeof key === 'string' && id && retained.has(id)) {
          owners.add(key)
          pending.push(id)
        } else drafts.delete(key)
        cursor.continue()
        return
      }
      const files = images.openKeyCursor()
      files.onsuccess = () => {
        const file = files.result
        if (!file) {
          // 遍历完成再改键，避免游标把新写入的图片当成孤儿。
          for (const id of pending) recoverStoredDraft(transaction, id, owners.has(id))
          return
        }
        const key = file.key
        if (!Array.isArray(key) || typeof key[0] !== 'string' || !owners.has(key[0])) images.delete(key)
        file.continue()
      }
    }
    await completed(transaction)
  }

  private async write(key: string, draft: ComposerDraft | null): Promise<void> {
    const database = await this.open()
    const transaction = database.transaction(['drafts', 'images'], 'readwrite', { durability: 'strict' })
    if (!draft) {
      deleteStoredDraft(transaction, key)
      return completed(transaction)
    }
    const drafts = transaction.objectStore('drafts')
    const images = transaction.objectStore('images')
    const request = drafts.get(key)
    request.onsuccess = () => {
      const previous: StoredDraft | undefined = request.result
      const known = new Set(previous?.images.map((image) => image.id))
      const retained = new Set(draft.images.map((image) => image.id))
      for (const image of previous?.images ?? []) {
        if (image.kind !== 'stored' && !retained.has(image.id)) images.delete([key, image.id])
      }
      const stored: StoredDraft = {
        ...draft,
        images: draft.images.map((image) => {
          const { previewUrl: _preview, ...descriptor } = image
          if (descriptor.kind === 'stored') return descriptor
          const { file, ...metadata } = descriptor
          // 文本变化只写元数据；附件的二进制在首次添加时写入，移除时一并删除。
          if (!known.has(image.id)) images.put(file, [key, image.id])
          return metadata
        }),
      }
      drafts.put(stored, key)
    }
    await completed(transaction)
  }

  /** 首次发送及显式更换草稿工作区共用一次原子移交，附件与文字保持同一归属。 */
  async move(sourceKey: string, targetKey: string): Promise<void> {
    if (sourceKey === targetKey) return
    const cached = this.take(sourceKey)
    if (cached) this.cache(targetKey, cached)
    this.invalidate(targetKey)
    const database = await this.open()
    const transaction = database.transaction(['drafts', 'images'], 'readwrite', { durability: 'strict' })
    moveStoredDraft(transaction, sourceKey, targetKey)
    await completed(transaction)
  }

  async flush(): Promise<void> {
    if (!this.database) return
    const database = await this.open()
    await completed(database.transaction(['drafts', 'images'], 'readwrite', { durability: 'strict' }))
  }

  private invalidate(key: string): void {
    const request = this.loading.get(key)
    if (request) request.valid = false
  }

  dispose(): void {
    for (const request of this.loading.values()) request.valid = false
    this.loading.clear()
    for (const draft of this.cached.values()) releaseImageDrafts(draft.images)
    this.cached.clear()
    void this.database?.then((database) => database.close()).catch(() => {})
    this.database = null
  }
}

function recoverStoredDraft(transaction: IDBTransaction, sessionId: string, hasSessionDraft: boolean): void {
  const source = composerDraftKey(sessionId, null)
  if (hasSessionDraft) deleteStoredDraft(transaction, source)
  else moveStoredDraft(transaction, source, sessionId)
}

function deleteStoredDraft(transaction: IDBTransaction, key: string): void {
  transaction.objectStore('drafts').delete(key)
  // 图片键为 [草稿键, 图片 ID]。按前缀删除也能清掉已失去元数据的图片。
  transaction.objectStore('images').delete(IDBKeyRange.bound([key], [key, []], false, true))
}

function moveStoredDraft(transaction: IDBTransaction, sourceKey: string, targetKey: string): void {
  const drafts = transaction.objectStore('drafts')
  const images = transaction.objectStore('images')
  const request = drafts.get(sourceKey)
  request.onsuccess = () => {
    const stored: StoredDraft | undefined = request.result
    if (!stored) return
    drafts.put(stored, targetKey)
    for (const image of stored.images) {
      if (image.kind === 'stored') continue
      const file = images.get([sourceKey, image.id])
      file.onsuccess = () => {
        if (file.result) images.put(file.result, [targetKey, image.id])
      }
    }
    deleteStoredDraft(transaction, sourceKey)
  }
}

function completed(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve()
    transaction.onabort = () => reject(transaction.error ?? new Error('草稿保存事务已取消'))
    transaction.onerror = () => reject(transaction.error)
  })
}
