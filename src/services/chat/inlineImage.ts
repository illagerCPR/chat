import { resizeUploadImage } from '../../utils/resizeUploadImage.js'
import type { FileAttachment } from './types.js'

/** 一次请求内联图片的总字节上限；超出预算时优先保留最新的图片 */
export const INLINE_BUDGET = 20 * 1024 * 1024

/** btoa 逐段处理，避免超长图片一次展开成参数字符串 */
const BASE64_CHUNK = 0x8000

const toBase64 = (bytes: Uint8Array): string => {
  let binary = ''
  for (let i = 0; i < bytes.length; i += BASE64_CHUNK) {
    binary += String.fromCharCode(...Array.from(bytes.subarray(i, i + BASE64_CHUNK)))
  }
  return btoa(binary)
}

/** 图片读本地原件，按上传时同一套规则缩放到长边上限后编码成 data URL */
export const loadImageDataUrl = async (
  file: FileAttachment,
  loadBlob: (id: string) => Promise<Blob | undefined>,
  signal: AbortSignal
): Promise<string | null> => {
  signal.throwIfAborted()
  const blob = await loadBlob(file.id).catch(() => undefined)
  if (!blob) {
    // 本地没有原件（导入的历史附件只有元数据），这张图不进入请求
    return null
  }
  const mimeType = file.mimeType || blob.type || 'image/png'
  const source = new File([blob], file.name, { type: mimeType })
  const resized = await resizeUploadImage(source, signal)
  signal.throwIfAborted()
  const bytes = new Uint8Array(await resized.arrayBuffer())
  const type = resized.type || mimeType
  return `data:${type};base64,${toBase64(bytes)}`
}
