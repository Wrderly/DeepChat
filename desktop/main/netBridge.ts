import { ipcMain, net, type WebContents } from 'electron'
import type { ClientRequest, IncomingMessage } from 'electron'
import { isTrustedSender } from './trust.js'
import type {
  NetBeginRequest,
  NetBeginResult,
  NetErrorCode,
  NetEvent,
} from '../shared/ipc.js'

const MAX_CONCURRENT = 16
const MAX_BODY_BYTES = 128 * 1024 * 1024
const MAX_RESPONSE_BYTES = 128 * 1024 * 1024
const MAX_SSE_BYTES = 256 * 1024 * 1024
const HEAD_TIMEOUT_MS = 120_000
const IDLE_TIMEOUT_MS = 600_000
const FLUSH_BYTES = 64 * 1024
const FLUSH_MS = 16

const ALLOWED_METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'])
const BLOCKED_HEADERS = new Set([
  'host',
  'content-length',
  'connection',
  'cookie',
  'cookie2',
  'upgrade',
  'te',
  'trailer',
  'transfer-encoding',
  'keep-alive',
])

interface ActiveRequest {
  id: string
  url: string
  method: string
  sender: WebContents
  request: ClientRequest
  response: IncomingMessage | null
  done: boolean
  bodyEnded: boolean
  bodyBytes: number
  receivedBytes: number
  maxResponseBytes: number
  pending: Uint8Array[]
  pendingBytes: number
  flushTimer: NodeJS.Timeout | null
  headTimer: NodeJS.Timeout
  idleTimer: NodeJS.Timeout | null
  redirects: number
}

const activeBySender = new Map<number, Map<string, ActiveRequest>>()
const watchedSenders = new WeakSet<WebContents>()

const activeFor = (sender: WebContents): Map<string, ActiveRequest> => {
  let map = activeBySender.get(sender.id)
  if (!map) {
    map = new Map()
    activeBySender.set(sender.id, map)
  }
  return map
}

const clearTimers = (active: ActiveRequest): void => {
  clearTimeout(active.headTimer)
  if (active.idleTimer) {
    clearTimeout(active.idleTimer)
    active.idleTimer = null
  }
  if (active.flushTimer) {
    clearTimeout(active.flushTimer)
    active.flushTimer = null
  }
}

const send = (active: ActiveRequest, event: NetEvent): void => {
  if (active.sender.isDestroyed()) {
    return
  }
  try {
    active.sender.send('net:event', event)
  } catch {
    // 窗口在发送瞬间销毁时忽略
  }
}

const forget = (active: ActiveRequest): void => {
  clearTimers(active)
  const map = activeBySender.get(active.sender.id)
  if (map?.get(active.id) === active) {
    map.delete(active.id)
  }
  if (map?.size === 0) {
    activeBySender.delete(active.sender.id)
  }
}

const finish = (active: ActiveRequest): void => {
  if (active.done) {
    return
  }
  active.done = true
  send(active, { type: 'end' })
  forget(active)
}

const fail = (active: ActiveRequest, code: NetErrorCode, message: string): void => {
  if (active.done) {
    return
  }
  active.done = true
  send(active, { type: 'error', code, message })
  try {
    active.request.abort()
  } catch {
    // request 可能已经在关闭流程中
  }
  forget(active)
}

const abortAllFor = (sender: WebContents): void => {
  const map = activeBySender.get(sender.id)
  if (!map) {
    return
  }
  for (const active of [...map.values()]) {
    if (active.done) {
      continue
    }
    active.done = true
    try {
      active.request.abort()
    } catch {
      // 忽略
    }
    forget(active)
  }
}

const watchSender = (sender: WebContents): void => {
  if (watchedSenders.has(sender)) {
    return
  }
  watchedSenders.add(sender)
  sender.once('destroyed', () => abortAllFor(sender))
  sender.once('render-process-gone', () => abortAllFor(sender))
}

const flushPending = (active: ActiveRequest): void => {
  if (active.flushTimer) {
    clearTimeout(active.flushTimer)
    active.flushTimer = null
  }
  if (active.pendingBytes === 0) {
    return
  }
  const chunk = new Uint8Array(Buffer.concat(active.pending, active.pendingBytes))
  active.pending = []
  active.pendingBytes = 0
  send(active, { type: 'chunk', bytes: chunk })
}

