import clsx from 'clsx'
import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react'
import { createPortal } from 'react-dom'
import { useTranslate, type TranslationKey } from '../../i18n/index.js'
import {
  searchSessions,
  supportsContentSearch,
  type SessionSearchHit,
} from '../../services/chat/db.js'
import { selectSession } from '../../services/chat/store.js'
import { IconSearchOutline16 } from '../base/icons.js'
import { usePresence } from '../base/usePresence.js'
import { closeConversationSearch, useConversationSearch } from './conversationSearchState.js'
import styles from './ConversationSearch.module.css'

const DAY = 86_400_000
/** 停止输入后的等待时间；逐字符请求在移动网络下很浪费 */
const SEARCH_DELAY = 200
/** 退出动画时长，与 ConversationSearch.module.css 的 searchPanelOut 保持一致 */
const SEARCH_EXIT_MS = 140

const startOfDay = (time: number) => new Date(time).setHours(0, 0, 0, 0)

/** 命中词包成 <mark>，大小写不敏感地逐段切分 */
const highlight = (text: string, query: string): ReactNode => {
  if (query === '') {
    return text
  }
  const lowerText = text.toLowerCase()
  const lowerQuery = query.toLowerCase()
  const parts: ReactNode[] = []
  let cursor = 0
  for (;;) {
    const index = lowerText.indexOf(lowerQuery, cursor)
    if (index === -1) {
      parts.push(text.slice(cursor))
      return parts
    }
    parts.push(text.slice(cursor, index))
    parts.push(<mark key={index}>{text.slice(index, index + query.length)}</mark>)
    cursor = index + query.length
  }
}

/** 结果右侧的时间：今天/昨天用文案，更早用日期 */
const formatTime = (time: number, t: (key: TranslationKey) => string): string => {
  const days = Math.floor((Date.now() - startOfDay(time)) / DAY)
  if (days <= 0) {
    return t('sessionHistoryTimelineLabelToday')
  }
  if (days <= 1) {
    return t('sessionHistoryTimelineLabelYesterday')
  }
  const date = new Date(time)
  const sameYear = date.getFullYear() === new Date().getFullYear()
  return sameYear
    ? `${date.getMonth() + 1}/${date.getDate()}`
    : `${date.getFullYear()}/${date.getMonth() + 1}/${date.getDate()}`
}

/**
 * 对话搜索面板：标题与消息正文一起搜，方向键选择、回车打开。
 * 面板常驻在 App 里，关闭时只渲染 null。
 */
export const ConversationSearch = () => {
  const t = useTranslate()
  const open = useConversationSearch((state) => state.open)
  // 关闭后先播完退出动画再卸载
  const { mounted, closing } = usePresence(open, SEARCH_EXIT_MS)
  const [query, setQuery] = useState('')
  const [results, setResults] = useState<SessionSearchHit[]>([])
  const [activeIndex, setActiveIndex] = useState(0)
  const [searching, setSearching] = useState(false)
  const [titleOnly, setTitleOnly] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const requestRef = useRef(0)

  // 每次打开重置输入与结果；等 portal 挂载完成再把焦点交给输入框
  useEffect(() => {
    if (!open) {
      return
    }
    setQuery('')
    setResults([])
    setActiveIndex(0)
    setSearching(false)
    const timer = setTimeout(() => inputRef.current?.focus(), 30)
    void supportsContentSearch()
      .then((supported) => setTitleOnly(!supported))
      .catch(() => setTitleOnly(false))
    return () => clearTimeout(timer)
  }, [open])

  // 停止输入后再查询；响应按请求序号丢弃，避免慢请求覆盖新结果
  useEffect(() => {
    if (!open) {
      return
    }
    const trimmed = query.trim()
    if (trimmed === '') {
      requestRef.current += 1
      setResults([])
      setSearching(false)
      return
    }
    setSearching(true)
    const timer = setTimeout(() => {
      const requestId = (requestRef.current += 1)
      void searchSessions(trimmed)
        .then((hits) => {
          if (requestId !== requestRef.current) {
            return
          }
          setResults(hits)
          setActiveIndex(0)
          setSearching(false)
        })
        .catch(() => {
          if (requestId !== requestRef.current) {
            return
          }
          setResults([])
          setSearching(false)
        })
    }, SEARCH_DELAY)
    return () => clearTimeout(timer)
  }, [open, query])

  // Esc 关闭；输入框内的方向键与回车在 onKeyDown 里处理
  useEffect(() => {
    if (!open) {
      return
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        closeConversationSearch()
      }
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [open])

  // 选中项始终滚到可视区域，长列表用键盘也能一路往下找
  useEffect(() => {
    listRef.current
      ?.querySelector<HTMLElement>('[data-active="true"]')
      ?.scrollIntoView({ block: 'nearest' })
  }, [activeIndex, results])

  if (!mounted) {
    return null
  }

  const openHit = (hit: SessionSearchHit) => {
    closeConversationSearch()
    selectSession(hit.id)
  }

  const onKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) {
      return
    }
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      setActiveIndex((index) => Math.min(index + 1, Math.max(results.length - 1, 0)))
      return
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault()
      setActiveIndex((index) => Math.max(index - 1, 0))
      return
    }
    if (event.key === 'Enter') {
      event.preventDefault()
      const hit = results[activeIndex]
      if (hit) {
        openHit(hit)
      }
    }
  }

  const hint =
    query.trim() === '' ? t('searchHint') : searching ? t('searchLoading') : t('searchNoResults')

  return createPortal(
    <div
      className={clsx(styles.overlay, closing && styles.closing)}
      onMouseDown={(event) =>
        event.target === event.currentTarget && !closing && closeConversationSearch()
      }
    >
      <div
        className={clsx(styles.panel, closing && styles.closing)}
        role="dialog"
        aria-modal="true"
        aria-label={t('searchConversations')}
      >
        <div className={styles.field}>
          <span className={styles.fieldIcon}>
            <IconSearchOutline16 />
          </span>
          <input
            ref={inputRef}
            className={styles.input}
            value={query}
            placeholder={t('searchPlaceholder')}
            aria-label={t('searchConversations')}
            autoComplete="off"
            spellCheck={false}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={onKeyDown}
          />
          <kbd className={styles.kbd}>Esc</kbd>
        </div>
        <div ref={listRef} className={styles.list}>
          {results.length > 0 ? (
            results.map((hit, index) => (
              <button
                key={hit.id}
                type="button"
                data-active={index === activeIndex}
                className={clsx(styles.item, index === activeIndex && styles.itemActive)}
                onMouseEnter={() => setActiveIndex(index)}
                onClick={() => openHit(hit)}
              >
                <span className={styles.itemHead}>
                  <span className={styles.itemTitle}>
                    {hit.matchedTitle ? highlight(hit.title, query) : hit.title}
                  </span>
                  <span className={styles.itemTime}>{formatTime(hit.updatedAt, t)}</span>
                </span>
                {hit.snippet === '' ? null : (
                  <span className={styles.snippet}>{highlight(hit.snippet, query)}</span>
                )}
              </button>
            ))
          ) : (
            <div className={styles.placeholder}>{hint}</div>
          )}
        </div>
        {titleOnly ? <div className={styles.notice}>{t('searchTitleOnly')}</div> : null}
      </div>
    </div>,
    document.body
  )
}
