#!/usr/bin/env node

/**
 * 生成 Android 图标与启动图。
 *
 * 图形源文件都是 SVG，按 Android 各密度重新栅格化，避免把低分辨率位图放大：
 * - 旧版图标（48dp）：`src/assets/icon.svg` 的圆角方块，Web 站点与浏览器标签共用同一份；
 * - 圆形图标（48dp）：同一图形的圆形裁切；
 * - 自适应图标：108dp 的 `assets/icon-background.svg`（满幅渐变）与
 *   `assets/icon-foreground.svg`（图形收在 66dp 安全区内），不做额外 inset，
 *   否则启动器遮罩会把图形裁掉一圈；
 * - 启动图：沿用现有 splash.png 的尺寸，换成纯色背景 + 居中的新图标。
 *
 * 用法：pnpm icons:android
 */
import { readFile, readdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import sharp from 'sharp'

const root = path.resolve(import.meta.dirname, '..')
const resDir = path.join(root, 'android/app/src/main/res')
const tileSvg = path.join(root, 'src/assets/icon.svg')
const foregroundSvg = path.join(root, 'assets/icon-foreground.svg')
const backgroundSvg = path.join(root, 'assets/icon-background.svg')

/** 密度目录与缩放倍数：旧版图标 48dp、自适应图标 108dp */
const DENSITIES = [
  ['mipmap-ldpi', 0.75],
  ['mipmap-mdpi', 1],
  ['mipmap-hdpi', 1.5],
  ['mipmap-xhdpi', 2],
  ['mipmap-xxhdpi', 3],
  ['mipmap-xxxhdpi', 4],
]

const ADAPTIVE_ICON = `<?xml version="1.0" encoding="utf-8"?>
<adaptive-icon xmlns:android="http://schemas.android.com/apk/res/android">
    <background android:drawable="@mipmap/ic_launcher_background" />
    <foreground android:drawable="@mipmap/ic_launcher_foreground" />
</adaptive-icon>
`

const render = async (svg, size) => {
  if (!Number.isInteger(size)) {
    throw new Error(`图标尺寸必须是整数：${size}`)
  }
  return sharp(svg).resize(size, size).png().toBuffer()
}

/** 圆形遮罩：dest-in 只保留遮罩内像素，用于旧版圆形图标 */
const circleMask = (size) =>
  Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}"><circle cx="${size / 2}" cy="${size / 2}" r="${size / 2}" fill="#ffffff"/></svg>`
  )

const collectSplashFiles = async (dir) => {
  const files = []
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const target = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      files.push(...(await collectSplashFiles(target)))
    } else if (entry.name === 'splash.png') {
      files.push(target)
    }
  }
  return files
}

for (const [dir, scale] of DENSITIES) {
  const target = path.join(resDir, dir)
  const legacySize = 48 * scale
  const adaptiveSize = 108 * scale
  const legacy = await render(tileSvg, legacySize)
  await writeFile(path.join(target, 'ic_launcher.png'), legacy)
  await writeFile(
    path.join(target, 'ic_launcher_round.png'),
    await sharp(legacy)
      .composite([{ input: circleMask(legacySize), blend: 'dest-in' }])
      .png()
      .toBuffer()
  )
  await writeFile(
    path.join(target, 'ic_launcher_foreground.png'),
    await render(foregroundSvg, adaptiveSize)
  )
  await writeFile(
    path.join(target, 'ic_launcher_background.png'),
    await render(backgroundSvg, adaptiveSize)
  )
  console.log(`✓ ${dir}`)
}

await writeFile(path.join(resDir, 'mipmap-anydpi-v26/ic_launcher.xml'), ADAPTIVE_ICON)
await writeFile(path.join(resDir, 'mipmap-anydpi-v26/ic_launcher_round.xml'), ADAPTIVE_ICON)

const splashFiles = await collectSplashFiles(resDir)
for (const file of splashFiles) {
  const input = await readFile(file)
  const { width, height } = await sharp(input).metadata()
  if (!width || !height) {
    throw new Error(`无法读取启动图尺寸：${file}`)
  }
  const night = file.includes('night')
  const logoSize = Math.round(Math.min(width, height) * 0.26)
  const logo = await render(tileSvg, logoSize)
  await sharp({
    create: {
      width,
      height,
      channels: 4,
      background: night ? '#14161c' : '#ffffff',
    },
  })
    .composite([{ input: logo, gravity: 'centre' }])
    .png({ compressionLevel: 9 })
    .toFile(file)
}
console.log(`✓ 图标与 ${splashFiles.length} 张启动图已更新`)
