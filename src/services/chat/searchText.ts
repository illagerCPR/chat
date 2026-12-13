import type { Session } from './types.js'
import type { SessionSearchHit } from './storage/types.js'

/** 片段展示长度：命中词前后各留一段，太长会撑破列表行 */
const SNIPPET_BEFORE = 26
const SNIPPET_AFTER = 90

/** 连续空白压成单个空格，片段才能在一行内展示 */
const normalize = (text: string): string => text.replace(/\s+/g, ' ').trim()

/**
 * 会话里参与搜索的正文：用户消息取 content，助手消息只取文本块。
 * 思考块与工具块不算对话内容，和界面上「能搜到的文字」保持一致。
 *
 * 服务端有一份等价实现（server/core/search.ts），因为 server/ 不能引用 src/；
 * 两边改规则时要一起改。
 */
const collectSessionTexts = (session: Session): string[] => {
  const texts: string[] = []
  for (const message of session.messages) {
    if (message.role === 'user') {
      texts.push(message.content)
      continue
    }
    for (const block of message.blocks) {
      if (block.type === 'text') {
        texts.push(block.text)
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

/** 把一条完整会话变成搜索结果；没有命中时返回 null。 */
export const buildSessionSearchHit = (query: string, session: Session): SessionSearchHit | null => {
  const texts = collectSessionTexts(session)
  const lowerQuery = query.toLowerCase()
  const matchedTitle = session.title.toLowerCase().includes(lowerQuery)
  const matchedBody = texts.some((text) => text.toLowerCase().includes(lowerQuery))
  if (!matchedTitle && !matchedBody) {
    return null
  }
  return {
    id: session.id,
    title: session.title,
    updatedAt: session.updatedAt,
    snippet: makeSnippet(texts, query),
    matchedTitle,
  }
}
