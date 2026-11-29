import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { app, screen, type BrowserWindow } from 'electron'
import type { DesktopSettings } from '../shared/ipc.js'

export type WindowState = {
  x: number
  y: number
  width: number
  height: number
  maximized: boolean
}

type DesktopFile = {
  version: 1
  window?: Omit<WindowState, 'x' | 'y'> & { x?: number; y?: number }
  settings?: Partial<DesktopSettings>
}

const DEFAULT_WIDTH = 1280
const DEFAULT_HEIGHT = 800
const MIN_WIDTH = 960
const MIN_HEIGHT = 600

export const DEFAULT_DESKTOP_SETTINGS: DesktopSettings = {
  closeToTray: false,
  launchAtLogin: false,
  autoCheckUpdates: true,
  notifications: true,
  globalShortcut: 'CommandOrControl+Shift+Space',
}

let cache: DesktopFile | undefined

const desktopFilePath = () => path.join(app.getPath('userData'), 'desktop.json')

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const toNumber = (value: unknown): number | undefined => {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return undefined
  }
  return Math.round(value)
}

const readBoolean = (value: unknown): boolean | undefined =>
  typeof value === 'boolean' ? value : undefined

const sanitizeSettings = (value: unknown): Partial<DesktopSettings> => {
  if (!isRecord(value)) {
    return {}
  }
  const result: Partial<DesktopSettings> = {}
  const closeToTray = readBoolean(value.closeToTray)
  const launchAtLogin = readBoolean(value.launchAtLogin)
  const autoCheckUpdates = readBoolean(value.autoCheckUpdates)
  const notifications = readBoolean(value.notifications)
  if (closeToTray !== undefined) {
    result.closeToTray = closeToTray
  }
  if (launchAtLogin !== undefined) {
    result.launchAtLogin = launchAtLogin
  }
  if (autoCheckUpdates !== undefined) {
    result.autoCheckUpdates = autoCheckUpdates
  }
  if (notifications !== undefined) {
    result.notifications = notifications
  }
  if (typeof value.globalShortcut === 'string') {
    const shortcut = value.globalShortcut.trim().slice(0, 80)
    result.globalShortcut = shortcut.length > 0 ? shortcut : null
  } else if (value.globalShortcut === null) {
    result.globalShortcut = null
  }
  return result
}

const readDesktopFile = (): DesktopFile => {
  if (cache) {
    return cache
  }
  try {
    const parsed: unknown = JSON.parse(readFileSync(desktopFilePath(), 'utf8'))
    if (isRecord(parsed) && parsed.version === 1) {
      const next: DesktopFile = { version: 1 }
      if (isRecord(parsed.window)) {
        const width = toNumber(parsed.window.width)
        const height = toNumber(parsed.window.height)
        if (width !== undefined && height !== undefined) {
          next.window = {
            x: toNumber(parsed.window.x),
            y: toNumber(parsed.window.y),
            width,
            height,
            maximized: parsed.window.maximized === true,
          }
        }
      }
      next.settings = sanitizeSettings(parsed.settings)
      cache = next
      return cache
    }
  } catch (error) {
    // 首次启动、文件损坏或没有权限时都用默认值，不应该阻塞应用启动。
    console.warn('Failed to read desktop.json, using defaults:', error)
  }
  cache = { version: 1 }
  return cache
}

const writeDesktopFile = (data: DesktopFile): void => {
  cache = data
  try {
    const file = desktopFilePath()
    mkdirSync(path.dirname(file), { recursive: true })
    const temporary = `${file}.tmp`
    writeFileSync(temporary, JSON.stringify(data, null, 2))
    renameSync(temporary, file)
  } catch (error) {
    // 窗口/设置状态写失败不影响使用，下次启动回到默认值即可。
    console.warn('Failed to save desktop.json:', error)
  }
}

export const getDesktopSettings = (): DesktopSettings => ({
  ...DEFAULT_DESKTOP_SETTINGS,
  ...readDesktopFile().settings,
})

export const setDesktopSettings = (patch: Partial<DesktopSettings>): DesktopSettings => {
  const current = readDesktopFile()
  const next = { ...getDesktopSettings(), ...sanitizeSettings(patch) }
  writeDesktopFile({ ...current, version: 1, settings: next })
  return next
}

const clamp = (value: number, min: number, max: number): number =>
  Math.min(Math.max(value, min), max)

/** 把保存的位置限制在最近的显示器工作区内，避免拔掉外接屏后窗口出现在屏幕外。 */
export const resolveWindowState = (): WindowState => {
  const saved = readDesktopFile().window
  const requestedWidth = Math.max(MIN_WIDTH, saved?.width ?? DEFAULT_WIDTH)
  const requestedHeight = Math.max(MIN_HEIGHT, saved?.height ?? DEFAULT_HEIGHT)

  const point =
    saved?.x !== undefined && saved?.y !== undefined ? { x: saved.x, y: saved.y } : undefined
  const display = point ? screen.getDisplayNearestPoint(point) : screen.getPrimaryDisplay()
  const area = display.workArea
  const width = Math.min(requestedWidth, area.width)
  const height = Math.min(requestedHeight, area.height)

  return {
    x:
      point === undefined
        ? Math.round(area.x + (area.width - width) / 2)
        : clamp(point.x, area.x, area.x + area.width - width),
    y:
      point === undefined
        ? Math.round(area.y + (area.height - height) / 2)
        : clamp(point.y, area.y, area.y + area.height - height),
    width,
    height,
    maximized: saved?.maximized ?? false,
  }
}

export const saveWindowState = (window: BrowserWindow): void => {
  if (window.isDestroyed()) {
    return
  }
  const bounds = window.isMaximized() ? window.getNormalBounds() : window.getBounds()
  writeDesktopFile({
    ...readDesktopFile(),
    version: 1,
    window: { ...bounds, maximized: window.isMaximized() },
  })
}

/** 拖动/缩放会连续触发，合并成一次写盘，避免把磁盘打满。 */
export const scheduleWindowStateSave = (window: BrowserWindow): void => {
  let timer: ReturnType<typeof setTimeout> | undefined
  const save = () => {
    timer = undefined
    saveWindowState(window)
  }
  const schedule = () => {
    if (timer !== undefined) {
      clearTimeout(timer)
    }
    timer = setTimeout(save, 300)
  }

  window.on('resize', schedule)
  window.on('move', schedule)
  window.on('maximize', schedule)
  window.on('unmaximize', schedule)
  window.on('close', save)
  window.on('closed', () => {
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
  })
}
