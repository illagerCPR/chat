import { create } from 'zustand'
import { getAbortReason, throwIfAborted } from '../../utils/abort.js'
import { createId } from '../../utils/id.js'
import { ApiError, streamMessage } from '../api/client.js'
import { streamOpenAiMessage } from '../api/openai.js'
import { streamResponsesMessage } from '../api/responses.js'
import type { CreateMessageRequest, MessageParam, MessageStreamEvent } from '../api/types.js'
import { extractFileIds, getFileErrorCode, isRetryableApiError } from '../api/errors.js'
import {
  cancelUpload,
  checkImageFileIds,
  describeUploadError,
  uploadAttachment,
  useUploads,
} from '../attachments.js'
import { refreshBalance } from '../balance.js'
import {
  getActiveProvider,
  getCapabilities,
  getProviderShape,
  anthropicSessionField,
  resolveSystemPrompt,
  type Provider,
} from '../providers.js'
import { useSettings } from '../settings.js'
import { appendBranch, getVisibleMessages, normalizeSession, selectVersion } from './branches.js'
import * as db from './db.js'
import {
  clearAllDrafts,
  clearDraft,
  clearSentDraft,
  getDraft,
  prepareDraftMessage,
} from './drafts.js'
import { createLatestReminder } from './latestReminder.js'
import {
  buildMemoryRequestContext,
  isAutoExtractEnabled,
  runMemoryExtraction,
} from '../memory/index.js'
import { notifyOfficialSearchFailed, runOfficialSearch } from './officialSearch.js'
import { createOpenAiRequest } from './openaiRequest.js'
import { createResponsesRequest } from './responsesRequest.js'
import {
  applyEvent,
  canContinueReply,
  getContextRounds,
  getReplyText,
  settleReply,
  toRequestMessages,
} from './reply.js'
import { requestSessionTitle } from './sessionTitle.js'
import {
  toSessionSummary,
  type AssistantMessage,
  type FileAttachment,
  type Message,
  type Session,
  type SessionSummary,
  type UserMessage,
} from './types.js'

/** 保留最近打开的详情；当前会话、生成中及尚未成功保存的会话不淘汰。 */
const SESSION_CACHE_LIMIT = 5
/** 安全审核固定开启，所有请求都走扩展模式 */
const SAFETY_CHECK = { level: 'high' } as const
/** 服务端判定 file_id 失效后，重新补传并重发的最多次数（不含首次请求） */
const FILE_RETRY_LIMIT = 2
/** 退避基数，第 n 次重试等待 2^n 倍；连续失败达到上限就放弃，把原始报错展示出来 */
const FILE_RETRY_BASE_DELAY = 1000

/** 阅读链接始终开启，智能搜索开关控制是否另行声明搜索工具（含边想边搜）。 */
const serverTools = (search: boolean): CreateMessageRequest['tools'] => {
  const tools: CreateMessageRequest['tools'] = [
    { type: 'deepseek_read_url', name: 'deepseek_read_url' },
  ]
  if (search) {
    tools.push({ type: 'deepseek_web_search', name: 'deepseek_web_search' })
  }
  return tools
}

/** 标准 Anthropic 接口必填的输出上限；DeepSeek 扩展接口不传 */
const ANTHROPIC_MAX_TOKENS = 8192
/** 标准 Anthropic 开启思考时的额度，按规范必须小于 max_tokens */
const ANTHROPIC_THINKING_BUDGET = 2048

/**
 * 系统提示词、记忆与官方检索的上下文合成一段 system：部分网关只认一条，用空行分隔更像同一段说明。
 * 顺序固定为「用户提示词 → 长期记忆 → 本轮检索结果」，记忆在前、检索在后，便于模型优先看本轮资料。
 * 用户把提示词清空时这里为空，请求里就不带 system。
 */
const mergeSystem = (provider: Provider, memory?: string, context?: string): string =>
  [resolveSystemPrompt(provider), memory ?? '', context ?? '']
    .filter((part) => part !== '')
    .join('\n\n')

/**
 * 按提供商能力与端点形态拼请求体：不支持的能力对应的扩展字段整个省略，避免严格校验的网关直接报错。
 * - DeepSeek 形态：系统提示词、自动标题、安全审核与 server tools 都是定制字段；
 * - 标准 Anthropic 形态：只发文档要求的字段，系统提示词、记忆与联网检索的结果一起以 system 注入。
 */
const createRequestBody = (
  provider: Provider,
  initial: AssistantMessage,
  messages: MessageParam[],
  withTitle: boolean,
  context?: string,
  memoryContext?: string,
  sessionId?: string
): CreateMessageRequest => {
  const capabilities = getCapabilities(provider)
  const model = initial.model ?? provider.model
  const system = mergeSystem(provider, memoryContext, context)
  if (getProviderShape(provider) === 'anthropic') {
    return {
      model,
      max_tokens: ANTHROPIC_MAX_TOKENS,
      ...(system !== '' ? { system } : {}),
      messages,
      ...(capabilities.thinking && initial.thinking
        ? { thinking: { type: 'enabled', budget_tokens: ANTHROPIC_THINKING_BUDGET } }
        : {}),
      ...anthropicSessionField(provider, sessionId),
    }
  }
  return {
    model,
    ...(system !== '' ? { system } : {}),
    messages,
    ...(capabilities.thinking
      ? { thinking: { type: initial.thinking ? 'enabled' : 'disabled' } }
      : {}),
    ...(capabilities.search
      ? { safety_check: SAFETY_CHECK, tools: serverTools(initial.search ?? false) }
      : {}),
    ...(withTitle && provider.builtin ? { title: { enabled: true } } : {}),
    ...anthropicSessionField(provider, sessionId),
  }
}

/** 允许自动补标题的请求；手动重命名后取消本轮标题写入，包含主动清空标题的情况。 */
const titleRequests = new Set<AbortController>()
/** 非内置提供商的自动标题请求；手动重命名或删除会话时中止，避免晚到的结果覆盖用户输入 */
const titleTasks = new Map<string, AbortController>()
/** 起名是附加动作，端点长时间无响应时不能一直占着连接 */
const TITLE_TIMEOUT_MS = 30_000

