import { openDB, type DBSchema, type IDBPDatabase } from 'idb'
import { buildSessionSearchHit } from '../searchText.js'
import { toSessionSummary, type Session, type SessionSummary } from '../types.js'
import type { SessionSearchHit, Storage, StoredFile } from './types.js'

/** IndexedDB 存储结构版本；新增或调整存储、索引时递增。 */
const DB_VERSION = 12

/** 文件引用留在摘要中，删除会话时通过索引判断原件是否仍被引用。 */
type StoredSessionSummary = SessionSummary & { fileIds: string[] }

/** 记忆文档整份存一条，id 固定为 default。 */
type StoredMemory = { id: string; data: unknown }

interface ChatDB extends DBSchema {
  /** 当前使用的会话，界面读写都在这里 */
  sessions: { key: string; value: Session }
  sessionSummaries: {
    key: string
    value: StoredSessionSummary
    indexes: { fileIds: string }
  }
  /** 当前使用的文件原件 */
  files: { key: string; value: StoredFile }
  /**
   * 历史导入的暂存：导入过程中会话与原件只写入这两个存储，`sessions` / `files` 保持不变；
   * 全部校验通过后在一个事务中替换正式数据并清空暂存，失败时只清空暂存。
   */
  sessionsStaging: { key: string; value: Session }
  filesStaging: { key: string; value: StoredFile }
  /** 用户记忆（单条，id = default） */
  memory: { key: string; value: StoredMemory }
}

let dbPromise: Promise<IDBPDatabase<ChatDB>> | null = null

const storedSummary = (session: Session): StoredSessionSummary => ({
  ...toSessionSummary(session),
  fileIds: [
    ...new Set(
      session.messages.flatMap((message) =>
        message.role === 'user' ? message.files.map((file) => file.id) : []
      )
    ),
  ],
})

const abortTransaction = (tx: { abort(): void }) => {
  try {
    tx.abort()
  } catch {
    // 事务已因请求失败中止。
  }
}

// 每个操作拿到连接后立即创建事务；IndexedDB 按创建顺序执行范围重叠的事务，读取总能看到之前发起的写入。
const getDB = () =>
  (dbPromise ??= openDB<ChatDB>('chat-demo', DB_VERSION, {
    upgrade(db, _oldVersion, _newVersion, tx) {
      // 初始化当前格式需要的存储与索引，不迁移旧消息。
      for (const name of [
        'sessions',
        'files',
        'sessionsStaging',
        'filesStaging',
        'memory',
      ] as const) {
        if (!db.objectStoreNames.contains(name)) {
          db.createObjectStore(name, { keyPath: 'id' })
        }
      }
      const summaries = db.objectStoreNames.contains('sessionSummaries')
        ? tx.objectStore('sessionSummaries')
        : db.createObjectStore('sessionSummaries', { keyPath: 'id' })
      if (!summaries.indexNames.contains('fileIds')) {
        summaries.createIndex('fileIds', 'fileIds', { multiEntry: true })
      }
    },
  }).catch((error: unknown) => {
    // 打开失败后允许界面重试，避免一直复用已拒绝的 Promise。
    dbPromise = null
    throw error
  }))

const putFiles = async (store: 'files' | 'filesStaging', files: StoredFile[]) => {
  if (!files.length) {
    return
  }
  const tx = (await getDB()).transaction(store, 'readwrite')
  await Promise.all([...files.map((file) => tx.store.put(file)), tx.done])
}

