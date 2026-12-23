import { create } from 'zustand'
import type { TranslationMessage } from '../../i18n/index.js'
import { getAbortReason } from '../../utils/abort.js'
import { createId } from '../../utils/id.js'
import type { Provider } from '../providers.js'
import { getActiveProvider } from '../providers.js'
import * as db from '../chat/db.js'
import type { Session, SessionSummary } from '../chat/types.js'
import {
  applyMemoryOps,
  buildMemoryContext,
  clampText,
  emptyMemoryDoc,
  formatMemoryForPrompt,
  memoryStats,
  normalizeMemoryDoc,
  type MemoryContext,
} from './doc.js'
import {
  EXTRACTION_ANSWER_CHARS,
  EXTRACTION_QUESTION_CHARS,
  EXTRACTION_SYSTEM,
  INITIAL_SYSTEM,
  PROFILE_SYSTEM,
  buildExtractionUser,
  buildInitialUser,
  buildProfileUser,
  type SessionDigest,
} from './prompts.js'
import { parseMemoryOps, requestCompletion } from './request.js'
import {
  MEMORY_LIMITS,
  MEMORY_VERSION,
  type MemoryDoc,
  type MemoryKind,
  type MemoryWriteSnapshot,
} from './types.js'

/**
 * 记忆功能的状态与读写入口。
 *
 * - 文档与会话存在同一个后端：静态部署在 IndexedDB，自托管在 SQLite，Cloudflare 在 D1；
 *   服务端没有 `memory` 能力时（旧镜像）整个功能标记为不可用，界面隐藏入口。
 * - 读取 = 每轮请求把画像与相关条目拼进 system（chat/store 调用 buildMemoryRequestContext）；
 * - 写入 = 回答结束后由模型整理一次（runMemoryExtraction），结果落盘并记在回答上；
 * - 初始生成 = 分批分析历史会话的用户消息，逐批合并（generateInitialMemory）。
 */

type MemoryState = {
  /** 当前存储后端是否支持记忆 */
  supported: boolean
  loaded: boolean
  /** 读取记忆失败（与「后端不支持」区分） */
  loadFailed: boolean
  doc: MemoryDoc | null
  /** 初始生成进度；null 表示没有在生成 */
  generating: { done: number; total: number } | null
}

export const useMemory = create<MemoryState>(() => ({
  supported: false,
  loaded: false,
  loadFailed: false,
  doc: null,
  generating: null,
}))

const { getState: get, setState: set } = useMemory

let loadTask: Promise<void> | null = null
let generationTask: Promise<GenerationResult> | null = null
let generationController: AbortController | null = null

/** 串行落盘：多次编辑/整理不会互相覆盖，最后一次写入即最终状态。 */
let persistQueue: Promise<void> = Promise.resolve()

const persistDoc = (doc: MemoryDoc | null): Promise<void> => {
  persistQueue = persistQueue
    .then(() => (doc === null ? db.deleteMemory() : db.saveMemory(doc)))
    .catch((error: unknown) => {
      db.reportStorageError('save memory')(error)
    })
  return persistQueue
}

const commitDoc = (doc: MemoryDoc | null) => {
  set({ doc })
  void persistDoc(doc)
}

const notifyListeners = new Set<(notice: TranslationMessage) => void>()

/** 记忆的后台失败（加载、整理）用轻提示告知，不打断对话。 */
export const onMemoryNotice = (listener: (notice: TranslationMessage) => void) => {
  notifyListeners.add(listener)
  return () => {
    notifyListeners.delete(listener)
  }
}

let noticeShown = false
const notifyOnce = (notice: TranslationMessage) => {
  if (noticeShown) {
    return
  }
  noticeShown = true
  for (const listener of notifyListeners) {
    listener(notice)
  }
}
/** 用户在设置里改动过记忆后，下次失败重新提示一次 */
const resetNotice = () => {
  noticeShown = false
}

