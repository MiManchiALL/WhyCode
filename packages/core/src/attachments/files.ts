import { z } from 'zod'

export const FILE_ATTACHMENT_MAX_COUNT = 10
export const FILE_ATTACHMENT_DIRECTORY = 'attachments'

export const fileReferenceSchema = z.object({
  id: z.string().uuid(),
  name: z.string().min(1).max(255).refine(name =>
    !/[\\/:<>"|?*\p{Cc}]/u.test(name) && !/[. ]$/u.test(name)
    && !/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu.test(name), '附件名必须是单个文件名'),
  byteLength: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
})
export const fileAttachmentSchema = fileReferenceSchema.extend({ sha256: z.string().regex(/^[0-9a-f]{64}$/) })
export const fileAttachmentsSchema = z.array(fileAttachmentSchema).max(FILE_ATTACHMENT_MAX_COUNT)
  .refine(files => new Set(files.map(file => file.id)).size === files.length, '附件 ID 不能重复')
export const fileAttachmentInputsSchema = z.array(z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('path'), path: z.string().min(1) }),
  z.strictObject({ kind: z.literal('stored'), attachmentId: z.string().uuid() }),
])).max(FILE_ATTACHMENT_MAX_COUNT)

export type FileReference = z.infer<typeof fileReferenceSchema>
export type FileAttachment = z.infer<typeof fileAttachmentSchema>
export type FileMessageAttachmentInput = z.infer<typeof fileAttachmentInputsSchema>[number]

export function fileStorageName(file: Pick<FileReference, 'id'>): string {
  return `${file.id}.file`
}

export function fileCopyPath(join: (...parts: string[]) => string, scratch: string, file: FileReference): string {
  return join(scratch, FILE_ATTACHMENT_DIRECTORY, file.id, file.name)
}
