import { create } from 'zustand'

/** 对话搜索面板：侧边栏搜索按钮或 Cmd/Ctrl+K 打开，选中结果或按 Esc 关闭 */
export const useConversationSearch = create(() => ({ open: false }))

export const openConversationSearch = () => useConversationSearch.setState({ open: true })

export const closeConversationSearch = () => useConversationSearch.setState({ open: false })
