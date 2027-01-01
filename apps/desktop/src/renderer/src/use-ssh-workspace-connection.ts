import { useCallback, useEffect, useRef, useState } from 'react'
import type { SshConnectionSnapshot } from '../../shared/ssh.ts'

export async function readSshConnections() {
  const result = await window.whycode.ssh({ action: 'list' })
  if (!result.ok) throw new Error(result.error)
  if (!result.connections) throw new Error('未收到 SSH 连接列表')
  return result.connections
}

/** 一次读取本机连接列表，同时供成员管理、环境和 Git 使用。 */
export function useSshConnections(enabled: boolean, onError: (message: string) => void) {
  const [connections, setConnections] = useState<SshConnectionSnapshot[] | 'loading' | 'failed'>('loading')
  const generation = useRef(0)
  const refresh = useCallback(async () => {
    const current = ++generation.current
    try {
      const next = await readSshConnections()
      if (current !== generation.current) return
      setConnections(next)
    } catch (error) {
      if (current !== generation.current) return
      setConnections(previous => previous === 'loading' ? 'failed' : previous)
      onError(error instanceof Error ? error.message : String(error))
    }
  }, [onError])
  useEffect(() => {
    if (!enabled) {
      setConnections('loading')
      return
    }
    const reload = () => { void refresh() }
    const unsubscribe = window.whycode.onSshChanged(reload)
    reload()
    window.addEventListener('focus', reload)
    return () => { generation.current++; unsubscribe(); window.removeEventListener('focus', reload) }
  }, [enabled, refresh])
  return { connections, refresh }
}

export function connectionFor(connections: readonly SshConnectionSnapshot[], target: string) {
  return connections.find(item => item.target === target && item.status === 'connected')
    ?? connections.find(item => item.target === target) ?? null
}
