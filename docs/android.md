# Android

应用用 Capacitor 9 打包：`dist/` 静态产物打进 APK，WebView 以 `https://localhost` 为源加载页面，对话与记忆留在设备上的 IndexedDB。不依赖线上站点，也不需要 Chrome。

## 产物

- 应用标识：`org.illageraris.chat`；
- 显示名：Aris Chat；
- minSdk 26 / targetSdk 37；
- `versionName` / `versionCode` 由仓库根的 `package.json` 生成（`0.6.0` → versionName 0.6.0，versionCode 600）。

图标与启动图都由 SVG 栅格化：`src/assets/icon.svg` 是带圆角底板的完整图标（Web 站点的 favicon 也用它），`assets/icon-foreground.svg` 与 `assets/icon-background.svg` 是自适应图标的前景层与背景层。图形改完后重新生成各密度位图与启动图：

```sh
pnpm icons:android
```

脚本按密度输出 48dp 旧版图标（含圆形版本）与 108dp 自适应图标层，并把现有的启动图换成纯色背景 + 居中图标。自适应 XML 不做 inset：前景图形本身已经收在 66dp 安全区内，再缩一圈会被启动器遮罩裁掉。

## 本地构建

需要 JDK 21 与 Android SDK（platform 37、build-tools 37）。

```sh
export JAVA_HOME=/usr/lib/jvm/java-21-openjdk-amd64
export ANDROID_HOME="$HOME/Android/Sdk"
pnpm android:sync      # pnpm build + cap sync android
cd android && ./gradlew assembleDebug
```

产物：`android/app/build/outputs/apk/debug/app-debug.apk`。

release 构建（R8 + 资源压缩）：

```sh
cd android && ./gradlew assembleRelease
```

没有配置签名环境变量时产出 `app-release-unsigned.apk`。

## 发布签名

签名材料不入库。生成一次 keystore：

```sh
keytool -genkeypair -keystore aris-chat.jks -alias aris-chat \
  -keyalg RSA -keysize 4096 -validity 10000 \
  -dname "CN=Aris Chat, O=illagerCPR, C=HK"
```

Gradle 从环境变量读取签名（`android/app/build.gradle`）：

| 变量                        | 说明                    |
| --------------------------- | ----------------------- |
| `ANDROID_KEYSTORE_FILE`     | keystore 路径           |
| `ANDROID_KEYSTORE_PASSWORD` | keystore 口令           |
| `ANDROID_KEY_ALIAS`         | key 别名                |
| `ANDROID_KEY_PASSWORD`      | key 口令                |

CI（`.github/workflows/release.yml`）使用仓库 Secrets：`ANDROID_KEYSTORE_BASE64`、`ANDROID_KEYSTORE_PASSWORD`、`ANDROID_KEY_ALIAS`、`ANDROID_KEY_PASSWORD`。**keystore 与口令必须离线备份**：丢失后无法覆盖安装更新，只能卸载重装。

## 安装与更新

- 从 GitHub Releases 下载 `ArisChat-X.Y.Z.apk` 安装（需要允许安装未知来源应用）；
- 版本号更大的签名 APK 可以直接覆盖安装，数据保留；
- 换签名（或卸载）会清空应用数据，先导出对话与记忆。

## 语音输入

WebView 的 `getUserMedia` 需要应用声明并授予录音权限。`AndroidManifest.xml` 里同时声明 `RECORD_AUDIO` 与 `MODIFY_AUDIO_SETTINGS`：Capacitor 转发 WebView 的采集请求时会把两者一起申请，缺少后者时即使用户在系统弹窗里允许了录音，WebView 仍会拿到 `NotAllowedError`。

## 已知限制

- 只连接 HTTPS 端点：Android 默认禁止明文流量，自建的 `http://` 网关需要套 HTTPS；
- 暂不支持连接自托管服务端做跨设备同步，数据只在设备本地；
- 备份关闭（`android:allowBackup="false"`），对话默认不会被系统云备份带走，请用应用内导出；
- 文件导出走系统分享面板（历史 ZIP、记忆 JSON）；
- Markdown 外链在系统浏览器打开；
- 返回键直接退出应用（单页应用没有路由栈）。

## CI

- `.github/workflows/android.yml`：main 上相关路径变化或手动触发时构建 debug APK artifact；
- `.github/workflows/release.yml`：打 `v*` tag 时构建签名 release APK，随 Release 一起发布，并在上传前用 `apksigner verify` 校验。
