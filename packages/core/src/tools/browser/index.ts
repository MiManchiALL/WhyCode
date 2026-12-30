import { z } from 'zod'
import type { ModelMessage } from 'ai'
import { estimateMessagesTokens } from '../../context/tokens.ts'
import { importImageAttachments } from '../../attachments/storage.ts'
import { prepareImageAttachmentForModel, removeImageAttachmentFiles } from '../../attachments/renditions.ts'
import type { ImageAttachment } from '../../attachments/types.ts'
import { buildTool, type ToolContext } from '../tool.ts'
import { BROWSER_GUIDE } from './guide.ts'

export interface BrowserExecution {
  text: string
  isError: boolean
  images: { name: string; bytes: Uint8Array }[]
}
export interface BrowserPage {
  id: string; url: string; title: string; server?: string
  agent: boolean; selected: boolean; active: boolean; openerId?: string
}
export interface BrowserDriver {
  listPages(): BrowserPage[]
  execute(code: string, context: Pick<ToolContext, 'abortSignal' | 'turnId' | 'toolCallId' | 'onProgress' | 'sshFileServer'>): Promise<BrowserExecution>
  finishTurn(turnId: string): Promise<void>
}

/** 指引只投影到当前根 Turn 的请求末尾，不反复写入历史或改变稳定工具定义。 */
export class BrowserTurnContext {
  private active = false

  project(messages: readonly ModelMessage[], include = true): ModelMessage[] {
    return this.active && include
      ? [...messages, { role: 'user', content: BROWSER_GUIDE }]
      : [...messages]
  }

  tokenEstimate(): number { return estimateMessagesTokens(this.project([])) }
  finish(): void { this.active = false }

  tool(options: { driver: BrowserDriver; attachmentDirectory: string; sessionId: string; supportsImages: boolean }) {
    return buildTool({
      name: 'Browser',
      description: '浏览和操作内置网页',
      prompt: 'Inspect and interact with built-in browser pages using JavaScript. First call without code to load the API guide and this conversation\'s current pages. Prefer claiming a relevant existing page by its observed id; open a URL if none fits. Use browser.tabs() to refresh the list when needed. Scripts are independent; pages are handed back to the user after the Turn. Use this tool for browser screenshots, CaptureScreenshot for external applications.',
      inputSchema: z.object({
        code: z.string().max(32_000).optional().describe('JavaScript using the loaded browser API; omit on first use'),
        description: z.string().max(120).optional().describe('Brief description of this browser action'),
      }),
      isReadOnly: false,
      kind: 'execute',
      initialApprovalReason: '浏览器操作会读取网页，并可点击、输入或提交网页内容',
      execute: async (input, ctx) => {
        ctx.abortSignal.throwIfAborted()
        if (!this.active || !input.code) {
          const pages = options.driver.listPages()
          this.active = true
          return { data: `浏览器指引已加入本轮上下文；本次未执行网页操作。\n当前会话网页：${JSON.stringify(pages)}`, isError: false }
        }
        const result = await options.driver.execute(input.code, ctx)
        let attachments: ImageAttachment[] = []
        try {
          attachments = result.images.length
            ? await importImageAttachments(result.images.map(image => ({ kind: 'bytes' as const, ...image })),
              options.attachmentDirectory, options.sessionId, ctx.abortSignal)
            : []
          const lines = [result.text]
          const imageTransform = { detail: 'high' as const }
          if (options.supportsImages && attachments.length) {
            lines.push('截图坐标（左上原点，0–1000 归一化坐标先换算）')
            for (const attachment of attachments) {
              const image = await prepareImageAttachmentForModel(options.attachmentDirectory, attachment, ctx.abortSignal, imageTransform)
              const { modelToSourceScaleX: scaleX, modelToSourceScaleY: scaleY } = image
              const label = `${attachment.name} ${image.width}×${image.height} px`
              lines.push(scaleX === 1 && scaleY === 1
                ? `${label} = 视口 CSS 像素`
                : `${label} → 视口 ${image.sourceWidth}×${image.sourceHeight} CSS px，点击 x=imageX*${scaleX}, y=imageY*${scaleY}`)
            }
          }
          return { data: lines.join('\n'), isError: result.isError, attachments, imageTransform }
        } catch (error) {
          await removeImageAttachmentFiles(options.attachmentDirectory, attachments).catch(() => {})
          // 截图处理失败不能抹掉已经执行的网页动作，也不能把它们表示成未执行。
          return { data: `${result.text}\n截图处理失败：${error instanceof Error ? error.message : String(error)}`, isError: true }
        }
      },
    })
  }
}
