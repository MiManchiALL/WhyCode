import {
  fileAttachmentInputsSchema,
  referenceLocalFiles,
  uploadFileAttachments,
  type FileAttachment,
  type FileUploadTarget,
  type FileTransferProgress,
  PDF_ATTACHMENT_MAX_COUNT,
  PDF_ATTACHMENT_MAX_TOTAL_BYTES,
  USER_IMAGE_ATTACHMENT_MAX_COUNT,
  prepareImageAttachmentImport,
  preparePdfAttachmentImport,
  type CoreCommand,
  type ImageAttachment,
  type ImageAttachmentInput,
  type ImageDeliveryMode,
  type PdfAttachment,
  type PdfAttachmentInput,
  type PdfProcessor,
  type SessionJournal,
} from '@whycode/core'
import { isRemoteWorkspace, type RuntimeWorkspace } from '../shared/workspace.ts'
import type { ImageInputMode } from '../shared/settings.ts'

type UserMessageCommand = Extract<CoreCommand, { type: 'user-message' }>
export type AttachmentSession = SessionJournal | {
  sessionId: string
  attachmentDirectory: string
  workspace: RuntimeWorkspace
}

export interface PreparedUserMessageAttachments {
  attachments: ImageAttachment[]
  imageDelivery?: ImageDeliveryMode
  pdfAttachments: PdfAttachment[]
  fileAttachments: FileAttachment[]
  rollbackUploads?: (retained: readonly FileAttachment[]) => Promise<void>
  restoredInputIds: string[]
  importedFiles: boolean
}

/** 纯文本必须绕过附件锁，保留既有的快速 A/B 输入 FIFO 语义。 */
export function userMessageNeedsAttachmentPreparation(command: UserMessageCommand): boolean {
  return Boolean(
    command.attachments?.length
    || command.fileAttachments !== undefined
    || command.pdfAttachments?.length
    || command.restoredInputIds?.length,
  )
}

export async function prepareUserMessageAttachments(options: {
  command: UserMessageCommand
  journal: AttachmentSession
  pdfProcessor: PdfProcessor
  imageInputMode: ImageInputMode
  modelDisplayName: string
  abortSignal: AbortSignal
  uploadTarget?: Omit<FileUploadTarget, 'directory'>
  onFileProgress?: FileTransferProgress
}): Promise<PreparedUserMessageAttachments> {
  const { command, journal } = options
  const imageInputs = command.attachments ?? []
  const pdfInputs = command.pdfAttachments ?? []
  const fileInputs = command.fileAttachments === undefined ? [] : fileAttachmentInputsSchema.parse(command.fileAttachments)
  const newPaths = fileInputs.filter(input => input.kind === 'path')
  const newImages = freshImages(imageInputs)
  const newPdfs = freshPdfs(pdfInputs)
  const restoredInputIds = command.restoredInputIds ?? []
  if (imageInputs.length > USER_IMAGE_ATTACHMENT_MAX_COUNT) {
    throw new Error(`每条消息最多添加 ${USER_IMAGE_ATTACHMENT_MAX_COUNT} 张图片`)
  }
  if (imageInputs.length > 0 && options.imageInputMode === 'none') {
    throw new Error(
      `${options.modelDisplayName} 不支持原生识图，且尚未配置辅助识图模型`,
    )
  }

  const imageImport = await prepareImageAttachmentImport(
    newImages,
    journal.attachmentDirectory,
    journal.sessionId,
    {
      abortSignal: options.abortSignal,
      maxCount: USER_IMAGE_ATTACHMENT_MAX_COUNT,
    },
  )
  let pdfImport: Awaited<ReturnType<typeof preparePdfAttachmentImport>> | null = null
  let upload: Awaited<ReturnType<typeof uploadFileAttachments>> | undefined
  try {
    pdfImport = await preparePdfAttachmentImport(
      newPdfs,
      journal.attachmentDirectory,
      journal.sessionId,
      options.pdfProcessor,
      options.abortSignal,
    )
    const restored = restoredInputs('pendingUserInputs' in journal ? journal.pendingUserInputs : [], restoredInputIds)
    const attachments = [
      ...resolveRestoredImages(restored, storedIds(imageInputs)),
      ...imageImport.attachments,
    ]
    const pdfAttachments = [
      ...resolveRestoredPdfs(restored, storedIds(pdfInputs)),
      ...pdfImport.attachments,
    ]
    validatePreparedAttachments(attachments, pdfAttachments)
    const existingFiles = resolveRestored(restored.flatMap(input => input.fileAttachments ?? []), storedIds(fileInputs), '文件')
    let newFiles: FileAttachment[] = []
    const workspace = 'workspace' in journal ? journal.workspace : journal.metadataSnapshot.workspace
    if (newPaths.length && isRemoteWorkspace(workspace)) {
      if (!options.uploadTarget) throw new Error('远端附件目录尚未就绪')
      upload = await uploadFileAttachments(newPaths, { ...options.uploadTarget, directory: journal.attachmentDirectory },
        options.abortSignal, options.onFileProgress)
      newFiles = upload.files
    } else if (newPaths.length) {
      newFiles = await referenceLocalFiles(newPaths)
    }
    let storedIndex = 0
    let newIndex = 0
    const fileAttachments = fileInputs.map(input => input.kind === 'stored'
      ? existingFiles[storedIndex++]! : newFiles[newIndex++]!)
    options.abortSignal.throwIfAborted()
    await imageImport.commit()
    await pdfImport.commit()
    return {
      attachments,
      ...(attachments.length ? {
        imageDelivery: options.imageInputMode === 'native' ? 'native' : 'auxiliary',
      } : {}),
      pdfAttachments,
      fileAttachments,
      rollbackUploads: upload?.rollback,
      restoredInputIds,
      importedFiles: newImages.length > 0 || newPdfs.length > 0 || upload !== undefined,
    }
  } catch (error) {
    const results = await Promise.allSettled([upload?.rollback(), imageImport.rollback(), pdfImport?.rollback()])
    const failures = results.flatMap(result => result.status === 'rejected' ? [result.reason] : [])
    if (failures.length) throw new AggregateError([error, ...failures], '附件准备失败且未完全清理', { cause: error })
    throw error
  }
}

