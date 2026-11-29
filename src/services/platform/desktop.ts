/**
 * 桌面端（Electron preload）网络桥的渲染侧适配。
 *
 * 浏览器/安卓继续用原生 fetch；只有 window.deepchatDesktop 存在且网络桥启用时，
 * 才把请求交给主进程，用 Chromium 的 net 栈绕开 CORS，并保持流式读取。
 */

type NetErrorCode =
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

type NetEvent =
  | { type: 'head'; status: number; statusText: string; headers: [string, string][] }
  | { type: 'chunk'; bytes: Uint8Array }
  | { type: 'end' }
  | { type: 'error'; code: NetErrorCode; message: string }

interface NetBeginRequest {
  requestId: string
  url: string
  method: string
  headers: [string, string][]
  contentType?: string
  contentLength?: number
  label?: string
}

type NetBeginResult =
  | { ok: true }
  | { ok: false; code: NetErrorCode; message: string }

type SaveBeginResult =
  | { ok: true; saveId: string }
  | { ok: false; canceled: boolean; message?: string }

type SaveResult = { ok: true } | { ok: false; message: string }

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

interface DesktopBridge {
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

declare global {
  interface Window {
    deepchatDesktop?: DesktopBridge
    __deepchatFlush?: () => Promise<boolean>
  }
}

export const isDesktop = (): boolean =>
  typeof window !== 'undefined' && Boolean(window.deepchatDesktop)

/** 只把“完成/失败”事件交给主进程；是否真正弹出由设置和窗口焦点决定。 */
export const notifyReply = (payload: DesktopNotificationPayload): void => {
  window.deepchatDesktop?.notifyReply(payload)
}

export const onOpenSession = (listener: (sessionId: string) => void): (() => void) => {
  const bridge = window.deepchatDesktop
  return bridge ? bridge.onOpenSession(listener) : () => undefined
}

let flushHandler: (() => Promise<void>) | null = null

/**
 * 注册关窗前的落盘钩子。主进程通过 executeJavaScript 调用 window.__deepchatFlush，
 * 避免 desktop.ts 反向 import store.ts 造成循环依赖。
 */
export const registerFlushHandler = (handler: () => Promise<void>): void => {
  flushHandler = handler
  if (typeof window === 'undefined') {
    return
  }
  window.__deepchatFlush = async () => {
    if (!flushHandler) {
      return true
    }
    await flushHandler()
    return true
  }
}

const abortError = (): DOMException => new DOMException('The operation was aborted.', 'AbortError')

const newRequestId = (): string => {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
}

const newBoundary = (): string => {
  const random = newRequestId().replace(/-/g, '')
  return `----DeepChat${random}`
}

const escapeMultipartName = (value: string): string => value.replace(/["\r\n]/g, '_')
const escapeMultipartFilename = (value: string): string => value.replace(/["\\\r\n]/g, '_')

const textBytes = (value: string): Uint8Array => new TextEncoder().encode(value)

type BodyPart = Uint8Array | Blob

interface PreparedBody {
  contentType?: string
  contentLength?: number
  parts: BodyPart[]
}

const appendBlobParts = (parts: BodyPart[], blob: Blob): void => {
  const sliceSize = 4 * 1024 * 1024
  for (let offset = 0; offset < blob.size; offset += sliceSize) {
    const end = Math.min(offset + sliceSize, blob.size)
    parts.push(blob.slice(offset, end))
  }
}

const prepareFormData = (form: FormData): PreparedBody => {
  const boundary = newBoundary()
  const parts: BodyPart[] = []
  let contentLength = 0

  const pushText = (text: string): void => {
    const bytes = textBytes(text)
    parts.push(bytes)
    contentLength += bytes.byteLength
  }

  for (const [name, value] of form.entries()) {
    if (typeof value === 'string') {
      pushText(
        `--${boundary}\r\nContent-Disposition: form-data; name="${escapeMultipartName(name)}"\r\n\r\n`
      )
      pushText(value)
    } else {
      const filename = escapeMultipartFilename(value.name || 'blob')
      const type = value.type || 'application/octet-stream'
      pushText(
        `--${boundary}\r\nContent-Disposition: form-data; name="${escapeMultipartName(name)}"; filename="${filename}"\r\nContent-Type: ${type}\r\n\r\n`
      )
      appendBlobParts(parts, value)
      contentLength += value.size
    }
    pushText('\r\n')
  }

  pushText(`--${boundary}--\r\n`)
  return {
    contentType: `multipart/form-data; boundary=${boundary}`,
    contentLength,
    parts,
  }
}

const prepareBody = (body: BodyInit | null | undefined, headers: Headers): PreparedBody => {
  if (body === undefined || body === null) {
    return { parts: [] }
  }
  if (typeof body === 'string') {
    const bytes = textBytes(body)
    if (!headers.has('content-type')) {
      headers.set('content-type', 'text/plain;charset=UTF-8')
    }
    return { contentLength: bytes.byteLength, parts: [bytes] }
  }
  if (body instanceof URLSearchParams) {
    const bytes = textBytes(body.toString())
    if (!headers.has('content-type')) {
      headers.set('content-type', 'application/x-www-form-urlencoded;charset=UTF-8')
    }
    return { contentLength: bytes.byteLength, parts: [bytes] }
  }
  if (body instanceof FormData) {
    return prepareFormData(body)
  }
  if (body instanceof Blob) {
    const parts: BodyPart[] = []
    appendBlobParts(parts, body)
    return {
      contentType: body.type || undefined,
      contentLength: body.size,
      parts,
    }
  }
  if (body instanceof ArrayBuffer) {
    const bytes = new Uint8Array(body)
    return { contentLength: bytes.byteLength, parts: [bytes] }
  }
  if (ArrayBuffer.isView(body)) {
    const bytes = new Uint8Array(body.buffer, body.byteOffset, body.byteLength)
    return { contentLength: bytes.byteLength, parts: [bytes] }
  }
  if (body instanceof ReadableStream) {
    throw new Error('Streaming request bodies are not supported by the desktop bridge yet')
  }
  throw new Error('Unsupported request body type')
}

export const desktopFetch = async (
  input: RequestInfo | URL,
  init?: RequestInit
): Promise<Response> => {
  const bridge = window.deepchatDesktop
  if (!bridge) {
    throw new Error('Desktop bridge is not available')
  }

  const request = input instanceof Request ? input : null
  const url =
    typeof input === 'string' ? input : input instanceof URL ? input.toString() : request?.url
  if (!url) {
    throw new Error('Invalid request URL')
  }

  const method = (init?.method ?? request?.method ?? 'GET').toUpperCase()
  const headers = new Headers(init?.headers ?? request?.headers)
  let body: BodyInit | null | undefined = init?.body
  if (body === undefined && request?.body) {
    body = await request.arrayBuffer()
  }
  const prepared = prepareBody(body, headers)
  if (prepared.contentType && !headers.has('content-type')) {
    headers.set('content-type', prepared.contentType)
  }

  const signal = init?.signal ?? request?.signal
  if (signal?.aborted) {
    throw abortError()
  }

  const requestId = newRequestId()
  let headSeen = false
  let settled = false
  let controller: ReadableStreamDefaultController<Uint8Array> | null = null
  let resolveHead: (response: Response) => void = () => undefined
  let rejectHead: (error: unknown) => void = () => undefined

  const headPromise = new Promise<Response>((resolve, reject) => {
    resolveHead = resolve
    rejectHead = reject
  })

  const cleanup = (): void => {
    if (settled) {
      return
    }
    settled = true
    unsubscribe()
    if (signal) {
      signal.removeEventListener('abort', onAbort)
    }
  }

  const fail = (error: unknown): void => {
    if (settled) {
      return
    }
    if (!headSeen) {
      rejectHead(error)
    } else {
      try {
        controller?.error(error)
      } catch {
        // 流可能已经被消费方取消
      }
    }
    cleanup()
  }

  const onAbort = (): void => {
    bridge.netAbort(requestId)
    fail(abortError())
  }

  const unsubscribe = bridge.onNetEvent((event) => {
    if (settled) {
      return
    }
    if (event.type === 'head') {
      headSeen = true
      const noBody =
        method === 'HEAD' || event.status === 204 || event.status === 205 || event.status === 304
      let stream: ReadableStream<Uint8Array> | null = null
      if (!noBody) {
        stream = new ReadableStream<Uint8Array>({
          start(streamController) {
            controller = streamController
          },
          cancel() {
            bridge.netAbort(requestId)
          },
        })
      }
      resolveHead(
        new Response(stream, {
          status: event.status,
          statusText: event.statusText,
          headers: new Headers(event.headers),
        })
      )
      return
    }
    if (event.type === 'chunk') {
      if (!controller) {
        return
      }
      try {
        controller.enqueue(event.bytes)
      } catch {
        bridge.netAbort(requestId)
        cleanup()
      }
      return
    }
    if (event.type === 'end') {
      try {
        controller?.close()
      } catch {
        // 已关闭
      }
      cleanup()
      return
    }
    bridge.netAbort(requestId)
    fail(new Error(event.message))
  })

  if (signal) {
    signal.addEventListener('abort', onAbort, { once: true })
  }

  const beginResult = await bridge.netBegin({
    requestId,
    url,
    method,
    headers: [...headers.entries()],
    contentType: prepared.contentType,
    contentLength: prepared.contentLength,
  })
  if (!beginResult.ok) {
    cleanup()
    throw new Error(beginResult.message)
  }

  const sendBody = async (): Promise<void> => {
    for (const part of prepared.parts) {
      if (settled) {
        return
      }
      const bytes = part instanceof Uint8Array ? part : new Uint8Array(await part.arrayBuffer())
      if (bytes.byteLength === 0) {
        continue
      }
      const ack = await bridge.netChunk(requestId, bytes)
      if (!ack.ok) {
        throw new Error(ack.message)
      }
    }
    if (!settled) {
      bridge.netEnd(requestId)
    }
  }

  void sendBody().catch((error: unknown) => {
    bridge.netAbort(requestId)
    fail(error)
  })

  return headPromise
}

export type DesktopSaveResult = 'saved' | 'canceled' | 'failed'

/** 通过主进程的保存对话框分块写盘；用于 ZIP 导出和其他“另存为”操作。 */
export const saveFileToDesktop = async (
  blob: Blob,
  name: string
): Promise<DesktopSaveResult> => {
  const bridge = window.deepchatDesktop
  if (!bridge) {
    return 'failed'
  }
  const begin = await bridge.saveBegin(name, blob.size)
  if (!begin.ok) {
    return begin.canceled ? 'canceled' : 'failed'
  }
  const saveId = begin.saveId
  try {
    const sliceSize = 4 * 1024 * 1024
    for (let offset = 0; offset < blob.size; offset += sliceSize) {
      const end = Math.min(offset + sliceSize, blob.size)
      const bytes = new Uint8Array(await blob.slice(offset, end).arrayBuffer())
      const result = await bridge.saveChunk(saveId, bytes)
      if (!result.ok) {
        throw new Error(result.message)
      }
    }
    const result = await bridge.saveEnd(saveId)
    return result.ok ? 'saved' : 'failed'
  } catch {
    bridge.saveAbort(saveId)
    return 'failed'
  }
}
