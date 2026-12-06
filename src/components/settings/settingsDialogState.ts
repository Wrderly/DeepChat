import { create } from 'zustand'
import {
  defaultModelRef,
  isProviderReady,
  resolveModel,
} from '../../services/providers/select.js'
import type { ModelRef } from '../../services/providers/types.js'

/** 设置弹窗的分组：通用设置 / 模型服务 / 模型参数 / 数据管理 / 桌面端 */
export type SettingsSection = 'general' | 'providers' | 'model' | 'data' | 'desktop'

/** 设置弹窗：侧边栏底部、缺少模型或密钥时的操作与 401 提示都可以打开；section 为打开时选中的分组 */
export const useSettingsDialog = create(() => ({
  open: false,
  section: 'general' as SettingsSection,
}))

export const openSettings = (section: SettingsSection) =>
  useSettingsDialog.setState({ open: true, section })

export const closeSettings = () => useSettingsDialog.setState({ open: false })

/**
 * 检查即将使用的模型是否可用；需要密钥但尚未填写时打开「模型服务」。
 * 传入 ref 以检查实际选中的模型，避免用全局默认模型放行另一个缺密钥的提供商。
 */
export const ensureChatReady = (ref?: ModelRef | null): boolean => {
  const resolved = resolveModel(ref ?? defaultModelRef())
  if (isProviderReady(resolved?.provider)) {
    return true
  }
  openSettings('providers')
  return false
}
