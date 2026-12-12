import { create } from 'zustand'

/**
 * 个人资料：侧边栏左下角的头像与昵称，只存在本机浏览器里（localStorage），不上传服务端。
 * 昵称留空时使用界面语言对应的默认文案；头像为 null 时用昵称首字占位。
 */
export type Profile = {
  name: string
  avatar: string | null
}

/** 昵称长度上限，按字符数而不是字节数计算 */
export const MAX_PROFILE_NAME_LENGTH = 24

const KEYS = {
  name: 'chat-demo:profile-name',
  avatar: 'chat-demo:profile-avatar',
} as const

const read = (key: string) => {
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}

const write = (key: string, value: string | null): boolean => {
  try {
    if (value === null) {
      localStorage.removeItem(key)
    } else {
      localStorage.setItem(key, value)
    }
    return true
  } catch {
    // 配额不足或存储不可用
    return false
  }
}

export const useProfile = create<Profile>(() => ({
  name: read(KEYS.name) ?? '',
  avatar: read(KEYS.avatar),
}))

export const setProfileName = (name: string) => {
  const value = name.trim().slice(0, MAX_PROFILE_NAME_LENGTH)
  write(KEYS.name, value === '' ? null : value)
  useProfile.setState({ name: value })
}

/** 头像 data URL 可能超过 localStorage 配额，写入失败时返回 false */
export const setProfileAvatar = (avatar: string | null): boolean => {
  if (!write(KEYS.avatar, avatar)) {
    return false
  }
  useProfile.setState({ avatar })
  return true
}