type ChatState = {
  ready: boolean
  initError: boolean
  /** 历史导入或全部删除期间锁定交互，提交成功前仍展示原有记录。 */
  importingHistory: boolean
  /** 仅列表元数据，按 updatedAt 降序；流式消息更新不会改变此数组。 */
  sessions: SessionSummary[]
  sessionCache: Record<string, Session>
  sessionLoadErrors: Record<string, boolean>
  sessionSaveErrors: Record<string, boolean>
  /** null 表示新对话（欢迎页） */
  activeId: string | null
  /** 正在生成回复的会话 */
  streaming: Record<string, AbortController>
}

export const useChatStore = create<ChatState>(() => ({
  ready: false,
  initError: false,
  importingHistory: false,
  sessions: [],
  sessionCache: {},
  sessionLoadErrors: {},
  sessionSaveErrors: {},
  activeId: null,
  streaming: {},
}))

const { getState: get, setState: set } = useChatStore

const sortSessions = (sessions: SessionSummary[]) =>
  [...sessions].sort((a, b) => b.updatedAt - a.updatedAt)

const getSession = (id: string) => {
  const cache = get().sessionCache
  return Object.hasOwn(cache, id) ? cache[id] : undefined
}

const getStreamController = (id: string) => {
  const streams = get().streaming
  return Object.hasOwn(streams, id) ? streams[id] : undefined
}

const sameSummary = (a: SessionSummary, b: SessionSummary) =>
  a.title === b.title && a.createdAt === b.createdAt && a.updatedAt === b.updatedAt

const sessionAccess = new Map<string, number>()
const unsavedSessions = new Set<string>()
/** 保存失败时保留原件，重试成功后才释放。 */
const pendingFiles = new Map<string, db.StoredFile[]>()
const deletingSessions = new Set<string>()
const deletionTasks = new Set<Promise<boolean>>()
const streamFlushes = new Map<string, () => void>()
let accessSequence = 0
let historyEpoch = 0
let initTask: Promise<void> | undefined
const sessionLoads = new Map<string, { promise: Promise<void> }>()

const touchSession = (id: string) => sessionAccess.set(id, ++accessSequence)

const trimSessionCache = () => {
  const state = get()
  const ids = Object.keys(state.sessionCache)
  if (ids.length <= SESSION_CACHE_LIMIT) {
    return
  }
  const removable = ids
    .filter(
      (id) =>
        id !== state.activeId &&
        !Object.hasOwn(state.streaming, id) &&
        !unsavedSessions.has(id) &&
        !deletingSessions.has(id)
    )
    .sort((a, b) => (sessionAccess.get(a) ?? 0) - (sessionAccess.get(b) ?? 0))
  const evicted = new Set(removable.slice(0, ids.length - SESSION_CACHE_LIMIT))
  for (const id of evicted) {
    sessionAccess.delete(id)
  }
  if (evicted.size > 0) {
    set({
      sessionCache: Object.fromEntries(
        Object.entries(state.sessionCache).filter(([id]) => !evicted.has(id))
      ),
    })
  }
}

const updateSession = (id: string, update: (session: Session) => Session) =>
  set((state) => {
    const previous = Object.hasOwn(state.sessionCache, id) ? state.sessionCache[id] : undefined
    if (!previous) {
      return state
    }
    const session = update(previous)
    if (session === previous) {
      return state
    }
    return {
      sessionCache: { ...state.sessionCache, [id]: session },
      sessions: sameSummary(previous, session)
        ? state.sessions
        : sortSessions(
            state.sessions.map((summary) =>
              summary.id === id ? toSessionSummary(session) : summary
            )
          ),
    }
  })

const updateReply = (sessionId: string, reply: AssistantMessage) =>
  updateSession(sessionId, (session) => ({
    ...session,
    messages: session.messages.map((message) =>
      message.id === reply.id
        ? { ...reply, parentId: message.parentId, selectedChildId: message.selectedChildId }
        : message
    ),
  }))

const persist = (sessionId: string) => {
  const session = getSession(sessionId)
  if (session) {
    unsavedSessions.add(sessionId)
    if (deletingSessions.has(sessionId)) {
      return
    }
    const epoch = historyEpoch
    const files = pendingFiles.get(sessionId)
    void db
      .saveSession(session, files)
      .then(() => {
        if (epoch !== historyEpoch || !getSession(sessionId)) {
          return
        }
        if (pendingFiles.get(sessionId) === files) {
          pendingFiles.delete(sessionId)
        }
        if (getSession(sessionId) === session) {
          unsavedSessions.delete(sessionId)
          set((state) => ({
            sessionSaveErrors: Object.fromEntries(
              Object.entries(state.sessionSaveErrors).filter(([id]) => id !== sessionId)
            ),
          }))
          trimSessionCache()
        }
      })
      .catch((error: unknown) => {
        db.reportStorageError('save session')(error)
        if (epoch === historyEpoch && getSession(sessionId)) {
          set((state) => ({
            sessionSaveErrors: { ...state.sessionSaveErrors, [sessionId]: true },
          }))
        }
      })
  }
}

export const retrySaveSessions = () => {
  if (!get().importingHistory) {
    unsavedSessions.forEach(persist)
  }
}

/** 离开前先合并尚未绘制的增量；隐藏期间浏览器可能暂停动画帧。 */
export const bindChatPersistence = () => {
  const save = () => {
    if (get().importingHistory) {
      return
    }
    for (const [id, flush] of streamFlushes) {
      flush()
      persist(id)
    }
    for (const id of unsavedSessions) {
      if (!streamFlushes.has(id)) {
        persist(id)
      }
    }
  }
  const onVisibilityChange = () => {
    if (document.visibilityState === 'hidden') {
      save()
    }
  }
  document.addEventListener('visibilitychange', onVisibilityChange)
  window.addEventListener('pagehide', save)
  return () => {
    document.removeEventListener('visibilitychange', onVisibilityChange)
    window.removeEventListener('pagehide', save)
  }
}

/** 按当前提供商与开关创建回复：提供商不支持的能力即使全局开关开着也不算开启。 */
const createReply = (): AssistantMessage => {
  const { thinking, search } = useSettings.getState()
  const provider = getActiveProvider()
  const capabilities = getCapabilities(provider)
  const shape = getProviderShape(provider)
  return {
    id: createId(),
    role: 'assistant',
    createdAt: Date.now(),
    model: provider.model,
    providerId: provider.id,
    thinking: thinking && capabilities.thinking,
    search: search && capabilities.search,
    // 续写依赖 assistant 预填充：OpenAI 协议不支持，Anthropic 系协议都支持
    prefix: shape === 'deepseek' || shape === 'anthropic',
    status: 'pending',
    blocks: [],
  }
}

