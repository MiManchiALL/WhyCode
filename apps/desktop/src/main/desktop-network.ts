import { readFile } from 'node:fs/promises'
import { net, session, type Session } from 'electron'
import { writeConfigJson } from './config-storage.ts'
import { createElectronWebHostResolver, createElectronWebPageFetch } from './web-page/electron-fetch.ts'

export function createDesktopWeb(getSession: () => Session) {
  return {
    get fetchImpl() {
      // 一次抓取的所有跳转沿用同一网络分区，下一次抓取再读取代理设置。
      const session = getSession()
      return createElectronWebPageFetch(options => net.request({ ...options, session }))
    },
    get resolveHost() {
      const session = getSession()
      return createElectronWebHostResolver(session.resolveHost.bind(session))
    },
  }
}

async function readFollowSystemProxy(path: string): Promise<boolean> {
  let contents: string
  try {
    contents = await readFile(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true
    throw error
  }
  const value: unknown = JSON.parse(contents)
  if (!value || typeof value !== 'object' || !('followSystemProxy' in value) || typeof value.followSystemProxy !== 'boolean') {
    throw new Error('网络设置中的 followSystemProxy 必须是布尔值')
  }
  return value.followSystemProxy
}

export async function openDesktopNetwork(path: string) {
  // 两种线路各用一个内存分区。切换时只选择新请求的连接池，仍在读取的模型流可以自然结束。
  const sessions = new Map<'system' | 'direct', Session>()
  async function route(followSystemProxy: boolean) {
    const mode = followSystemProxy ? 'system' : 'direct'
    let target = sessions.get(mode)
    if (!target) {
      target = session.fromPartition(`whycode-network-${mode}`, { cache: false })
      await target.setProxy({ mode })
      sessions.set(mode, target)
    }
    return { session: target, followSystemProxy }
  }
  let current = await route(await readFollowSystemProxy(path))
  let writing = Promise.resolve()
  const fetchRequest: typeof fetch = (input, init) => current.session.fetch(input instanceof URL ? input.href : input, {
    ...init, credentials: 'omit', cache: 'no-store',
  })
  const fetchModel: typeof fetch = async (input, init) => {
    try {
      return await fetchRequest(input, init)
    } catch (error) {
      // AI SDK 通过标准 fetch 的 TypeError 和 cause 识别可重试的连接故障。
      if (!init?.signal?.aborted && error instanceof Error && /^net::ERR_[A-Z0-9_]+$/u.test(error.message)) {
        throw new TypeError('fetch failed', { cause: error })
      }
      throw error
    }
  }
  return {
    async getFollowSystemProxy() {
      await writing
      return current.followSystemProxy
    },
    get session() { return current.session },
    get gitProxyResolver() {
      return current.followSystemProxy ? current.session.resolveProxy.bind(current.session) : undefined
    },
    fetch: fetchRequest,
    fetchModel,
    setFollowSystemProxy(followSystemProxy: boolean): Promise<void> {
      const write = writing.then(async () => {
        if (current.followSystemProxy === followSystemProxy) return
        const next = await route(followSystemProxy)
        await writeConfigJson(path, { followSystemProxy })
        current = next
      })
      writing = write.catch(() => {})
      return write
    },
  }
}
