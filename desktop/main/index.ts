import { appendFileSync, mkdirSync } from 'node:fs'
import path from 'node:path'
import { app, dialog, session } from 'electron'
import { setupFileSave } from './fileSave.js'
import { registerNetBridge } from './netBridge.js'
import { registerAppScheme, setupAppProtocol } from './protocol.js'
import { isTrustedUrl } from './trust.js'

type WindowApi = typeof import('./window.js')

let portableError: string | null = null
let windowApi: WindowApi | null = null

const debugLog = (message: string): void => {
  if (process.env.DEEPCHAT_DEBUG_LOG !== '1') {
    return
  }
  try {
    appendFileSync(
      path.join(process.cwd(), 'electron-main.log'),
      `${new Date().toISOString()} ${message}\n`,
    )
  } catch {
    // 诊断日志失败不能影响启动。
  }
}

// 必须在 app ready 之前注册 privileged scheme，否则 app:// 不是安全上下文，
// IndexedDB、localStorage、getUserMedia 都会失效。
registerAppScheme()

const setupPermissions = (): void => {
  const ses = session.defaultSession
  ses.setPermissionRequestHandler((webContents, permission, callback, details) => {
    const trusted = Boolean(webContents && isTrustedUrl(webContents.getURL()))
    const mediaTypes = 'mediaTypes' in details ? details.mediaTypes : undefined
    const audio = permission === 'media' && (mediaTypes === undefined || mediaTypes.includes('audio'))
    callback(trusted && audio)
  })
  ses.setPermissionCheckHandler((_webContents, permission, requestingOrigin) => {
    return permission === 'media' && isTrustedUrl(requestingOrigin)
  })
}

debugLog(`main start: ${process.argv.join(' ')}`)
process.on('uncaughtException', (error) => {
  debugLog(`uncaught: ${error.stack ?? String(error)}`)
})
process.on('unhandledRejection', (error) => {
  debugLog(
    `unhandled rejection: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`,
  )
})
process.on('exit', (code) => {
  debugLog(`process exit: ${code}`)
})

// electron-builder 的 portable target 会设置这个变量；把数据放在 exe 同级 data/，
// 用户复制 exe + data 就能带走完整应用。必须在 ready 之前设置。
const portableDir = process.env.PORTABLE_EXECUTABLE_DIR
if (portableDir) {
  const dataDir = path.join(portableDir, 'data')
  try {
    mkdirSync(dataDir, { recursive: true })
    app.setPath('userData', dataDir)
    app.setPath('sessionData', dataDir)
  } catch (error) {
    portableError = error instanceof Error ? error.message : String(error)
  }
}

// 开发时把 Chromium profile 放到仓库内，避免受限终端无法写 %APPDATA% 时
// Electron 在初始化 session 阶段直接崩溃。生产默认仍用系统 userData。
const devDataDir = process.env.DEEPCHAT_USER_DATA_DIR
if (!portableDir && devDataDir) {
  try {
    // app.setPath 对相对路径的行为不明确；开发 profile 固定落到仓库内的绝对路径。
    const absoluteDataDir = path.resolve(devDataDir)
    mkdirSync(absoluteDataDir, { recursive: true })
    app.setPath('userData', absoluteDataDir)
    app.setPath('sessionData', absoluteDataDir)
    debugLog(`dev user data: ${absoluteDataDir}`)
  } catch (error) {
    debugLog(
      `dev user data failed: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
}

debugLog('before app ready')

// Electron 的单实例锁依赖 Windows 命名管道；在部分受限/沙箱终端里创建管道会
// 直接中止进程（0xFFFF7003）。开发时允许显式跳过，生产默认仍启用。
const skipLock = process.env.DEEPCHAT_DISABLE_SINGLE_INSTANCE === '1'
debugLog(`requesting single instance lock (skip=${skipLock})`)
const gotLock = skipLock ? true : app.requestSingleInstanceLock()
debugLog(`single instance lock: ${gotLock}`)
if (!gotLock) {
  app.quit()
} else {
  void app
    .whenReady()
    .then(async () => {
      debugLog('app ready')
      app.setAppUserModelId('com.wrderly.deepchat')
      debugLog('app user model id set')
      if (portableError) {
        dialog.showErrorBox(
          'DeepChat',
          `无法在 ${path.dirname(portableDir ?? '')} 创建 data 目录：\n${portableError}\n\n请把便携版放到可写目录（不要放在 Program Files 或只读 U 盘）。`,
        )
        app.quit()
        return
      }

      setupPermissions()
      setupAppProtocol()
      registerNetBridge()
      setupFileSave()
      debugLog('app protocol, net bridge and file save registered')

      // 这些模块会 import electron 的 screen/nativeTheme；放到 ready 之后加载，
      // 避免在 Electron 初始化窗口系统之前触碰它们。
      const [{ setupMenu }, loadedWindowApi] = await Promise.all([
        import('./menu.js'),
        import('./window.js'),
      ])
      windowApi = loadedWindowApi
      debugLog('window modules loaded')

      app.on('second-instance', () => {
        windowApi?.focusMainWindow()
      })

      setupMenu()
      loadedWindowApi.createMainWindow()
      const [{ setupAutoUpdater }, { setupDesktopIntegration }] = await Promise.all([
        import('./updates.js'),
        import('./integration.js'),
      ])
      setupAutoUpdater()
      setupDesktopIntegration()
      debugLog('main window and desktop integration created')
    })
    .catch((error: unknown) => {
      debugLog(
        `startup failed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`,
      )
      console.error('Failed to start DeepChat:', error)
      app.quit()
    })
}

app.on('activate', () => {
  if (windowApi && !windowApi.getMainWindow()) {
    windowApi.createMainWindow()
  }
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit()
  }
})