/** 仍在生成中的回复（页面关闭或导出时未结束）按「已停止」处理 */
const settleInterrupted = (session: Session): Session => {
  if (
    !session.messages.some(
      (m) => m.role === 'assistant' && (m.status === 'pending' || m.status === 'streaming')
    )
  ) {
    return session
  }
  return {
    ...session,
    messages: session.messages.map((m) =>
      m.role === 'assistant' && (m.status === 'pending' || m.status === 'streaming')
        ? settleReply(m, 'stopped', session.updatedAt)
        : m
    ),
  }
}

export const initChat = (): Promise<void> => {
  if (get().ready) {
    return Promise.resolve()
  }
  if (initTask) {
    return initTask
  }
  const epoch = historyEpoch
  set({ initError: false })
  initTask = (async () => {
    try {
      const summaries = await db.loadSessionSummaries()
      if (epoch === historyEpoch) {
        set({ ready: true, sessions: sortSessions(summaries) })
      }
    } catch (error) {
      if (epoch === historyEpoch) {
        set({ initError: true })
        db.reportStorageError('read local sessions')(error)
      }
    } finally {
      if (epoch === historyEpoch) {
        initTask = undefined
      }
    }
  })()
  return initTask
}

/** 同一会话合并并发读取；切换只改变 activeId，旧请求不会把界面切回去。 */
const ensureSessionLoaded = (id: string): Promise<void> => {
  if (getSession(id)) {
    return Promise.resolve()
  }
  const pending = sessionLoads.get(id)
  if (pending) {
    return pending.promise
  }
  const epoch = historyEpoch
  set((state) => ({ sessionLoadErrors: { ...state.sessionLoadErrors, [id]: false } }))
  const load = { promise: Promise.resolve() }
  sessionLoads.set(id, load)
  load.promise = (async () => {
    try {
      const stored = await db.loadSession(id)
      if (epoch !== historyEpoch || sessionLoads.get(id) !== load) {
        return
      }
      const summary = get().sessions.find((session) => session.id === id)
      if (!summary) {
        return
      }
      if (!stored) {
        throw new Error(`Session ${id} is missing from local storage`)
      }
      const settled = settleInterrupted(normalizeSession(stored))
      // 读取期间可能已在列表重命名，保留最新元数据，不能让旧读取覆盖它。
      const session = sameSummary(settled, summary) ? settled : { ...settled, ...summary }
      touchSession(id)
      set((state) => ({ sessionCache: { ...state.sessionCache, [id]: session } }))
      if (session !== stored) {
        persist(id)
      }
      trimSessionCache()
    } catch (error) {
      if (epoch === historyEpoch && sessionLoads.get(id) === load) {
        set((state) => ({ sessionLoadErrors: { ...state.sessionLoadErrors, [id]: true } }))
        db.reportStorageError('read session')(error)
      }
    } finally {
      if (sessionLoads.get(id) === load) {
        sessionLoads.delete(id)
      }
    }
  })()
  return load.promise
}

/** 等所有回复的收尾（落盘）完成 */
const waitForIdle = (sessionId?: string) =>
  new Promise<void>((resolve) => {
    const isIdle = (state: ChatState) =>
      sessionId === undefined
        ? Object.keys(state.streaming).length === 0
        : !Object.hasOwn(state.streaming, sessionId)
    if (isIdle(get())) {
      resolve()
      return
    }
    const unsubscribe = useChatStore.subscribe((state) => {
      if (isIdle(state)) {
        unsubscribe()
        resolve()
      }
    })
  })

/**
 * 替换历史对话：先写入暂存，成功后原子替换旧记录；写入为空即删除全部会话与附件。
 * 期间停止生成并禁止修改会话；失败时清除暂存，保留原有记录。
 */
export const replaceHistory = async (write: () => Promise<unknown>): Promise<number> => {
  if (get().importingHistory) {
    throw new Error('History replacement is already in progress')
  }
  set({ importingHistory: true })
  try {
    for (const controller of Object.values(get().streaming)) {
      controller.abort()
    }
    // 在途的记忆整理基于旧会话内容，替换历史时一并中止
    abortMemoryTasks()
    // 已开始的单条删除先同步到内存，避免本次替换失败后列表残留已被删除的记录。
    await Promise.all(deletionTasks)
    historyEpoch += 1
    initTask = undefined
    sessionLoads.clear()
    await waitForIdle()
    await db.clearStaging()
    let summaries: SessionSummary[]
    try {
      await write()
      summaries = await db.commitStaging('replace')
    } catch (error) {
      await db.clearStaging().catch(db.reportStorageError('clear unfinished history replacement'))
      throw error
    }
    sessionAccess.clear()
    unsavedSessions.clear()
    pendingFiles.clear()
    clearAllDrafts()
    set({
      ready: true,
      initError: false,
      sessions: sortSessions(summaries),
      sessionCache: {},
      sessionLoadErrors: {},
      sessionSaveErrors: {},
      activeId: null,
    })
    return summaries.length
  } finally {
    set({ importingHistory: false })
    retrySaveSessions()
    const { activeId, ready } = get()
    // 替换失败时恢复被取消的详情读取，原有记录继续可用。
    if (activeId !== null) {
      void ensureSessionLoaded(activeId)
    } else if (!ready) {
      void initChat()
    }
  }
}

export type HistoryImportCounts = {
  /** 写入的会话数 */
  count: number
  /** 追加导入时跳过的本地已有会话数 */
  skipped: number
}

/**
 * 追加导入：把暂存并入现有会话，不打断正在生成的回复，也不重置缓存与草稿。
 * 写入暂存阶段不触碰正式数据，完成后再短暂加锁提交；失败时清空暂存，原有记录不变。
 * write 返回本次因本地已有同 ID 而跳过的会话数。
 */
export const appendHistory = async (write: () => Promise<number>): Promise<HistoryImportCounts> => {
  if (get().importingHistory) {
    throw new Error('History import is already in progress')
  }
  await db.clearStaging()
  let skipped = 0
  let summaries: SessionSummary[]
  try {
    skipped = await write()
    set({ importingHistory: true })
    try {
      summaries = await db.commitStaging('append')
    } finally {
      set({ importingHistory: false })
      retrySaveSessions()
    }
  } catch (error) {
    await db.clearStaging().catch(db.reportStorageError('clear unfinished history import'))
    throw error
  }
  set((state) => ({ sessions: sortSessions([...state.sessions, ...summaries]) }))
  return { count: summaries.length, skipped }
}

