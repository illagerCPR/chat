import clsx from 'clsx'
import { useEffect, useRef, useState } from 'react'
import { useTranslate, type TranslationKey } from '../../i18n/index.js'
import {
  exportHistory,
  importHistory,
  inspectHistory,
  type HistoryImportMode,
  type HistoryImportPreview,
  type HistoryImportResult,
} from '../../services/chat/backup.js'
import { useChatStore } from '../../services/chat/store.js'
import { formatDate } from '../../utils/format.js'
import { Button } from '../base/Button.js'
import { IconDownloadOutline16, IconLoadingOutline16, IconUploadOutline14 } from '../base/icons.js'
import { Modal } from '../base/Modal.js'
import { errorStatus, SettingCell, type Status } from './SettingCell.js'
import styles from './Settings.module.css'

/** 会话列表里的一行：标题与说明行在展示前已经按当前语言格式化。 */
type PickerSession = {
  id: string
  title: string
  meta: string
  /** 追加导入时会被跳过的会话（本地已存在），复选框置灰。 */
  skipped?: boolean
}

const importModes: {
  value: HistoryImportMode
  label: TranslationKey
  hint: TranslationKey
}[] = [
  { value: 'append', label: 'historyImportModeAppend', hint: 'historyImportModeAppendHint' },
  { value: 'replace', label: 'historyImportModeReplace', hint: 'historyImportModeReplaceHint' },
]

const importStatus = (mode: HistoryImportMode, result: HistoryImportResult): Status => {
  const { count, skipped } = result
  if (mode === 'replace') {
    return {
      key: count === 1 ? 'historyImportedOne' : 'historyImported',
      params: { count },
    }
  }
  if (skipped > 0) {
    return {
      key: count === 1 ? 'historyImportedAppendedOneSkipped' : 'historyImportedAppendedSkipped',
      params: { count, skipped },
    }
  }
  return {
    key: count === 1 ? 'historyImportedAppendedOne' : 'historyImportedAppended',
    params: { count },
  }
}

/** 会话勾选列表：首行全选，固定高度滚动；已存在的会话不可选，明确标注会被跳过。 */
const SessionPicker = ({
  sessions,
  selected,
  onToggle,
  onToggleAll,
}: {
  sessions: PickerSession[]
  selected: ReadonlySet<string>
  onToggle: (id: string) => void
  onToggleAll: () => void
}) => {
  const t = useTranslate()
  const selectAllRef = useRef<HTMLInputElement>(null)
  const selectable = sessions.filter((session) => !session.skipped)
  const allSelected =
    selectable.length > 0 && selectable.every((session) => selected.has(session.id))
  useEffect(() => {
    if (selectAllRef.current) {
      selectAllRef.current.indeterminate = selected.size > 0 && !allSelected
    }
  }, [selected.size, allSelected])
  return (
    <div className={styles.historySessions}>
      <label className={clsx(styles.historySessionRow, styles.historySelectAll)}>
        <input
          ref={selectAllRef}
          type="checkbox"
          checked={allSelected}
          disabled={selectable.length === 0}
          onChange={onToggleAll}
        />
        <span className={styles.historySessionTitle}>{t('historyImportSelectAll')}</span>
      </label>
      <div className={styles.historySessionScroll}>
        {sessions.map((session) => (
          <label key={session.id} className={styles.historySessionRow}>
            <input
              type="checkbox"
              checked={session.skipped || selected.has(session.id)}
              disabled={session.skipped}
              onChange={() => onToggle(session.id)}
            />
            <span className={styles.historySessionText}>
              <span className={styles.historySessionTitle}>
                {session.title || t('untitledChat')}
              </span>
              <span className={styles.historySessionMeta}>
                {session.meta}
                {session.skipped ? ` · ${t('historySessionExists')}` : ''}
              </span>
            </span>
          </label>
        ))}
      </div>
    </div>
  )
}

