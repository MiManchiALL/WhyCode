import { useCallback, useEffect, useRef, useState } from 'react'
import { remoteHostUnavailableReason, type RemoteHostSnapshot } from '../../shared/remote-hosts.ts'

export function useRemoteHost(id: string | null, onError: (message: string) => void) {
  const [snapshot, setSnapshot] = useState<{ id: string; host?: RemoteHostSnapshot } | null>(null)
  const generation = useRef(0)
  const refresh = useCallback(async () => {
    if (!id) return
    const current = ++generation.current
    try {
      const result = await window.whycode.remoteHosts({ action: 'list' })
      if (current !== generation.current) return
      if (!result.ok) throw new Error(result.error)
      setSnapshot({ id, host: result.hosts?.find(host => host.id === id) })
    } catch (error) {
      if (current === generation.current) onError(String(error))
    }
  }, [id, onError])
  useEffect(() => {
    if (!id) return
    const reload = () => { void refresh() }
    const unsubscribe = window.whycode.onRemoteHostsChanged(reload)
    reload()
    window.addEventListener('focus', reload)
    return () => {
      generation.current++
      unsubscribe()
      window.removeEventListener('focus', reload)
    }
  }, [id, refresh])
  const host = snapshot?.id === id ? snapshot.host : undefined
  return { host, sendUnavailableReason: id ? remoteHostUnavailableReason(host?.status) : null }
}
