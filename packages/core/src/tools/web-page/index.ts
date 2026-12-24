import { buildTool } from '../tool.ts'
import {
  WEB_FETCH_DEFAULT_RESULTS,
  WebPageError,
  normalizeWebFindText,
  webArtifactId,
  webFetchRequestSchema,
  type WebFetchResponse,
  type WebPageReader,
} from './contract.ts'
import { formatFetchResponse, formatFindResponse } from './format.ts'
import { WEB_FETCH_TOOL_NAME, WEB_FETCH_TOOL_PROMPT } from './prompt.ts'

export function createWebFetchTool(reader: WebPageReader) {
  return buildTool({
    name: WEB_FETCH_TOOL_NAME,
    description: '读取 HTTP(S) 网页，按关键词查找正文，或导入远程 PDF。',
    prompt: WEB_FETCH_TOOL_PROMPT,
    inputSchema: webFetchRequestSchema,
    isReadOnly: true,
    kind: 'read',
    behavior: ({ url }) => ({
      kind: 'read',
      isReadOnly: true,
      initialApprovalReason: webArtifactId(url) ? undefined
        : '内置抓取可访问本机和内网服务。联网请求可能向目标网站或抓取服务暴露你的公网 IP 地址',
    }),
    async execute(input, ctx) {
      const { pattern } = input
      try {
        ctx.abortSignal.throwIfAborted()
        let response: WebFetchResponse
        if (pattern !== undefined) {
          const keywords = Array.isArray(pattern) ? pattern : [pattern]
          const request = {
            url: input.url,
            patterns: [...new Set(keywords.map(normalizeWebFindText))],
            offset: input.offset ?? 1,
            maxResults: input.max_results ?? WEB_FETCH_DEFAULT_RESULTS,
          }
          const result = await reader.findInPage(request, ctx.abortSignal, ctx.onStepDiscard)
          if (result?.kind !== 'pdf') return { data: formatFindResponse(request, result), isError: false }
          response = result
        } else {
          response = await reader.fetchPage(input, ctx.abortSignal, ctx.onStepDiscard)
        }
        return {
          data: formatFetchResponse(input, response),
          isError: false,
          ...(response.kind === 'pdf' ? { pdfAttachments: [response.attachment] } : {}),
        }
      } catch (error) {
        const operation = pattern === undefined ? '网页读取' : '网页查找'
        if (ctx.abortSignal.aborted) return { data: `${operation}已取消`, isError: true }
        const message = error instanceof WebPageError
          ? error.message
          : `${operation}暂时不可用`
        return { data: message, isError: true }
      }
    },
  })
}

export * from './contract.ts'
export { WEB_FETCH_TOOL_NAME } from './prompt.ts'
