import type { WebContents } from 'electron'
import type { DesktopCommand } from '../shared/ipc.js'
import { getMainWindow } from './window.js'

/** 菜单/托盘/通知命令先唤起窗口，再交给渲染层处理，避免命令发给隐藏页面。 */
const revealMainWindow = (): WebContents | null => {
  const window = getMainWindow()
  if (!window) {
    return null
  }
  if (!window.isVisible()) {
    window.show()
  }
  if (window.isMinimized()) {
    window.restore()
  }
  window.focus()
  return window.webContents
}

export const sendCommand = (command: DesktopCommand): void => {
  revealMainWindow()?.send('desktop:command', command)
}

/** 点击系统通知后定位到对应会话；会话 ID 由主进程原样转发，渲染层负责校验。 */
export const openSession = (sessionId: string): void => {
  revealMainWindow()?.send('desktop:open-session', sessionId)
}
