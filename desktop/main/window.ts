import path from 'node:path'
import { BrowserWindow, app, dialog, nativeTheme, shell } from 'electron'
import { APP_ORIGIN } from '../shared/constants.js'
import { isQuitting } from './appState.js'
import { getDesktopSettings, resolveWindowState, scheduleWindowStateSave } from './settings.js'

let mainWindow: BrowserWindow | null = null

const windowBackground = (): string => (nativeTheme.shouldUseDarkColors ? '#151517' : '#ffffff')

let canHideToTray: () => boolean = () => false

/** 由集成层注入托盘状态，避免 window ↔ tray 的模块环。 */
export const setCanHideToTray = (check: () => boolean): void => {
  canHideToTray = check
}

export const getMainWindow = (): BrowserWindow | null => mainWindow

/** 退出前让渲染层把流式缓冲与待写会话落盘；窗口已销毁时直接返回。 */
export const flushMainWindow = async (): Promise<void> => {
  const window = mainWindow
  if (!window || window.isDestroyed()) {
    return
  }
  try {
    await window.webContents.executeJavaScript(
      'window.__deepchatFlush ? window.__deepchatFlush() : true',
      true
    )
  } catch (error) {
    console.warn('[desktop] flush before quit failed:', error)
  }
}

export const focusMainWindow = (): boolean => {
  if (!mainWindow) {
    return false
  }
  if (mainWindow.isMinimized()) {
    mainWindow.restore()
  }
  mainWindow.show()
  mainWindow.focus()
  return true
}

const devUrl = process.env.DEEPCHAT_DEV_URL

const isInternalUrl = (url: string): boolean => {
  if (url.startsWith(`${APP_ORIGIN}/`)) {
    return true
  }
  if (devUrl && url.startsWith(devUrl)) {
    return true
  }
  return url.startsWith('blob:')
}

const openExternalUrl = (url: string): void => {
  if (/^(https?:|mailto:)/i.test(url)) {
    void shell.openExternal(url)
  }
}

const showLoadError = (window: BrowserWindow, description: string, url: string): void => {
  if (!window.isVisible()) {
    window.show()
  }
  void dialog
    .showMessageBox(window, {
      type: 'error',
      title: 'DeepChat',
      message: 'Failed to load DeepChat',
      detail: `${description}\n${url}`,
      buttons: ['Retry', 'Quit'],
      defaultId: 0,
      cancelId: 1,
    })
    .then(({ response }) => {
      if (window.isDestroyed()) {
        return
      }
      if (response === 0) {
        window.webContents.reload()
        return
      }
      app.quit()
    })
    .catch((error: unknown) => {
      console.error('Failed to show load error dialog:', error)
      app.quit()
    })
}

export const createMainWindow = (): BrowserWindow => {
  if (mainWindow) {
    focusMainWindow()
    return mainWindow
  }

  const state = resolveWindowState()
  const window = new BrowserWindow({
    x: state.x,
    y: state.y,
    width: state.width,
    height: state.height,
    minWidth: 960,
    minHeight: 600,
    show: false,
    backgroundColor: windowBackground(),
    autoHideMenuBar: process.platform !== 'darwin',
    title: 'DeepChat',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
      plugins: true,
      backgroundThrottling: false,
      devTools: !app.isPackaged || process.env.DEEPCHAT_DEVTOOLS === '1',
    },
  })

  window.webContents.setWindowOpenHandler(({ url }) => {
    if (isInternalUrl(url)) {
      return { action: 'allow' }
    }
    openExternalUrl(url)
    return { action: 'deny' }
  })

  window.webContents.on('will-navigate', (event, url) => {
    if (isInternalUrl(url)) {
      return
    }
    event.preventDefault()
    openExternalUrl(url)
  })

  mainWindow = window
  if (state.maximized) {
    window.maximize()
  }

  const showFallback = setTimeout(() => {
    if (!window.isDestroyed() && !window.isVisible()) {
      window.show()
    }
  }, 3000)
  window.once('ready-to-show', () => {
    clearTimeout(showFallback)
    window.show()
  })
  window.on('closed', () => {
    clearTimeout(showFallback)
    if (mainWindow === window) {
      mainWindow = null
    }
  })

  // 关窗前让渲染进程把流式缓冲和待写会话落到 IndexedDB；最多等 3 秒。
  let allowClose = false
  let closing = false
  window.on('close', (event) => {
    // 托盘“退出”已经先 flush，并设置了这个标志；这里不能再拦回托盘。
    if (isQuitting() || allowClose) {
      return
    }
    // macOS 保持系统惯例：关闭窗口销毁窗口，应用留在 Dock。
    if (process.platform !== 'darwin' && getDesktopSettings().closeToTray && canHideToTray()) {
      event.preventDefault()
      window.hide()
      return
    }
    event.preventDefault()
    if (closing) {
      return
    }
    closing = true
    const timeout = new Promise<boolean>((resolve) => {
      setTimeout(() => resolve(true), 3000)
    })
    void Promise.race([flushMainWindow().then(() => true), timeout])
      .catch(() => true)
      .then(() => {
        if (!window.isDestroyed()) {
          allowClose = true
          window.destroy()
        }
      })
  })

  scheduleWindowStateSave(window)

  window.webContents.on('did-finish-load', () => {
    // 没有地址栏，用终端日志确认实际 origin（app://deepchat/ 或 dev URL）。
    console.log(`[desktop] loaded ${window.webContents.getURL()}`)
  })

  window.webContents.on(
    'did-fail-load',
    (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
      // -3 是 ERR_ABORTED，常见于刷新/跳转，不应该弹错误框。
      if (!isMainFrame || errorCode === -3) {
        return
      }
      showLoadError(window, `${errorDescription} (${errorCode})`, validatedURL)
    }
  )

  const devUrl = process.env.DEEPCHAT_DEV_URL
  if (devUrl) {
    void window.loadURL(devUrl)
  } else {
    void window.loadURL(`${APP_ORIGIN}/`)
  }

  if (process.env.DEEPCHAT_DEVTOOLS === '1') {
    window.webContents.openDevTools({ mode: 'detach' })
  }

  return window
}
