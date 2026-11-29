import { app, dialog } from 'electron'
import { autoUpdater } from 'electron-updater'

/**
 * 自动更新只在安装版启用：
 * - portable 版没有 app-update.yml，也没有卸载/覆盖流程，手动替换 exe；
 * - 开发态不检查更新，避免调试时被弹窗打断。
 */
export function setupAutoUpdater(): void {
  if (!app.isPackaged || process.env.PORTABLE_EXECUTABLE_DIR) {
    return
  }

  autoUpdater.autoDownload = false
  autoUpdater.autoInstallOnAppQuit = true
  autoUpdater.allowPrerelease = false

  autoUpdater.on('update-available', (info) => {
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
  })

  // 等窗口先显示，避免首屏阶段弹更新框。
  setTimeout(() => {
    void autoUpdater.checkForUpdates().catch((error: unknown) => {
      console.warn('[desktop] update check failed', error)
    })
  }, 5000)
}