export const newChat = () => {
  if (!get().importingHistory) {
    set({ activeId: null })
    trimSessionCache()
  }
}

export const selectSession = (id: string) => {
  if (!get().importingHistory && get().sessions.some((session) => session.id === id)) {
    touchSession(id)
    set({ activeId: id })
    void ensureSessionLoaded(id)
    trimSessionCache()
  }
}

export const renameSession = (id: string, title: string) => {
  if (get().importingHistory || deletingSessions.has(id)) {
    return
  }
  const controller = getStreamController(id)
  if (controller) {
    titleRequests.delete(controller)
  }
  // 用户已经自己命名，正在路上的自动标题不能再覆盖它
  titleTasks.get(id)?.abort()
  titleTasks.delete(id)
  if (getSession(id)) {
    updateSession(id, (session) => ({ ...session, title }))
    persist(id)
  } else {
    set((state) => ({
      sessions: state.sessions.map((session) =>
        session.id === id ? { ...session, title } : session
      ),
    }))
    void db.renameSession(id, title).catch(db.reportStorageError('rename session'))
  }
}

/**
 * 写回模型起的标题。会话已不在缓存时只改摘要并落库，不为了一行标题把整段对话读回内存；
 * 用户在这期间手动改过名字的（标题非空）保持用户的选择，包含主动清空标题的情况。
 */
const applyAutoTitle = (id: string, title: string) => {
  if (get().importingHistory || deletingSessions.has(id)) {
    return
  }
  if (getSession(id)) {
    updateSession(id, (session) => (session.title ? session : { ...session, title }))
    persist(id)
    return
  }
  let changed = false
  set((state) => {
    const sessions = state.sessions.map((summary) => {
      if (summary.id !== id || summary.title !== '') {
        return summary
      }
      changed = true
      return { ...summary, title }
    })
    return changed ? { sessions } : state
  })
  if (changed) {
    void db.renameSession(id, title).catch(db.reportStorageError('rename session'))
  }
}

/**
 * 删除会话；本地原件仅在没有其他会话引用时清理。远端文件不删：导入、编辑、重新生成都会复用同一个附件，
 * 同一服务端文件可能被多个会话引用，不维护引用计数。
 */
export const removeSession = (id: string): Promise<boolean> => {
  const task = removeSessionData(id).finally(() => deletionTasks.delete(task))
  deletionTasks.add(task)
  return task
}

const removeSessionData = async (id: string): Promise<boolean> => {
  if (get().importingHistory || deletingSessions.has(id)) {
    return false
  }
  const epoch = historyEpoch
  deletingSessions.add(id)
  try {
    getStreamController(id)?.abort()
    titleTasks.get(id)?.abort()
    titleTasks.delete(id)
    abortMemoryTasks(id)
    // 等本会话的流收尾，避免删除之后又被收尾保存写回来。
    await waitForIdle(id)
    if (epoch !== historyEpoch) {
      return false
    }
    await db.deleteSession(id)
    if (epoch !== historyEpoch) {
      return true
    }
    sessionLoads.delete(id)
    sessionAccess.delete(id)
    unsavedSessions.delete(id)
    pendingFiles.delete(id)
    clearDraft(id)
    set((state) => ({
      sessions: state.sessions.filter((session) => session.id !== id),
      sessionCache: Object.fromEntries(
        Object.entries(state.sessionCache).filter(([key]) => key !== id)
      ),
      sessionLoadErrors: Object.fromEntries(
        Object.entries(state.sessionLoadErrors).filter(([key]) => key !== id)
      ),
      sessionSaveErrors: Object.fromEntries(
        Object.entries(state.sessionSaveErrors).filter(([key]) => key !== id)
      ),
      activeId: state.activeId === id ? null : state.activeId,
    }))
    return true
  } catch (error) {
    db.reportStorageError('delete session')(error)
    return false
  } finally {
    deletingSessions.delete(id)
    // 删除失败时保留会话，并保存停止生成后的最新状态。
    if (getSession(id)) {
      if (get().importingHistory) {
        unsavedSessions.add(id)
      } else {
        persist(id)
      }
    }
  }
}

export const stopReply = (sessionId: string) => getStreamController(sessionId)?.abort()

/**
 * 提交指定会话的最新草稿；null 表示新建会话。
 * 同步接收成功才清空草稿，附件原件由会话接管；保存失败仍通过保存入口重试。
 */
export const sendMessage = (targetSessionId: string | null) => {
  if (get().importingHistory || !get().ready) {
    return false
  }
  const prepared = prepareDraftMessage(getDraft(targetSessionId), useUploads.getState().tasks)
  if (!prepared) {
    return false
  }
  const { text, files } = prepared
  const now = Date.now()
  let sessionId = targetSessionId
  if (
    sessionId !== null &&
    (deletingSessions.has(sessionId) || getStreamController(sessionId) || !getSession(sessionId))
  ) {
    return false
  }
  if (sessionId === null) {
    const session: Session = {
      id: createId(),
      title: '',
      createdAt: now,
      updatedAt: now,
      messages: [],
      rootMessageId: null,
    }
    sessionId = session.id
    touchSession(session.id)
    set((state) => ({
      sessions: [toSessionSummary(session), ...state.sessions],
      sessionCache: { ...state.sessionCache, [session.id]: session },
      activeId: session.id,
    }))
  }
  const current = getSession(sessionId)
  if (!current) {
    return false
  }
  const history = getVisibleMessages(current)
  const question: UserMessage = {
    id: createId(),
    role: 'user',
    content: text,
    files: files.map(({ id, serverId, name, size, isImage, mimeType }) => ({
      id,
      serverId,
      // 草稿附件已上传成功，每张图片都在上传前检查过长边，超限的已缩小。
      imageSizeChecked: isImage,
      name,
      size,
      isImage,
      mimeType,
    })),
    createdAt: now,
  }
  const reply = createReply()
  updateSession(sessionId, (session) => ({
    ...appendBranch(session, history.at(-1)?.id ?? null, [question, reply]),
    updatedAt: now,
  }))
  if (files.length > 0) {
    pendingFiles.set(sessionId, [
      ...(pendingFiles.get(sessionId) ?? []),
      ...files.map(({ id, blob }) => ({ id, blob })),
    ])
  }
  persist(sessionId)
  clearSentDraft(targetSessionId)
  void streamReply(sessionId, reply, { history, question })
  return true
}