const touchIdle = (active: ActiveRequest): void => {
  if (active.idleTimer) {
    clearTimeout(active.idleTimer)
  }
  active.idleTimer = setTimeout(() => {
    fail(active, 'timeout', 'Response idle timeout')
  }, IDLE_TIMEOUT_MS)
}

const normalizeHeaders = (headers: IncomingMessage['headers']): [string, string][] =>
  Object.entries(headers).flatMap(([name, value]) => {
    if (value === undefined) {
      return []
    }
    return [[name.toLowerCase(), Array.isArray(value) ? value.join(', ') : value]] as [
      string,
      string,
    ][]
  })

const begin = (sender: WebContents, input: NetBeginRequest): NetBeginResult => {
  if (!isTrustedSender(sender)) {
    return { ok: false, code: 'invalid-url', message: 'Untrusted sender' }
  }
  watchSender(sender)
  const map = activeFor(sender)
  if (map.size >= MAX_CONCURRENT) {
    return { ok: false, code: 'busy', message: 'Too many concurrent requests' }
  }
  if (typeof input.requestId !== 'string' || input.requestId.length === 0) {
    return { ok: false, code: 'invalid-url', message: 'Missing request id' }
  }
  if (map.has(input.requestId)) {
    return { ok: false, code: 'busy', message: 'Duplicate request id' }
  }

  let target: URL
  try {
    target = new URL(input.url)
  } catch {
    return { ok: false, code: 'invalid-url', message: 'Invalid URL' }
  }
  if (target.protocol !== 'https:' && target.protocol !== 'http:') {
    return { ok: false, code: 'invalid-url', message: 'Only http(s) URLs are allowed' }
  }

  const method = String(input.method || 'GET').toUpperCase()
  if (!ALLOWED_METHODS.has(method)) {
    return { ok: false, code: 'invalid-method', message: `Unsupported method ${method}` }
  }

  const contentLength = input.contentLength
  if (
    contentLength !== undefined &&
    (!Number.isFinite(contentLength) || contentLength < 0 || contentLength > MAX_BODY_BYTES)
  ) {
    return { ok: false, code: 'too-large', message: 'Request body is too large' }
  }

  let client: ClientRequest
  try {
    client = net.request({ method, url: input.url, useSessionCookies: false })
  } catch (error) {
    return {
      ok: false,
      code: 'network',
      message: error instanceof Error ? error.message : String(error),
    }
  }

  const hasBody = method !== 'GET' && method !== 'HEAD'
  client.chunkedEncoding = hasBody

  try {
    for (const [name, value] of input.headers) {
      if (typeof name !== 'string' || typeof value !== 'string') {
        continue
      }
      const lower = name.toLowerCase()
      if (BLOCKED_HEADERS.has(lower) || lower.startsWith('proxy-')) {
        continue
      }
      client.setHeader(name, value)
    }
    if (input.contentType && !input.headers.some(([name]) => name.toLowerCase() === 'content-type')) {
      client.setHeader('content-type', input.contentType)
    }
  } catch (error) {
    return {
      ok: false,
      code: 'invalid-header',
      message: error instanceof Error ? error.message : String(error),
    }
  }

  const active: ActiveRequest = {
    id: input.requestId,
    url: input.url,
    method,
    sender,
    request: client,
    response: null,
    done: false,
    bodyEnded: false,
    bodyBytes: 0,
    receivedBytes: 0,
    maxResponseBytes: MAX_RESPONSE_BYTES,
    pending: [],
    pendingBytes: 0,
    flushTimer: null,
    headTimer: setTimeout(() => {
      fail(active, 'timeout', 'Request timed out before response')
    }, HEAD_TIMEOUT_MS),
    idleTimer: null,
    redirects: 0,
  }
  map.set(active.id, active)

  client.on('redirect', (_status, _method, redirectUrl) => {
    active.redirects += 1
    if (active.redirects > 5) {
      fail(active, 'network', 'Too many redirects')
      return
    }
    if (active.url.startsWith('https:') && redirectUrl.startsWith('http:')) {
      fail(active, 'network', 'Refusing to follow an insecure redirect')
      return
    }
    try {
      client.followRedirect()
    } catch (error) {
      fail(active, 'network', error instanceof Error ? error.message : String(error))
    }
  })

  client.on('login', (_authInfo, callback) => {
    callback()
    fail(active, 'proxy-auth', 'Proxy authentication required')
  })

  client.on('response', (response) => {
    if (active.done) {
      return
    }
    clearTimeout(active.headTimer)
    active.response = response
    const contentType = String(response.headers['content-type'] ?? '')
    active.maxResponseBytes = contentType.includes('text/event-stream')
      ? MAX_SSE_BYTES
      : MAX_RESPONSE_BYTES
    send(active, {
      type: 'head',
      status: response.statusCode ?? 0,
      statusText: response.statusMessage ?? '',
      headers: normalizeHeaders(response.headers),
    })
    touchIdle(active)

    response.on('end', () => {
      if (active.done) {
        return
      }
      flushPending(active)
      finish(active)
    })
    response.on('aborted', () => {
      fail(active, 'network', 'Response aborted')
    })
    response.on('error', (error) => {
      fail(active, 'network', error instanceof Error ? error.message : String(error))
    })
    response.on('data', (chunk: Buffer) => {
      if (active.done) {
        return
      }
      touchIdle(active)
      active.receivedBytes += chunk.length
      if (active.receivedBytes > active.maxResponseBytes) {
        fail(active, 'response-too-large', 'Response exceeded the size limit')
        return
      }
      active.pending.push(new Uint8Array(chunk))
      active.pendingBytes += chunk.length
      if (active.pendingBytes >= FLUSH_BYTES) {
        flushPending(active)
        return
      }
      if (!active.flushTimer) {
        active.flushTimer = setTimeout(() => flushPending(active), FLUSH_MS)
      }
    })
  })

  client.on('error', (error) => {
    fail(active, 'network', error instanceof Error ? error.message : String(error))
  })

  client.on('abort', () => {
    if (!active.done) {
      fail(active, 'aborted', 'Request aborted')
    }
  })

  return { ok: true }
}

