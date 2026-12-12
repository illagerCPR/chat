/**
 * 把本地图片文件转成 data URL，并按长边上限等比例缩小。
 *
 * 个人资料头像与聊天背景都存进 localStorage，直接把原图转成 data URL 很容易超过配额，
 * 所以先解码、缩放、重新编码，再由调用方决定是否接受结果。
 */
export const toImageDataUrl = async (
  file: File,
  {
    maxEdge,
    quality = 0.82,
    type = 'image/webp',
  }: { maxEdge: number; quality?: number; type?: string }
): Promise<string> => {
  const image = new Image()
  const url = URL.createObjectURL(file)
  try {
    image.src = url
    await image.decode()
    const longestEdge = Math.max(image.naturalWidth, image.naturalHeight)
    // 小图不放大，只按需要缩小
    const scale = Math.min(1, maxEdge / longestEdge)
    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale))
    canvas.height = Math.max(1, Math.round(image.naturalHeight * scale))
    const context = canvas.getContext('2d')
    if (!context) {
      throw new Error('Cannot draw image')
    }
    // JPEG 没有透明通道，先把画布铺白，避免 PNG 的透明区域编码成黑色
    if (type === 'image/jpeg') {
      context.fillStyle = '#ffffff'
      context.fillRect(0, 0, canvas.width, canvas.height)
    }
    context.drawImage(image, 0, 0, canvas.width, canvas.height)
    const blob = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(
        (result) => (result ? resolve(result) : reject(new Error('Cannot encode image'))),
        type,
        quality
      )
    })
    return await new Promise<string>((resolve, reject) => {
      const reader = new FileReader()
      reader.onload = () => resolve(String(reader.result))
      reader.onerror = () => reject(reader.error ?? new Error('Cannot read image'))
      reader.readAsDataURL(blob)
    })
  } finally {
    URL.revokeObjectURL(url)
  }
}
