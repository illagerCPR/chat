import clsx from 'clsx'
import { useEffect, useMemo, useState } from 'react'
import appIconUrl from '../../assets/icon.svg'
import { useTranslate } from '../../i18n/index.js'
import {
  IconPanelLeftOutline16,
  IconPhoneOutline16,
  IconSearchOutline16,
  IconSettingsOutline16,
  NewChatIcon,
} from '../base/icons.js'
import { setSiderCollapsed } from '../../services/settings.js'
import { refreshBalance } from '../../services/balance.js'
import { useBalanceStatus } from '../balance/useBalanceStatus.js'
import { groupSessions } from '../../services/chat/sessionGroups.js'
import { newChat, removeSession, useChatStore } from '../../services/chat/store.js'
import type { SessionSummary } from '../../services/chat/types.js'
import { Button } from '../base/Button.js'
import { IconButton } from '../base/IconButton.js'
import { Menu, type MenuOption } from '../base/Menu.js'
import { usePresence } from '../base/usePresence.js'
import { Modal } from '../base/Modal.js'
import { showToast } from '../base/toastState.js'
import { APP_RELEASES_URL } from '../../services/links.js'
import { isNativeApp, openExternal } from '../../services/native.js'
import { useProfile } from '../../services/profile.js'
import { openSettings } from '../settings/settingsDialogState.js'
import { openConversationSearch } from '../search/conversationSearchState.js'
import { closeMobileSider, useMobileSider } from './mobileSiderState.js'
import { SessionItem } from './SessionItem.js'
import styles from './Sider.module.css'

/** 底部余额：显示账户可用余额，点击重新查询；未填写 API Key 时不渲染 */
const BalanceBadge = () => {
  const t = useTranslate()
  const status = useBalanceStatus()
  if (!status) {
    return null
  }
  return (
    <button
      type="button"
      className={clsx(styles.balance, status.error && styles.balanceError)}
      title={status.detail ?? t('balanceRefresh')}
      onClick={() => void refreshBalance()}
    >
      <span className={styles.balanceLabel}>{t('balanceLabel')}</span>
      <span className={styles.balanceValue}>{status.text}</span>
    </button>
  )
}

/** 左下角个人资料：头像 + 昵称，点击弹出菜单；原生端不显示「下载手机应用」 */
const ProfileButton = () => {
  const t = useTranslate()
  const name = useProfile((state) => state.name)
  const avatar = useProfile((state) => state.avatar)
  const displayName = name || t('profileDefaultName')
  // 昵称首字作为没有头像时的占位，Array.from 保证不会把 emoji 截成半个字符
  const initial = Array.from(displayName)[0] ?? '?'
  const options: MenuOption[] = []
  // 已经在手机应用里运行时，再提示下载没有意义
  if (!isNativeApp()) {
    options.push({
      key: 'download',
      label: t('profileMenuDownloadApp'),
      icon: <IconPhoneOutline16 />,
      onSelect: () => void openExternal(APP_RELEASES_URL),
    })
  }
  options.push({
    key: 'settings',
    label: t('profileMenuSettings'),
    icon: <IconSettingsOutline16 />,
    onSelect: () => openSettings('general'),
  })
  return (
    <Menu side="top" anchorClassName={styles.profileAnchor} options={options}>
      {({ open, toggle }) => (
        <button
          type="button"
          className={clsx(styles.profile, open && styles.profileOpen)}
          onClick={toggle}
          title={displayName}
          aria-label={t('profileMenu')}
        >
          <span className={styles.avatar}>{avatar ? <img src={avatar} alt="" /> : initial}</span>
          <span className={styles.profileName}>{displayName}</span>
        </button>
      )}
    </Menu>
  )
}

/**
 * 展开的侧边栏：名称与收起按钮、开启新对话、按时间分组的会话列表、底部设置；
 * 移动端放在抽屉里，收起按钮关闭抽屉。桌面端收起时保留在 DOM 里，
 * 宽度收到 0 并淡出内容，让展开/收起有连续过渡而不是硬切换。
 */
