import { useEffect, useRef, useState, type ChangeEvent } from 'react'
import { useTranslate } from '../../i18n/index.js'
import { getActiveProvider, isProviderReady } from '../../services/providers.js'
import {
  MEMORY_KIND_LIST,
  MEMORY_LIMITS,
  addMemoryItem,
  cancelInitialGeneration,
  clearMemory,
  disableMemory,
  enableMemory,
  estimateInitialGeneration,
  exportMemory,
  generateInitialMemory,
  importMemory,
  loadMemory,
  memoryKindLabel,
  memorySize,
  regenerateProfile,
  removeMemoryItem,
  saveProfile,
  setAutoExtract,
  updateMemoryItem,
  useMemory,
} from '../../services/memory/index.js'
import type { MemoryKind } from '../../services/memory/index.js'
import { Button } from '../base/Button.js'
import { Modal } from '../base/Modal.js'
import { Select } from '../base/Select.js'
import { showToast } from '../base/toastState.js'
import { SettingCell } from './SettingCell.js'
import styles from './Settings.module.css'

/**
 * 设置里的「记忆」分组：
 * - 开关与状态；开启前弹一次消费提醒（会立即分析现有会话）；
 * - 画像与条目可编辑、可增删；导出/导入/清空；
 * - 初始生成的进度弹窗（可取消，已完成的部分保留）。
 */

type EditorState = {
  mode: 'add' | 'edit'
  id?: string
  kind: MemoryKind
  content: string
}

const isAbortError = (error: unknown): boolean =>
  (error instanceof DOMException && error.name === 'AbortError') ||
  (typeof error === 'object' &&
    error !== null &&
    'name' in error &&
    (error as { name?: unknown }).name === 'AbortError')

