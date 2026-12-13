import clsx from 'clsx'
import { useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useAnchoredPosition, useDismiss } from './anchored.js'
import { usePresence } from './usePresence.js'
import styles from './Menu.module.css'

/** 退出动画时长，与 Menu.module.css 的 menuOut 保持一致 */
const MENU_EXIT_MS = 120

export type MenuOption = {
  key: string
  label: string
  icon: ReactNode
  danger?: boolean
  onSelect: () => void
}

/** 点击触发，默认向下展开；`side` 可改成向上（贴在页面底部时用） */
export const Menu = ({
  options,
  side = 'bottom',
  anchorClassName,
  children,
}: {
  options: MenuOption[]
  side?: 'top' | 'bottom'
  anchorClassName?: string
  children: (props: { open: boolean; toggle: () => void }) => ReactNode
}) => {
  const [open, setOpen] = useState(false)
  const close = () => setOpen(false)
  // 关闭后先留着浮层播完退出动画；定位在整个过程中保持最后一次测量结果
  const { mounted, closing } = usePresence(open, MENU_EXIT_MS)
  // 左侧对齐并再左移 5px，让菜单文字与触发元素图标对齐
  const { anchorRef, floatingRef, position } = useAnchoredPosition<HTMLSpanElement, HTMLDivElement>(
    mounted,
    { side, align: 'start', alignOffset: -5, offset: 4 }
  )
  useDismiss(open, [anchorRef, floatingRef], close)

  return (
    <>
      <span ref={anchorRef} className={clsx(styles.anchor, anchorClassName)}>
        {children({ open, toggle: () => setOpen((value) => !value) })}
      </span>
      {mounted
        ? createPortal(
            <div
              ref={floatingRef}
              className={clsx(styles.menu, closing && styles.closing)}
              style={{
                ...position,
                // 向上展开的菜单以下边缘为原点，收起时看起来是缩回触发元素
                transformOrigin: side === 'top' ? 'bottom left' : 'top left',
              }}
              role="menu"
            >
              {options.map((option) => (
                <div
                  key={option.key}
                  role="menuitem"
                  className={clsx(styles.option, option.danger && styles.danger)}
                  onClick={() => {
                    setOpen(false)
                    option.onSelect()
                  }}
                >
                  <span className={styles.icon}>{option.icon}</span>
                  {option.label}
                </div>
              ))}
            </div>,
            document.body
          )
        : null}
    </>
  )
}
