# Aris Chat 文档

[README](../README.zh-CN.md) 面向使用者，介绍功能与三种部署方式；本目录收录面向开发者与运维的细节。

| 文档                                  | 内容                                                       |
| ------------------------------------- | ---------------------------------------------------------- |
| [architecture.md](./architecture.md)  | 前端分层、消息树与流式、提供商形态、记忆通道               |
| [storage.md](./storage.md)            | 三种存储后端、`/api` 契约、表结构与迁移、限制              |
| [development.md](./development.md)    | 本地开发、三种存储联调、无费用 mock、代码质量与 Android 构建 |
| [deployment.md](./deployment.md)      | 静态托管、Docker 自托管、Cloudflare（D1/R2）的部署与升级   |
| [memory.md](./memory.md)              | 记忆功能：用户行为、数据格式、注入与整理、隐私边界         |
| [android.md](./android.md)            | Android 打包、签名、安装、已知限制                         |
| [releases.md](./releases.md)          | 版本号、发版流程、Release 自动生成与产物校验               |

就近维护的文档：

- [server/README.md](../server/README.md)：服务端目录分层与两套存储实现的差异；
- [history/README.md](../src/services/chat/history/README.md)：历史导入导出的 ZIP 格式与追加/覆盖规则。
