import { getRegionName, provinces, type UserLocation } from '../location.js'
import type { Locale } from '../settings.js'
import { formatDate } from '../../utils/format.js'
import { translate } from '../../i18n/index.js'

const locationName = (location: UserLocation | null, locale: Locale): string => {
  if (!location) {
    return ''
  }
  if (location.region === 'CN' && locale === 'zh-CN') {
    const province = provinces.find((item) => item.code === location.province)
    const city = province?.cities.find((item) => item.code === location.city)
    return city?.name ?? province?.name ?? getRegionName('CN', locale)
  }
  return getRegionName(location.region, locale)
}

/** 平台字段：只接受 'Web' 与 'App'，桌面端在应用入口改成 App */
let platformName = 'Web'

/**
 * 由桌面端入口注册平台名。放在这里而不是直接 import desktop.ts，
 * 避免 store.ts → latestReminder.ts → desktop.ts → store.ts 的循环依赖。
 */
export const setReminderPlatform = (name: string): void => {
  platformName = name
}

/**
 * 模型约定的五项信息；日期与星期使用浏览器本地时区，避免 UTC 日期跨日。
 * withLocation 为 false 时地点位留空（位置字段允许为空），仍保持五个字段。
 */
export const createLatestReminder = (
  { locale, location }: { locale: Locale; location: UserLocation | null },
  { withLocation = true }: { withLocation?: boolean } = {},
  now = new Date()
): string => {
  return [
    formatDate(now),
    new Intl.DateTimeFormat(locale, { weekday: 'long' }).format(now),
    withLocation ? locationName(location, locale) : '',
    platformName,
    translate('latestReminderLanguage'),
  ].join(',')
}
