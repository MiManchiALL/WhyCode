import { z } from 'zod'

const size = z.number().int().min(1).max(16384)
const offset = z.number().int().min(0).max(16384)
const popupLayout = z.object({
  x: offset, y: offset, width: size, height: size, covered: z.boolean(),
  scrollLeft: offset, scrollTop: offset, contentWidth: size, contentHeight: size,
})

export const browserCommandSchema = z.discriminatedUnion('type', [
  z.object({ type: z.enum(['sync', 'back', 'forward', 'stop', 'reload', 'reload-clean', 'inspect', 'focus']) }),
  z.object({ type: z.literal('zoom'), factor: z.number().min(0.25).max(3) }),
  z.object({ type: z.literal('find'), text: z.string().max(8192), forward: z.boolean(), next: z.boolean() }),
  z.object({ type: z.literal('layout'), bounds: popupLayout.nullable() }),
])
export type BrowserCommand = z.infer<typeof browserCommandSchema>
export type BrowserPopupLayout = z.infer<typeof popupLayout>
