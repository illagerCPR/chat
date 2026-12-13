import type { SessionSearchHit } from '../store/types.ts'

/** 片段展示长度：命中词前后各留一段，太长会撑破列表行 */
const SNIPPET_BEFORE = 26
const SNIPPET_AFTER = 90

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** 连续空白压成单个空格，片段才能在一行内展示 */
const normalize = (text: string): string => text.replace(/\s+/g, ' ').trim()

/**
 * 会话 JSON 里参与搜索的正文：用户消息取 content，助手消息只取文本块。
 * 思考块与工具块不算对话内容，和界面上「能搜到的文字」保持一致。
 */
const collectMessageTexts = (session: unknown): string[] => {
  if (!isRecord(session) || !Array.isArray(session.messages)) {
    return []
  }
  const texts: string[] = []
  for (const message of session.messages) {
    if (!isRecord(message)) {
      continue
    }
    if (message.role === 'user' && typeof message.content === 'string') {
      texts.push(message.content)
      continue
    }
    if (message.role === 'assistant' && Array.isArray(message.blocks)) {
      for (const block of message.blocks) {
        if (isRecord(block) && block.type === 'text' && typeof block.text === 'string') {
          texts.push(block.text)
        }
      }
    }
  }
  return texts
}

/** 命中位置的上下文；没有命中正文时退回最后一条消息的开头，给标题命中提供内容预览。 */
const makeSnippet = (texts: string[], needle: string): string => {
  const lowerNeedle = needle.toLowerCase()
  for (const text of texts) {
    const index = text.toLowerCase().indexOf(lowerNeedle)
    if (index === -1) {
      continue
    }
    const start = Math.max(0, index - SNIPPET_BEFORE)
    const end = Math.min(text.length, index + needle.length + SNIPPET_AFTER)
    return `${start > 0 ? '…' : ''}${normalize(text.slice(start, end))}${end < text.length ? '…' : ''}`
  }
  // 标题命中：用最后一条消息开头做上下文，用户凭它判断是不是要找的对话
  for (let index = texts.length - 1; index >= 0; index -= 1) {
    const text = normalize(texts[index] ?? '')
    if (text !== '') {
      return text.length > SNIPPET_BEFORE + SNIPPET_AFTER
        ? `${text.slice(0, SNIPPET_BEFORE + SNIPPET_AFTER)}…`
        : text
    }
  }
  return ''
}

/**
 * 把数据库里的一行会话变成搜索结果。SQL 已经用 LIKE 做过一次筛选，
 * 这里负责解析正文、判断命中位置并截出展示片段；正文 JSON 损坏时返回 null。
 */
export const buildSearchHit = (
  query: string,
  row: { id: string; title: string; updatedAt: number; data: string }
): SessionSearchHit | null => {
  let session: unknown
  try {
    session = JSON.parse(row.data)
  } catch {
    return null
  }
  const texts = collectMessageTexts(session)
  const matchedTitle = row.title.toLowerCase().includes(query.toLowerCase())
  const matchedBody = texts.some((text) => text.toLowerCase().includes(query.toLowerCase()))
  if (!matchedTitle && !matchedBody) {
    // SQL 的 LIKE 与 JS 的大小写折叠在少数语言上并不一致，这里以实际匹配为准
    return null
  }
  return {
    id: row.id,
    title: row.title,
    updatedAt: row.updatedAt,
    snippet: makeSnippet(texts, query),
    matchedTitle,
  }
}