export const loadMemory = (): Promise<void> => {
  if (loadTask) {
    return loadTask
  }
  loadTask = (async () => {
    try {
      const info = await db.getStorageInfo()
      const supported = info.features.includes('memory')
      const raw = supported ? await db.loadMemory() : undefined
      set({ supported, loaded: true, loadFailed: false, doc: normalizeMemoryDoc(raw) })
    } catch (error) {
      set({ loaded: true, loadFailed: true })
      db.reportStorageError('read memory')(error)
    }
  })().finally(() => {
    loadTask = null
  })
  return loadTask
}

export const isMemoryEnabled = (): boolean => {
  const { doc } = get()
  return doc?.enabled === true
}

export const isAutoExtractEnabled = (): boolean => {
  const { doc } = get()
  return doc?.enabled === true && doc.autoExtract
}

/** 每轮请求用的记忆上下文；未启用、没有内容或后端不支持时返回 null。 */
export const buildMemoryRequestContext = (question: string): MemoryContext | null => {
  const { doc, supported } = get()
  if (!supported || !doc?.enabled) {
    return null
  }
  return buildMemoryContext(doc, question)
}

/** 开启（或重新开启）记忆；已有数据保留，不会自动重新生成。 */
export const enableMemory = async (): Promise<MemoryDoc> => {
  resetNotice()
  const now = Date.now()
  const current = get().doc
  const doc: MemoryDoc = current
    ? { ...current, enabled: true, updatedAt: now }
    : emptyMemoryDoc(now)
  commitDoc(doc)
  await persistQueue
  return doc
}

export const disableMemory = () => {
  resetNotice()
  generationController?.abort()
  const current = get().doc
  if (!current) {
    return
  }
  const doc: MemoryDoc = { ...current, enabled: false, updatedAt: Date.now() }
  commitDoc(doc)
}

export const setAutoExtract = (autoExtract: boolean) => {
  const current = get().doc
  if (!current || current.autoExtract === autoExtract) {
    return
  }
  commitDoc({ ...current, autoExtract, updatedAt: Date.now() })
}

export const saveProfile = (profile: string) => {
  const current = get().doc
  if (!current) {
    return
  }
  const text = clampText(profile, MEMORY_LIMITS.profile)
  if (text === current.profile) {
    return
  }
  commitDoc({ ...current, profile: text, updatedAt: Date.now() })
}

export const addMemoryItem = (kind: MemoryKind, content: string): boolean => {
  const current = get().doc
  if (!current) {
    return false
  }
  const result = applyMemoryOps(
    current,
    { add: [{ kind, content }] },
    { origin: 'manual', now: Date.now() }
  )
  if (!result.write || result.write.added.length === 0) {
    return false
  }
  commitDoc(result.doc)
  return true
}

export const updateMemoryItem = (id: string, kind: MemoryKind, content: string): boolean => {
  const current = get().doc
  if (!current) {
    return false
  }
  const result = applyMemoryOps(
    current,
    { update: [{ id, kind, content }] },
    { origin: 'manual', now: Date.now() }
  )
  if (result.write === null) {
    return false
  }
  commitDoc(result.doc)
  return true
}

export const removeMemoryItem = (id: string) => {
  const current = get().doc
  if (!current) {
    return
  }
  const item = current.items.find((entry) => entry.id === id)
  if (!item) {
    return
  }
  commitDoc({
    ...current,
    items: current.items.filter((entry) => entry.id !== id),
    updatedAt: Date.now(),
  })
}

/** 清空记忆：删除整份文档，返回是否已删除。 */
export const clearMemory = async (): Promise<void> => {
  resetNotice()
  generationController?.abort()
  set({ doc: null })
  await db.deleteMemory().catch(db.reportStorageError('clear memory'))
}

export const memorySize = () => memoryStats(get().doc)

export const exportMemory = (): { name: string; blob: Blob } | null => {
  const { doc } = get()
  if (!doc) {
    return null
  }
  const date = new Date()
  const stamp = `${date.getFullYear()}${String(date.getMonth() + 1).padStart(2, '0')}${String(
    date.getDate()
  ).padStart(2, '0')}`
  return {
    name: `aris-chat-memory-${stamp}.json`,
    blob: new Blob([JSON.stringify(doc, null, 2)], { type: 'application/json' }),
  }
}