let registered = false

export const registerNetBridge = (): void => {
  if (registered) {
    return
  }
  registered = true

  ipcMain.handle('net:begin', (event, input: NetBeginRequest) => begin(event.sender, input))

  ipcMain.handle('net:chunk', (event, requestId: string, bytes: Uint8Array) => {
    const active = activeBySender.get(event.sender.id)?.get(requestId)
    if (!active || active.done) {
      return { ok: false, code: 'aborted', message: 'Request is not active' } satisfies NetBeginResult
    }
    if (!(bytes instanceof Uint8Array)) {
      return { ok: false, code: 'invalid-body', message: 'Invalid chunk' } satisfies NetBeginResult
    }
    active.bodyBytes += bytes.byteLength
    if (active.bodyBytes > MAX_BODY_BYTES) {
      fail(active, 'too-large', 'Request body exceeded the size limit')
      return { ok: false, code: 'too-large', message: 'Request body is too large' } satisfies NetBeginResult
    }
    try {
      active.request.write(Buffer.from(bytes))
      return { ok: true } satisfies NetBeginResult
    } catch (error) {
      fail(active, 'network', error instanceof Error ? error.message : String(error))
      return {
        ok: false,
        code: 'network',
        message: error instanceof Error ? error.message : String(error),
      } satisfies NetBeginResult
    }
  })

  ipcMain.on('net:end', (event, requestId: string) => {
    const active = activeBySender.get(event.sender.id)?.get(requestId)
    if (!active || active.done || active.bodyEnded) {
      return
    }
    active.bodyEnded = true
    try {
      active.request.end()
    } catch (error) {
      fail(active, 'network', error instanceof Error ? error.message : String(error))
    }
  })

  ipcMain.on('net:abort', (event, requestId: string) => {
    const active = activeBySender.get(event.sender.id)?.get(requestId)
    if (!active || active.done) {
      return
    }
    active.done = true
    try {
      active.request.abort()
    } catch {
      // 忽略
    }
    forget(active)
  })
}