function restoredInputs(
  pending: SessionJournal['pendingUserInputs'],
  restoredInputIds: readonly string[],
): SessionJournal['pendingUserInputs'] {
  if (new Set(restoredInputIds).size !== restoredInputIds.length) {
    throw new Error('恢复输入 ID 不能重复')
  }
  const restoredById = new Map(
    pending
      .filter((input) => input.state === 'restored')
      .map((input) => [input.id, input]),
  )
  return restoredInputIds.map((inputId) => {
    const input = restoredById.get(inputId)
    if (!input) throw new Error(`恢复输入已失效或不属于当前会话：${inputId}`)
    return input
  })
}

function resolveRestoredImages(
  inputs: SessionJournal['pendingUserInputs'],
  attachmentIds: readonly string[],
): ImageAttachment[] {
  return resolveRestored(
    inputs.flatMap((input) => input.attachments ?? []),
    attachmentIds,
    '图片',
  )
}

function resolveRestoredPdfs(
  inputs: SessionJournal['pendingUserInputs'],
  attachmentIds: readonly string[],
): PdfAttachment[] {
  return resolveRestored(
    inputs.flatMap((input) => input.pdfAttachments ?? []),
    attachmentIds,
    'PDF',
  )
}

function resolveRestored<T extends { id: string }>(
  allowed: readonly T[],
  attachmentIds: readonly string[],
  label: string,
): T[] {
  if (new Set(attachmentIds).size !== attachmentIds.length) {
    throw new Error(`恢复${label}不能重复添加`)
  }
  const byId = new Map(allowed.map((attachment) => [attachment.id, attachment]))
  return attachmentIds.map((attachmentId) => {
    const attachment = byId.get(attachmentId)
    if (!attachment) throw new Error(`恢复${label}已失效或不属于所选输入：${attachmentId}`)
    return attachment
  })
}

function validatePreparedAttachments(
  attachments: readonly ImageAttachment[],
  pdfAttachments: readonly PdfAttachment[],
): void {
  if (attachments.length > USER_IMAGE_ATTACHMENT_MAX_COUNT) {
    throw new Error(`每条消息最多添加 ${USER_IMAGE_ATTACHMENT_MAX_COUNT} 张图片`)
  }
  const imageIdentities = attachments.map((attachment) =>
    attachment.source?.kind === 'browser-reference'
      ? `reference:${attachment.source.id}` : attachment.sha256 ?? attachment.storageName)
  if (new Set(imageIdentities).size !== imageIdentities.length) {
    throw new Error('同一张图片不能重复添加')
  }
  if (pdfAttachments.length > PDF_ATTACHMENT_MAX_COUNT) {
    throw new Error(`每条消息最多添加 ${PDF_ATTACHMENT_MAX_COUNT} 个 PDF`)
  }
  if (new Set(pdfAttachments.map((attachment) => attachment.sha256)).size !== pdfAttachments.length) {
    throw new Error('同一个 PDF 不能重复添加')
  }
  const pdfBytes = pdfAttachments.reduce((total, attachment) => total + attachment.byteLength, 0)
  if (pdfBytes > PDF_ATTACHMENT_MAX_TOTAL_BYTES) {
    throw new Error('PDF 附件总大小超过 100 MB 上限')
  }
}

function freshImages(inputs: readonly NonNullable<UserMessageCommand['attachments']>[number][]) {
  return inputs.filter((input): input is ImageAttachmentInput => input.kind !== 'stored')
}

function freshPdfs(inputs: readonly NonNullable<UserMessageCommand['pdfAttachments']>[number][]) {
  return inputs.filter((input): input is PdfAttachmentInput => input.kind !== 'stored')
}

function storedIds<T extends { kind: string }>(inputs: readonly T[]): string[] {
  return inputs.flatMap((input) => input.kind === 'stored' && 'attachmentId' in input
    ? [String(input.attachmentId)]
    : [])
}
