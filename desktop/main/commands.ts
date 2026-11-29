import type { DesktopCommand } from '../shared/ipc.js'
import { getMainWindow } from './window.js'

/** 菜单/托盘命令先唤起窗口，再交给渲染层处理，避免命令发给隐藏页面。 */
export const sendCommand = (command: DesktopCommand): void => {
  const window = getMainWindow()
  if (!window) {
    return
  }
  if (!window.isVisible()) {
    window.show()
  }
  if (window.isMinimized()) {
    window.restore()
  }
  window.focus()
  window.webContents.send('desktop:command', command)
}
