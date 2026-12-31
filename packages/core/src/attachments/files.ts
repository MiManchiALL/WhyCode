import { z } from 'zod'
import { sshServerKeySchema } from '../workspace/ssh.ts'

export const FILE_ATTACHMENT_MAX_COUNT = 10
export const FILE_ATTACHMENT_DIRECTORY = 'attachments'

export const attachmentNameSchema = z.string().min(1).max(255).refine(name =>
  !/[\\/:<>"|?*\p{Cc}]/u.test(name) && !/[. ]$/u.test(name)
  && !/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu.test(name), '附件名必须是单个文件名')

const fileInfoSchema = z.object({
  id: z.string().uuid(),
  name: attachmentNameSchema,
  // 目录没有单文件长度，空文件仍为 0。
  byteLength: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).nullable(),
})
export const localFileSchema = fileInfoSchema.extend({
  kind: z.literal('local'),
  path: z.string().regex(/^(?:\/|[A-Za-z]:[\\/]|\\\\[^\\]+\\[^\\]+)/u, '附件需要绝对路径').refine(path => !path.includes('\0')),
})
const uploadedReferenceSchema = fileInfoSchema.extend({
  kind: z.literal('ssh'),
  // 绑定这次加入分配的工作区，移除后重新加入同一目标不会还原先前上传的文件。
  serverKey: sshServerKeySchema.optional(),
})
const uploadedFileSchema = uploadedReferenceSchema.extend({ sha256: z.string().regex(/^[0-9a-f]{64}$/) })
export const fileReferenceSchema = z.discriminatedUnion('kind', [localFileSchema, uploadedReferenceSchema])
export const fileAttachmentsSchema = z.array(z.discriminatedUnion('kind', [localFileSchema, uploadedFileSchema])).max(FILE_ATTACHMENT_MAX_COUNT)
  .refine(files => new Set(files.map(file => file.id)).size === files.length, '附件 ID 不能重复')
export const fileAttachmentInputsSchema = z.array(z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('path'), path: z.string().min(1), directory: z.literal(true).optional() }),
  z.strictObject({ kind: z.literal('stored'), attachmentId: z.string().uuid() }),
])).max(FILE_ATTACHMENT_MAX_COUNT)

export type FileReference = z.infer<typeof fileReferenceSchema>
export type FileAttachment = z.infer<typeof fileAttachmentsSchema>[number]
export type UploadedFile = z.infer<typeof uploadedFileSchema>
export type FileMessageAttachmentInput = z.infer<typeof fileAttachmentInputsSchema>[number]

export function uploadedFiles(files: readonly FileAttachment[]): UploadedFile[] {
  return files.filter(file => file.kind === 'ssh')
}

export function fileStorageName(file: Pick<FileReference, 'id'>): string {
  return `${file.id}.file`
}

export function uploadedFilePath(scratch: string | undefined, file: z.infer<typeof uploadedReferenceSchema>): string {
  if (!scratch) throw new Error('附件缺少远端会话临时目录')
  return [scratch, FILE_ATTACHMENT_DIRECTORY, file.id, file.name].join(scratch.startsWith('/') ? '/' : '\\')
}