/** 重新生成当前路径上的回答：在原问题下新增版本，不覆盖旧回答和后续对话。 */
export const regenerateReply = (sessionId: string, messageId?: string) => {
  if (get().importingHistory || deletingSessions.has(sessionId)) {
    return
  }
  const session = getSession(sessionId)
  if (!session || getStreamController(sessionId)) {
    return
  }
  const path = getVisibleMessages(session)
  const index =
    messageId === undefined ? path.length - 1 : path.findIndex((m) => m.id === messageId)
  const question = path[index - 1]
  if (question?.role !== 'user' || path[index]?.role !== 'assistant') {
    return
  }
  const history = path.slice(0, index - 1)
  const reply = createReply()
  updateSession(sessionId, (s) => ({
    ...appendBranch(s, question.id, [reply]),
    updatedAt: Date.now(),
  }))
  persist(sessionId)
  void streamReply(sessionId, reply, { history, question })
}

/** 编辑提问后新增同父版本，保留原文件；旧问题的所有回答与后续对话仍可切回。 */
export const editMessage = (sessionId: string, messageId: string, content: string): boolean => {
  if (get().importingHistory || deletingSessions.has(sessionId)) {
    return false
  }
  const session = getSession(sessionId)
  if (!session || getStreamController(sessionId)) {
    return false
  }
  const path = getVisibleMessages(session)
  const index = path.findIndex((message) => message.id === messageId)
  const previous = path[index]
  const text = content.trim()
  if (previous?.role !== 'user' || (!text && previous.files.length === 0)) {
    return false
  }
  const question: UserMessage = {
    id: createId(),
    role: 'user',
    content: text,
    files: previous.files,
    createdAt: Date.now(),
  }
  const reply = createReply()
  updateSession(sessionId, (s) => ({
    ...appendBranch(s, path[index - 1]?.id ?? null, [question, reply]),
    updatedAt: Date.now(),
  }))
  persist(sessionId)
  void streamReply(sessionId, reply, { history: path.slice(0, index), question })
  return true
}

export const selectMessageVersion = (sessionId: string, messageId: string) => {
  if (get().importingHistory || deletingSessions.has(sessionId)) {
    return
  }
  if (getStreamController(sessionId)) {
    return
  }
  updateSession(sessionId, (session) => selectVersion(session, messageId))
  persist(sessionId)
}

/** 继续最后一条未完成的回答：保留原消息与开关，仅将新流的内容追加到原块之后。 */
export const continueReply = (sessionId: string, messageId: string) => {
  if (get().importingHistory || deletingSessions.has(sessionId)) {
    return
  }
  const session = getSession(sessionId)
  if (!session || getStreamController(sessionId)) {
    return
  }
  const path = getVisibleMessages(session)
  const question = path.at(-2)
  const previous = path.at(-1)
  if (
    question?.role !== 'user' ||
    previous?.role !== 'assistant' ||
    previous.id !== messageId ||
    !canContinueReply(previous)
  ) {
    return
  }
  const { thinking, search } = useSettings.getState()
  const provider = getActiveProvider()
  const capabilities = getCapabilities(provider)
  const reply: AssistantMessage = {
    ...previous,
    // 未记录请求配置的回复，续写时使用当前提供商与开关。
    model: previous.model ?? provider.model,
    providerId: previous.providerId ?? provider.id,
    thinking: previous.thinking ?? (thinking && capabilities.thinking),
    search: previous.search ?? (search && capabilities.search),
    status: 'pending',
    stopReason: undefined,
    stopDetails: undefined,
    error: undefined,
  }
  updateReply(sessionId, reply)
  updateSession(sessionId, (s) => ({ ...s, updatedAt: Date.now() }))
  persist(sessionId)
  void streamReply(sessionId, reply, { history: path.slice(0, -2), question, prefix: previous })
}

/** 附件补传失败后重试：保留原回答位置，重新补传并请求 */
export const retryUpload = (sessionId: string, messageId: string) => {
  if (get().importingHistory || deletingSessions.has(sessionId)) {
    return
  }
  const session = getSession(sessionId)
  if (!session || getStreamController(sessionId)) {
    return
  }
  const path = getVisibleMessages(session)
  const index = path.findIndex((message) => message.id === messageId)
  const question = path[index - 1]
  const previous = path[index]
  if (
    question?.role !== 'user' ||
    previous?.role !== 'assistant' ||
    previous.error?.kind !== 'upload'
  ) {
    return
  }
  const reply: AssistantMessage = { ...previous, status: 'pending', error: undefined }
  updateReply(sessionId, reply)
  persist(sessionId)
  void streamReply(sessionId, reply, { history: path.slice(0, index - 1), question })
}

type Request = { history: Message[]; question: UserMessage; prefix?: AssistantMessage }

/**
 * 将 serverId 写回所有引用同一附件的消息。传入 null 会清除超限旧图的 ID，触发补传。
 * 尺寸标记随有效 ID 保存，因为本地保留的是原图，刷新后可以直接复用已检查的上传副本。
 */
const saveServerIds = (sessionId: string, serverIds: ReadonlyMap<string, string | null>) => {
  if (serverIds.size === 0) {
    return
  }
  updateSession(sessionId, (session) => ({
    ...session,
    messages: session.messages.map((message) =>
      message.role === 'user' && message.files.some((file) => serverIds.has(file.id))
        ? {
            ...message,
            files: message.files.map((file) => {
              const serverId = serverIds.get(file.id)
              return serverId === undefined
                ? file
                : { ...file, serverId, imageSizeChecked: file.isImage && serverId !== null }
            }),
          }
        : message
    ),
  }))
  persist(sessionId)
}

/**
 * 附件的服务端 id：已有直接用；正在上传的等待同一任务；否则读取本地原件补传。
 * 本地也没有原件（导入的文档附件只有元数据）时返回 null，该附件只展示、不进入请求。
 */
const ensureServerId = async (apiKey: string, file: FileAttachment): Promise<string | null> => {
  if (file.serverId) {
    return file.serverId
  }
  const task = useUploads.getState().tasks[file.id]
  if (task?.status === 'done') {
    return task.serverId
  }
  const blob = await db.loadFile(file.id)
  if (!blob) {
    return null
  }
  return uploadAttachment(apiKey, file.id, blob, file.name, file.isImage)
}

