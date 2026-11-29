/** 主进程与 preload 之间的网络桥协议；渲染层在 src/services/platform/desktop.ts 里有一份同构类型。 */

export interface NetBeginRequest {
  requestId: string
  url: string
  method: string
  headers: [string, string][]
  contentType?: string
  contentLength?: number
  label?: string
}

export type NetErrorCode =
  | 'invalid-url'
  | 'invalid-method'
  | 'invalid-header'
  | 'invalid-body'
  | 'too-large'
  | 'busy'
  | 'network'
  | 'timeout'
  | 'aborted'
  | 'proxy-auth'
  | 'response-too-large'

export type NetBeginResult =
  | { ok: true }
  | { ok: false; code: NetErrorCode; message: string }

export type NetEvent =
  | { type: 'head'; status: number; statusText: string; headers: [string, string][] }
  | { type: 'chunk'; bytes: Uint8Array }
  | { type: 'end' }
  | { type: 'error'; code: NetErrorCode; message: string }

export type SaveBeginResult =
  | { ok: true; saveId: string }
  | { ok: false; canceled: boolean; message?: string }

export type SaveResult =
  | { ok: true }
  | { ok: false; message: string }

export type DesktopSettings = {
  closeToTray: boolean
  launchAtLogin: boolean
  autoCheckUpdates: boolean
  notifications: boolean
  globalShortcut: string | null
}

export type DesktopNotificationPayload = {
  sessionId: string
  title: string
  body: string
}

export type DesktopCommand =
  | 'new-chat'
  | 'open-settings'
  | 'open-desktop-settings'
  | 'toggle-sider'

export type DesktopUpdateMode = 'auto' | 'check-only' | 'none'

export type DesktopCapabilities = {
  launchAtLogin: boolean
  autoUpdate: boolean
}

export type DesktopInfo = {
  version: string
  settings: DesktopSettings
  shortcutRegistered: boolean
  updateMode: DesktopUpdateMode
  capabilities: DesktopCapabilities
}

export type DesktopCheckResult = {
  ok: boolean
  code?: 'unsupported' | 'error'
  message?: string
}

export interface DesktopBridge {
  platform: string
  versions: {
    electron: string
    chrome: string
    node: string
  }
  netBegin: (input: NetBeginRequest) => Promise<NetBeginResult>
  netChunk: (requestId: string, bytes: Uint8Array) => Promise<NetBeginResult>
  netEnd: (requestId: string) => void
  netAbort: (requestId: string) => void
  onNetEvent: (listener: (event: NetEvent) => void) => () => void
  saveBegin: (name: string, size: number) => Promise<SaveBeginResult>
  saveChunk: (saveId: string, bytes: Uint8Array) => Promise<SaveResult>
  saveEnd: (saveId: string) => Promise<SaveResult>
  saveAbort: (saveId: string) => void
  getDesktopInfo: () => Promise<DesktopInfo>
  setDesktopSettings: (patch: Partial<DesktopSettings>) => Promise<DesktopInfo>
  openDataDir: () => Promise<{ ok: boolean; message?: string }>
  checkForUpdates: () => Promise<DesktopCheckResult>
  notifyReply: (payload: DesktopNotificationPayload) => void
  onCommand: (listener: (command: DesktopCommand) => void) => () => void
  onOpenSession: (listener: (sessionId: string) => void) => () => void
}
