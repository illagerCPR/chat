# 发版

## 版本号

`package.json` 的 `version` 是唯一来源：

- 前端页脚与 `__APP_VERSION__`；
- Android 的 `versionName` / `versionCode`（`0.6.0` → 600）；
- Docker 镜像 tag（`0.6.0` / `0.6` / `latest`）。

发版提交只改这一个字段：`chore: release vX.Y.Z`，直接提交到 main。

## 流程

1. 功能 PR 合并到 main，确认三条部署流水线（Pages / Docker / Cloudflare）为绿；
2. 在 main 提交 `chore: release vX.Y.Z`；
3. 打**签名 annotated tag** 并推送：

   ```sh
   git tag -s vX.Y.Z -m "vX.Y.Z"
   git push origin main
   git push origin vX.Y.Z
   ```

   不要用 `--follow-tags`：会把历史上游 tag 一起推上去。

4. `docker.yml` 构建并推送镜像；
5. `release.yml` 构建静态站点与签名 APK，生成 Release note 并创建 Release。

## 自动 Release

`release.yml` 在 tag push 时（也支持手动填入已有 tag 补产物）执行：

1. `web`：类型检查、lint、构建，打包 `aris-chat-X.Y.Z-dist.zip`；
2. `android`：构建签名 release APK，`apksigner verify` 校验后改名 `ArisChat-X.Y.Z.apk`；
3. `publish`：生成 Release note、计算 `SHA256SUMS.txt`、创建或补全 Release 并上传三个产物。

Release note 由 `scripts/release-notes.mjs` 从上一个 tag 到本 tag 的约定式提交生成，按「破坏性变更 / 新功能 / 修复 / 性能 / 重构 / 文档 / 测试 / 维护」分组，自动跳过 release 提交与合并提交，并附 compare 链接。

### 手写升级说明

需要补充迁移注意事项时，新建 `docs/release-notes/vX.Y.Z.md`，内容会**原样**作为正文（脚本只追加 compare 链接与产物信息）。格式建议：

```markdown
## 升级说明

- 自托管需要重新拉取镜像；
- Cloudflare 需要应用 `0002_memory.sql`。

## 修复

- …
```

## 产物与校验

Release 附件：

| 文件                            | 说明                         |
| ------------------------------- | ---------------------------- |
| `ArisChat-X.Y.Z.apk`            | 已签名 Android 安装包        |
| `aris-chat-X.Y.Z-dist.zip`      | 静态站点产物（含 LICENSE）   |
| `SHA256SUMS.txt`                | 上述两个文件的 SHA-256       |

本地校验：

```sh
sha256sum -c SHA256SUMS.txt
apksigner verify --print-certs ArisChat-X.Y.Z.apk
```

镜像：`ghcr.io/illagercpr/chat:X.Y.Z`、`:X.Y`、`:latest`、`:sha-*`。

## 回滚

- 镜像：把部署的 tag 固定回旧版本；
- Cloudflare：重跑旧提交的部署（迁移只做加法，旧代码可运行）；
- 静态站点：重新部署旧 `dist/`；
- APK：GitHub Release 里的旧版本可以直接安装（签名相同），但**不能降级安装**（versionCode 更低会被系统拒绝），需要先卸载（会清数据）。

## 发布前检查清单

- [ ] 三条部署流水线全绿；
- [ ] Cloudflare 真实环境冒烟（D1 迁移与新增接口）；
- [ ] Android 真机冒烟（安装、录音、导出分享、外链）；
- [ ] Release 正文包含升级说明与产物校验和；
- [ ] 镜像 tag 与 Release 时间线一致。
