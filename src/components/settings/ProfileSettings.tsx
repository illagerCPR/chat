import { useRef, useState } from 'react'
import { useTranslate } from '../../i18n/index.js'
import { Button } from '../base/Button.js'
import { showToast } from '../base/toastState.js'
import {
  MAX_PROFILE_NAME_LENGTH,
  setProfileAvatar,
  setProfileName,
  useProfile,
} from '../../services/profile.js'
import { toImageDataUrl } from '../../utils/toImageDataUrl.js'
import { SettingCell } from './SettingCell.js'
import styles from './Settings.module.css'

/** 个人资料：头像与昵称，都存在本机浏览器里，不上传服务端 */
export const ProfileSettings = () => {
  const t = useTranslate()
  const name = useProfile((state) => state.name)
  const avatar = useProfile((state) => state.avatar)
  const [draft, setDraft] = useState(name)
  const [busy, setBusy] = useState(false)
  const fileRef = useRef<HTMLInputElement>(null)
  const displayName = name || t('profileDefaultName')

  const commitName = () => {
    const value = draft.trim().slice(0, MAX_PROFILE_NAME_LENGTH)
    setDraft(value)
    if (value !== name) {
      setProfileName(value)
    }
  }

  const pickAvatar = async (file: File | undefined) => {
    if (!file) {
      return
    }
    setBusy(true)
    try {
      // 头像只需在 32px 的位置展示，缩到 256px 足够，也避免撑爆 localStorage
      const dataUrl = await toImageDataUrl(file, { maxEdge: 256, quality: 0.85 })
      if (!setProfileAvatar(dataUrl)) {
        showToast({ key: 'profileAvatarSaveFailed', type: 'error' })
      }
    } catch {
      showToast({ key: 'profileAvatarReadFailed', type: 'error' })
    } finally {
      setBusy(false)
      if (fileRef.current) {
        fileRef.current.value = ''
      }
    }
  }

  return (
    <>
      <SettingCell
        label={t('profileAvatar')}
        description={t('profileAvatarDescription')}
        status={null}
        action={
          <div className={styles.profileActions}>
            <span className={styles.profileAvatar}>
              {avatar ? <img src={avatar} alt="" /> : (Array.from(displayName)[0] ?? '?')}
            </span>
            <Button
              variant="outlined"
              size="m"
              disabled={busy}
              onClick={() => fileRef.current?.click()}
            >
              {t('profileAvatarUpload')}
            </Button>
            {avatar ? (
              <Button
                variant="outlined"
                size="m"
                disabled={busy}
                onClick={() => setProfileAvatar(null)}
              >
                {t('profileAvatarRemove')}
              </Button>
            ) : null}
            <input
              ref={fileRef}
              type="file"
              accept="image/*"
              hidden
              onChange={(event) => void pickAvatar(event.target.files?.[0])}
            />
          </div>
        }
      />
      <SettingCell
        label={t('profileName')}
        description={t('profileNameDescription', { count: MAX_PROFILE_NAME_LENGTH })}
        status={null}
        action={
          <input
            className={styles.textInput}
            value={draft}
            maxLength={MAX_PROFILE_NAME_LENGTH}
            placeholder={t('profileDefaultName')}
            onChange={(event) => setDraft(event.target.value)}
            onBlur={commitName}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                event.currentTarget.blur()
              }
            }}
          />
        }
      />
    </>
  )
}
