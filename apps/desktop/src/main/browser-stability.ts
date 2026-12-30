import { setTimeout as delay } from 'node:timers/promises'

const quietMs = 150

// 在隔离环境中观察一次短窗口。页面仍在更新时回到宿主检查取消、请求和剩余时间。
const quietDom = `new Promise(resolve => {
  const observer = new MutationObserver(() => finish(false));
  const timer = setTimeout(() => finish(document.readyState !== 'loading'), ${quietMs});
  function finish(quiet) {
    observer.disconnect();
    clearTimeout(timer);
    resolve(quiet);
  }
  observer.observe(document, {
    subtree: true, childList: true, characterData: true,
    attributeFilter: ['hidden', 'disabled', 'open', 'value', 'checked', 'selected', 'readonly', 'required',
      'aria-hidden', 'aria-busy', 'aria-expanded', 'aria-checked', 'aria-selected', 'aria-disabled', 'aria-pressed', 'aria-label']
  });
})`

/** 每页从首次操作派发前跟踪到下一次观察，不保留请求内容或已完成请求。 */
export class BrowserStability {
  private readonly pending = new Set<string>()
  private started = 0
  private navigation = 0
  private readonly mainFrameId: string

  constructor(mainFrameId: string) { this.mainFrameId = mainFrameId }

  track(method: string, params: unknown): void {
    if (!params || typeof params !== 'object' || !('requestId' in params) || typeof params.requestId !== 'string') return
    const { requestId } = params
    if (method === 'Network.requestWillBeSent' && 'type' in params) {
      const document = params.type === 'Document' && 'frameId' in params && params.frameId === this.mainFrameId
      if (document) this.navigation++
      if (params.type === 'Fetch' || params.type === 'XHR' || document) {
        this.pending.add(requestId)
        this.started++
      }
    } else if (method === 'Network.loadingFinished' || method === 'Network.loadingFailed') {
      this.pending.delete(requestId)
    } else if (method === 'Network.responseReceived' && 'response' in params) {
      // fetch 也可以读取长期开放的事件流，收到响应头时才能识别。
      const { response } = params
      if (response && typeof response === 'object' && 'mimeType' in response && response.mimeType === 'text/event-stream') {
        this.pending.delete(requestId)
      }
    }
  }

  async wait(deadline: number, signal: AbortSignal, evaluate: (expression: string) => Promise<unknown>,
    waitForDocument: () => Promise<unknown>): Promise<boolean> {
    let navigation = this.navigation
    while (true) {
      signal.throwIfAborted()
      if (navigation !== this.navigation) {
        // 等待期间切换了主文档，沿用原有的就绪、加载失败和证书检查。
        navigation = this.navigation
        await waitForDocument()
        continue
      }
      if (Date.now() >= deadline) return false
      if (!this.pending.size && deadline - Date.now() >= quietMs) {
        const started = this.started
        try {
          // 即使新请求在观察窗口内已经结束，也要从它结束后重新计算静默期。
          if (await evaluate(quietDom) && started === this.started) return true
        } catch (error) {
          // 主文档跳转会销毁正在等待的隔离环境，仅放弃旧文档的这次检查。
          if (navigation === this.navigation || signal.aborted) throw error
        }
      }
      await delay(Math.max(1, Math.min(50, deadline - Date.now())), undefined, { signal })
    }
  }
}
