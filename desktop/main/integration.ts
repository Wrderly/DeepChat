import { app, globalShortcut, ipcMain, shell } from 'electron'
import type {
  DesktopCapabilities,
  DesktopInfo,
  DesktopNotificationPayload,
  DesktopSettings,
  DesktopUpdateMode,
} from '../shared/ipc.js'
import { beginQuit } from './appState.js'
import { showReplyNotification } from './notifications.js'
import { getDesktopSettings, setDesktopSettings } from './settings.js'
import { createTray, destroyTray, hasTray } from './tray.js'
import { checkForUpdates } from './updates.js'
import { flushMainWindow, focusMainWindow, setCanHideToTray } from './window.js'
import { isTrustedSender } from './trust.js'

let registeredShortcut: string | null = null
let initialized = false

const isRegistered = (accelerator: string): boolean => {
  try {
    return globalShortcut.isRegistered(accelerator)
  } catch {
    // 用户可能输入了 Electron 不认识的 accelerator；按未注册处理，不能抛出。
    return false
  }
}

const isShortcutActive = (settings: DesktopSettings): boolean =>
  settings.globalShortcut !== null &&
  registeredShortcut === settings.globalShortcut &&
  isRegistered(settings.globalShortcut)

const isPortable = (): boolean => Boolean(process.env.PORTABLE_EXECUTABLE_DIR)

const capabilities = (): DesktopCapabilities => {
  const installed = app.isPackaged && !isPortable()
  return {
    launchAtLogin:
      installed && (process.platform === 'win32' || process.platform === 'darwin'),
    autoUpdate: installed,
  }
}

const updateMode = (): DesktopUpdateMode => {
  const caps = capabilities()
  if (caps.autoUpdate) {
    return 'auto'
  }
  // 便携版不能自动替换自身，但可以检查 GitHub 上是否有新版本。
  return isPortable() ? 'check-only' : 'none'
}

const createInfo = (settings: DesktopSettings): DesktopInfo => ({
  version: app.getVersion(),
  settings,
  shortcutRegistered: isShortcutActive(settings),
  updateMode: updateMode(),
  capabilities: capabilities(),
})

const info = (): DesktopInfo => createInfo(getDesktopSettings())

const applyShortcut = (accelerator: string | null): boolean => {
  if (!accelerator) {
    if (registeredShortcut) {
      globalShortcut.unregister(registeredShortcut)
      registeredShortcut = null
    }
    return false
  }
  if (registeredShortcut === accelerator && isRegistered(accelerator)) {
    return true
  }
  // 先注册新键，成功后再释放旧键；新键冲突时旧快捷键仍然可用。
  try {
    const registered = globalShortcut.register(accelerator, () => {
      focusMainWindow()
    })
    if (!registered) {
      console.warn('[desktop] global shortcut is already in use:', accelerator)
      return false
    }
    if (registeredShortcut) {
      globalShortcut.unregister(registeredShortcut)
    }
    registeredShortcut = accelerator
    return true
  } catch (error) {
    console.warn('[desktop] invalid global shortcut:', accelerator, error)
    return false
  }
}

const applyLaunchAtLogin = (enabled: boolean): void => {
  // 开发态/便携版的登录项没有意义；只在安装版写入。
  if (
    !app.isPackaged ||
    process.env.PORTABLE_EXECUTABLE_DIR ||
    (process.platform !== 'win32' && process.platform !== 'darwin')
  ) {
    return
  }
  try {
    app.setLoginItemSettings({
      openAtLogin: enabled,
      ...(process.platform === 'darwin' ? { openAsHidden: enabled } : {}),
    })
  } catch (error) {
    console.warn('[desktop] failed to update login item:', error)
  }
}

/** 托盘和菜单退出共用：先等渲染层落盘，再绕过 close-to-tray 真正退出。 */
export const quitApplication = (): void => {
  void Promise.race([
    flushMainWindow(),
    new Promise<void>((resolve) => {
      setTimeout(resolve, 3000)
    }),
  ]).finally(() => {
    beginQuit()
    app.quit()
  })
}

const applyTray = (settings: DesktopSettings): DesktopSettings => {
  if (process.platform === 'darwin' || !settings.closeToTray) {
    destroyTray()
    return settings
  }
  if (hasTray() || createTray(quitApplication)) {
    return settings
  }
  // 托盘创建失败时不能把窗口藏起来，否则用户找不到应用。
  console.warn('[desktop] tray unavailable; disabling closeToTray')
  return setDesktopSettings({ closeToTray: false })
}

/** 立即应用托盘、开机启动与快捷键；设置页修改后调用。 */
export const applyDesktopSettings = (): DesktopInfo => {
  let settings = getDesktopSettings()
  settings = applyTray(settings)
  setCanHideToTray(hasTray)
  applyLaunchAtLogin(settings.launchAtLogin)
  applyShortcut(settings.globalShortcut)
  return createInfo(settings)
}

export const setupDesktopIntegration = (): void => {
  if (initialized) {
    applyDesktopSettings()
    return
  }
  initialized = true

  ipcMain.handle('desktop:info', (event): DesktopInfo => {
    if (!isTrustedSender(event.sender)) {
      throw new Error('Untrusted sender')
    }
    return info()
  })

  ipcMain.handle(
    'desktop:set-settings',
    (event, patch: Partial<DesktopSettings>): DesktopInfo => {
      if (!isTrustedSender(event.sender)) {
        throw new Error('Untrusted sender')
      }
      setDesktopSettings(patch)
      return applyDesktopSettings()
    }
  )

  ipcMain.handle('desktop:open-data-dir', async (event) => {
    if (!isTrustedSender(event.sender)) {
      return { ok: false, message: 'Untrusted sender' }
    }
    const message = await shell.openPath(app.getPath('userData'))
    return message ? { ok: false, message } : { ok: true }
  })

  ipcMain.handle('desktop:check-updates', async (event) => {
    if (!isTrustedSender(event.sender)) {
      return { ok: false, message: 'Untrusted sender' }
    }
    return checkForUpdates(true)
  })

  ipcMain.on('desktop:notify', (event, payload: DesktopNotificationPayload) => {
    if (!isTrustedSender(event.sender) || !payload || typeof payload !== 'object') {
      return
    }
    showReplyNotification(payload)
  })

  app.on('will-quit', () => {
    globalShortcut.unregisterAll()
  })

  applyDesktopSettings()
}
