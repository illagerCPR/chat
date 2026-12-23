# 架构

Aris Chat 是一份前端产物 + 可选的存储服务，同一份 `dist/` 可以放到静态托管、Docker 容器或 Cloudflare Workers 上。

```text
浏览器（React SPA）
  ├── 直连配置的 API 服务（聊天 / 附件 / 官方检索预取 / 语音 / 余额）
  └── 同源存储 API（可选）
        ├── 没有 /api/storage            → IndexedDB（静态托管、file://）
        ├── server：node:http + SQLite   → 自托管容器（数据卷）
        └── server：Worker + D1/R2       → Cloudflare
```

## 前端分层

| 目录                   | 职责                                                                                         |
| ---------------------- | -------------------------------------------------------------------------------------------- |
| `src/app/`             | 布局、主题、移动端视口                                                                       |
| `src/components/`      | 界面；分 base、chatInput、files、markdown、messages、search、session、settings、sider        |
| `src/services/api/`    | 请求与协议：SSE 解析、Anthropic 兼容客户端、OpenAI Chat Completions / Responses 客户端、类型 |
| `src/services/chat/`   | 会话、消息树、存储抽象、历史导入导出、标题、草稿、官方检索预取                               |
| `src/services/memory/` | 长期记忆：文档规范化、注入选择、整理补全、初始生成                                           |
| `src/services/`        | 提供商、设置、余额、语音、附件、位置等                                                       |
| `src/i18n/`            | 中英文案（键集合互为约束，缺键会编译失败）                                                   |

## 会话与流式

- 消息是树而不是数组：每条消息有 `parentId` 与 `selectedChildId`，编辑提问或重新生成只是新增兄弟节点，旧回答仍可切回。
- 发送时先把会话转成请求消息：只保留「提问 + 有回答」的轮次；失败/停止且没有内容的回答不进上下文。
- 回复按内容块保存（思考、文本、服务端工具块），流式事件经 `applyEvent` 合并；界面用 `requestAnimationFrame` 节流刷新，Markdown 渲染再按耗时自适应节流。
- 服务端工具（`deepseek_web_search` / `deepseek_read_url`）只有 DeepSeek 协议端点能执行；其它协议改为「官方检索预取」：先用官方 Key 检索一次，把来源块挂到回复顶部，摘要注入主请求的 `system`（Responses 为 `instructions`）。
- 会话标题：内置 DeepSeek 用主请求的 `title` 扩展字段；其它协议在首轮结束后另发一次轻量请求，失败静默。

## 提供商与协议形态

提供商配置保存在 localStorage（`chat-demo:providers`），每条含地址、Key、模型、协议、能力开关、系统提示词与会话 ID 兼容开关。`src/services/providers.ts` 按协议与地址生成请求地址：

- `deepseek`：DeepSeek 的 Anthropic 兼容扩展接口（附件走 Files API、server tools、`latest_reminder`）；
- `anthropic`：标准 Anthropic Messages API（无 Files API，附件置灰）；
- `openai`：OpenAI Chat Completions，`/v1/chat/completions`（图片内联，无文档附件）；
- `openai-responses`：OpenAI Responses，`/v1/responses`（图片内联，无文档附件，思考摘要解析为思考块）。

存档 schema 为 5：0.6.3 一次性把旧版「`deepseek` 协议但地址会被识别成标准 Anthropic」的自定义条目迁为 `anthropic`。请求体按协议裁剪：不支持的扩展字段整个省略，避免严格校验的网关报错。开启深度思考时按协议发送 reasoning 参数（Chat Completions 的 `reasoning_effort`、Responses 的 `reasoning`、Anthropic 系协议的 `thinking`）。`sessionIdCompat` 开启时在请求体携带对话级会话 ID（OpenAI 协议 `prompt_cache_key`，Anthropic 系协议 `metadata.user_id`），Anthropic 协议只用 `Authorization: Bearer` 鉴权以避开浏览器 CORS 预检。

## 记忆通道

记忆与会话存同一个后端，是除对话历史之外的第二条上下文通道：

1. 每轮请求前，从记忆文档选「画像 + 相关条目」拼进 `system`（各协议统一：OpenAI Chat Completions 仍只有一条 `system`，Responses 放进 `instructions`）；
2. 回答结束后，用本轮实际提供商发一次只回 JSON 的轻量补全，把新增/修改/删除应用到记忆文档；
3. 首次启用时按现有会话分批生成初始画像。

细节见 [memory.md](./memory.md)。

## 附件

- DeepSeek 协议：选中即上传，3 个并发；附件以 `file_id` 引用。服务端判定 file_id 失效时按报错里的 id 重新补传并重发（指数退避，最多 2 次）。
- OpenAI Chat Completions / Responses 协议：图片从本地原件缩到长边 4096，转 data URL 内联，总预算 20 MB；文档附件明确报错。
- Anthropic 协议：当前不支持附件。

## 存储抽象

业务代码只依赖 `src/services/chat/db.ts` 导出的函数；启动时探测同源 `/api/storage`，自动在 IndexedDB 与存储服务之间二选一。服务端把路由/校验（`server/core`）与存储实现（`server/store` 的 sqlite / d1）分开。详见 [storage.md](./storage.md)。
