import { app, dialog } from 'electron'
import { autoUpdater } from 'electron-updater'
import type { DesktopCheckResult } from '../shared/ipc.js'
import { getDesktopSettings } from './settings.js'

let supported = false
let initialized = false
let manualCheck = false

const showMessage = (message: string, detail?: string): void => {
  void dialog.showMessageBox({
    type: 'info',
    title: 'DeepChat',
    message,
    ...(detail ? { detail } : {}),
  })
}

/**
 * 自动更新只在安装版启用：
 * - portable 版没有 app-update.yml，也没有卸载/覆盖流程，手动替换 exe；
 * - 开发态不检查更新，避免调试时被弹窗打断。
 */
export function setupAutoUpdater(): void {
  if (!app.isPackaged || process.env.PORTABLE_EXECUTABLE_DIR) {
    return
  }
  supported = true
  if (initialized) {
    return
  }
  initialized = true

  autoUpdater.autoDownload = false
  autoUpdater.autoInstallOnAppQuit = true
  autoUpdater.allowPrerelease = false

  autoUpdater.on('update-available', (info) => {
    manualCheck = false
    void dialog
      .showMessageBox({
        type: 'info',
        title: '发现新版本',
        message: `DeepChat ${info.version} 已发布，是否现在下载？`,
        buttons: ['下载', '稍后'],
        defaultId: 0,
        cancelId: 1,
      })
      .then((result) => {
        if (result.response === 0) {
          void autoUpdater.downloadUpdate().catch((error: unknown) => {
            console.warn('[desktop] update download failed', error)
          })
        }
      })
  })

  autoUpdater.on('update-not-available', () => {
    if (manualCheck) {
      manualCheck = false
      showMessage('当前已是最新版本')
    }
  })

  autoUpdater.on('update-downloaded', (info) => {
    void dialog
      .showMessageBox({
        type: 'info',
        title: '更新已下载',
        message: `DeepChat ${info.version} 已准备好，重启后安装。`,
        buttons: ['立即重启', '退出时安装'],
        defaultId: 0,
        cancelId: 1,
      })
      .then((result) => {
        if (result.response === 0) {
          autoUpdater.quitAndInstall()
        }
      })
  })

  autoUpdater.on('error', (error) => {
    console.warn('[desktop] update check failed', error.message)
    if (manualCheck) {
      manualCheck = false
      showMessage('检查更新失败', error.message)
    }
  })

  // 等窗口先显示，避免首屏阶段弹更新框；用户关闭“自动检查”后只在设置里手动检查。
  setTimeout(() => {
    if (getDesktopSettings().autoCheckUpdates) {
      void checkForUpdates(false)
    }
  }, 5000)
}

/** 手动检查与自动检查共用；返回结果只用于设置页的即时反馈。 */
export async function checkForUpdates(manual: boolean): Promise<DesktopCheckResult> {
  if (!supported) {
    return { ok: false, code: 'unsupported' }
  }
  manualCheck = manual
  try {
    await autoUpdater.checkForUpdates()
    return { ok: true }
  } catch (error) {
    manualCheck = false
    const message = error instanceof Error ? error.message : String(error)
    console.warn('[desktop] update check failed', message)
    return { ok: false, code: 'error', message }
  }
}
