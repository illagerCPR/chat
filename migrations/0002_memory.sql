-- v0.6.0 的用户记忆。
--
-- 与 server/store/sqlite.ts 里的 memory 表对应：整份记忆文档（画像 + 条目）存一行 JSON，
-- id 固定为 default。记忆与会话同库，随 D1 一起备份与迁移。
--
-- 单行上限 2 MB；前端把文档限制在 256 KB 以内，接口也按这个上限拒绝过大的请求体。

CREATE TABLE IF NOT EXISTS memory (
  id TEXT PRIMARY KEY,
  data TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
