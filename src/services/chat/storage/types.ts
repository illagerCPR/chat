import type { Session, SessionSummary } from '../types.js'

/** 附件原件按附件的本地 id 存储，所有引用同一 id 的消息共用一份。 */
export type StoredFile = {
  id: string
  blob: Blob
}

/**
 * 对话搜索的一条命中：snippet 是从正文里截好的上下文片段，
 * matchedTitle 说明标题本身是否命中（只命中正文时标题不高亮）。
 */
export type SessionSearchHit = {
  id: string
  title: string
  updatedAt: number
  snippet: string
  matchedTitle: boolean
}

/**
 * 暂存提交方式：
 * - replace：用暂存内容替换现有的全部会话与附件（导入即覆盖）；
 * - append：把暂存内容并入现有数据，不动已有会话（追加导入）。
 */
export type StagingCommitMode = 'replace' | 'append'

/**
 * 对话数据的读写接口，两套实现共用：
 * - indexeddb.ts：浏览器本地存储，静态部署或没有后端时使用
 * - server.ts：自托管部署的容器内存储服务
 */
export type Storage = {
  loadSessionSummaries(): Promise<SessionSummary[]>
  /**
   * 按关键词搜索会话标题与消息正文，按最近更新倒序返回。
   * 老版本服务端没有这个能力，由 storage/index.ts 退化为标题匹配。
   */
  searchSessions(query: string, limit: number): Promise<SessionSearchHit[]>
  loadSession(id: string): Promise<Session | undefined>
  saveSession(session: Session, files?: StoredFile[]): Promise<void>
  renameSession(id: string, title: string): Promise<void>
  deleteSession(id: string): Promise<void>
  saveFiles(files: StoredFile[]): Promise<void>
  loadFile(id: string): Promise<Blob | undefined>
  clearStaging(): Promise<void>
  /** 批量写入导入暂存的会话；空数组不发起事务。 */
  addStagingSessions(sessions: Session[]): Promise<void>
  saveStagingFiles(files: StoredFile[]): Promise<void>
  /**
   * 回填附件 MIME，保留归档中的 isImage 标识。
   * sessionIds 是引用到这些原件的暂存会话，实现可以据此只改相关行。
   */
  updateStagingFileTypes(
    types: ReadonlyMap<string, string>,
    sessionIds: ReadonlySet<string>
  ): Promise<void>
  commitStaging(mode: StagingCommitMode): Promise<SessionSummary[]>
  /**
   * 用户记忆文档：整份 JSON（结构由 services/memory 规范化），没有时为 undefined。
   * 存储层只负责原样存取，不解析内容。
   */
  loadMemory(): Promise<unknown | undefined>
  saveMemory(memory: unknown): Promise<void>
  deleteMemory(): Promise<void>
}
