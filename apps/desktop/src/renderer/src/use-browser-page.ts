import { useEffect, useRef, useState } from 'react'
import { browserAddress, type BrowserCertificateError, type BrowserCommand, type BrowserLease, type BrowserProgress, type BrowserShortcut } from '../../shared/browser.ts'
import { useConversationFeedback } from './conversation-feedback.tsx'

interface BrowserPageState extends BrowserProgress {
  ready: boolean; error: string | null; match: { current: number; total: number } | null
  certificate: BrowserCertificateError | null
  settledNavigation: number | null
}
interface Props {
  lease: BrowserLease
  navigationRevision: number
  active: boolean
  url: string
  workspaceRuntimeId?: string
  onShortcut: (command: BrowserShortcut) => void
}

export function useBrowserPage(props: Props) {
  const feedback = useConversationFeedback()
  const callbacks = useRef(props)
  callbacks.current = props
  const initialUrl = useRef(props.url)
  const element = useRef<HTMLWebViewElement>(null)
  const ready = useRef(false)
  const navigation = useRef(0)
  const lease = props.lease
  const [state, setState] = useState<BrowserPageState>({ settledNavigation: lease.popup ? 0 : null,
    url: props.url, loading: props.url !== 'about:blank',
    ready: lease.popup, back: false, forward: false, error: null, certificate: null, zoom: 1, match: null })
  const run = (command: BrowserCommand) => {
    void window.whycode.browserCommand(lease.id, command).catch(error => feedback('error', String(error)))
  }
  useEffect(() => {
    const webview = element.current
    const start = () => {
      webview?.removeEventListener('dom-ready', start)
      ready.current = true
      setState(value => ({ ...value, ready: true }))
      navigate(initialUrl.current)
    }
    const unsubscribe = window.whycode.onBrowserEvent(event => {
      if (event.id !== lease.id) return
      switch (event.type) {
        case 'progress': {
          const { url, ...progress } = event.page
          setState(value => {
            const settled = event.committed || (!progress.loading && !value.error)
            return { ...value, ...progress, ready: true, url: settled ? url : value.url }
          })
          break
        }
        case 'navigating':
          setState(value => ({ ...value, url: event.url, loading: true, error: null, match: null }))
          break
        case 'failed':
          setState(value => ({ ...value, ready: true, loading: false, url: event.url, error: event.error }))
          break
        case 'match': setState(value => ({ ...value, match: { current: event.current, total: event.total } })); break
        case 'shortcut': callbacks.current.onShortcut(event.command); break
        case 'certificate': setState(value => ({ ...value, certificate: event.certificate })); break
        case 'notice': feedback(event.error ? 'error' : 'info', event.message, true); break
      }
    })
    // 弹窗的首次导航属于 Chromium，重复 loadURL 会清掉父页同步写入的值。
    if (lease.popup) {
      ready.current = true
      if (!callbacks.current.active) run({ type: 'sync' })
    } else webview?.addEventListener('dom-ready', start)
    return () => {
      ready.current = false; navigation.current++
      webview?.removeEventListener('dom-ready', start)
      unsubscribe()
    }
  }, [lease.id, feedback])
  useEffect(() => { if (props.active && ready.current) run({ type: 'sync' }) }, [props.active])
  useEffect(() => { if (props.navigationRevision) navigate(props.url) }, [props.navigationRevision])

  const navigate = (address: string) => {
    let url: string
    try { url = browserAddress(address) } catch (error) { feedback('error', (error as Error).message); return }
    if (!ready.current) {
      initialUrl.current = url
      setState(value => ({ ...value, url, loading: true }))
      return
    }
    const request = ++navigation.current
    const revision = callbacks.current.navigationRevision
    setState(value => ({ ...value, settledNavigation: null, error: null, url, loading: true }))
    void window.whycode.navigateBrowserPage(lease.id, url, callbacks.current.workspaceRuntimeId).then(result => {
      if (request === navigation.current && ready.current) setState(value => ({ ...value, settledNavigation: revision,
        ...(result.status === 'failed' ? { loading: false, error: result.error } : {}) }))
    }, error => {
      if (request === navigation.current && ready.current) setState(value => ({ ...value, settledNavigation: revision, loading: false, error: String(error) }))
    })
  }
  const reload = (ignoreCache = false) => {
    setState(value => ({ ...value, error: null }))
    run({ type: ignoreCache ? 'reload-clean' : 'reload' })
  }
  const zoom = (factor: number) => run({ type: 'zoom', factor: Math.max(0.25, Math.min(3, Math.round(factor * 100) / 100)) })
  const find = (text: string, forward = true, next = false) => {
    if (!text) setState(value => ({ ...value, match: null }))
    run({ type: 'find', text, forward, next })
  }
  const external = () => {
    void window.whycode.openBrowserExternally(lease.id).catch(error => feedback('error', String(error)))
  }
  const focus = () => lease.popup ? run({ type: 'focus' }) : element.current?.focus()
  // 原生事件可能仍来自旧文档；请求的导航结束前不能把该页面交给引用等操作。
  return { element, state: { ...state, loading: state.loading || state.settledNavigation !== props.navigationRevision },
    run, navigate, reload, zoom, find, external, focus }
}
