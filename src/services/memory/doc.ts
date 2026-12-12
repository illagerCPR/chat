import { translate } from '../../i18n/index.js'
import { createId } from '../../utils/id.js'
import {
  MEMORY_KINDS,
  MEMORY_LIMITS,
  MEMORY_VERSION,
  isMemoryKind,
  type MemoryDoc,
  type MemoryItem,
  type MemoryKind,
  type MemoryOps,
  type MemoryReadSnapshot,
  type MemoryWriteSnapshot,
} from './types.js'

/**
 * 记忆文档的纯函数：规范化、条目操作、注入选择。
 * 这里不碰网络与存储，便于单独验证和复用（导入、模型输出解析都走同一套规则）。
 */

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const asFiniteNumber = (value: unknown, fallback: number): number =>
  typeof value === 'number' && Number.isFinite(value) ? value : fallback

/** 统一空白与控制字符，保证「同一句话」在去重时能对上。 */
export const normalizeContent = (value: string): string =>
  value
    .replace(/\p{Cc}/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()

export const clampText = (value: string, limit: number): string => {
  const text = normalizeContent(value)
  return text.length > limit ? `${text.slice(0, limit - 1).trimEnd()}…` : text
}

/** 去重时忽略大小写、末尾标点与空白。 */
const dedupeKey = (value: string): string =>
  normalizeContent(value)
    .toLowerCase()
    .replace(/[。！？!?；;，,、.：:]+$/g, '')
    .trim()

export const emptyMemoryDoc = (now = Date.now()): MemoryDoc => ({
  version: MEMORY_VERSION,
  enabled: true,
  autoExtract: true,
  profile: '',
  items: [],
  createdAt: now,
  updatedAt: now,
})

const normalizeKind = (value: unknown): MemoryKind => (isMemoryKind(value) ? value : 'fact')

const normalizeOrigin = (value: unknown): MemoryItem['origin'] =>
  value === 'initial' || value === 'manual' ? value : 'auto'

const normalizeItem = (value: unknown, now: number): MemoryItem | null => {
  if (!isRecord(value)) {
    return null
  }
  const content =
    typeof value.content === 'string' ? clampText(value.content, MEMORY_LIMITS.item) : ''
  if (content === '') {
    return null
  }
  const createdAt = asFiniteNumber(value.createdAt, now)
  return {
    id: typeof value.id === 'string' && value.id !== '' ? value.id : createId(),
    kind: normalizeKind(value.kind),
    content,
    createdAt,
    updatedAt: asFiniteNumber(value.updatedAt, createdAt),
    ...(typeof value.sourceSessionId === 'string' && value.sourceSessionId !== ''
      ? { sourceSessionId: value.sourceSessionId }
      : {}),
    ...(typeof value.sourceTitle === 'string' && value.sourceTitle !== ''
      ? { sourceTitle: clampText(value.sourceTitle, 80) }
      : {}),
    origin: normalizeOrigin(value.origin),
  }
}

/** 条目过多时丢掉最旧的 fact/preference，保留 instruction 与最近添加的内容。 */
const capItems = (items: MemoryItem[]): MemoryItem[] => {
  if (items.length <= MEMORY_LIMITS.items) {
    return items
  }
  const sorted = [...items].sort((a, b) => {
    const weight = (item: MemoryItem) => (item.kind === 'instruction' ? 1 : 0)
    return weight(a) - weight(b) || a.createdAt - b.createdAt
  })
  const drop = new Set(sorted.slice(0, items.length - MEMORY_LIMITS.items).map((item) => item.id))
  return items.filter((item) => !drop.has(item.id))
}

/** 从任意 JSON 读出记忆文档；结构不对时返回 null（调用方按「没有记忆」处理）。 */
export const normalizeMemoryDoc = (value: unknown, now = Date.now()): MemoryDoc | null => {
  if (!isRecord(value)) {
    return null
  }
  // 版本比当前高：拒绝加载，避免旧客户端把新格式写坏
  if (typeof value.version === 'number' && value.version > MEMORY_VERSION) {
    return null
  }
  const items = Array.isArray(value.items)
    ? value.items.flatMap((item) => normalizeItem(item, now) ?? [])
    : []
  const createdAt = asFiniteNumber(value.createdAt, now)
  return {
    version: MEMORY_VERSION,
    enabled: value.enabled !== false,
    autoExtract: value.autoExtract !== false,
    profile:
      typeof value.profile === 'string' ? clampText(value.profile, MEMORY_LIMITS.profile) : '',
    items: capItems(items),
    createdAt,
    updatedAt: asFiniteNumber(value.updatedAt, createdAt),
    ...(typeof value.generatedAt === 'number' && Number.isFinite(value.generatedAt)
      ? { generatedAt: value.generatedAt }
      : {}),
  }
}

export type ApplyMemoryMeta = {
  now?: number
  origin?: MemoryItem['origin']
  sessionId?: string
  sessionTitle?: string
}

export type ApplyMemoryResult = {
  doc: MemoryDoc
  /** 实际发生的变更；没有任何变更时为 null */
  write: MemoryWriteSnapshot | null
}

/**
 * 把模型整理出的操作合并进文档：
 * - 画像整体替换（模型给的是合并后的完整画像）；
 * - 新增去重、修改按 id、删除按 id；
 * - 单轮新增有上限，总量超限时丢最旧的普通条目。
 */
export const applyMemoryOps = (
  doc: MemoryDoc,
  ops: MemoryOps,
  meta: ApplyMemoryMeta = {}
): ApplyMemoryResult => {
  const now = meta.now ?? Date.now()
  const origin = meta.origin ?? 'auto'
  const items = doc.items.map((item) => ({ ...item }))
  const write: MemoryWriteSnapshot = { profileUpdated: false, added: [], updated: [], removed: [] }

  let profile = doc.profile
  if (typeof ops.profile === 'string') {
    const next = clampText(ops.profile, MEMORY_LIMITS.profile)
    if (next !== '' && next !== doc.profile) {
      profile = next
      write.profileUpdated = true
    }
  }

  const addItem = (kind: MemoryKind, content: string) => {
    const text = clampText(content, MEMORY_LIMITS.item)
    if (text === '') {
      return
    }
    const key = dedupeKey(text)
    if (items.some((item) => dedupeKey(item.content) === key)) {
      return
    }
    if (write.added.length >= MEMORY_LIMITS.addsPerTurn) {
      return
    }
    items.push({
      id: createId(),
      kind,
      content: text,
      createdAt: now,
      updatedAt: now,
      origin,
      ...(meta.sessionId ? { sourceSessionId: meta.sessionId } : {}),
      ...(meta.sessionTitle ? { sourceTitle: clampText(meta.sessionTitle, 80) } : {}),
    })
    write.added.push({ kind, content: text })
  }

  for (const entry of Array.isArray(ops.add) ? ops.add : []) {
    if (!isRecord(entry) || typeof entry.content !== 'string') {
      continue
    }
    addItem(normalizeKind(entry.kind), entry.content)
  }

  for (const entry of Array.isArray(ops.update) ? ops.update : []) {
    if (!isRecord(entry) || typeof entry.id !== 'string' || typeof entry.content !== 'string') {
      continue
    }
    const index = items.findIndex((item) => item.id === entry.id)
    const text = clampText(entry.content, MEMORY_LIMITS.item)
    if (text === '') {
      continue
    }
    if (index === -1) {
      // 模型引用了不存在的 id：按新增处理，不让信息丢掉
      addItem(normalizeKind(entry.kind), text)
      continue
    }
    const current = items[index]
    if (
      current.content === text &&
      (entry.kind === undefined || current.kind === normalizeKind(entry.kind))
    ) {
      continue
    }
    items[index] = {
      ...current,
      content: text,
      kind: entry.kind === undefined ? current.kind : normalizeKind(entry.kind),
      updatedAt: now,
    }
    write.updated.push({ kind: items[index].kind, content: text })
  }

  for (const value of Array.isArray(ops.remove) ? ops.remove : []) {
    if (typeof value !== 'string') {
      continue
    }
    const index = items.findIndex((item) => item.id === value)
    if (index === -1) {
      continue
    }
    const [removed] = items.splice(index, 1)
    if (removed) {
      write.removed.push({ kind: removed.kind, content: removed.content })
    }
  }

  const changed =
    write.profileUpdated ||
    write.added.length > 0 ||
    write.updated.length > 0 ||
    write.removed.length > 0
  return {
    doc: {
      ...doc,
      profile,
      items: capItems(items),
      updatedAt: changed ? now : doc.updatedAt,
    },
    write: changed ? write : null,
  }
}

export const memoryKindLabel = (kind: MemoryKind): string =>
  translate(
    kind === 'preference'
      ? 'memoryKindPreference'
      : kind === 'project'
        ? 'memoryKindProject'
        : kind === 'instruction'
          ? 'memoryKindInstruction'
          : 'memoryKindFact'
  )

/** 供模型使用的记忆清单：带 id，方便 update/remove 精确引用。 */
export const formatMemoryForPrompt = (doc: MemoryDoc): string => {
  const parts: string[] = []
  parts.push(
    doc.profile.trim() === '' ? '【现有画像】\n（还没有画像）' : `【现有画像】\n${doc.profile}`
  )
  if (doc.items.length === 0) {
    parts.push('【现有条目】\n（还没有条目）')
  } else {
    parts.push(
      `【现有条目】\n${doc.items
        .slice(0, 60)
        .map((item) => `- ${item.id}｜${item.kind}｜${item.content}`)
        .join('\n')}`
    )
  }
  return parts.join('\n\n')
}

/** 把问题切成用于匹配的词元：英文/数字按词，中文按相邻两字。 */
const questionTokens = (question: string): Set<string> => {
  const tokens = new Set<string>()
  const text = question.toLowerCase()
  for (const word of text.match(/[a-z0-9][a-z0-9._+-]{1,}/g) ?? []) {
    tokens.add(word)
  }
  for (const run of text.match(/[\u4e00-\u9fff]+/g) ?? []) {
    for (let index = 0; index + 2 <= run.length; index += 1) {
      tokens.add(run.slice(index, index + 2))
    }
  }
  return tokens
}

const kindWeight = (kind: MemoryKind): number =>
  kind === 'instruction' ? 3 : kind === 'preference' ? 2 : kind === 'project' ? 1.5 : 1

/** 选出本轮注入的条目：问题相关度 + 类型权重 + 时间新鲜度。 */
export const selectMemoryItems = (doc: MemoryDoc, question: string): MemoryItem[] => {
  if (doc.items.length === 0) {
    return []
  }
  if (doc.items.length <= MEMORY_LIMITS.injectItems) {
    return doc.items
  }
  const tokens = questionTokens(question)
  const newest = Math.max(...doc.items.map((item) => item.updatedAt || item.createdAt))
  const scored = doc.items.map((item) => {
    const content = item.content.toLowerCase()
    let hits = 0
    for (const token of tokens) {
      if (content.includes(token)) {
        hits += 1
      }
    }
    const ageDays = Math.max(0, (Date.now() - item.updatedAt) / 86_400_000)
    const recency = Math.exp(-ageDays / 60)
    return {
      item,
      score: hits * 2 + kindWeight(item.kind) + recency + (newest === item.updatedAt ? 0.5 : 0),
    }
  })
  scored.sort((a, b) => b.score - a.score || b.item.updatedAt - a.item.updatedAt)
  return scored.slice(0, MEMORY_LIMITS.injectItems).map((entry) => entry.item)
}

export type MemoryContext = {
  /** 注入 system 的整段文字 */
  context: string
  /** 本轮实际注入的条目快照 */
  items: MemoryReadSnapshot['items']
}

/**
 * 生成注入 system 的记忆段：画像 + 选中的条目。
 * 没有任何内容时返回 null，调用方就不往请求里加东西。
 */
export const buildMemoryContext = (doc: MemoryDoc, question: string): MemoryContext | null => {
  const selected = selectMemoryItems(doc, question)
  const parts: string[] = [
    '以下是与用户相关的长期记忆（由用户授权保存，可在设置中查看和编辑；如与用户本轮要求冲突，以本轮要求为准）。',
  ]
  let budget = MEMORY_LIMITS.context - parts[0].length
  const profile = doc.profile.trim()
  if (profile !== '') {
    const text = `【用户画像】\n${profile}`
    if (text.length <= budget) {
      parts.push(text)
      budget -= text.length
    } else {
      parts.push(`【用户画像】\n${profile.slice(0, Math.max(0, budget - 8))}…`)
      budget = 0
    }
  }
  if (selected.length > 0 && budget > 40) {
    const lines: string[] = []
    for (const item of selected) {
      const line = `- [${memoryKindLabel(item.kind)}] ${item.content}`
      if (line.length + 1 > budget - 12) {
        break
      }
      lines.push(line)
      budget -= line.length + 1
    }
    if (lines.length > 0) {
      parts.push(`【相关记忆】\n${lines.join('\n')}`)
    }
  }
  if (parts.length === 1) {
    return null
  }
  return {
    context: parts.join('\n\n'),
    items: selected.map(({ id, kind, content }) => ({ id, kind, content })),
  }
}

export const memoryStats = (doc: MemoryDoc | null) => ({
  items: doc?.items.length ?? 0,
  profileChars: doc?.profile.length ?? 0,
  updatedAt: doc?.updatedAt ?? 0,
})

export const MEMORY_KIND_LIST = MEMORY_KINDS
