import { z } from 'zod'
import type { BrowserDriver } from '@whycode/core'
import { BrowserAutomation } from './browser-automation.ts'
import { executeBrowserScript, type BrowserOperation } from './browser-execution.ts'
import { BrowserPages, type BrowserTurnPage } from './browser-pages.ts'
import type { BrowserGuests } from './browser-guests.ts'
import { captureBrowserPage } from './browser-capture.ts'
import { browserAddress, browserDisplayUrl } from '../shared/browser.ts'

export class BrowserAgent {
  readonly pages: BrowserPages
  private readonly automation = new Map<string, Map<string, BrowserAutomation>>()
  // 只记录上次报告过的 ID，用于跨调用报告异步出现的网页；页面事实仍由 BrowserPages 持有。
  private readonly reportedPages = new Map<string, Set<string>>()

  constructor(guests: BrowserGuests) { this.pages = new BrowserPages(guests) }

  forRuntime(runtimeId: string): BrowserDriver {
    return {
      listPages: () => this.pages.toolPages(runtimeId),
      execute: async (code, context) => {
        if (!context.turnId) throw new Error('Browser 只能在当前主会话 Turn 内执行')
        const turnId = context.turnId
        const previousPages = this.reportedPages.get(turnId) ?? new Set(this.pages.toolPages(runtimeId).map(page => page.id))
        const controller = new AbortController()
        const signal = AbortSignal.any([context.abortSignal, controller.signal])
        const observations: string[] = []
        const withPage = async <T>(turn: BrowserTurnPage, operation: () => Promise<T>): Promise<T> => {
          const pageSignal = this.pages.signal(turn)
          const abort = () => controller.abort(pageSignal.reason)
          pageSignal.addEventListener('abort', abort, { once: true })
          try { pageSignal.throwIfAborted(); return await operation() }
          finally { pageSignal.removeEventListener('abort', abort) }
        }
        const fileServer = ({ url, server }: { url?: string; server?: string }) => {
          if (url && browserAddress(url).startsWith('file:') && context.sshFileServer) return context.sshFileServer(server)
          if (server !== undefined) throw new Error('只有 SSH 工作区的文件地址可以指定 server')
        }
        const operations: BrowserOperation[] = [
          { name: 'tabs', run: async () => this.pages.toolPages(runtimeId) },
          { name: 'open', run: async (input, signal) => {
            const target = z.object({ id: z.string().regex(/^P[1-9]\d*$/).optional(), url: z.string().optional(), server: z.string().optional() }).parse(input ?? {})
            const turn = this.pages.open(runtimeId, turnId, { ...target, ssh: fileServer(target) })
            return withPage(turn, async () => {
              const guest = await this.pages.guest(turn, signal)
              return { ...this.pages.toolPages(runtimeId).find(page => page.id === turn.ref),
                url: browserDisplayUrl(guest.getURL()), title: guest.getTitle(), loading: guest.isLoading() }
            })
          } },
          ...['navigate', 'snapshot', 'click', 'fill', 'type', 'press', 'scroll', 'evaluate', 'wait', 'screenshot', 'dialog'].map(name => ({
            name, run: async (input: unknown, signal: AbortSignal) => {
              const turn = this.pages.current(turnId)
              return withPage(turn, async () => {
                // 导航和弹窗响应无需等待主文档；网页读写仍须确认文档就绪。
                const guest = await this.pages.guest(turn, signal, name === 'navigate' || name === 'dialog')
                const pageId = turn.ref
                const pages = this.automation.get(turnId) ?? new Map<string, BrowserAutomation>()
                let automation = pages.get(pageId)
                if (!automation) {
                  automation = new BrowserAutomation(guest)
                  pages.set(pageId, automation)
                  this.automation.set(turnId, pages)
                }
                signal.throwIfAborted()
                if (name === 'dialog') return automation.dialog(input, signal)
                return automation.perform(name, async () => {
                  switch (name) {
                    case 'navigate': {
                      const address = z.object({ url: z.string(), server: z.string().optional() }).parse(input)
                      await this.pages.navigate(turn, address.url, signal, fileServer(address))
                      return { url: browserDisplayUrl(guest.getURL()), loading: guest.isLoading() }
                    }
                    case 'screenshot':
                    case 'snapshot': {
                      const observation = await automation.observe(signal, () => this.pages.guest(turn, signal))
                      const { document, content, settle } = observation
                      observations.push(`网页观察 ${pageId} ${name} document=${document} content=${content}${settle ? ` settle=${settle}` : ''}`)
                      if (name === 'screenshot') return captureBrowserPage(guest, signal, await automation.viewport(signal))
                      return automation.snapshot(input, observation, signal)
                    }
                    case 'click': await automation.click(input, signal); break
                    case 'fill': await automation.fill(input, signal); break
                    case 'type': await automation.type(input, signal); break
                    case 'press': await automation.press(input, signal); break
                    case 'scroll': await automation.scroll(input, signal); break
                    case 'evaluate': return automation.evaluate(input, signal)
                    case 'wait': return automation.wait(input, signal)
                  }
                  return { completed: true }
                }, signal)
              })
            },
          })),
        ]
        try {
          const result = await executeBrowserScript(code, operations, signal, context.onProgress)
          const pages = this.pages.toolPages(runtimeId)
          const ids = new Set(pages.map(page => page.id))
          const newPages = pages.filter(page => !previousPages.has(page.id))
          const removedPageIds = [...previousPages].filter(id => !ids.has(id))
          this.reportedPages.set(turnId, ids)
          const lines = result.text ? [result.text] : []
          lines.push(...observations, `selected=${pages.find(page => page.selected)?.id ?? null}`)
          if (newPages.length) lines.push(`newPages=${JSON.stringify(newPages)}`)
          if (removedPageIds.length) lines.push(`removedPageIds=${JSON.stringify(removedPageIds)}`)
          return { ...result, text: lines.join('\n') }
        }
        finally { controller.abort() }
      },
      finishTurn: async turnId => {
        try { for (const page of this.automation.get(turnId)?.values() ?? []) page.close() }
        finally { this.automation.delete(turnId); this.reportedPages.delete(turnId); await this.pages.finish(turnId) }
      },
    }
  }
}
