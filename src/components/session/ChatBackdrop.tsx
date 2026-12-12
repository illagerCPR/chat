import type { CSSProperties } from 'react'
import {
  CHAT_BACKGROUND_OPACITY,
  CHAT_BACKGROUND_PRESETS,
  useAppearance,
} from '../../services/appearance.js'
import styles from './ChatBackdrop.module.css'

/** 会话区背后的聊天背景；没有选择背景时不渲染。 */
export const ChatBackdrop = () => {
  const background = useAppearance((state) => state.background)
  const custom = useAppearance((state) => state.custom)
  const intensity = useAppearance((state) => state.intensity)
  const preset = CHAT_BACKGROUND_PRESETS.find((item) => item.id === background)
  const style: CSSProperties = { opacity: CHAT_BACKGROUND_OPACITY[intensity] }
  if (background === 'custom') {
    if (!custom) {
      return null
    }
    style.backgroundImage = `url("${custom}")`
  } else if (preset) {
    style.backgroundImage = preset.background
  } else {
    return null
  }
  return <div className={styles.backdrop} style={style} aria-hidden="true" />
}