/** 用会话里的最新消息替换请求快照：重传前会重置附件的 serverId，快照必须跟着更新 */
const refreshRequest = (sessionId: string, request: Request): Request => {
  const session = getSession(sessionId)
  if (!session) {
    return request
  }
  const byId = new Map(session.messages.map((message) => [message.id, message]))
  const pick = <T extends Message>(message: T): T =>
    (byId.get(message.id) as T | undefined) ?? message
  return {
    history: request.history.map(pick),
    question: pick(request.question),
    prefix: request.prefix,
  }
}

/**
 * 发送前补齐附件的 serverId。
 * - 本轮提问的附件并行补齐，任一失败则整体失败，已成功的照常写回，重试时复用成功结果；
 * - 历史轮次（仅进入上下文的）中没有 serverId 的附件，多为导入的图片：从最新的消息往前逐张补传，
 *   失败静默跳过，该附件不进入本次请求，下次发送时再试。
 */
const prepareFiles = async (sessionId: string, request: Request, signal: AbortSignal) => {
  // 只有 DeepSeek 形态有 Files API：OpenAI 兼容协议内联图片，标准 Anthropic 形态不带附件
  if (getProviderShape(getActiveProvider()) !== 'deepseek') {
    return request
  }
  const epoch = historyEpoch
  // 服务端判定 file_id 失效时会清掉会话里的 serverId，先用最新消息替换请求快照，
  // 否则快照里仍是旧 id，补传会直接复用它。
  request = refreshRequest(sessionId, request)
  const apiKey = getActiveProvider().apiKey
  const serverIds = new Map<string, string>()
  // 停止生成立即生效；上传本身不取消（输入框与其他消息可能共用同一任务），完成后照常写回 serverId
  const aborted = new Promise<never>((_, reject) => {
    signal.addEventListener('abort', () => reject(getAbortReason(signal)), { once: true })
  })
  // 旧图片超限时先清除 ID，交给下方已有的附件补传流程。
  const files = [
    ...request.question.files,
    ...getContextRounds(request.history).flatMap(([user]) => user.files),
  ]
  const checked = await Promise.race([checkImageFileIds(files, signal), aborted])
  if (checked.size > 0) {
    saveServerIds(sessionId, checked)
    request = refreshRequest(sessionId, request)
  }
  const uploads = Promise.allSettled(
    request.question.files.map(async (file) => {
      const serverId = await ensureServerId(apiKey, file)
      if (serverId && serverId !== file.serverId) {
        serverIds.set(file.id, serverId)
      }
    })
  )
  void uploads.then(() => {
    if (epoch === historyEpoch) {
      saveServerIds(sessionId, serverIds)
    }
  })
  const results = await Promise.race([uploads, aborted])
  const failed = results.find((result) => result.status === 'rejected')
  if (failed) {
    throw failed.reason
  }

  const pending = new Map<string, FileAttachment>()
  for (const [user] of getContextRounds(request.history).reverse()) {
    for (const file of user.files) {
      if (!file.serverId && !serverIds.has(file.id) && !pending.has(file.id)) {
        pending.set(file.id, file)
      }
    }
  }
  for (const file of pending.values()) {
    throwIfAborted(signal)
    try {
      const serverId = await Promise.race([ensureServerId(apiKey, file), aborted])
      if (serverId) {
        serverIds.set(file.id, serverId)
        saveServerIds(sessionId, new Map([[file.id, serverId]]))
      }
    } catch {
      throwIfAborted(signal)
    }
  }

  // 用补齐后的会话重新取历史与提问，保证请求里都是 serverId
  const session = getSession(sessionId)
  const resolve = <T extends Message>(message: T): T =>
    (session?.messages.find((m) => m.id === message.id) as T | undefined) ?? message
  return {
    history: request.history.map(resolve),
    question: resolve(request.question),
    prefix: request.prefix,
  }
}

/**
 * 读取附件原件：刚发送的附件先落内存再异步落盘，请求可能跑在写库之前，
 * 所以优先查 pendingFiles，再回落到本地存储。
 */
const loadAttachmentBlob = (sessionId: string) => async (id: string) => {
  const pendingBlob = pendingFiles.get(sessionId)?.find((file) => file.id === id)?.blob
  return pendingBlob ?? (await db.loadFile(id))
}

/** 本次请求实际会用到的服务端 file_id */
const collectServerFileIds = (request: Request): Set<string> => {
  const ids = new Set<string>()
  const add = (files: FileAttachment[]) => {
    for (const file of files) {
      if (file.serverId) {
        ids.add(file.serverId)
      }
    }
  }
  add(request.question.files)
  for (const [user] of getContextRounds(request.history)) {
    add(user.files)
  }
  return ids
}

/**
 * 服务端判定 file_id 失效时，清掉对应附件的 serverId 并丢弃旧的上传任务，
 * 下一次补齐会重新读取本地原件上传。报错里点名了 file_id 就只重置这些，
 * 没点名（如 invalid file_id）则重置本次请求用到的全部附件。
 */
const reuploadInvalidatedFiles = (sessionId: string, request: Request, error: unknown): boolean => {
  if (!(error instanceof ApiError) || !getFileErrorCode(error)) {
    return false
  }
  const mentioned = extractFileIds(error.message)
  // 重试时原始快照里还是上一轮已被清掉的 serverId，先换成会话里的最新消息
  const targets =
    mentioned.length > 0
      ? new Set(mentioned)
      : collectServerFileIds(refreshRequest(sessionId, request))
  const session = getSession(sessionId)
  if (targets.size === 0 || !session) {
    return false
  }
  const localIds: string[] = []
  const messages = session.messages.map((message) => {
    if (message.role !== 'user') {
      return message
    }
    let changed = false
    const files = message.files.map((file) => {
      if (!file.serverId || !targets.has(file.serverId)) {
        return file
      }
      localIds.push(file.id)
      changed = true
      return { ...file, serverId: null }
    })
    return changed ? { ...message, files } : message
  })
  if (localIds.length === 0) {
    return false
  }
  updateSession(sessionId, (current) => ({ ...current, messages }))
  // 上传任务里可能还留着同一个失效的 serverId，清掉后 ensureServerId 才会重新上传
  localIds.forEach(cancelUpload)
  persist(sessionId)
  return true
}

