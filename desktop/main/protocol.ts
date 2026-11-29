import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { Readable } from 'node:stream'
import type { ReadableStream as NodeReadableStream } from 'node:stream/web'
import { pathToFileURL } from 'node:url'
import { app, net, protocol } from 'electron'
import { APP_HOST, APP_SCHEME } from '../shared/constants.js'

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.ico': 'image/x-icon',
  '.wasm': 'application/wasm',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
}

const CSP_BASE = [
  "default-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https:",
  "font-src 'self' data:",
  "connect-src 'self' https:",
  "media-src 'self' blob:",
  "worker-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
]

let schemeRegistered = false

export const registerAppScheme = (): void => {
  if (schemeRegistered) {
    return
  }
  schemeRegistered = true
  protocol.registerSchemesAsPrivileged([
    {
      scheme: APP_SCHEME,
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        stream: true,
      },
    },
  ])
}

const inlineScriptHashes = (html: string): string[] => {
  const hashes: string[] = []
  const pattern = /<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi
  for (const match of html.matchAll(pattern)) {
    const source = match[1] ?? ''
    hashes.push(`'sha256-${createHash('sha256').update(source).digest('base64')}'`)
  }
  return hashes
}

const cspFor = (html: string): string => {
  const hashes = inlineScriptHashes(html)
  const scriptSrc = ["'self'", ...hashes].join(' ')
  return [...CSP_BASE, `script-src ${scriptSrc}`].join('; ')
}

const cacheControlFor = (pathname: string): string =>
  pathname === '/index.html' || pathname === '/theme-boot.js'
    ? 'no-cache'
    : 'public, max-age=31536000, immutable'

const fileHeaders = (filePath: string, pathname: string): Record<string, string> => {
  const extension = path.extname(filePath).toLowerCase()
  return {
    'content-type': MIME_TYPES[extension] ?? 'application/octet-stream',
    'cache-control': cacheControlFor(pathname),
    'x-content-type-options': 'nosniff',
  }
}

const notFound = (): Response =>
  new Response('Not found', {
    status: 404,
    headers: { 'content-type': 'text/plain; charset=utf-8' },
  })

const serveHtml = async (filePath: string): Promise<Response> => {
  const html = await readFile(filePath, 'utf8')
  return new Response(html, {
    status: 200,
    headers: {
      'content-type': MIME_TYPES['.html'],
      'cache-control': 'no-cache',
      'content-security-policy': cspFor(html),
      'x-content-type-options': 'nosniff',
    },
  })
}

const serveFile = async (filePath: string, pathname: string): Promise<Response> => {
  try {
    const fileResponse = await net.fetch(pathToFileURL(filePath).toString())
    if (fileResponse.ok) {
      return new Response(fileResponse.body, {
        status: fileResponse.status,
        headers: fileHeaders(filePath, pathname),
      })
    }
  } catch {
    // asar 内文件或 net.fetch 不支持时走 fs 流
  }

  try {
    const stream = createReadStream(filePath)
    return new Response(Readable.toWeb(stream) as NodeReadableStream<Uint8Array>, {
      status: 200,
      headers: fileHeaders(filePath, pathname),
    })
  } catch {
    return notFound()
  }
}

const handleAppRequest = async (request: Request): Promise<Response> => {
  let url: URL
  try {
    url = new URL(request.url)
  } catch {
    return notFound()
  }
  if (url.host !== APP_HOST) {
    return notFound()
  }

  let pathname: string
  try {
    pathname = decodeURIComponent(url.pathname)
  } catch {
    return new Response('Bad request', { status: 400 })
  }
  if (pathname.includes('\0')) {
    return new Response('Bad request', { status: 400 })
  }
  if (pathname === '/' || pathname === '') {
    pathname = '/index.html'
  }

  const distDir = path.join(app.getAppPath(), 'dist')
  const filePath = path.resolve(distDir, `.${pathname}`)
  const relative = path.relative(distDir, filePath)
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    return new Response('Forbidden', { status: 403 })
  }

  if (path.extname(filePath).toLowerCase() === '.html') {
    try {
      return await serveHtml(filePath)
    } catch {
      return notFound()
    }
  }
  return serveFile(filePath, pathname)
}

export const setupAppProtocol = (): void => {
  protocol.handle(APP_SCHEME, handleAppRequest)
}
