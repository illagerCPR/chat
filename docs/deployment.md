# 部署

三种部署共用同一份 `dist/` 产物，区别只在数据落在哪里。

## 静态托管

把 `pnpm build` 的产物放到任意静态服务器（GitHub Pages、Nginx、对象存储均可）。

- 对话与记忆保存在浏览器 IndexedDB，按浏览器用户配置与站点源隔离；
- 换浏览器、清理站点数据会丢数据，用设置里的导出做备份；
- 没有同源 `/api` 时前端自动退回 IndexedDB，不需要任何配置。

仓库的 `pages.yml` 会把 main 构建后发布到 GitHub Pages（`https://www.illageraris.dpdns.org/chat/`）。

## Docker 自托管

```sh
docker run -d --name chat -p 8080:3000 -v chat-data:/data ghcr.io/illagercpr/chat:latest
```

打开 http://localhost:8080 。数据在容器内 `/data/chat.db`（SQLite），挂在 `chat-data` 卷上，重建容器与升级镜像都不会丢；同一实例的访问者共享同一份对话。

也可以用 [compose.yaml](../compose.yaml)：

```sh
docker compose up -d
```

想直接在宿主机看到数据文件，把 volumes 换成宿主机目录，并先给容器内的 `node` 用户（uid 1000）写权限：

```sh
mkdir -p ./data && sudo chown 1000:1000 ./data
```

### 环境变量

| 变量                  | 默认值    | 说明                                     |
| --------------------- | --------- | ---------------------------------------- |
| `PORT`                | `3000`    | 监听端口                                 |
| `HOST`                | `0.0.0.0` | 监听地址                                 |
| `CHAT_DATA_DIR`       | `/data`   | 数据库目录（数据卷）                     |
| `CHAT_DIST_DIR`       | `dist/`   | 静态产物目录                             |
| `CHAT_PASSWORD`       | 空        | 设置后对 `/api/*` 启用 HTTP Basic Auth   |
| `CHAT_USERNAME`       | `chat`    | 口令对应的用户名                         |
| `CHAT_MAX_FILE_MB`    | `64`      | 单个附件原件上限                         |
| `CHAT_MAX_SESSION_MB` | `32`      | 单个会话 JSON 上限                       |
| `CHAT_MAX_MEMORY_KB`  | `512`     | 记忆文档上限（前端限制在 256 KB 以内）   |

口令只有在反向代理提供 HTTPS 时才安全，纯 HTTP 下凭据是明文。

### 备份与升级

对话可随时在设置里导出为 ZIP（记忆可单独导出 JSON）。直接备份数据卷：

```sh
docker run --rm -v chat-data:/data -v "$PWD":/backup alpine tar -czf /backup/chat-data.tgz -C /data .
```

升级镜像：

```sh
docker pull ghcr.io/illagercpr/chat:latest
docker compose up -d
```

数据库结构会在启动时按 `PRAGMA user_version` 自动补齐；镜像比数据库旧时拒绝启动，避免把新格式写坏。

## Cloudflare（Workers + D1 + R2）

前端产物由 Workers 的静态资源伺服，只有 `/api/*` 进入 Worker；会话与记忆存 D1，附件原件存 R2。

前置条件：Cloudflare 账号，并在控制台 **R2 → 开通**（需要绑定支付方式；每月 10 GB 存储与 100 万次 A 类操作在免费额度内）。

```sh
wrangler login
wrangler r2 bucket create aris-chat-files
pnpm db:migrate:remote     # wrangler d1 migrations apply aris-chat --remote
pnpm deploy:cf             # 构建并发布 Worker（含前端产物）
```

D1 数据库 `aris-chat` 已经创建，`database_id` 写在 `wrangler.jsonc` 里；换账号部署时先 `wrangler d1 create aris-chat`，再替换 id。`migrations/` 必须包含 `0002_memory.sql`（v0.6.0 起）。

发布后到 Workers 控制台绑定域名。**如果叠加 Cloudflare Access**，注意 Access 只作用于自定义域名，`*.workers.dev` 入口会绕过它；要堵住这个口子就同时设访问口令：

```sh
wrangler secret put CHAT_PASSWORD
```

口令只作用于 `/api/*`：静态资源由 CDN 直接伺服，不经过 Worker，不消耗 Worker 请求额度，也不受口令保护；数据都在 `/api` 后面。

本地调试不需要真实资源，`wrangler dev` 会模拟 D1/R2：

```sh
pnpm build
pnpm db:migrate:local
pnpm exec wrangler dev --port 3000
```

### 自动部署

`.github/workflows/cloudflare.yml` 在 push 到 main 时执行「类型检查 → lint → 构建 → D1 迁移 → 发布」。仓库 Secrets 需要 `CLOUDFLARE_API_TOKEN`（模板选 "Edit Cloudflare Workers"，再补 R2 的 Edit 权限）与 `CLOUDFLARE_ACCOUNT_ID`；没配 Token 时部署步骤自动跳过，流水线不会变红。

### 平台限制

- 单个会话正文上限 2 MB（D1 单行上限；默认限到 1.9 MB，可用 `CHAT_MAX_SESSION_MB` 调整），超限明确报错；
- 单个附件上限 25 MB（Worker 128 MB 内存约束）；
- 免费额度：D1 单库 500 MB、R2 10 GB、Workers 每天 10 万次请求；单请求 CPU 超过 10 ms 免费版会报 1102；
- 记忆文档同样是 D1 单行，上限 512 KB。

数据迁移用设置里的「导入历史对话」：新部署指向空库，导入一次即可搬过去。记忆用记忆面板的导出/导入 JSON。

## Android

打包、签名与安装见 [android.md](./android.md)。

## 升级与回滚

- 镜像按 tag 发布（`X.Y.Z` / `X.Y` / `latest` / `sha-*`），回滚把 compose 的镜像 tag 固定到旧版本即可；
- Cloudflare 回滚：`gh run` 里重跑旧提交的部署，或本地 checkout 旧 tag 后 `pnpm deploy:cf`；D1 迁移只做加法，旧代码可继续运行；
- 静态站点回滚：改 Pages 部署或重新上传旧 `dist/`。
