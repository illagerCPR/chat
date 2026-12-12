import { create } from 'zustand'

/** 聊天背景：无、内置预设或自定义图片 */
export type ChatBackground = 'none' | 'mist' | 'sea' | 'sunset' | 'forest' | 'night' | 'custom'

/** 背景浓度：影响背景层的不透明度 */
export type ChatBackgroundIntensity = 'soft' | 'medium' | 'strong'

export type ChatBackgroundPreset = {
  id: Exclude<ChatBackground, 'none' | 'custom'>
  /** 直接作为 background-image 使用的渐变，浅色/深色主题都套同一份并靠浓度调节 */
  background: string
}

export const CHAT_BACKGROUND_PRESETS: ChatBackgroundPreset[] = [
  {
    id: 'mist',
    background: 'linear-gradient(160deg, #DCE7FF 0%, #F6F8FF 55%, #EAF1FF 100%)',
  },
  {
    id: 'sea',
    background: 'linear-gradient(160deg, #C7EBFF 0%, #E8F7FF 55%, #D5F0FF 100%)',
  },
  {
    id: 'sunset',
    background: 'linear-gradient(160deg, #FFE1EC 0%, #FFF1E6 50%, #E9DDFF 100%)',
  },
  {
    id: 'forest',
    background: 'linear-gradient(160deg, #DCF5E4 0%, #EFFAF3 55%, #D7F0E6 100%)',
  },
  {
    id: 'night',
    background: 'linear-gradient(160deg, #1B2333 0%, #2C3A56 60%, #1E2746 100%)',
  },
]

/** 背景层不透明度：在「看得见壁纸」与「正文可读」之间取三档 */
export const CHAT_BACKGROUND_OPACITY: Record<ChatBackgroundIntensity, number> = {
  soft: 0.22,
  medium: 0.38,
  strong: 0.55,
}

/** 自定义背景压缩后的上限，超过时拒绝写入（localStorage 通常只有 5MB） */
export const MAX_CHAT_BACKGROUND_BYTES = 1_500_000

type Appearance = {
  background: ChatBackground
  /** 自定义背景图片的 data URL */
  custom: string | null
  intensity: ChatBackgroundIntensity
}

const KEYS = {
  background: 'chat-demo:chat-background',
  custom: 'chat-demo:chat-background-custom',
  intensity: 'chat-demo:chat-background-intensity',
} as const

const read = (key: string) => {
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}

const write = (key: string, value: string | null): boolean => {
  try {
    if (value === null) {
      localStorage.removeItem(key)
    } else {
      localStorage.setItem(key, value)
    }
    return true
  } catch {
    return false
  }
}

const isBackground = (value: unknown): value is ChatBackground =>
  value === 'none' ||
  value === 'custom' ||
  CHAT_BACKGROUND_PRESETS.some((preset) => preset.id === value)

const isIntensity = (value: unknown): value is ChatBackgroundIntensity =>
  value === 'soft' || value === 'medium' || value === 'strong'

const initialBackground = (): ChatBackground => {
  const saved = read(KEYS.background)
  if (!isBackground(saved)) {
    return 'none'
  }
  // 自定义图片被清掉后不要把界面留在空的 custom 上
  if (saved === 'custom' && !read(KEYS.custom)) {
    return 'none'
  }
  return saved
}

const initialIntensity = (): ChatBackgroundIntensity => {
  const saved = read(KEYS.intensity)
  return isIntensity(saved) ? saved : 'medium'
}

export const useAppearance = create<Appearance>(() => ({
  background: initialBackground(),
  custom: read(KEYS.custom),
  intensity: initialIntensity(),
}))

export const setChatBackground = (background: ChatBackground) => {
  if (background === 'custom' && !useAppearance.getState().custom) {
    return
  }
  write(KEYS.background, background)
  useAppearance.setState({ background })
}

/** 保存自定义背景；图片过大或配额不足时返回 false */
export const setCustomChatBackground = (dataUrl: string | null): boolean => {
  if (dataUrl !== null && dataUrl.length > MAX_CHAT_BACKGROUND_BYTES) {
    return false
  }
  if (!write(KEYS.custom, dataUrl)) {
    return false
  }
  const current = useAppearance.getState()
  // 删掉自定义图片时，如果正用它就把背景退回「无」
  const background =
    dataUrl === null && current.background === 'custom' ? 'none' : current.background
  write(KEYS.background, background)
  useAppearance.setState({ custom: dataUrl, background })
  return true
}

export const setChatBackgroundIntensity = (intensity: ChatBackgroundIntensity) => {
  write(KEYS.intensity, intensity)
  useAppearance.setState({ intensity })
}
