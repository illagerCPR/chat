import type { Session, SessionSummary } from '../types.js'
import { indexedDbStorage } from './indexeddb.js'
import { probeServer, serverStorage } from './server.js'
import type { SessionSearchHit, StagingCommitMode, Storage, StoredFile } from './types.js'

export type StorageMode = 'server' | 'indexeddb'

export type StorageInfo = {
  mode: StorageMode
  /** 仅 server 模式：数据落在哪种后端；旧版本服务端不返回，按 sqlite 处理 */
  backend?: 'sqlite' | 'd1'
  /** 仅 server 模式：服务端数据库所在目录，可能为空字符串 */
  dataDir?: string
  /** 当前后端支持的可选功能；记忆功能要求包含 'memory' */
  features: readonly string[]
}

type Resolved = {
  info: StorageInfo
  storage: Storage
}

let resolved: Promise<Resolved> | null = null

/** 同源有存储服务就用服务端，没有就退回浏览器本地；结果只探测一次。 */
const resolve = async (): Promise<Resolved> => {
  const server = await probeServer()
  if (server === null) {
    return {
      info: { mode: 'indexeddb', features: ['memory', 'search'] },
      storage: indexedDbStorage,
    }
  }
  return {
    info: {
      mode: 'server',
      backend: server.backend,
      dataDir: server.dataDir,
      features: server.features,
    },
    storage: serverStorage,
  }
}

const getResolved = () => (resolved ??= resolve())

export const getStorageInfo = async (): Promise<StorageInfo> => (await getResolved()).info

const getStorage = async (): Promise<Storage> => (await getResolved()).storage

// 下面这些函数保持原 db.ts 的签名，业务代码不需要知道数据来自哪里。
export const loadSessionSummaries = async (): Promise<SessionSummary[]> =>
  (await getStorage()).loadSessionSummaries()

export const loadSession = async (id: string): Promise<Session | undefined> =>
  (await getStorage()).loadSession(id)

/** 结果条数上限；面板一屏放不下更多，服务端也只接受 1–50 */
export const SEARCH_LIMIT = 30

/**
 * 对话搜索。旧版服务端没有这个接口（features 里没有 search），
 * 退化成只匹配标题，让用户至少还能按名字找到会话。
 */
export const searchSessions = async (query: string): Promise<SessionSearchHit[]> => {
  const { info, storage } = await getResolved()
  if (info.mode === 'server' && !info.features.includes('search')) {
    const lowerQuery = query.toLowerCase()
    return (await storage.loadSessionSummaries())
      .filter((session) => session.title.toLowerCase().includes(lowerQuery))
      .slice(0, SEARCH_LIMIT)
      .map((session) => ({ ...session, snippet: '', matchedTitle: true }))
  }
  return storage.searchSessions(query, SEARCH_LIMIT)
}

/** 当前后端是否支持搜索消息正文；不支持时界面提示只能按标题找 */
export const supportsContentSearch = async (): Promise<boolean> =>
  (await getResolved()).info.features.includes('search')

export const saveSession = async (session: Session, files?: StoredFile[]): Promise<void> =>
  (await getStorage()).saveSession(session, files)

export const renameSession = async (id: string, title: string): Promise<void> =>
  (await getStorage()).renameSession(id, title)

export const deleteSession = async (id: string): Promise<void> =>
  (await getStorage()).deleteSession(id)

export const saveFiles = async (files: StoredFile[]): Promise<void> =>
  (await getStorage()).saveFiles(files)

export const loadFile = async (id: string): Promise<Blob | undefined> =>
  (await getStorage()).loadFile(id)

export const clearStaging = async (): Promise<void> => (await getStorage()).clearStaging()

export const addStagingSessions = async (sessions: Session[]): Promise<void> =>
  (await getStorage()).addStagingSessions(sessions)

export const saveStagingFiles = async (files: StoredFile[]): Promise<void> =>
  (await getStorage()).saveStagingFiles(files)

export const updateStagingFileTypes = async (
  types: ReadonlyMap<string, string>,
  sessionIds: ReadonlySet<string>
): Promise<void> => (await getStorage()).updateStagingFileTypes(types, sessionIds)

export const commitStaging = async (mode: StagingCommitMode): Promise<SessionSummary[]> =>
  (await getStorage()).commitStaging(mode)

export const loadMemory = async (): Promise<unknown | undefined> =>
  (await getStorage()).loadMemory()

export const saveMemory = async (memory: unknown): Promise<void> =>
  (await getStorage()).saveMemory(memory)

export const deleteMemory = async (): Promise<void> => (await getStorage()).deleteMemory()

/** 本地存储失败不打断对话，只在控制台留痕 */
export const reportStorageError = (action: string) => (error: unknown) => {
  console.error(`[storage] ${action} failed`, error)
}