/**
 * 导入对话框的默认选择：追加只选本地没有的会话，覆盖则全选
 * （覆盖会删除未选中的现有对话，默认保留归档里的全部内容）。
 */
const defaultSelection = (
  preview: HistoryImportPreview | null,
  mode: HistoryImportMode
): ReadonlySet<string> =>
  new Set(
    (preview?.sessions ?? [])
      .filter((session) => mode === 'replace' || !session.exists)
      .map((session) => session.id)
  )

/** 导入暂存的选中会话，按追加或覆盖写入；返回预览、选择与提交动作给设置页。 */
export const useHistoryImport = () => {
  const [file, setFile] = useState<File | null>(null)
  const [preview, setPreview] = useState<HistoryImportPreview | null>(null)
  const [reading, setReading] = useState(false)
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set())
  const [mode, setMode] = useState<HistoryImportMode>('append')
  const [progress, setProgress] = useState<{ processed: number; total?: number } | null>(null)
  const [status, setStatus] = useState<Status>(null)
  const importing = useRef(false)
  // 读取预览可能比用户取消慢；用递增的请求号丢弃过期结果。
  const request = useRef(0)

  const clear = () => {
    setFile(null)
    setPreview(null)
    setReading(false)
    setSelected(new Set())
    setProgress(null)
  }

  const select = (next: File) => {
    const id = ++request.current
    setStatus(null)
    setFile(next)
    setPreview(null)
    setReading(true)
    setSelected(new Set())
    setMode('append')
    void inspectHistory(next)
      .then((value) => {
        if (id !== request.current) {
          return
        }
        setPreview(value)
        setSelected(defaultSelection(value, 'append'))
      })
      .catch(() => {
        if (id !== request.current) {
          return
        }
        setStatus({ key: 'historyImportFailed', error: true })
        setFile(null)
      })
      .finally(() => {
        if (id === request.current) {
          setReading(false)
        }
      })
  }

  /** 切换导入方式时按该方式的默认选择重置，避免覆盖导入残留「只选了新会话」的勾选。 */
  const changeMode = (next: HistoryImportMode) => {
    if (next === mode) {
      return
    }
    setMode(next)
    setSelected(defaultSelection(preview, next))
  }

  const toggle = (id: string) => {
    setSelected((current) => {
      const next = new Set(current)
      if (next.has(id)) {
        next.delete(id)
      } else {
        next.add(id)
      }
      return next
    })
  }

  const toggleAll = () => {
    const selectable = (preview?.sessions ?? []).filter(
      (session) => mode === 'replace' || !session.exists
    )
    setSelected(
      selectable.length > 0 && selectable.every((session) => selected.has(session.id))
        ? new Set()
        : new Set(selectable.map((session) => session.id))
    )
  }

  const cancel = () => {
    if (importing.current) {
      return
    }
    request.current += 1
    clear()
  }

  const confirm = async () => {
    if (!file || importing.current || selected.size === 0) {
      return
    }
    importing.current = true
    setProgress({ processed: 0, total: selected.size })
    try {
      const result = await importHistory(
        file,
        { mode, sessionIds: [...selected] },
        (processed, total) => setProgress({ processed, total })
      )
      setStatus(importStatus(mode, result))
      clear()
    } catch {
      setStatus({ key: 'historyImportFailed', error: true })
      clear()
    } finally {
      importing.current = false
      setProgress(null)
    }
  }

  const dismiss = () => {
    clear()
    setStatus(null)
  }

  return {
    file,
    preview,
    reading,
    /** 正在提交导入（此时不允许关闭对话框） */
    committing: progress !== null,
    busy: reading || progress !== null,
    selected,
    mode,
    progress,
    status,
    select,
    setMode: changeMode,
    toggle,
    toggleAll,
    cancel,
    confirm,
    dismiss,
  }
}

export type HistoryImportState = ReturnType<typeof useHistoryImport>

