/**
 * LIKE 模式里的通配符按字面量匹配：用户输入 % 或 _ 时不该被当成通配符。
 * 反斜杠本身也要转义，顺序因此是「先转义自己再转义通配符」。
 */
export const likePattern = (query: string): string =>
  `%${query.replace(/[\\%_]/g, (char) => `\\${char}`)}%`

/**
 * 标题与正文一起搜，按最近更新倒序。
 * SQLite 与 D1 共用这一条：data 列是整份会话 JSON，正文匹配靠 LIKE 扫描，
 * 个人规模的会话量下足够快；命中位置与片段由 core/search.ts 再解析。
 */
export const SEARCH_SESSIONS_SQL = `
SELECT id, title, updated_at AS updatedAt, data
FROM sessions
WHERE title LIKE ? ESCAPE '\\' OR data LIKE ? ESCAPE '\\'
ORDER BY updated_at DESC
LIMIT ?
`