/** 导入记忆 JSON（也接受导出文件里带一层 memory 字段的写法）；失败时抛出可展示的错误。 */
export const importMemory = async (text: string): Promise<number> => {
  let value: unknown
  try {
    value = JSON.parse(text) as unknown
  } catch {
    throw new Error('invalid JSON')
  }
  if (typeof value === 'object' && value !== null && 'memory' in value) {
    value = (value as { memory: unknown }).memory
  }
  const doc = normalizeMemoryDoc(value)
  if (!doc) {
    throw new Error('invalid memory document')
  }
  resetNotice()
  const next: MemoryDoc = {
    ...doc,
    version: MEMORY_VERSION,
    enabled: true,
    updatedAt: Date.now(),
  }
  commitDoc(next)
  await persistQueue
  return next.items.length
}

export type GenerationProgress = { done: number; total: number }

export type GenerationResult = {
  /** 实际分析了多少条有内容的会话 */
  sessions: number
  /** 发出的请求数 */
  requests: number
}

/** 初始生成的批大小：一次请求分析 8 个会话，兼顾费用与画像连贯性 */
const INITIAL_BATCH = 8
const DIGEST_TOTAL_CHARS = 700

const digestMessages = (session: Session): string => {
  const questions = session.messages
    .filter((message) => message.role === 'user')
    .map((message) => (message.role === 'user' ? message.content.trim() : ''))
    .filter((text) => text !== '')
  if (questions.length === 0) {
    return ''
  }
  const picked =
    questions.length <= 6 ? questions : [...questions.slice(0, 3), ...questions.slice(-3)]
  let total = 0
  const lines: string[] = []
  for (const question of picked) {
    const slice = question.length > 220 ? `${question.slice(0, 219)}…` : question
    if (total + slice.length > DIGEST_TOTAL_CHARS) {
      break
    }
    lines.push(slice)
    total += slice.length
  }
  return lines.join('\n---\n')
}

const loadDigests = async (): Promise<SessionDigest[]> => {
  const summaries: SessionSummary[] = await db.loadSessionSummaries()
  const digests: SessionDigest[] = []
  for (const summary of summaries) {
    const session = await db.loadSession(summary.id)
    if (!session) {
      continue
    }
    const text = digestMessages(session)
    if (text !== '') {
      digests.push({ title: session.title || summary.title, text })
    }
  }
  return digests
}

/** 设置页展示「将分析 N 个会话、预计 M 次请求」用；按会话列表估算上界。 */
export const estimateInitialGeneration = async (): Promise<{
  sessions: number
  requests: number
}> => {
  const summaries = await db.loadSessionSummaries()
  return {
    sessions: summaries.length,
    requests: Math.max(1, Math.ceil(summaries.length / INITIAL_BATCH)),
  }
}

/**
 * 用现有会话生成初始记忆：分批请求，每批完成立即落盘，可随时取消并保留已完成部分。
 * 使用开始时的当前提供商；中途切换提供商不影响本次任务。
 */
export const generateInitialMemory = (): Promise<GenerationResult> => {
  if (generationTask) {
    return generationTask
  }
  const run = (async (): Promise<GenerationResult> => {
    const doc = get().doc
    if (!doc?.enabled) {
      throw new Error('Memory is not enabled')
    }
    const provider = getActiveProvider()
    // 同一批任务的所有补全共用一个会话 ID，满足要求会话 ID 的端点
    const taskSessionId = provider.sessionIdCompat ? createId() : undefined
    const digests = await loadDigests()
    if (digests.length === 0) {
      return { sessions: 0, requests: 0 }
    }
    const total = Math.ceil(digests.length / INITIAL_BATCH)
    const controller = new AbortController()
    generationController = controller
    set({ generating: { done: 0, total } })
    let done = 0
    let sessions = 0
    try {
      for (let index = 0; index < digests.length; index += INITIAL_BATCH) {
        if (controller.signal.aborted) {
          throw getAbortReason(controller.signal)
        }
        const batch = digests.slice(index, index + INITIAL_BATCH)
        sessions += batch.length
        const latest = get().doc
        if (!latest?.enabled) {
          break
        }
        const text = await requestCompletion(
          provider,
          {
            system: INITIAL_SYSTEM,
            user: buildInitialUser(formatMemoryForPrompt(latest), batch),
            maxTokens: 1200,
          },
          controller.signal,
          taskSessionId
        )
        const ops = parseMemoryOps(text)
        if (ops) {
          const current = get().doc
          if (current?.enabled) {
            const result = applyMemoryOps(current, ops, { origin: 'initial', now: Date.now() })
            if (result.write) {
              commitDoc({
                ...result.doc,
                generatedAt: Date.now(),
              })
              await persistQueue
            }
          }
        }
        done += 1
        set({ generating: { done, total } })
      }
      if (!controller.signal.aborted) {
        const current = get().doc
        if (current) {
          commitDoc({ ...current, generatedAt: Date.now(), updatedAt: Date.now() })
          await persistQueue
        }
      }
      return { sessions, requests: total }
    } finally {
      if (generationController === controller) {
        generationController = null
        set({ generating: null })
      }
    }
  })()
  generationTask = run.finally(() => {
    generationTask = null
  })
  return generationTask
}

