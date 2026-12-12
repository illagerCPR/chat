import { Capacitor } from '@capacitor/core'

/**
 * 原生端（Capacitor Android）与浏览器的差异收在一处：
 * - 导出文件：浏览器用下载，原生用「写缓存 + 分享面板」；
 * - 外链：浏览器新标签页打开，原生交给系统浏览器。
 * 插件全部动态导入，网页构建不会把原生插件打进首屏包。
 */

export const isNativeApp = (): boolean => Capacitor.isNativePlatform()

const downloadInBrowser = (name: string, blob: Blob) => {
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = name
  link.click()
  setTimeout(() => URL.revokeObjectURL(url), 10_000)
}

/** Blob → base64：分段处理，避免几 MB 的文件一次展开成超长参数。 */
const toBase64 = async (blob: Blob): Promise<string> => {
  const bytes = new Uint8Array(await blob.arrayBuffer())
  let binary = ''
  const chunk = 0x8000
  for (let index = 0; index < bytes.length; index += chunk) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunk))
  }
  return btoa(binary)
}

/** 导出一个生成好的文件；原生端失败（用户取消分享）时静默。 */
export const saveFile = async (name: string, blob: Blob): Promise<void> => {
  if (!isNativeApp()) {
    downloadInBrowser(name, blob)
    return
  }
  const [{ Filesystem, Directory }, { Share }] = await Promise.all([
    import('@capacitor/filesystem'),
    import('@capacitor/share'),
  ])
  const file = await Filesystem.writeFile({
    path: name,
    data: await toBase64(blob),
    directory: Directory.Cache,
  })
  try {
    await Share.share({ title: name, url: file.uri, dialogTitle: name })
  } catch {
    // 用户在分享面板里取消，不算失败
  }
}

/** 打开外部链接：网页走新标签页，原生交给系统浏览器。 */
export const openExternal = async (url: string): Promise<void> => {
  if (!isNativeApp()) {
    window.open(url, '_blank', 'noopener')
    return
  }
  const { Browser } = await import('@capacitor/browser')
  await Browser.open({ url })
}
