import { app, dialog, net, shell } from 'electron'
import { autoUpdater } from 'electron-updater'
import type { DesktopCheckResult } from '../shared/ipc.js'
import { getDesktopSettings } from './settings.js'

let supported = false
let initialized = false
let manualCheck = false

const RELEASE_API = 'https://api.github.com/repos/Wrderly/DeepChat/releases/latest'
const RELEASE_TIMEOUT_MS = 10_000

type LatestRelease = {
  tag_name?: unknown
  html_url?: unknown
}

const parseVersion = (value: string): number[] | null => {
  const core = value.trim().replace(/^v/i, '').split(/[+-]/)[0]
  const parts = core.split('.').map((part) => Number.parseInt(part, 10))
  return parts.length === 3 && parts.every(Number.isFinite) ? parts : null
}

const compareVersions = (left: number[], right: number[]): number => {
  for (let index = 0; index < 3; index += 1) {
    if (left[index] !== right[index]) {
      return left[index] - right[index]
    }
  }
  return 0
}

/**
 * 便携版没有 app-update.yml，不能自动替换自身；这里只查 GitHub 最新 Release，
 * 有新版本时让用户手动打开下载页。查询失败也由本函数弹框，调用方无需重复提示。
 */
const checkPortableRelease = async (): Promise<DesktopCheckResult> => {
  const controller = new AbortController()
  const timer = setTimeout(() => {
    controller.abort()
  }, RELEASE_TIMEOUT_MS)
  try {
    const response = await net.fetch(RELEASE_API, {
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'DeepChat',
      },
      signal: controller.signal,
    })
    if (!response.ok) {
      throw new Error(`GitHub API 返回 ${response.status}`)
    }
    const release = (await response.json()) as LatestRelease
    if (typeof release.tag_name !== 'string') {
      throw new Error('发布信息缺少版本号')
    }
    const latest = parseVersion(release.tag_name)
    const current = parseVersion(app.getVersion())
    if (!latest || !current) {
      throw new Error(`无法解析版本号：${release.tag_name}`)
    }
    if (compareVersions(latest, current) > 0) {
      const result = await dialog.showMessageBox({
        type: 'info',
        title: '发现新版本',
        message: `DeepChat ${release.tag_name} 已发布，当前版本为 ${app.getVersion()}。`,
        detail: '便携版不会自动更新；请下载新版本后替换当前程序。',
        buttons: ['打开下载页', '稍后'],
        defaultId: 0,
        cancelId: 1,
      })
      if (result.response === 0 && typeof release.html_url === 'string') {
        await shell.openExternal(release.html_url)
      }
      return { ok: true }
    }
    await showMessage('当前已是最新版本', `当前版本：${app.getVersion()}`)
    return { ok: true }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    console.warn('[desktop] portable update check failed', message)
    await showMessage('检查新版本失败', message)
    return { ok: true }
  } finally {
    clearTimeout(timer)
  }
}

const showMessage = async (message: string, detail?: string): Promise<void> => {
  await dialog.showMessageBox({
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
      void showMessage('当前已是最新版本')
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
      void showMessage('检查更新失败', error.message)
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
    if (process.env.PORTABLE_EXECUTABLE_DIR) {
      return checkPortableRelease()
    }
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