/** 「导入历史对话」一行：选文件后由对话框完成预览、勾选与提交。 */
export const ImportHistoryCell = ({
  historyImport,
  disabled,
}: {
  historyImport: HistoryImportState
  disabled: boolean
}) => {
  const t = useTranslate()
  const inputRef = useRef<HTMLInputElement>(null)
  // 读取预览期间按钮显示加载图标，但不妨碍重新选文件。
  const { busy } = historyImport

  return (
    <SettingCell
      className={busy ? styles.importing : undefined}
      label={t('historyImport')}
      description={t('historyImportDescription')}
      status={historyImport.status}
      action={
        <>
          <Button
            variant="outlined"
            size="m"
            className={clsx(styles.cellButton, styles.uploadButton)}
            aria-busy={busy}
            aria-label={busy ? t('historyImport') : undefined}
            disabled={disabled}
            onClick={() => inputRef.current?.click()}
          >
            {busy ? (
              <IconLoadingOutline16 />
            ) : (
              <>
                <IconUploadOutline14 />
                {t('upload')}
              </>
            )}
          </Button>
          <input
            ref={inputRef}
            type="file"
            accept=".zip,application/zip,application/x-zip-compressed"
            hidden
            onChange={(event) => {
              const file = event.target.files?.[0]
              event.target.value = ''
              if (file) {
                historyImport.select(file)
              }
            }}
          />
        </>
      }
    />
  )
}

/** 导入对话框：读取索引 → 选择会话与导入方式 → 提交，进度也显示在这里。 */
export const ImportHistoryDialog = ({ historyImport }: { historyImport: HistoryImportState }) => {
  const t = useTranslate()
  const { file, preview, reading, committing, selected, mode, progress } = historyImport
  if (!file) {
    return null
  }
  const sessions: PickerSession[] = (preview?.sessions ?? []).map((session) => ({
    id: session.id,
    title: session.title ?? '',
    meta: [
      t('historySessionMessageCount', { count: session.messageCount }),
      formatDate(session.createdAt),
    ]
      .filter((part) => part !== null && part !== '')
      .join(' · '),
    skipped: mode === 'append' && session.exists,
  }))
  const canImport = preview !== null && selected.size > 0 && !historyImport.busy

  return (
    <Modal
      title={t('historyImportDialogTitle')}
      className={styles.historyDialog}
      onClose={historyImport.cancel}
      footer={
        <>
          <Button
            variant="outlined"
            size="m"
            autoFocus
            disabled={committing}
            onClick={historyImport.cancel}
          >
            {t('cancel')}
          </Button>
          <Button
            variant={mode === 'replace' ? 'danger' : 'primary'}
            size="m"
            disabled={!canImport}
            onClick={() => void historyImport.confirm()}
          >
            {committing ? (
              <IconLoadingOutline16 />
            ) : (
              t(mode === 'replace' ? 'historyImportReplaceStart' : 'historyImportStart')
            )}
          </Button>
        </>
      }
    >
      {reading ? (
        <div className={styles.historyReading}>
          <IconLoadingOutline16 />
          {t('historyImportReading')}
        </div>
      ) : preview === null ? (
        <div className={styles.error}>{t('historyImportFailed')}</div>
      ) : sessions.length === 0 ? (
        <div className={styles.historyReading}>{t('historyImportNoSessions')}</div>
      ) : (
        <>
          <div
            role="radiogroup"
            aria-label={t('historyImportModeLabel')}
            className={styles.historyModes}
          >
            {importModes.map((item) => (
              <label
                key={item.value}
                className={clsx(
                  styles.historyMode,
                  mode === item.value && styles.historyModeSelected
                )}
              >
                <span className={styles.historyModeHead}>
                  <input
                    type="radio"
                    name="history-import-mode"
                    checked={mode === item.value}
                    disabled={historyImport.busy}
                    onChange={() => historyImport.setMode(item.value)}
                  />
                  <span className={item.value === 'replace' ? styles.historyModeDanger : undefined}>
                    {t(item.label)}
                  </span>
                </span>
                <span className={styles.historyModeHint}>{t(item.hint)}</span>
              </label>
            ))}
          </div>
          <SessionPicker
            sessions={sessions}
            selected={selected}
            onToggle={historyImport.toggle}
            onToggleAll={historyImport.toggleAll}
          />
          {progress ? (
            <div className={styles.importProgress}>
              <div
                className={styles.importTrack}
                role="progressbar"
                aria-label={t('historyImport')}
                aria-valuemin={0}
                aria-valuemax={progress.total ?? 0}
                aria-valuenow={progress.processed}
              >
                <span
                  style={{
                    width: `${progress.total ? (progress.processed / progress.total) * 100 : 0}%`,
                  }}
                />
              </div>
              <span>
                {progress.processed} / {progress.total ?? 0}
              </span>
            </div>
          ) : (
            <div className={styles.historyCount}>
              {t('historySelectedCount', { count: selected.size, total: sessions.length })}
            </div>
          )}
        </>
      )}
    </Modal>
  )
}

