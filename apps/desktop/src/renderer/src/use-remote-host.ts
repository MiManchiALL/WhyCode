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
    return () => {
      generation.current++
      unsubscribe()
    }
  }, [id, refresh])
  const host = snapshot?.id === id ? snapshot.host : undefined
  const connect = async () => {
    if (!host || host.status === 'connected') return
    try {
      const result = await window.whycode.remoteHosts({ action: host.status === 'connecting' ? 'disconnect' : 'connect', id: host.id })
      if (!result.ok) onError(result.error)
    } catch (error) { onError(error instanceof Error ? error.message : String(error)) }
  }
  const loading = snapshot?.id !== id
  const unavailableReason = !id ? null : loading ? '正在读取主机状态' : host
    ? remoteHostUnavailableReason(host.status) : '未找到这台主机的连接配置'
  return { host, connect, loading, unavailableReason }
}
