import { HttpError } from './errors.ts'

/** 暂存提交方式：replace 覆盖全部会话，append 并入现有数据。 */
export type StagingCommitMode = 'replace' | 'append'

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const isTimestamp = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value)

/** 归档导入的 id 来自外部文件，只接受能安全放进 URL 与数据库键的片段。 */
const ID_PATTERN = /^[^/\\]{1,255}$/

const hasControlCharacter = (value: string): boolean => {
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0
    if (code < 0x20 || code === 0x7f) {
      return true
    }
  }
  return false
}

export const parseId = (segment: string | undefined): string => {
  if (segment === undefined || segment === '') {
    throw new HttpError(400, 'Missing resource id')
  }
  let id: string
  try {
    id = decodeURIComponent(segment)
  } catch {
    throw new HttpError(400, 'Malformed resource id')
  }
  if (!ID_PATTERN.test(id) || id === '.' || id === '..' || hasControlCharacter(id)) {
    throw new HttpError(400, 'Invalid resource id')
  }
  return id
}

/**
 * 校验会话 JSON 的骨架：正文由前端与历史导入共同保证，
 * 这里只挡住会让数据库列或列表出现废数据的情况。
 */
export type SessionInput = {
  id: string
  title: string
  createdAt: number
  updatedAt: number
  json: string
  fileIds: string[]
}

export const parseSessionInput = (value: unknown): SessionInput => {
  if (!isRecord(value)) {
    throw new HttpError(400, 'Session must be a JSON object')
  }
  const { id, title, createdAt, updatedAt, messages } = value
  if (typeof id !== 'string' || id === '') {
    throw new HttpError(400, 'Session id is missing')
  }
  if (typeof title !== 'string') {
    throw new HttpError(400, 'Session title must be a string')
  }
  if (!isTimestamp(createdAt) || !isTimestamp(updatedAt)) {
    throw new HttpError(400, 'Session timestamps must be finite numbers')
  }
  if (!Array.isArray(messages)) {
    throw new HttpError(400, 'Session messages must be an array')
  }
  const fileIds = new Set<string>()
  for (const message of messages) {
    if (!isRecord(message) || message.role !== 'user' || !Array.isArray(message.files)) {
      continue
    }
    for (const file of message.files) {
      if (isRecord(file) && typeof file.id === 'string' && file.id !== '') {
        fileIds.add(file.id)
      }
    }
  }
  return { id, title, createdAt, updatedAt, json: JSON.stringify(value), fileIds: [...fileIds] }
}

/**
 * 记忆文档的骨架校验：正文（画像、条目）由前端保证，这里只挡住会让数据库存进废数据的情况。
 * 版本号不对时拒绝写入，避免新客户端把未来格式写进旧服务端。
 */
export const parseMemoryInput = (value: unknown): string => {
  if (!isRecord(value)) {
    throw new HttpError(400, 'Memory must be a JSON object')
  }
  if (value.version !== 1) {
    throw new HttpError(400, 'Unsupported memory document version')
  }
  if (typeof value.enabled !== 'boolean') {
    throw new HttpError(400, 'Memory enabled flag must be a boolean')
  }
  if (typeof value.profile !== 'string') {
    throw new HttpError(400, 'Memory profile must be a string')
  }
  if (!Array.isArray(value.items)) {
    throw new HttpError(400, 'Memory items must be an array')
  }
  return JSON.stringify(value)
}

export const parseTitleUpdate = (value: unknown): string => {
  if (!isRecord(value) || typeof value.title !== 'string') {
    throw new HttpError(400, 'Rename request must contain a title string')
  }
  return value.title
}

export const parseFileTypesUpdate = (value: unknown): Map<string, string> => {
  if (!isRecord(value) || !isRecord(value.types)) {
    throw new HttpError(400, 'File type update must contain a types object')
  }
  const types = new Map<string, string>()
  for (const [id, type] of Object.entries(value.types)) {
    if (typeof type !== 'string') {
      throw new HttpError(400, `File type for ${id} must be a string`)
    }
    types.set(id, type)
  }
  return types
}

/** 会话正文里每处附件引用都换成本次识别出的 MIME；导入时补全图片类型用。 */
export const retypeSessionJson = (
  json: string,
  types: ReadonlyMap<string, string>
): string | null => {
  const session = JSON.parse(json) as unknown
  if (!isRecord(session) || !Array.isArray(session.messages)) {
    return null
  }
  let changed = false
  for (const message of session.messages) {
    if (!isRecord(message) || message.role !== 'user' || !Array.isArray(message.files)) {
      continue
    }
    for (const file of message.files) {
      if (!isRecord(file) || typeof file.id !== 'string') {
        continue
      }
      const type = types.get(file.id) ?? ''
      if (file.mimeType !== type) {
        file.mimeType = type
        changed = true
      }
    }
  }
  return changed ? JSON.stringify(session) : null
}

/** 用同样规则重命名正文里的标题，让列表列与 JSON 两个视图保持一致。 */
export const retitleSessionJson = (json: string, title: string): string | null => {
  const session = JSON.parse(json) as unknown
  if (!isRecord(session)) {
    return null
  }
  session.title = title
  return JSON.stringify(session)
}

/** 暂存提交方式：缺省按覆盖处理，与旧版客户端保持一致。 */
export const parseStagingCommitMode = (mode: string | null): StagingCommitMode => {
  if (mode === null || mode === 'replace') {
    return 'replace'
  }
  if (mode === 'append') {
    return 'append'
  }
  throw new HttpError(400, 'Unsupported staging commit mode')
}

/** 搜索关键词上限；个人规模下再长也没有实际意义，还能挡住整段正文当查询 */
const MAX_SEARCH_QUERY_LENGTH = 80
/** 搜索结果的默认条数与上限，前端面板一屏放不下更多 */
const DEFAULT_SEARCH_LIMIT = 20
const MAX_SEARCH_LIMIT = 50

/** 搜索关键词：去掉首尾空白后 1–80 个字符，不接受控制字符。 */
export const parseSearchQuery = (value: string | null): string => {
  const query = (value ?? '').trim()
  if (query === '') {
    throw new HttpError(400, 'Search query is required')
  }
  if (query.length > MAX_SEARCH_QUERY_LENGTH) {
    throw new HttpError(400, 'Search query is too long')
  }
  if (hasControlCharacter(query)) {
    throw new HttpError(400, 'Search query contains control characters')
  }
  return query
}

/** 结果条数：缺省 20，允许 1–50。 */
export const parseSearchLimit = (value: string | null): number => {
  if (value === null || value === '') {
    return DEFAULT_SEARCH_LIMIT
  }
  const limit = Number(value)
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_SEARCH_LIMIT) {
    throw new HttpError(400, 'Invalid search limit')
  }
  return limit
}
