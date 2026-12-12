import { useState } from 'react'
import { useTranslate } from '../../i18n/index.js'
import type { AssistantMessage } from '../../services/chat/types.js'
import { memoryKindLabel } from '../../services/memory/index.js'
import { openSettings } from '../settings/settingsDialogState.js'
import {
  IconChevronDownOutline14,
  IconChevronRightOutline14,
  IconMemoryOutline16,
} from '../base/icons.js'
import styles from './MemoryArea.module.css'

const WRITE_GROUPS = ['added', 'updated', 'removed'] as const
const WRITE_LABELS = {
  added: 'memoryWriteAdded',
  updated: 'memoryWriteUpdated',
  removed: 'memoryWriteRemoved',
} as const

/**
 * 回答上方的记忆行：与搜索步骤同样的时间线样式。
 * 「读」显示本轮注入了哪些条目，「写」显示整理后新增/修改/删除的内容，展开后可进入记忆管理。
 */
export const MemoryArea = ({ message }: { message: AssistantMessage }) => {
  const t = useTranslate()
  const [open, setOpen] = useState(false)
  const read = message.memoryRead?.items ?? []
  const write = message.memoryWrite
  if (read.length === 0 && !write) {
    return null
  }
  const summary = write
    ? WRITE_GROUPS.flatMap((group) =>
        write[group].length > 0 ? [t(WRITE_LABELS[group], { count: write[group].length })] : []
      ).join(' · ')
    : ''
  const label =
    read.length > 0 && write
      ? t('memoryReadAndWriteLabel', { count: read.length })
      : read.length > 0
        ? t('memoryReadLabel', { count: read.length })
        : t('memoryWriteLabel')
  return (
    <div className={styles.area}>
      <button
        type="button"
        className={styles.row}
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        <span className={styles.icon}>
          <IconMemoryOutline16 />
        </span>
        <span className={styles.label}>
          {label}
          {summary ? ` · ${summary}` : ''}
        </span>
        {open ? <IconChevronDownOutline14 /> : <IconChevronRightOutline14 />}
      </button>
      {open ? (
        <div className={styles.body}>
          {read.length > 0 ? (
            <ul className={styles.list}>
              {read.map((item) => (
                <li key={item.id}>
                  <span className={styles.kind}>{memoryKindLabel(item.kind)}</span>
                  {item.content}
                </li>
              ))}
            </ul>
          ) : null}
          {write ? (
            <div className={styles.write}>
              {write.profileUpdated ? (
                <div className={styles.writeTitle}>{t('memoryProfileLabel')}</div>
              ) : null}
              {WRITE_GROUPS.map((group) =>
                write[group].length === 0 ? null : (
                  <div key={group} className={styles.writeGroup}>
                    <div className={styles.writeTitle}>
                      {t(WRITE_LABELS[group], { count: write[group].length })}
                    </div>
                    <ul className={styles.list}>
                      {write[group].map((item, index) => (
                        <li key={`${group}-${index}`}>
                          <span className={styles.kind}>{memoryKindLabel(item.kind)}</span>
                          {item.content}
                        </li>
                      ))}
                    </ul>
                  </div>
                )
              )}
            </div>
          ) : null}
          <button type="button" className={styles.manage} onClick={() => openSettings('memory')}>
            {t('memoryManage')}
          </button>
        </div>
      ) : null}
    </div>
  )
}