export const MemorySettings = () => {
  const t = useTranslate()
  const supported = useMemory((state) => state.supported)
  const loaded = useMemory((state) => state.loaded)
  const loadFailed = useMemory((state) => state.loadFailed)
  const doc = useMemory((state) => state.doc)
  const generating = useMemory((state) => state.generating)
  const [enableOpen, setEnableOpen] = useState(false)
  const [estimate, setEstimate] = useState<{ sessions: number; requests: number } | null>(null)
  const [clearOpen, setClearOpen] = useState(false)
  const [editor, setEditor] = useState<EditorState | null>(null)
  const [busy, setBusy] = useState(false)
  const [profile, setProfile] = useState('')
  const [profileDirty, setProfileDirty] = useState(false)
  const fileRef = useRef<HTMLInputElement>(null)
  const profileTask = useRef<AbortController | null>(null)

  // 后台整理会更新画像：用户没有正在编辑时跟随最新内容
  useEffect(() => {
    if (!profileDirty) {
      setProfile(doc?.profile ?? '')
    }
  }, [doc?.profile, profileDirty])

  useEffect(() => () => profileTask.current?.abort(), [])

  if (loadFailed) {
    return (
      <SettingCell
        label={t('settingDialogAsideMemoryOptionLabel')}
        description={t('memoryLoadFailed')}
        status={null}
        action={
          <Button variant="outlined" size="m" onClick={() => void loadMemory()}>
            {t('retry')}
          </Button>
        }
      />
    )
  }
  if (!loaded) {
    return (
      <SettingCell
        label={t('settingDialogAsideMemoryOptionLabel')}
        description={t('memoryLoading')}
        status={null}
        action={null}
      />
    )
  }
  if (!supported) {
    return (
      <SettingCell
        label={t('settingDialogAsideMemoryOptionLabel')}
        description={t('memoryUnsupported')}
        status={null}
        action={null}
      />
    )
  }

  const stats = memorySize()
  const enabled = doc?.enabled === true

  const notifyFailure = (
    key: 'memoryGenerateFailed' | 'memoryRegenerateFailed',
    error: unknown
  ) => {
    showToast({
      key,
      params: { message: error instanceof Error ? error.message : String(error) },
      type: 'error',
    })
  }

  const openEnableDialog = async () => {
    setEnableOpen(true)
    setEstimate(null)
    try {
      setEstimate(await estimateInitialGeneration())
    } catch {
      showToast({ key: 'memoryLoadFailed', type: 'error' })
      setEstimate({ sessions: 0, requests: 1 })
    }
  }

  const confirmEnableOnly = async () => {
    try {
      if (!enabled) {
        await enableMemory()
      }
      setEnableOpen(false)
    } catch (error) {
      notifyFailure('memoryGenerateFailed', error)
    }
  }

  const confirmGenerate = async () => {
    if (busy) {
      return
    }
    if (!isProviderReady(getActiveProvider())) {
      showToast({ key: 'memoryNeedApiKey', type: 'error' })
      return
    }
    setBusy(true)
    setEnableOpen(false)
    try {
      if (!enabled) {
        await enableMemory()
      }
      await generateInitialMemory()
      showToast(t('memoryGenerated'))
    } catch (error) {
      if (!isAbortError(error)) {
        notifyFailure('memoryGenerateFailed', error)
      }
    } finally {
      setBusy(false)
    }
  }

  const saveProfileDraft = () => {
    saveProfile(profile)
    setProfileDirty(false)
    showToast(t('memoryProfileSaved'))
  }

  const saveEditor = () => {
    if (!editor) {
      return
    }
    const content = editor.content.trim()
    if (content === '') {
      return
    }
    const ok =
      editor.mode === 'add'
        ? addMemoryItem(editor.kind, content)
        : updateMemoryItem(editor.id as string, editor.kind, content)
    if (!ok) {
      showToast({ key: 'memoryItemExists', type: 'error' })
      return
    }
    setEditor(null)
  }

  const runRegenerateProfile = async () => {
    if (busy) {
      return
    }
    const controller = new AbortController()
    profileTask.current = controller
    setBusy(true)
    try {
      const ok = await regenerateProfile(controller.signal)
      if (!ok) {
        showToast({ key: 'memoryRegenerateFailed', type: 'error' })
      }
    } catch (error) {
      if (!isAbortError(error)) {
        notifyFailure('memoryRegenerateFailed', error)
      }
    } finally {
      setBusy(false)
      profileTask.current = null
    }
  }

  const exportNow = () => {
    const data = exportMemory()
    if (!data) {
      return
    }
    const url = URL.createObjectURL(data.blob)
    const link = document.createElement('a')
    link.href = url
    link.download = data.name
    link.click()
    setTimeout(() => URL.revokeObjectURL(url), 10_000)
  }

  const onImportFile = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) {
      return
    }
    setBusy(true)
    try {
      const items = await importMemory(await file.text())
      setProfileDirty(false)
      showToast(t('memoryImported', { items }))
    } catch {
      showToast({ key: 'memoryImportFailed', type: 'error' })
    } finally {
      setBusy(false)
    }
  }

  const confirmClear = async () => {
    setClearOpen(false)
    setProfileDirty(false)
    await clearMemory()
  }

  const costText =
    estimate === null
      ? t('memoryLoading')
      : estimate.sessions === 0
        ? t('memoryEnableNoSessions')
        : t('memoryEnableCost', {
            sessions: estimate.sessions,
            requests: estimate.requests,
          })

  return (
    <>
      <SettingCell
        label={t('settingDialogAsideMemoryOptionLabel')}
        description={
          doc === null
            ? t('memoryStatusEmpty')
            : `${t(enabled ? 'memoryStatusOn' : 'memoryStatusOff')} · ${t('memoryStatusDetail', {
                items: stats.items,
                chars: stats.profileChars,
              })}`
        }
        status={null}
        action={
          <Button
            variant={enabled ? 'outlined' : 'primary'}
            size="m"
            disabled={busy || generating !== null}
            onClick={() => (enabled ? disableMemory() : void openEnableDialog())}
          >
            {t(enabled ? 'memoryDisable' : 'memoryEnable')}
          </Button>
        }
      />

      {enabled ? (
        <>
          <SettingCell
            label={t('memoryAutoExtract')}
            description={t('memoryAutoExtractHint')}
            status={null}
            action={
              <label className={styles.memoryCheckbox}>
                <input
                  type="checkbox"
                  aria-label={t('memoryAutoExtract')}
                  checked={doc?.autoExtract ?? true}
                  onChange={(event) => setAutoExtract(event.target.checked)}
                />
              </label>
            }
          />

          <div className={styles.memoryBlock}>
            <div className={styles.memoryBlockHeader}>
              <span className={styles.label}>{t('memoryProfileLabel')}</span>
              <span className={styles.providerTag}>
                {stats.profileChars}/{MEMORY_LIMITS.profile}
              </span>
            </div>
            <textarea
              className={styles.providerTextarea}
              rows={4}
              maxLength={MEMORY_LIMITS.profile}
              value={profile}
              placeholder={t('memoryProfilePlaceholder')}
              spellCheck={false}
              onChange={(event) => {
                setProfile(event.target.value)
                setProfileDirty(true)
              }}
            />
            <div className={styles.memoryBlockActions}>
              <div className={styles.description}>{t('memoryProfileHint')}</div>
              <Button
                variant="outlined"
                size="s"
                disabled={!profileDirty}
                onClick={saveProfileDraft}
              >
                {t('memorySaveProfile')}
              </Button>
            </div>
          </div>

          <div className={styles.memoryBlock}>
            <div className={styles.memoryBlockHeader}>
              <span className={styles.label}>{t('memoryItemsLabel')}</span>
              <span className={styles.providerTag}>{stats.items}</span>
              <button
                type="button"
                className={styles.providerResetButton}
                onClick={() => setEditor({ mode: 'add', kind: 'fact', content: '' })}
              >
                {t('memoryAddItem')}
              </button>
            </div>
            {doc !== null && doc.items.length > 0 ? (
              <ul className={styles.memoryItems}>
                {doc.items.map((item) => (
                  <li key={item.id} className={styles.memoryItem}>
                    <div className={styles.memoryItemText}>
                      <span className={styles.providerTag}>{memoryKindLabel(item.kind)}</span>
                      <span className={styles.memoryItemContent}>{item.content}</span>
                      {item.sourceTitle ? (
                        <span className={styles.description}>
                          {t('memorySource', { title: item.sourceTitle })}
                        </span>
                      ) : null}
                    </div>
                    <div className={styles.memoryItemActions}>
                      <Button
                        variant="outlined"
                        size="s"
                        onClick={() =>
                          setEditor({
                            mode: 'edit',
                            id: item.id,
                            kind: item.kind,
                            content: item.content,
                          })
                        }
                      >
                        {t('memoryEditItem')}
                      </Button>
                      <Button variant="outlined" size="s" onClick={() => removeMemoryItem(item.id)}>
                        {t('memoryDeleteItem')}
                      </Button>
                    </div>
                  </li>
                ))}
              </ul>
            ) : (
              <div className={styles.description}>{t('memoryItemsEmpty')}</div>
            )}
          </div>

          <div className={styles.memoryBlock}>
            <div className={styles.memoryBlockActions}>
              <Button
                variant="outlined"
                size="s"
                disabled={busy || generating !== null || stats.items === 0}
                onClick={() => void runRegenerateProfile()}
              >
                {t('memoryRegenerateProfile')}
              </Button>
              <Button
                variant="outlined"
                size="s"
                disabled={busy || generating !== null}
                onClick={() => void openEnableDialog()}
              >
                {t('memoryReanalyze')}
              </Button>
              <Button variant="outlined" size="s" disabled={busy} onClick={exportNow}>
                {t('memoryExport')}
              </Button>
              <Button
                variant="outlined"
                size="s"
                disabled={busy}
                onClick={() => fileRef.current?.click()}
              >
                {t('memoryImport')}
              </Button>
              <Button
                variant="dangerOutlined"
                size="s"
                disabled={busy || generating !== null}
                onClick={() => setClearOpen(true)}
              >
                {t('memoryClear')}
              </Button>
            </div>
            <div className={styles.description}>{t('memoryHint')}</div>
            <input
              ref={fileRef}
              type="file"
              accept="application/json,.json"
              hidden
              onChange={(event) => void onImportFile(event)}
            />
          </div>
        </>
      ) : null}

      {enableOpen ? (
        <Modal
          title={t('memoryEnableTitle')}
          closable
          className={styles.memoryEnableDialog}
          onClose={() => setEnableOpen(false)}
          footer={
            <div className={styles.deleteActions}>
              <Button variant="outlined" size="m" onClick={() => setEnableOpen(false)}>
                {t('cancel')}
              </Button>
              <Button variant="outlined" size="m" onClick={() => void confirmEnableOnly()}>
                {t('memoryEnableLater')}
              </Button>
              <Button
                variant="primary"
                size="m"
                disabled={busy || estimate === null || estimate.sessions === 0}
                onClick={() => void confirmGenerate()}
              >
                {t('memoryEnableGenerate')}
              </Button>
            </div>
          }
        >
          <div className={styles.memoryDialogText}>
            <p>{t('memoryEnableIntro')}</p>
            <p className={styles.description}>{costText}</p>
          </div>
        </Modal>
      ) : null}

      {generating ? (
        <Modal
          title={t('memoryGeneratingTitle')}
          onClose={() => {}}
          footer={
            <Button variant="outlined" size="m" onClick={cancelInitialGeneration}>
              {t('memoryCancel')}
            </Button>
          }
        >
          <div className={styles.memoryDialogText}>
            <div className={styles.memoryProgressText}>
              {t('memoryGeneratingProgress', {
                done: Math.min(generating.done, generating.total),
                total: generating.total,
              })}
            </div>
            <div className={styles.memoryProgressTrack}>
              <span
                style={{
                  width: `${generating.total > 0 ? (generating.done / generating.total) * 100 : 0}%`,
                }}
              />
            </div>
            <div className={styles.description}>{t('memoryGeneratingHint')}</div>
          </div>
        </Modal>
      ) : null}

      {editor ? (
        <Modal
          title={t(
            editor.mode === 'add' ? 'memoryItemEditorAddTitle' : 'memoryItemEditorEditTitle'
          )}
          closable
          className={styles.memoryEditorDialog}
          onClose={() => setEditor(null)}
          footer={
            <div className={styles.deleteActions}>
              <Button variant="outlined" size="m" onClick={() => setEditor(null)}>
                {t('cancel')}
              </Button>
              <Button
                variant="primary"
                size="m"
                disabled={editor.content.trim() === ''}
                onClick={saveEditor}
              >
                {t('confirm')}
              </Button>
            </div>
          }
        >
          <div className={styles.memoryEditor}>
            <div className={styles.label}>{t('memoryItemKindLabel')}</div>
            <Select
              ariaLabel={t('memoryItemKindLabel')}
              value={editor.kind}
              options={MEMORY_KIND_LIST.map((kind) => ({
                value: kind,
                label: memoryKindLabel(kind),
              }))}
              onChange={(kind) => setEditor({ ...editor, kind })}
            />
            <div className={styles.label}>{t('memoryItemContentLabel')}</div>
            <textarea
              className={styles.providerTextarea}
              rows={3}
              maxLength={MEMORY_LIMITS.item}
              value={editor.content}
              placeholder={t('memoryItemContentPlaceholder')}
              spellCheck={false}
              onChange={(event) => setEditor({ ...editor, content: event.target.value })}
            />
          </div>
        </Modal>
      ) : null}

      {clearOpen ? (
        <Modal
          title={t('memoryClearTitle')}
          closable
          onClose={() => setClearOpen(false)}
          footer={
            <div className={styles.deleteActions}>
              <Button variant="outlined" size="m" onClick={() => setClearOpen(false)}>
                {t('cancel')}
              </Button>
              <Button variant="danger" size="m" onClick={() => void confirmClear()}>
                {t('delete')}
              </Button>
            </div>
          }
        >
          <div className={styles.memoryDialogText}>{t('memoryClearContent')}</div>
        </Modal>
      ) : null}
    </>
  )
}