/** 重传前的退避等待；停止生成时立即返回，由调用方按已停止收尾 */
const waitForRetry = (attempt: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    function onAbort() {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(
      () => {
        signal.removeEventListener('abort', onAbort)
        resolve()
      },
      FILE_RETRY_BASE_DELAY * 2 ** attempt
    )
    signal.addEventListener('abort', onAbort, { once: true })
  })

/**
 * 官方检索预取：第三方端点不能执行 DeepSeek 的服务端搜索工具，所以先用官方 Key 检索一次。
 * 来源块挂到回复顶部照常展示，摘要交给调用方注入主请求；检索失败只弹轻提示，不拖垮回答。
 */
const runSearchPrepass = async (
  sessionId: string,
  reply: AssistantMessage,
  question: UserMessage,
  signal: AbortSignal
): Promise<{ reply: AssistantMessage; context: string | undefined }> => {
  try {
    const result = await runOfficialSearch(question.content, signal)
    if (!result) {
      return { reply, context: undefined }
    }
    // 检索块排在最前，界面上先看到来源再看到正文
    const next = { ...reply, blocks: [...result.blocks, ...reply.blocks] }
    updateReply(sessionId, next)
    persist(sessionId)
    return { reply: next, context: result.context }
  } catch (error) {
    if (signal.aborted) {
      throw error
    }
    notifyOfficialSearchFailed()
    return { reply, context: undefined }
  }
}

/**
 * 首轮回答结束后补一个标题：内置 DeepSeek 由主请求的 title 扩展字段生成，这里只处理其余形态。
 * 起名在后台进行，失败静默，会话保持「未命名对话」；用户随后手动改名会中止它。
 */
const scheduleAutoTitle = (
  sessionId: string,
  provider: Provider,
  request: Request,
  reply: AssistantMessage
) => {
  // 只有首轮才起名：后续轮次可能已经跑题，半路换个名字反而误导
  if (provider.builtin || request.history.length > 0) {
    return
  }
  // 报错或没有正文的回复不起名，名字会与内容对不上
  if (reply.status !== 'done' && reply.status !== 'stopped') {
    return
  }
  if (get().importingHistory) {
    return
  }
  const summary = get().sessions.find((session) => session.id === sessionId)
  if (!summary || summary.title !== '') {
    return
  }
  const answer = getReplyText(reply)
  if (answer.trim() === '') {
    return
  }
  const controller = new AbortController()
  titleTasks.get(sessionId)?.abort()
  titleTasks.set(sessionId, controller)
  const timer = setTimeout(() => controller.abort(), TITLE_TIMEOUT_MS)
  void requestSessionTitle(provider, request.question.content, answer, controller.signal, sessionId)
    .then((title) => {
      if (!controller.signal.aborted && title !== '') {
        applyAutoTitle(sessionId, title)
      }
    })
    .catch(() => {
      // 静默：起名失败不影响本轮对话，用户可手动重命名
    })
    .finally(() => {
      clearTimeout(timer)
      if (titleTasks.get(sessionId) === controller) {
        titleTasks.delete(sessionId)
      }
    })
}

/**
 * 回答结束后整理记忆：后台跑一次轻量请求，结果写回文档并记在回答上。
 * 用本轮实际使用的提供商；失败静默（首次轻提示），不打断对话，也不阻塞下一次发送。
 */
const memoryTasks = new Map<string, { sessionId: string; controller: AbortController }>()

const abortMemoryTasks = (sessionId?: string) => {
  for (const [replyId, task] of memoryTasks) {
    if (sessionId === undefined || task.sessionId === sessionId) {
      task.controller.abort()
      memoryTasks.delete(replyId)
    }
  }
}

const scheduleMemoryExtraction = (
  sessionId: string,
  reply: AssistantMessage,
  request: Request,
  provider: Provider
) => {
  if (!isAutoExtractEnabled() || reply.status !== 'done' || reply.stopReason === 'refusal') {
    return
  }
  const answer = getReplyText(reply)
  if (answer.trim() === '' || request.question.content.trim() === '') {
    return
  }
  memoryTasks.get(reply.id)?.controller.abort()
  const controller = new AbortController()
  memoryTasks.set(reply.id, { sessionId, controller })
  void runMemoryExtraction({
    provider,
    sessionId,
    sessionTitle: getSession(sessionId)?.title ?? '',
    question: request.question.content,
    answer,
    signal: controller.signal,
  })
    .then((write) => {
      if (!write || controller.signal.aborted) {
        return
      }
      const target = getSession(sessionId)?.messages.find((message) => message.id === reply.id)
      if (!target || target.role !== 'assistant') {
        return
      }
      updateReply(sessionId, { ...target, memoryWrite: write })
      persist(sessionId)
    })
    .catch(() => {
      // 整理是附加动作，失败不影响对话；错误已在记忆服务里记为轻提示
    })
    .finally(() => {
      if (memoryTasks.get(reply.id)?.controller === controller) {
        memoryTasks.delete(reply.id)
      }
    })
}

/**
 * 请求并消费流：先补齐附件的 serverId，再发请求；流式增量按动画帧刷新内存，完成、失败或停止后落盘。
 * 补传失败时回复记为 upload 错误，可重试。
 * 服务端判定 file_id 失效时重新补传后重发，退避重试且次数有上限，超过则按原始报错收尾。
 */
