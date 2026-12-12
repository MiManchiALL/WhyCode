import type { WebContents, WebContentsDidStartNavigationEventParams } from 'electron'

/** 崩溃恢复和刷新会复用 WebContents，但原页面持有的资源应随文档释放。 */
export function onRendererPageEnd(owner: WebContents, close: () => void): () => void {
  const navigate = (event: WebContentsDidStartNavigationEventParams) => {
    if (event.isMainFrame && !event.isSameDocument) close()
  }
  owner.on('did-start-navigation', navigate)
  owner.on('render-process-gone', close)
  owner.once('destroyed', close)
  return () => {
    owner.off('did-start-navigation', navigate)
    owner.off('render-process-gone', close)
    owner.off('destroyed', close)
  }
}
