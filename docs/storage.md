# 存储

对话、附件与记忆按部署方式落在三种后端之一，前端只面对同一套 `Storage` 接口：

| 部署                | 实现                        | 数据位置                          |
| ------------------- | --------------------------- | --------------------------------- |
| 静态托管 / `file://` | `src/services/chat/storage/indexeddb.ts` | 浏览器 IndexedDB             |
| Docker 自托管        | `server/store/sqlite.ts`    | `CHAT_DATA_DIR/chat.db`（数据卷） |
| Cloudflare           | `server/store/d1.ts`        | D1 + R2                           |

启动时前端请求 `GET /api/storage`：返回 `mode: "server"` 就走存储服务，否则退回 IndexedDB。探测只做一次。

## API

服务端路由集中在 `server/core/router.ts`，Node 与 Worker 入口只负责把平台请求转成标准 `Request`。

| 方法与路径                            | 说明                                                        |
| ------------------------------------- | ----------------------------------------------------------- |
| `GET /api/storage`                    | 探测：`mode`、`backend`（sqlite / d1）、`dataDir`、`features`  |
| `GET /api/sessions`                   | 会话列表（只含 id/title/createdAt/updatedAt）                |
| `GET /api/sessions/search`            | 按关键词搜标题与正文，`q` 必填、`limit` 1–50（默认 20）      |
| `GET /api/sessions/:id`               | 整份会话 JSON，不存在时 404                                  |
| `PUT /api/sessions/:id`               | 写入整份会话（正文 + 附件引用），`id` 必须与路径一致          |
| `PATCH /api/sessions/:id`             | 只改标题                                                     |
| `DELETE /api/sessions/:id`            | 删除会话并回收无人引用的附件                                 |
| `GET /api/files/:id`                  | 附件原件（流式）                                             |
| `PUT /api/files/:id`                  | 上传附件原件（限 `CHAT_MAX_FILE_MB`）                        |
| `DELETE /api/staging`                 | 清空导入暂存                                                 |
| `PUT /api/staging/sessions/:id`       | 写入暂存会话                                                 |
| `PUT /api/staging/files/:id`          | 写入暂存附件                                                 |
| `PATCH /api/staging/file-types`       | 回填暂存附件的 MIME                                          |
| `POST /api/staging/commit?mode=`      | 提交暂存：`replace`（默认）或 `append`                        |
| `GET /api/memory`                     | 记忆文档 JSON；没有时 404                                    |
| `PUT /api/memory`                     | 整体替换记忆文档（≤ `CHAT_MAX_MEMORY_KB`，默认 512 KB）      |
| `DELETE /api/memory`                  | 删除记忆文档                                                 |

`GET /api/storage` 的 `features` 目前为 `["memory", "search"]`。旧版服务端没有这个字段，前端据此把记忆入口标记为「当前部署不支持」；没有 `search` 时对话搜索退化为只匹配标题。其余功能不受影响。

## 数据模型

SQLite 与 D1 的表结构一致（D1 见 `migrations/0001_init.sql`、`0002_memory.sql`，SQLite 见 `server/store/sqlite.ts` 的 `SCHEMA`）：

- `sessions`：`id`、`title`、`created_at`、`updated_at`、`data`（整份会话 JSON）；
- `files`：附件元数据；SQLite 多一列 `data`（BLOB），D1 的字节在 R2，键为 `files/<id>`；
- `session_files`：会话与附件的引用关系，删除会话时级联清理，附件只有在无人引用时才回收；
- `staging_sessions` / `staging_files` / `staging_session_files`：历史导入的暂存区，提交时在一个事务（SQLite）或 batch（D1）里搬运；
- `memory`：单行（`id = 'default'`），`data` 为记忆文档 JSON。

会话正文按整份 JSON 保存：前端一次读写整个会话，列表需要的元信息另列，避免把消息树拆散。

## 迁移

- SQLite：`PRAGMA user_version` 记录版本（当前 2）。启动时按版本补表，新库直接建全量；版本比镜像新时拒绝启动，提示升级镜像。
- D1：`wrangler d1 migrations apply aris-chat --remote`。`cloudflare.yml` 在每次部署前自动执行迁移，迁移必须保持向前兼容（只加表/加列）。

## 一致性与限制

- SQLite 用事务保证「会话 + 附件引用」原子；D1 用 batch。D1 没有交互式事务，读改写只出现在改名与暂存补 MIME 两处。
- 会话正文上限：自托管默认 32 MB；Cloudflare 为 D1 单行限制收敛到 1.9 MB（可用 `CHAT_MAX_SESSION_MB` 调整），超限明确返回 413。
- 附件上限：自托管默认 64 MB；Cloudflare 默认 25 MB（Worker 128 MB 内存约束）。
- 记忆文档上限：512 KB（前端把它限制在 256 KB 以内）。
- 历史导入的暂存与正式附件在 D1 上共用 R2 键；覆盖导入后回收不再被引用的旧附件。

## 服务端分层

`server/core`（路由、校验、Basic Auth、请求体）与平台无关；`server/store/types.ts` 定义 `ChatStore`，sqlite 与 d1 各实现一份；`server/node` 是 `node:http` 入口，`worker/index.ts` 是 Worker 入口。目录说明见 [server/README.md](../server/README.md)。
