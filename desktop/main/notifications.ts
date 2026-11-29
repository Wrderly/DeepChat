import { Notification } from 'electron'
import type { DesktopNotificationPayload } from '../shared/ipc.js'
import { isQuitting } from './appState.js'
import { openSession } from './commands.js'
import { getDesktopSettings } from './settings.js'
import { getMainWindow } from './window.js'

const MAX_TITLE = 120
const MAX_BODY = 240

const clean = (value: unknown, limit: number): string =>
  typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, limit) : ''

/**
 * 回复完成或失败时的系统通知。
 * 只在窗口未聚焦时弹出；开关关闭、应用正在退出或系统不支持时静默跳过。
 */
export const showReplyNotification = (payload: DesktopNotificationPayload): void => {
  if (isQuitting() || !Notification.isSupported()) {
    return
  }
  if (!getDesktopSettings().notifications) {
    return
  }
  const window = getMainWindow()
  if (window?.isFocused()) {
    return
  }

  const sessionId = clean(payload.sessionId, 200)
  if (!sessionId) {
    return
  }
  const title = clean(payload.title, MAX_TITLE) || 'DeepChat'
  const body = clean(payload.body, MAX_BODY) || 'DeepChat'
  const notification = new Notification({ title, body })
  notification.on('click', () => {
    openSession(sessionId)
  })
  notification.show()
}