/** 「导出历史对话」一行：在对话框里勾选要导出的会话，默认全选。 */
export const ExportHistoryCell = ({ disabled }: { disabled: boolean }) => {
  const t = useTranslate()
  const sessions = useChatStore((state) => state.sessions)
  const [open, setOpen] = useState(false)
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set())
  const [busy, setBusy] = useState(false)
  const [status, setStatus] = useState<Status>(null)

  const openDialog = () => {
    setStatus(null)
    setSelected(new Set(sessions.map((session) => session.id)))
    setOpen(true)
  }

  const confirm = async () => {
    if (busy || selected.size === 0) {
      return
    }
    setBusy(true)
    try {
      const { name, blob } = await exportHistory([...selected])
      const url = URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = url
      link.download = name
      link.click()
      setTimeout(() => URL.revokeObjectURL(url), 10_000)
      setOpen(false)
    } catch (error) {
      setStatus(errorStatus('historyExportFailed', error))
    } finally {
      setBusy(false)
    }
  }

  const toggle = (id: string) => {
    setSelected((current) => {
      const next = new Set(current)
      if (next.has(id)) {
        next.delete(id)
      } else {
        next.add(id)
      }
      return next
    })
  }

  const toggleAll = () => {
    setSelected(
      selected.size === sessions.length ? new Set() : new Set(sessions.map((session) => session.id))
    )
  }

  const rows: PickerSession[] = sessions.map((session) => ({
    id: session.id,
    title: session.title,
    meta: formatDate(session.updatedAt) ?? '',
  }))

  return (
    <>
      <SettingCell
        label={t('exportHistoryLabel')}
        description={t('historyExportDescription')}
        status={status}
        action={
          <Button
            variant="outlined"
            size="m"
            className={styles.cellButton}
            disabled={disabled || busy || sessions.length === 0}
            onClick={openDialog}
          >
            <IconDownloadOutline16 />
            {t('exportAllDownload')}
          </Button>
        }
      />
      {open ? (
        <Modal
          title={t('historyExportDialogTitle')}
          className={styles.historyDialog}
          onClose={() => {
            if (!busy) {
              setOpen(false)
            }
          }}
          footer={
            <>
              <Button
                variant="outlined"
                size="m"
                autoFocus
                disabled={busy}
                onClick={() => setOpen(false)}
              >
                {t('cancel')}
              </Button>
              <Button
                variant="primary"
                size="m"
                disabled={busy || selected.size === 0}
                onClick={() => void confirm()}
              >
                {busy ? <IconLoadingOutline16 /> : t('historyExportStart')}
              </Button>
            </>
          }
        >
          <SessionPicker
            sessions={rows}
            selected={selected}
            onToggle={toggle}
            onToggleAll={toggleAll}
          />
          <div className={styles.historyCount}>
            {t('historySelectedCount', { count: selected.size, total: rows.length })}
          </div>
        </Modal>
      ) : null}
    </>
  )
}
