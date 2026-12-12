/**
 * 用户长期记忆的数据结构。
 *
 * 记忆文档整份保存（与会话同库）：一份「用户画像」正文 + 若干条原子记忆。
 * 默认关闭；开启后每轮请求把画像与相关条目注入 system，回答结束后再由模型整理一次。
 * 文档保存在 IndexedDB / SQLite / D1，三种后端存的是同一份 JSON。
 */

/** 记忆文档格式版本；结构变化时递增并补迁移。 */
export const MEMORY_VERSION = 1

export type MemoryKind = 'preference' | 'fact' | 'project' | 'instruction'

export const MEMORY_KINDS: readonly MemoryKind[] = ['preference', 'fact', 'project', 'instruction']

export const isMemoryKind = (value: unknown): value is MemoryKind =>
  typeof value === 'string' && (MEMORY_KINDS as readonly string[]).includes(value)

/** 记忆条目的来源：初始生成、每轮自动整理、用户手动添加。 */
export type MemoryOrigin = 'initial' | 'auto' | 'manual'

export type MemoryItem = {
  id: string
  kind: MemoryKind
  content: string
  createdAt: number
  updatedAt: number
  /** 初始生成时记下来源会话，便于用户在管理页核对 */
  sourceSessionId?: string
  sourceTitle?: string
  origin: MemoryOrigin
}

export type MemoryDoc = {
  version: typeof MEMORY_VERSION
  enabled: boolean
  /** 每轮回答结束后是否自动整理；关掉后仍可在管理页手动编辑 */
  autoExtract: boolean
  /** 用户画像：一段连续文字，由模型维护，用户可改 */
  profile: string
  items: MemoryItem[]
  createdAt: number
  updatedAt: number
  /** 最近一次初始生成完成的时间 */
  generatedAt?: number
}

/** 本轮的「读取」快照：注入到本轮请求的记忆条目，随回答保存，历史回看时可见。 */
export type MemoryReadSnapshot = {
  items: Pick<MemoryItem, 'id' | 'kind' | 'content'>[]
}

/** 本轮的「写入」快照：整理后实际发生的变更，展示在回答上方。 */
export type MemoryWriteSnapshot = {
  profileUpdated: boolean
  added: Pick<MemoryItem, 'kind' | 'content'>[]
  updated: Pick<MemoryItem, 'kind' | 'content'>[]
  removed: Pick<MemoryItem, 'kind' | 'content'>[]
}

/** 模型整理时输出的操作；字段全部可选，由解析层逐项校验。 */
export type MemoryOps = {
  /** 更新后的完整画像（模型负责合并旧画像） */
  profile?: string
  add?: { kind?: unknown; content?: unknown }[]
  update?: { id?: unknown; kind?: unknown; content?: unknown }[]
  remove?: unknown[]
}

export const MEMORY_LIMITS = {
  /** 画像字符上限 */
  profile: 1800,
  /** 单条记忆字符上限 */
  item: 140,
  /** 条目总数上限；超出时丢弃最旧的 fact/preference */
  items: 80,
  /** 每轮请求最多注入的条目数 */
  injectItems: 12,
  /** 注入 system 的记忆段总字符上限 */
  context: 3200,
  /** 一次整理最多新增的条目数，避免模型一次灌进太多 */
  addsPerTurn: 3,
} as const