const streamReply = async (sessionId: string, initial: AssistantMessage, request: Request) => {
  const controller = new AbortController()
  // 服务端自动标题是内置 DeepSeek 的扩展字段，其他端点发不出去，改由 scheduleAutoTitle 另发请求
  if (getActiveProvider().builtin && !getSession(sessionId)?.title) {
    titleRequests.add(controller)
  }
  set((state) => ({ streaming: { ...state.streaming, [sessionId]: controller } }))
  let reply = initial
  /** 本轮实际使用的提供商：起名要发给它，而不是流结束后可能被切走的当前提供商 */
  let usedProvider: Provider | undefined
  /** 官方检索预取只做一次，重试发送时复用结果 */
  let searchContext: string | undefined
  let searched = false
  let frame = 0
  const flush = () => {
    cancelAnimationFrame(frame)
    frame = 0
    updateReply(sessionId, reply)
  }
  streamFlushes.set(sessionId, flush)
  // 记忆只取一次：本轮请求与重试共用同一份快照，历史回看时回答上也能对上是哪些条目
  const memoryContext = buildMemoryRequestContext(request.question.content)
  if (memoryContext) {
    reply = { ...reply, memoryRead: { items: memoryContext.items } }
    updateReply(sessionId, reply)
  }

  try {
    for (let attempt = 0; ; attempt += 1) {
      /** 附件补齐前出错属于上传失败，请求还没有发出 */
      let preparing = true
      let receivedContent = false
      try {
        const prepared = await prepareFiles(sessionId, request, controller.signal)
        preparing = false
        // 附件就绪后获取本轮信息；续写沿用原回答快照，重新生成的快照独立保存。
        const latestReminder = prepared.prefix
          ? prepared.prefix.latestReminder
          : createLatestReminder(useSettings.getState())
        reply = { ...reply, latestReminder }
        updateReply(sessionId, reply)
        persist(sessionId)
        const provider = getActiveProvider()
        const shape = getProviderShape(provider)
        usedProvider = provider
        let events: AsyncGenerator<MessageStreamEvent>
        if (shape === 'openai' || shape === 'responses') {
          // 与 Anthropic 协议一致：搜索只在开启时预取一次，重试复用已有结果
          if (initial.search && !searched) {
            searched = true
            const prepass = await runSearchPrepass(
              sessionId,
              reply,
              prepared.question,
              controller.signal
            )
            reply = prepass.reply
            searchContext = prepass.context
          }
          const inlineContext = {
            history: prepared.history,
            question: prepared.question,
            context: searchContext,
            memoryContext: memoryContext?.context,
            thinking: initial.thinking ?? false,
            sessionId,
          }
          if (shape === 'openai') {
            const body = await createOpenAiRequest(
              provider,
              inlineContext,
              loadAttachmentBlob(sessionId),
              controller.signal
            )
            events = streamOpenAiMessage(provider.apiKey, provider.baseUrl, body, controller.signal)
          } else {
            const body = await createResponsesRequest(
              provider,
              inlineContext,
              loadAttachmentBlob(sessionId),
              controller.signal
            )
            events = streamResponsesMessage(
              provider.apiKey,
              provider.baseUrl,
              body,
              controller.signal
            )
          }
        } else if (shape === 'anthropic') {
          // Anthropic 协议没有 Files API，附件在设置页已置灰；切换提供商后残留的附件明确报错，不静默丢弃
          if (prepared.question.files.length > 0) {
            throw new ApiError('protocol', { key: 'anthropicAttachmentUnsupported' })
          }
          if (initial.search && !searched) {
            searched = true
            const prepass = await runSearchPrepass(
              sessionId,
              reply,
              prepared.question,
              controller.signal
            )
            reply = prepass.reply
            searchContext = prepass.context
          }
          const messages = toRequestMessages(
            prepared.history,
            prepared.question,
            prepared.prefix,
            initial.thinking ?? false,
            latestReminder,
            false
          )
          events = streamMessage(
            provider.baseUrl,
            provider.apiKey,
            createRequestBody(
              provider,
              initial,
              messages,
              false,
              searchContext,
              memoryContext?.context,
              sessionId
            ),
            controller.signal,
            'anthropic',
            provider.sessionIdCompat
          )
        } else {
          const messages = toRequestMessages(
            prepared.history,
            prepared.question,
            prepared.prefix,
            initial.thinking ?? false,
            latestReminder
          )
          events = streamMessage(
            provider.baseUrl,
            provider.apiKey,
            createRequestBody(
              provider,
              initial,
              messages,
              titleRequests.has(controller),
              undefined,
              memoryContext?.context,
              sessionId
            ),
            controller.signal,
            'deepseek',
            provider.sessionIdCompat
          )
        }
        const blockIndexes = new Map<number, number>()
        for await (const event of events) {
          receivedContent ||= event.type === 'content_block_start'
          if (
            event.type === 'message_delta' &&
            (event.delta.stop_reason === 'end_turn' || event.delta.stop_reason === 'max_tokens') &&
            event.delta.title?.trim() &&
            titleRequests.has(controller) &&
            !controller.signal.aborted &&
            !get().importingHistory
          ) {
            const title = event.delta.title.trim()
            updateSession(sessionId, (session) => (session.title ? session : { ...session, title }))
            titleRequests.delete(controller)
          }
          reply = applyEvent(reply, event, Date.now(), blockIndexes)
          if (document.visibilityState === 'hidden') {
            flush()
          } else {
            frame ||= requestAnimationFrame(flush)
          }
        }
        reply = settleReply(reply, 'done', Date.now())
        break
      } catch (error) {
        if (controller.signal.aborted) {
          reply = settleReply(reply, 'stopped', Date.now())
          break
        }
        if (preparing) {
          reply = settleReply(reply, 'error', Date.now(), {
            kind: 'upload',
            message: '',
            localMessage: describeUploadError(error),
            retryable: isRetryableApiError(error),
          })
          break
        }
        // 附件失效：重新补传后重发。收到过内容块（含丢弃的客户端工具）后不自动重发。
        if (
          attempt < FILE_RETRY_LIMIT &&
          !receivedContent &&
          reuploadInvalidatedFiles(sessionId, request, error)
        ) {
          await waitForRetry(attempt, controller.signal)
          if (controller.signal.aborted) {
            reply = settleReply(reply, 'stopped', Date.now())
            break
          }
          continue
        }
        if (error instanceof ApiError && error.kind === 'interrupted' && reply.stopReason) {
          // 已收到 message_delta 的结束原因，只是缺了结尾的 message_stop
          reply = settleReply(reply, 'done', Date.now())
        } else if (error instanceof ApiError) {
          reply = settleReply(reply, 'error', Date.now(), {
            kind: error.kind,
            message: error.message,
            status: error.status,
            localMessage: error.localMessage,
          })
        } else {
          reply = settleReply(reply, 'error', Date.now(), {
            kind: 'protocol',
            message: error instanceof Error ? error.message : String(error),
          })
        }
        break
      }
    }
  } finally {
    titleRequests.delete(controller)
    streamFlushes.delete(sessionId)
    cancelAnimationFrame(frame)
    updateReply(sessionId, reply)
    set((state) => ({
      streaming: Object.fromEntries(
        Object.entries(state.streaming).filter(([id]) => id !== sessionId)
      ),
    }))
    persist(sessionId)
    if (usedProvider) {
      scheduleAutoTitle(sessionId, usedProvider, request, reply)
      scheduleMemoryExtraction(sessionId, reply, request, usedProvider)
    }
    // 一轮对话结束，余额可能已经变化；静默更新，不闪加载态也不报错
    void refreshBalance(true)
  }
}
