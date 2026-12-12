# 本地开发

## 环境

- 前端构建：Node.js 22.12+ 与 pnpm；
- 内置存储服务：Node.js 24+（用到内置 `node:sqlite` 与 TypeScript 类型剥离）；
- Android 构建（可选）：JDK 21、Android SDK（platform 37 / build-tools 37）。

```sh
git clone https://github.com/illagerCPR/chat.git
cd chat
pnpm install
pnpm dev
```

打开 http://localhost:8090 。`pnpm dev` 会把 `/api` 代理到 `http://127.0.0.1:3000`；服务没起时前端自动退回浏览器存储。

## 命令

| 命令                            | 用途                                          |
| ------------------------------- | --------------------------------------------- |
| `pnpm dev`                      | 开发服务器（8090，`/api` 代理到 3000）        |
| `pnpm dev:server`               | 内置存储服务（`CHAT_DATA_DIR=.data`）         |
| `pnpm dev:cf`                   | 本地 Cloudflare（wrangler 的本地 D1/R2）      |
| `pnpm deploy:cf`                | 发布 Worker（含前端产物）                     |
| `pnpm db:migrate:local`         | 应用 D1 迁移（本地）                          |
| `pnpm db:migrate:remote`        | 应用 D1 迁移（线上）                          |
| `pnpm build`                    | 构建到 `dist/`                                |
| `pnpm start`                    | 运行构建产物 + 存储服务（默认 3000）          |
| `pnpm type` / `pnpm lint`       | 类型检查 / oxlint                             |
| `pnpm format`                   | oxfmt 格式化整个仓库                          |
| `pnpm android:sync`             | 构建并把 `dist/` 同步进 Android 工程          |
| `pnpm android:build`            | 构建 debug APK                                |
| `pnpm android:open`             | 用 Android Studio 打开 `android/`             |

## 三种存储本地联调

```sh
# 1) IndexedDB：不带 /api 的静态服务器
python3 -m http.server 3188 --directory dist

# 2) SQLite：与前端同端口伺服
CHAT_DATA_DIR=.data PORT=3000 node server/index.ts

# 3) D1/R2：本地模拟
pnpm db:migrate:local
pnpm exec wrangler dev --port 3000
```

`pnpm dev` 默认把 `/api` 代理到 3000，因此开发时常用「8090 前端 + 3000 存储服务」组合。端口冲突时改 `PORT` 与 `CHAT_API_SERVER`。

## 无费用端到端（mock 端点）

记忆整理、初始画像、标题生成都会产生真实请求。本地验证时可以起一个 mock：

1. 实现 `POST /anthropic/v1/messages`（SSE）与 `POST /v1/chat/completions`（SSE），`GET /models` 返回任意模型；
2. 按请求里的 `system` 内容区分「记忆整理 / 初始画像 / 用户画像 / 普通聊天」，分别返回约定的 JSON 或文本；
3. 用 `API_ORIGIN=http://127.0.0.1:3322 pnpm dev`（或 `pnpm build`）把内置 DeepSeek 指向 mock。

这样可以完整走通「注入 → 回答 → 整理 → 初始生成」而不消耗额度。注意浏览器页面是 http 时才能直连 http mock；HTTPS 页面不能访问 http 地址。

## 代码质量

- 类型检查覆盖前端（`src`、`rspack.config.ts`、`capacitor.config.ts`）与服务端、Worker 三份 tsconfig；
- `pnpm lint` 使用 oxlint；`pnpm format` 使用 oxfmt。CI 的格式检查只针对 PR 改到的源码文件，避免历史文件噪音；
- 提交信息使用约定式提交（`feat:` / `fix:` / `docs:` 等），Release note 由提交信息自动分组。

## 目录速查

```text
server/core/        路由、校验、Basic Auth、请求体（平台无关）
server/store/       ChatStore 接口与 sqlite / d1 实现
server/node/        node:http 入口、静态资源、配置
worker/             Cloudflare Worker 入口
migrations/         D1 表结构迁移
src/app/            布局、主题、视口
src/components/     界面组件
src/services/       API、会话、存储、记忆、提供商、语音等
src/i18n/           中英文案
android/            Capacitor Android 工程（生成后提交）
assets/             Android 图标与启动图源文件
```

## Android 本地构建

```sh
export JAVA_HOME=/usr/lib/jvm/java-21-openjdk-amd64
export ANDROID_HOME="$HOME/Android/Sdk"
pnpm android:build     # 产物：android/app/build/outputs/apk/debug/app-debug.apk
```

签名的 release APK 见 [android.md](./android.md)。

## 常见坑

- **跨域**：端点必须允许跨域；HTTPS 页面不能直连 `http://` 地址（本地模型请套 HTTPS 反代）。
- **Cloudflare 本地数据**：`.wrangler/` 是本地模拟状态，删掉就等于清空本地 D1/R2。
- **文件协议**：直接打开 `dist/index.html` 时，浏览器需允许 `file://` 页面的本地存储。
- **8090 端口**：常被其它项目占用，可用 `PORT`（dev server 端口在 `rspack.config.ts` 里配置）或 `CHAT_API_SERVER` 调整代理目标。
