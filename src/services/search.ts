import { API_ORIGIN, ApiError, request } from './api/client.js'
import { deepSeekApiKey } from './providers/select.js'

/**
 * DeepSeek 独立搜索 / 抓取接口。它不依赖模型协议，自定义提供商由本地代替模型调用：
 * 搜索把结果编号后交给模型阅读，抓取返回网页 Markdown 正文。
 * 文档：https://api-docs.deepseek.com/zh-cn/guides/search/
 */

export type SearchResult = {
  title: string
  url: string
  snippet: string | null
  /** 600–800 字的摘要，给模型阅读；没有时退回 snippet */
  summary: string
  siteName: string | null
  siteIcon: string | null
  /** RFC 3339，未知时为 null */
  publishedAt: string | null
  /** 0–4，-1 表示未知 */
  authority: number
  /** 0–3，越大越相关 */
  rerankScore: number
}

export type FetchedPage = {
  title: string | null
  content: string
}

const SEARCH_PATH = '/v1/tools/search'
const FETCH_PATH = '/v1/tools/fetch'

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

const stringOrNull = (value: unknown): string | null =>
  typeof value === 'string' && value.trim() ? value : null

const numberOr = (value: unknown, fallback: number): number =>
  typeof value === 'number' && Number.isFinite(value) ? value : fallback

const toSearchResult = (value: unknown): SearchResult | null => {
  if (!isRecord(value) || typeof value.url !== 'string' || !value.url) {
    return null
  }
  return {
    title: stringOrNull(value.title) ?? value.url,
    url: value.url,
    snippet: stringOrNull(value.snippet),
    summary: stringOrNull(value.summary) ?? stringOrNull(value.snippet) ?? '',
    siteName: stringOrNull(value.site_name),
    siteIcon: stringOrNull(value.site_icon),
    publishedAt: stringOrNull(value.date),
    authority: numberOr(value.authority, -1),
    rerankScore: numberOr(value.rerank_score, 0),
  }
}

/** 是否配置了可用的 DeepSeek Key；工具调用与搜索请求都依赖它 */
export const isSearchConfigured = (): boolean => Boolean(deepSeekApiKey())

const apiKey = (): string => {
  const key = deepSeekApiKey()
  if (!key) {
    throw new ApiError('http', 'DeepSeek API Key is not configured')
  }
  return key
}

const json = async (response: Response): Promise<unknown> => {
  try {
    return await response.json()
  } catch {
    throw new ApiError('protocol', 'Search service returned invalid JSON')
  }
}

/** 搜索/抓取接口的瞬时错误：限流、超时、服务端繁忙 */
const RETRYABLE_STATUS = new Set([408, 429, 500, 502, 503, 504])
const RETRY_DELAYS = [400, 1200]

const sleep = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new DOMException('Aborted', 'AbortError'))
      return
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(new DOMException('Aborted', 'AbortError'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })

/** 带退避重试的 POST；只重试网络层的瞬时状态码，协议错误直接抛出 */
const post = async (
  path: string,
  body: Record<string, unknown>,
  signal: AbortSignal
): Promise<Response> => {
  let attempt = 0
  for (;;) {
    try {
      return await request(`${API_ORIGIN}${path}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey()}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(body),
        signal,
      })
    } catch (error) {
      const retryable =
        error instanceof ApiError &&
        error.status !== undefined &&
        RETRYABLE_STATUS.has(error.status)
      if (!retryable || signal.aborted || attempt >= RETRY_DELAYS.length) {
        throw error
      }
      await sleep(RETRY_DELAYS[attempt] + Math.round(Math.random() * 200), signal)
      attempt += 1
    }
  }
}

export const searchWeb = async (
  query: string,
  options: { count?: number; oriQuestion?: string; signal: AbortSignal }
): Promise<SearchResult[]> => {
  const body: Record<string, unknown> = {
    // 接口限制 query 最长 128 个字符
    query: query.slice(0, 128),
    count: Math.min(20, Math.max(1, Math.round(options.count ?? 5))),
    need_content: false,
  }
  if (options.oriQuestion) {
    body.ori_question = options.oriQuestion.slice(0, 128)
  }
  const response = await post(SEARCH_PATH, body, options.signal)
  const payload = await json(response)
  if (!isRecord(payload) || !Array.isArray(payload.results)) {
    throw new ApiError('protocol', 'Search service returned an unexpected result')
  }
  return payload.results.flatMap((item) => {
    const result = toSearchResult(item)
    return result ? [result] : []
  })
}

export const fetchPage = async (url: string, signal: AbortSignal): Promise<FetchedPage> => {
  const response = await post(FETCH_PATH, { url }, signal)
  const payload = await json(response)
  if (
    !isRecord(payload) ||
    typeof payload.content !== 'string' ||
    !payload.content.trim()
  ) {
    throw new ApiError('protocol', 'Fetch service returned an unexpected result')
  }
  return {
    title: stringOrNull(payload.title),
    content: payload.content,
  }
}
