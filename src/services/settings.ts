import { create } from 'zustand'
import { parseApiOptions, type ApiOptions } from './api/options.js'
import { normalizeSafetyCheckLevel, type SafetyCheckLevel } from './api/safety.js'
import type { TtsVoice } from './api/speech.js'
import { normalizeLocation, type UserLocation } from './location.js'

export type Locale = 'zh-CN' | 'en-US'

/** 主题偏好；默认跟随系统 */
export type ThemePreference = 'light' | 'dark' | 'system'

/** 内置默认系统提示词；只作为全局设置的初始值与「还原内置提示词」的目标 */
export const BUILTIN_SYSTEM_PROMPT = '该助手为DeepSeek，由深度求索公司创造。'

/**
 * 本机设置，存 localStorage：语言、主题、位置、朗读音色、深度思考与智能搜索开关、
 * 侧边栏收起状态、新对话默认使用的系统提示词、生成参数、安全审核级别与时间注入开关。
 * API Key 归属各自的模型提供商，不在这里。
 */
type Settings = {
  locale: Locale
  themePreference: ThemePreference
  location: UserLocation | null
  ttsVoice: TtsVoice
  thinking: boolean
  search: boolean
  siderCollapsed: boolean
  apiOptions: ApiOptions
  /** 新对话默认的安全审核级别；会话可单独覆盖 */
  safetyCheck: SafetyCheckLevel
  /** 新对话默认的系统提示词；会话可单独覆盖，空字符串表示不发送 */
  systemPrompt: string
  /** 提问时附带日期与星期等元数据；关闭后新提问不再附带，历史中的快照照常回传 */
  latestReminder: boolean
  /** 元数据是否包含设置里选定的地点 */
  latestReminderLocation: boolean
}

const KEYS = {
  locale: 'deepchat:locale',
  location: 'deepchat:location',
  themePreference: 'deepchat:theme-preference',
  ttsVoice: 'deepchat:tts-voice',
  thinking: 'deepchat:thinking',
  search: 'deepchat:search',
  siderCollapsed: 'deepchat:sider-collapsed',
  apiOptions: 'deepchat:api-options',
  safetyCheck: 'deepchat:safety-check',
  systemPrompt: 'deepchat:system-prompt',
  latestReminder: 'deepchat:latest-reminder',
  latestReminderLocation: 'deepchat:latest-reminder-location',
} as const

const read = (key: string) => {
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}

const write = (key: string, value: string | null) => {
  try {
    if (value === null) {
      localStorage.removeItem(key)
    } else {
      localStorage.setItem(key, value)
    }
  } catch {
    // 存储不可用时只在内存中生效
  }
}

/** 位置选择模式跟随浏览器语言，与应用内选择的界面语言无关。 */
export const isChineseBrowser = (): boolean =>
  (typeof navigator === 'undefined' ? 'zh' : navigator.language).toLowerCase().startsWith('zh')

const initialLocale = (): Locale => {
  const saved = read(KEYS.locale)
  if (saved === 'zh-CN' || saved === 'en-US') {
    return saved
  }
  return isChineseBrowser() ? 'zh-CN' : 'en-US'
}

const initialLocation = (): UserLocation | null => {
  try {
    const location = normalizeLocation(JSON.parse(read(KEYS.location) ?? 'null'))
    if (!location) {
      return null
    }
    return isChineseBrowser()
      ? location.region === 'CN' && location.province
        ? location
        : null
      : { region: location.region }
  } catch {
    return null
  }
}

/** 未保存过时跟随系统 */
const initialThemePreference = (): ThemePreference => {
  const saved = read(KEYS.themePreference)
  return saved === 'light' || saved === 'dark' ? saved : 'system'
}

/** 未保存过时使用服务器默认音色 stella（海星） */
const initialTtsVoice = (): TtsVoice => (read(KEYS.ttsVoice) === 'tide' ? 'tide' : 'stella')

