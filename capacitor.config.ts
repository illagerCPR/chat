import type { CapacitorConfig } from '@capacitor/cli'

/**
 * Capacitor 配置：把 dist 打进 Android 壳里，原生端用 WebView 加载
 * `https://localhost`（Capacitor 默认 scheme），对话数据落在 WebView 的 IndexedDB。
 *
 * - 不接自托管服务端：原生端没有同源 `/api`，会自动退回 IndexedDB；
 * - 应用标识与显示名在 `android/` 工程里生成后固定，改动意味着换一个应用。
 */
const config: CapacitorConfig = {
  appId: 'org.illageraris.chat',
  appName: 'Aris Chat',
  webDir: 'dist',
  server: {
    androidScheme: 'https',
  },
  android: {
    backgroundColor: '#ffffff',
  },
}

export default config