export const cancelInitialGeneration = () => {
  generationController?.abort()
}

export type ExtractionInput = {
  provider: Provider
  sessionId: string
  sessionTitle: string
  question: string
  answer: string
  signal: AbortSignal
}

/**
 * 回答结束后整理记忆：一次轻量补全，模型返回 JSON 操作，应用到最新文档。
 * 返回实际发生的变更；没有值得记录的内容或失败时返回 null（调用方静默处理）。
 */
export const runMemoryExtraction = async ({
  provider,
  sessionId,
  sessionTitle,
  question,
  answer,
  signal,
}: ExtractionInput): Promise<MemoryWriteSnapshot | null> => {
  if (!isAutoExtractEnabled()) {
    return null
  }
  const trimmedQuestion = question.trim().slice(0, EXTRACTION_QUESTION_CHARS)
  const trimmedAnswer = answer.trim().slice(0, EXTRACTION_ANSWER_CHARS)
  if (trimmedQuestion === '' || trimmedAnswer === '') {
    return null
  }
  const current = get().doc
  if (!current) {
    return null
  }
  let text: string
  try {
    text = await requestCompletion(
      provider,
      {
        system: EXTRACTION_SYSTEM,
        user: buildExtractionUser({
          question: trimmedQuestion,
          answer: trimmedAnswer,
          sessionTitle,
          memory: formatMemoryForPrompt(current),
        }),
      },
      signal,
      sessionId
    )
  } catch (error) {
    if (signal.aborted) {
      return null
    }
    notifyOnce({ key: 'memoryExtractFailed' })
    db.reportStorageError('memory extraction')(error)
    return null
  }
  const ops = parseMemoryOps(text)
  if (!ops) {
    return null
  }
  // 整理期间用户可能改过记忆或关掉了功能：以最新文档为准
  const latest = get().doc
  if (!latest?.enabled) {
    return null
  }
  const result = applyMemoryOps(latest, ops, {
    origin: 'auto',
    sessionId,
    sessionTitle,
    now: Date.now(),
  })
  if (!result.write) {
    return null
  }
  commitDoc(result.doc)
  await persistQueue
  return result.write
}

/** 依据现有条目重写画像，不重新分析历史会话。 */
export const regenerateProfile = async (signal: AbortSignal): Promise<boolean> => {
  const current = get().doc
  if (!current) {
    return false
  }
  const provider = getActiveProvider()
  const taskSessionId = provider.sessionIdCompat ? createId() : undefined
  let text: string
  try {
    text = await requestCompletion(
      provider,
      { system: PROFILE_SYSTEM, user: buildProfileUser(current), maxTokens: 800 },
      signal,
      taskSessionId
    )
  } catch (error) {
    if (signal.aborted) {
      throw error
    }
    db.reportStorageError('regenerate memory profile')(error)
    return false
  }
  const ops = parseMemoryOps(text)
  const profile =
    typeof ops?.profile === 'string' ? clampText(ops.profile, MEMORY_LIMITS.profile) : ''
  if (profile === '') {
    return false
  }
  const latest = get().doc
  if (!latest) {
    return false
  }
  commitDoc({ ...latest, profile, updatedAt: Date.now() })
  await persistQueue
  return true
}
