import clsx from 'clsx'
import { useRef, useState } from 'react'
import { useTranslate } from '../../i18n/index.js'
import { IconCloseOutline16, IconUploadOutline14 } from '../base/icons.js'
import { showToast } from '../base/toastState.js'
import {
  CHAT_BACKGROUND_PRESETS,
  setChatBackground,
  setChatBackgroundIntensity,
  setCustomChatBackground,
  useAppearance,
  type ChatBackgroundIntensity,
} from '../../services/appearance.js'
import { toImageDataUrl } from '../../utils/toImageDataUrl.js'
import styles from './Settings.module.css'

const INTENSITIES: ChatBackgroundIntensity[] = ['soft', 'medium', 'strong']

const INTENSITY_LABELS = {
  soft: 'chatBackgroundIntensitySoft',
  medium: 'chatBackgroundIntensityMedium',
  strong: 'chatBackgroundIntensityStrong',
} as const

const PRESET_LABELS = {
  mist: 'chatBackgroundPresetMist',
  sea: 'chatBackgroundPresetSea',
  sunset: 'chatBackgroundPresetSunset',
  forest: 'chatBackgroundPresetForest',
  night: 'chatBackgroundPresetNight',
} as const

/** 聊天背景：无 / 内置渐变 / 自定义图片，配三档浓度；只影响本机显示 */
export const ChatBackgroundSettings = () => {
  const t = useTranslate()
  const background = useAppearance((state) => state.background)
  const custom = useAppearance((state) => state.custom)
  const intensity = useAppearance((state) => state.intensity)
  const [busy, setBusy] = useState(false)
  const fileRef = useRef<HTMLInputElement>(null)

  const pickCustom = async (file: File | undefined) => {
    if (!file) {
      return
    }
    setBusy(true)
    try {
      // 背景铺满会话区，1920px 的长边在手机上已经足够清晰
      const dataUrl = await toImageDataUrl(file, {
        maxEdge: 1920,
        quality: 0.72,
        type: 'image/jpeg',
      })
      if (!setCustomChatBackground(dataUrl)) {
        showToast({ key: 'chatBackgroundSaveFailed', type: 'error' })
      }
    } catch {
      showToast({ key: 'chatBackgroundSaveFailed', type: 'error' })
    } finally {
      setBusy(false)
      if (fileRef.current) {
        fileRef.current.value = ''
      }
    }
  }

  return (
    <div className={clsx(styles.cell, styles.backgroundCell)}>
      <div className={styles.text}>
        <div className={styles.label}>{t('chatBackground')}</div>
        <div className={styles.description}>{t('chatBackgroundDescription')}</div>
      </div>
      <div className={styles.backgroundTiles}>
        <button
          type="button"
          className={clsx(
            styles.backgroundTile,
            background === 'none' && styles.backgroundTileActive
          )}
          title={t('chatBackgroundNone')}
          aria-label={t('chatBackgroundNone')}
          onClick={() => setChatBackground('none')}
        >
          <IconCloseOutline16 />
        </button>
        {CHAT_BACKGROUND_PRESETS.map((preset) => (
          <button
            key={preset.id}
            type="button"
            className={clsx(
              styles.backgroundTile,
              background === preset.id && styles.backgroundTileActive
            )}
            style={{ backgroundImage: preset.background }}
            title={t(PRESET_LABELS[preset.id])}
            aria-label={t(PRESET_LABELS[preset.id])}
            onClick={() => setChatBackground(preset.id)}
          />
        ))}
        <button
          type="button"
          disabled={busy}
          className={clsx(
            styles.backgroundTile,
            background === 'custom' && styles.backgroundTileActive
          )}
          style={custom ? { backgroundImage: `url("${custom}")` } : undefined}
          title={custom ? t('chatBackgroundCustom') : t('chatBackgroundUpload')}
          aria-label={custom ? t('chatBackgroundCustom') : t('chatBackgroundUpload')}
          onClick={() => (custom ? setChatBackground('custom') : fileRef.current?.click())}
        >
          {custom ? null : <IconUploadOutline14 />}
        </button>
        <input
          ref={fileRef}
          type="file"
          accept="image/*"
          hidden
          onChange={(event) => void pickCustom(event.target.files?.[0])}
        />
      </div>
      {background === 'none' ? null : (
        <div className={styles.backgroundFooter}>
          <span className={styles.backgroundFooterLabel}>{t('chatBackgroundIntensity')}</span>
          <div className={styles.intensityGroup}>
            {INTENSITIES.map((value) => (
              <button
                key={value}
                type="button"
                className={clsx(
                  styles.intensityButton,
                  intensity === value && styles.intensityButtonActive
                )}
                onClick={() => setChatBackgroundIntensity(value)}
              >
                {t(INTENSITY_LABELS[value])}
              </button>
            ))}
          </div>
          <button
            type="button"
            className={styles.textButton}
            onClick={() => fileRef.current?.click()}
          >
            {custom ? t('chatBackgroundChange') : t('chatBackgroundUpload')}
          </button>
          {custom ? (
            <button
              type="button"
              className={styles.textButton}
              onClick={() => setCustomChatBackground(null)}
            >
              {t('chatBackgroundRemove')}
            </button>
          ) : null}
        </div>
      )}
    </div>
  )
}
