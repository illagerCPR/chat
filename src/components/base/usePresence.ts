import { useEffect, useRef, useState } from 'react'

/**
 * 延迟卸载：visible 变 false 后先保留挂载状态一个动画周期，
 * 让退出动画播完再真正卸载。返回值里的 closing 用来挂退出动画的类名。
 *
 * 调用方必须常驻渲染（不能再用 `visible ? <X/> : null`），否则退出
 * 动画来不及播放组件就被卸载了。
 */
export const usePresence = (visible: boolean, duration: number) => {
  const [mounted, setMounted] = useState(visible)
  const [closing, setClosing] = useState(false)
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    const clear = () => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current)
        timerRef.current = null
      }
    }
    if (visible) {
      // 关闭动画播到一半又重新打开：取消卸载，直接回到打开状态
      clear()
      setMounted(true)
      setClosing(false)
      return clear
    }
    if (!mounted) {
      return clear
    }
    setClosing(true)
    timerRef.current = setTimeout(() => {
      timerRef.current = null
      setMounted(false)
      setClosing(false)
    }, duration)
    return clear
  }, [visible, mounted, duration])

  return { mounted, closing }
}