export const indexedDbStorage: Storage = {
  loadSessionSummaries: async () =>
    (await (await getDB()).getAll('sessionSummaries')).map(toSessionSummary),

  /**
   * 逐个会话游标扫描：一次只把一个完整会话带进内存，
   * 全量 getAll 在会话多时会让内存峰值高出一截。
   */
  searchSessions: async (query, limit) => {
    const tx = (await getDB()).transaction('sessions', 'readonly')
    const hits: SessionSearchHit[] = []
    let cursor = await tx.store.openCursor()
    while (cursor !== null) {
      const hit = buildSessionSearchHit(query, cursor.value)
      if (hit !== null) {
        hits.push(hit)
      }
      cursor = await cursor.continue()
    }
    hits.sort((a, b) => b.updatedAt - a.updatedAt)
    return hits.slice(0, limit)
  },

  loadSession: async (id) => (await getDB()).get('sessions', id),

  saveSession: async (session, files = []) => {
    const summary = storedSummary(session)
    const tx = (await getDB()).transaction(['sessions', 'sessionSummaries', 'files'], 'readwrite')
    await Promise.all([
      (async () => {
        try {
          for (const file of files) {
            await tx.objectStore('files').put(file)
          }
          await tx.objectStore('sessions').put(session)
          await tx.objectStore('sessionSummaries').put(summary)
        } catch (error) {
          abortTransaction(tx)
          throw error
        }
      })(),
      tx.done,
    ])
  },

  /** 未打开的会话也可重命名，只读取该会话，原子更新详情和列表。 */
  renameSession: async (id, title) => {
    const tx = (await getDB()).transaction(['sessions', 'sessionSummaries'], 'readwrite')
    await Promise.all([
      (async () => {
        try {
          const sessions = tx.objectStore('sessions')
          const session = await sessions.get(id)
          if (session) {
            session.title = title
            await sessions.put(session)
            await tx.objectStore('sessionSummaries').put(storedSummary(session))
          }
        } catch (error) {
          abortTransaction(tx)
          throw error
        }
      })(),
      tx.done,
    ])
  },

  /** 删除会话，仅清理已无会话引用的本地原件；远端文件不删。 */
  deleteSession: async (sessionId) => {
    const tx = (await getDB()).transaction(['sessions', 'sessionSummaries', 'files'], 'readwrite')
    await Promise.all([
      (async () => {
        try {
          const summaries = tx.objectStore('sessionSummaries')
          const summary = await summaries.get(sessionId)
          await tx.objectStore('sessions').delete(sessionId)
          await summaries.delete(sessionId)
          for (const id of summary?.fileIds ?? []) {
            if ((await summaries.index('fileIds').count(id)) === 0) {
              await tx.objectStore('files').delete(id)
            }
          }
        } catch (error) {
          abortTransaction(tx)
          throw error
        }
      })(),
      tx.done,
    ])
  },

  saveFiles: (files) => putFiles('files', files),

  loadFile: async (id) => (await (await getDB()).get('files', id))?.blob,

  /** 清空导入暂存：开始导入前清除上次中断（如关闭页面）遗留的数据，导入失败后清除本次写入。 */
  clearStaging: async () => {
    const tx = (await getDB()).transaction(['sessionsStaging', 'filesStaging'], 'readwrite')
    await Promise.all([
      tx.objectStore('sessionsStaging').clear(),
      tx.objectStore('filesStaging').clear(),
      tx.done,
    ])
  },

  addStagingSessions: async (sessions) => {
    if (!sessions.length) {
      return
    }
    const tx = (await getDB()).transaction('sessionsStaging', 'readwrite')
    await Promise.all([...sessions.map((session) => tx.store.add(session)), tx.done])
  },

  saveStagingFiles: (files) => putFiles('filesStaging', files),

  /** 回填 MIME，保留归档中的 isImage 标识；只读写引用到这些原件的会话。 */
  updateStagingFileTypes: async (types, sessionIds) => {
    if (sessionIds.size === 0) {
      return
    }
    const tx = (await getDB()).transaction('sessionsStaging', 'readwrite')
    await Promise.all([
      (async () => {
        try {
          for (const id of sessionIds) {
            const session = await tx.store.get(id)
            if (!session) {
              continue
            }
            let changed = false
            for (const message of session.messages) {
              if (message.role !== 'user') {
                continue
              }
              for (const file of message.files) {
                const type = types.get(file.id) ?? ''
                if (file.mimeType !== type) {
                  file.mimeType = type
                  changed = true
                }
              }
            }
            if (changed) {
              await tx.store.put(session)
            }
          }
        } catch (error) {
          abortTransaction(tx)
          throw error
        }
      })(),
      tx.done,
    ])
  },

  /**
   * 导入完成后搬移暂存数据，两种模式在同一个事务里完成：
   * - replace：先清空会话、摘要与原件，再用暂存整体替换；
   * - append：直接把暂存并入现有数据，已有会话一条都不动。
   * 逐条游标复制，同一时间只读取一条记录；事务失败时整体回滚，正式数据不变。
   */
  commitStaging: async (mode) => {
    const summaries: SessionSummary[] = []
    const tx = (await getDB()).transaction(
      ['sessions', 'sessionSummaries', 'files', 'sessionsStaging', 'filesStaging'],
      'readwrite'
    )
    const move = async (from: 'sessionsStaging' | 'filesStaging', to: 'sessions' | 'files') => {
      try {
        const target = tx.objectStore(to)
        if (mode === 'replace') {
          await target.clear()
          if (to === 'sessions') {
            await tx.objectStore('sessionSummaries').clear()
          }
        }
        for (
          let cursor = await tx.objectStore(from).openCursor();
          cursor;
          cursor = await cursor.continue()
        ) {
          // 追加时用 add：一旦撞上已有主键就整体回滚，不静默覆盖用户的会话。
          // 原件按 id 覆盖写入，共享同一附件的旧记录内容一致。
          await (mode === 'append' && to === 'sessions'
            ? target.add(cursor.value)
            : target.put(cursor.value))
          if (to === 'sessions') {
            const summary = storedSummary(cursor.value as Session)
            await tx.objectStore('sessionSummaries').put(summary)
            summaries.push(toSessionSummary(summary))
          }
        }
        await tx.objectStore(from).clear()
      } catch (error) {
        // 同步抛出的错误不会让事务自动回滚，需显式中止，避免只提交清空和部分移入。
        abortTransaction(tx)
        throw error
      }
    }
    await Promise.all([move('sessionsStaging', 'sessions'), move('filesStaging', 'files'), tx.done])
    // 直接返回本次提交的列表，调用方无需在替换成功后再发起可能失败的读取。
    return summaries
  },

  loadMemory: async () => (await (await getDB()).get('memory', 'default'))?.data,

  saveMemory: async (memory) => {
    await (await getDB()).put('memory', { id: 'default', data: memory })
  },

  deleteMemory: async () => {
    await (await getDB()).delete('memory', 'default')
  },
}