export const Sider = ({
  mobile = false,
  collapsed = false,
}: {
  mobile?: boolean
  collapsed?: boolean
}) => {
  const t = useTranslate()
  const sessions = useChatStore((state) => state.sessions)
  const activeId = useChatStore((state) => state.activeId)
  const [now, setNow] = useState(Date.now)
  const groups = useMemo(() => groupSessions(sessions, now, t), [sessions, now, t])
  const [deleting, setDeleting] = useState<SessionSummary | null>(null)
  const [deletePending, setDeletePending] = useState(false)

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>
    const refresh = () => {
      clearTimeout(timer)
      const time = Date.now()
      setNow(time)
      const midnight = new Date(time).setHours(24, 0, 0, 0)
      timer = setTimeout(refresh, midnight - time)
    }
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        refresh()
      }
    }
    refresh()
    document.addEventListener('visibilitychange', onVisibilityChange)
    window.addEventListener('focus', refresh)
    return () => {
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', onVisibilityChange)
      window.removeEventListener('focus', refresh)
    }
  }, [])

  return (
    <div className={clsx(styles.sider, mobile && styles.mobile, collapsed && styles.siderHidden)}>
      <div className={styles.top}>
        <div className={styles.brand}>
          <img className={styles.appIcon} src={appIconUrl} alt="" />
          <div className={styles.appName}>{t('appName')}</div>
        </div>
        <div className={styles.topActions}>
          <IconButton
            size="m"
            icon={<IconSearchOutline16 />}
            tooltip={t('searchConversations')}
            tooltipPlacement="bottom"
            onClick={() => {
              closeMobileSider()
              openConversationSearch()
            }}
          />
          <IconButton
            size="m"
            icon={<IconPanelLeftOutline16 />}
            tooltip={t('collapseSiderbarButton')}
            tooltipPlacement="bottom"
            onClick={() => (mobile ? closeMobileSider() : setSiderCollapsed(true))}
          />
        </div>
      </div>
      <button
        type="button"
        className={styles.newChat}
        onClick={() => {
          newChat()
          closeMobileSider()
        }}
      >
        <span className={styles.newChatIcon}>
          <NewChatIcon />
        </span>
        {t('newChat')}
      </button>
      <div className={styles.listWrap}>
        <div className={styles.list}>
          {groups.map((group) => (
            <div key={group.key} className={styles.section}>
              <div className={styles.sectionHeader}>{group.label}</div>
              {group.sessions.map((session) => (
                <SessionItem
                  key={session.id}
                  session={session}
                  active={session.id === activeId}
                  onDelete={() => setDeleting(session)}
                />
              ))}
            </div>
          ))}
        </div>
      </div>
      <div className={styles.bottom}>
        <BalanceBadge />
        <ProfileButton />
      </div>
      {deleting ? (
        <Modal
          title={t('deleteSessionModalContentTitle')}
          onClose={() => {
            if (!deletePending) {
              setDeleting(null)
            }
          }}
          footer={
            <>
              <Button variant="outlined" disabled={deletePending} onClick={() => setDeleting(null)}>
                {t('cancel')}
              </Button>
              <Button
                variant="danger"
                disabled={deletePending}
                onClick={async () => {
                  setDeletePending(true)
                  try {
                    if (await removeSession(deleting.id)) {
                      setDeleting(null)
                    } else {
                      showToast({ key: 'sessionDeleteFailed', type: 'error' })
                    }
                  } finally {
                    setDeletePending(false)
                  }
                }}
              >
                {t('delete')}
              </Button>
            </>
          }
        >
          {t('deleteSessionWithFilesDescription')}
        </Modal>
      ) : null}
    </div>
  )
}

/** 退出动画时长，与 Sider.module.css 的 drawerOut 保持一致 */
const DRAWER_EXIT_MS = 180

/** 移动端抽屉：浮在页面上方，点空白区域关闭；关闭时先播完滑出动画 */
export const MobileSider = () => {
  const open = useMobileSider((state) => state.open)
  const { mounted, closing } = usePresence(open, DRAWER_EXIT_MS)
  if (!mounted) {
    return null
  }
  return (
    <>
      <div
        className={clsx(styles.drawerMask, closing && styles.closing)}
        onClick={closeMobileSider}
      />
      <div className={clsx(styles.drawer, closing && styles.closing)}>
        <Sider mobile />
      </div>
    </>
  )
}
