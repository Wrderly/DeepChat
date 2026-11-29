import { existsSync } from 'node:fs'
import path from 'node:path'
import { Menu, Tray, app, nativeImage } from 'electron'
import { sendCommand } from './commands.js'
import { focusMainWindow, getMainWindow } from './window.js'

let tray: Tray | null = null

export const hasTray = (): boolean => tray !== null

const trayIconPath = (): string =>
  app.isPackaged
    ? path.join(process.resourcesPath, process.platform === 'darwin' ? 'trayTemplate.png' : 'tray.png')
    : path.join(app.getAppPath(), 'build', process.platform === 'darwin' ? 'trayTemplate.png' : 'tray.png')

/**
 * 创建托盘。Linux 桌面可能没有 libappindicator，Tray 构造会抛错；
 * 返回 false 让调用方回退到“关闭即退出”，避免窗口藏起来后找不回来。
 */
export const createTray = (onQuit: () => void): boolean => {
  if (tray) {
    return true
  }
  const iconPath = trayIconPath()
  if (!existsSync(iconPath)) {
    console.warn('[desktop] tray icon missing:', iconPath)
    return false
  }
  let next: Tray | null = null
  try {
    const image = nativeImage.createFromPath(iconPath)
    if (image.isEmpty()) {
      console.warn('[desktop] tray icon is empty:', iconPath)
      return false
    }
    if (process.platform === 'darwin') {
      image.setTemplateImage(true)
    }
    next = new Tray(image)
    next.setToolTip('DeepChat')
    next.setContextMenu(
      Menu.buildFromTemplate([
        {
          label: '显示主窗口',
          click: () => {
            focusMainWindow()
          },
        },
        {
          label: '新建会话',
          click: () => {
            sendCommand('new-chat')
          },
        },
        {
          label: '设置',
          click: () => {
            sendCommand('open-settings')
          },
        },
        { type: 'separator' },
        { label: '退出', click: onQuit },
      ])
    )
    next.on('click', () => {
      const window = getMainWindow()
      if (window?.isVisible()) {
        window.hide()
      } else {
        focusMainWindow()
      }
    })
    tray = next
    return true
  } catch (error) {
    next?.destroy()
    console.warn('[desktop] failed to create tray:', error)
    return false
  }
}

export const destroyTray = (): void => {
  if (!tray) {
    return
  }
  tray.destroy()
  tray = null
}