/** 未保存过时不发送 safety_check，由服务端按默认策略检查 */
const initialSafetyCheck = (): SafetyCheckLevel =>
  normalizeSafetyCheckLevel(read(KEYS.safetyCheck)) ?? 'off'

/** 未保存过时使用内置提示词；保存为空字符串时保持空，表示不发送系统提示词 */
const initialSystemPrompt = (): string => read(KEYS.systemPrompt) ?? BUILTIN_SYSTEM_PROMPT

/** 未保存过时保持原有行为：附带日期与地点 */
const initialLatestReminder = (): boolean => read(KEYS.latestReminder) !== 'false'

const initialLatestReminderLocation = (): boolean =>
  read(KEYS.latestReminderLocation) !== 'false'

export const useSettings = create<Settings>(() => ({
  locale: initialLocale(),
  location: initialLocation(),
  themePreference: initialThemePreference(),
  ttsVoice: initialTtsVoice(),
  thinking: read(KEYS.thinking) === 'true',
  search: read(KEYS.search) === 'true',
  siderCollapsed: read(KEYS.siderCollapsed) === 'true',
  apiOptions: parseApiOptions(read(KEYS.apiOptions)),
  safetyCheck: initialSafetyCheck(),
  systemPrompt: initialSystemPrompt(),
  latestReminder: initialLatestReminder(),
  latestReminderLocation: initialLatestReminderLocation(),
}))

export const setLocale = (locale: Locale) => {
  write(KEYS.locale, locale)
  useSettings.setState({ locale })
}

export const setLocation = (value: UserLocation | null) => {
  const location = normalizeLocation(value)
  write(KEYS.location, location ? JSON.stringify(location) : null)
  useSettings.setState({ location })
}

export const setThemePreference = (themePreference: ThemePreference) => {
  write(KEYS.themePreference, themePreference)
  useSettings.setState({ themePreference })
}

export const setTtsVoice = (ttsVoice: TtsVoice) => {
  write(KEYS.ttsVoice, ttsVoice)
  useSettings.setState({ ttsVoice })
}

export const setThinking = (thinking: boolean) => {
  write(KEYS.thinking, String(thinking))
  useSettings.setState({ thinking })
}

export const setSearch = (search: boolean) => {
  write(KEYS.search, String(search))
  useSettings.setState({ search })
}

export const setSiderCollapsed = (siderCollapsed: boolean) => {
  write(KEYS.siderCollapsed, String(siderCollapsed))
  useSettings.setState({ siderCollapsed })
}

/** 新对话默认使用的生成参数；已有会话的覆盖值不受影响 */
export const setApiOptions = (apiOptions: ApiOptions) => {
  write(KEYS.apiOptions, JSON.stringify(apiOptions))
  useSettings.setState({ apiOptions })
}

/** 新对话默认的安全审核级别；已有会话的覆盖值与消息快照不受影响 */
export const setSafetyCheck = (safetyCheck: SafetyCheckLevel) => {
  write(KEYS.safetyCheck, safetyCheck)
  useSettings.setState({ safetyCheck })
}

/** 新对话默认的系统提示词；已有会话的提示词与消息快照不受影响 */
export const setSystemPrompt = (systemPrompt: string) => {
  const value = systemPrompt.trim()
  write(KEYS.systemPrompt, value)
  useSettings.setState({ systemPrompt: value })
}

/** 还原内置提示词：删除本机保存的覆盖值 */
export const resetSystemPrompt = () => {
  write(KEYS.systemPrompt, null)
  useSettings.setState({ systemPrompt: BUILTIN_SYSTEM_PROMPT })
}

/** 新提问是否附带日期等元数据；已保存的快照不受影响 */
export const setLatestReminder = (latestReminder: boolean) => {
  write(KEYS.latestReminder, String(latestReminder))
  useSettings.setState({ latestReminder })
}

/** 元数据是否包含地点；仅在新提问附带元数据时生效 */
export const setLatestReminderLocation = (latestReminderLocation: boolean) => {
  write(KEYS.latestReminderLocation, String(latestReminderLocation))
  useSettings.setState({ latestReminderLocation })
}
