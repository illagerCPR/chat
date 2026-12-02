import { formatDate } from '../../utils/format.js'
import * as db from './db.js'
import type { ArchiveSession, ImportProgressCallback } from './history/importArchive.js'
import { appendHistory, replaceHistory, useChatStore } from './store.js'
import type { Session } from './types.js'

export { BackupError } from './history/errors.js'
export type { ArchiveSession } from './history/importArchive.js'

/** 导入方式：append 追加到现有对话，replace 用所选对话整体替换。 */
export type HistoryImportMode = 'append' | 'replace'

/** 导入前的预览：归档索引里的会话，exists 表示本地已有同 ID 的会话（追加时会被跳过）。 */
export type HistoryImportPreview = {
  sessions: (ArchiveSession & { exists: boolean })[]
}

export type HistoryImportOptions = {
  mode: HistoryImportMode
  /** 只导入这些会话；归档里其余的会话整段跳过。 */
  sessionIds: readonly string[]
}

export type HistoryImportResult = {
  /** 实际写入的会话数 */
  count: number
  /** 追加导入时因本地已有同 ID 而跳过的会话数 */
  skipped: number
}

// 导入、导出与全部删除串行处理，避免读取归档时数据被清空或两个替换事务交错。
let backupQueue: Promise<unknown> = Promise.resolve()

const enqueueBackup = <T>(run: () => Promise<T>): Promise<T> => {
  const task = backupQueue.then(run)
  backupQueue = task.catch(() => {})
  return task
}

const backupFileName = (date: Date) => `deepseek_data-${formatDate(date)}.zip`

/**
 * 导出历史会话导出格式的 ZIP，可再次导入。
 * 不传 sessionIds 时导出全部会话；导出开始时保留列表和已加载会话的内存快照。
 */
export const exportHistory = (
  sessionIds?: readonly string[]
): Promise<{ name: string; blob: Blob }> =>
  enqueueBackup(async () => {
    // 列表和已加载内容保留导出开始时的快照；未打开的会话逐条读取，不填满详情缓存。
    const { sessions, sessionCache } = useChatStore.getState()
    const wanted = sessionIds === undefined ? null : new Set(sessionIds)
    async function* readSessions(): AsyncGenerator<Session> {
      for (const summary of sessions) {
        if (wanted !== null && !wanted.has(summary.id)) {
          continue
        }
        const session = Object.hasOwn(sessionCache, summary.id)
          ? sessionCache[summary.id]
          : await db.loadSession(summary.id)
        if (!session) {
          throw new Error(`History session disappeared during export: ${summary.id}`)
        }
        // 详情读取期间可能重命名，归档标题与开始时的列表保持一致。
        yield { ...session, ...summary }
      }
    }
    const { exportArchive } = await import('./history/exportArchive.js')
    const now = new Date()
    const blob = await exportArchive(readSessions())
    return { name: backupFileName(now), blob }
  })

/**
 * 只读归档索引，列出可供选择导入的会话及消息数；不解包会话与图片。
 * 追加导入时本地已有同 ID 的会话会被跳过，预览里据此标记。
 */
export const inspectHistory = async (file: File): Promise<HistoryImportPreview> => {
  const { inspectArchive } = await import('./history/importArchive.js')
  const sessions = await inspectArchive(file)
  const existing = new Set(useChatStore.getState().sessions.map((session) => session.id))
  return {
    sessions: sessions.map((session) => ({ ...session, exists: existing.has(session.id) })),
  }
}

/**
 * 导入所选会话（会先检查 ZIP 格式与版本，失败时不改动现有数据）：
 * - append：把所选会话追加到现有对话，本地已有的同 ID 会话跳过；
 * - replace：用所选会话替换全部现有对话与附件。
 */
export const importHistory = (
  file: File,
  options: HistoryImportOptions,
  onProgress?: ImportProgressCallback
): Promise<HistoryImportResult> =>
  enqueueBackup(async () => {
    const { checkArchiveFormat, importArchive } = await import('./history/importArchive.js')
    await checkArchiveFormat(file)
    const selection = new Set(options.sessionIds)
    // 追加导入跳过本地已有的会话；覆盖导入不需要这个判断。
    const existingSessionIds =
      options.mode === 'append'
        ? new Set(useChatStore.getState().sessions.map((session) => session.id))
        : undefined
    const write = async () => {
      const outcome = await importArchive(
        file,
        existingSessionIds === undefined
          ? { sessionIds: selection }
          : { sessionIds: selection, existingSessionIds },
        onProgress
      )
      return outcome.skipped
    }
    if (options.mode === 'append') {
      return appendHistory(write)
    }
    return { count: await replaceHistory(write), skipped: 0 }
  })

/** 确认删除后调用：以空历史原子替换全部本地会话与附件，保留 API Key 和其他设置。 */
export const clearHistory = (): Promise<void> =>
  enqueueBackup(async () => {
    await replaceHistory(async () => {})
  })
