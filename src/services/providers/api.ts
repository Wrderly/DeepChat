import { isDeepSeekEndpoint, joinUrl } from '../api/adapter.js'
import { API_ORIGIN, request } from '../api/client.js'
import { DEEPSEEK_PROVIDER_ID } from './constants.js'
import type { ModelProvider } from './types.js'

/** 模型列表端点：内置 DeepSeek 用公开的 /models，其余由聊天路径推导，例如 /v1/chat/completions → /v1/models */
export const providerModelsUrl = (provider: ModelProvider): string => {
  if (provider.id === DEEPSEEK_PROVIDER_ID) {
    return `${API_ORIGIN}/models`
  }
  // DeepSeek 兼容中转的 apiPath 可能带 /anthropic 前缀，但模型列表在站点根路径。
  if (isDeepSeekEndpoint(provider)) {
    try {
      return `${new URL(provider.baseUrl).origin}/models`
    } catch {
      return `${API_ORIGIN}/models`
    }
  }
  const base = provider.apiPath
    .replace(/\/(messages|chat\/completions)\/?$/, '')
    .replace(/\/+$/, '')
  return joinUrl(provider.baseUrl, `${base}/models`)
}

const authHeaders = (provider: ModelProvider): Record<string, string> => {
  const headers: Record<string, string> = {}
  const deepseek = isDeepSeekEndpoint(provider)
  // 本地/内网服务可能不校验密钥：为空时不发送认证头，避免被空 Bearer 拒绝
  if (provider.apiKey) {
    if (deepseek || provider.protocol === 'openai') {
      headers.Authorization = `Bearer ${provider.apiKey}`
    } else {
      headers['x-api-key'] = provider.apiKey
    }
  }
  if (!deepseek && provider.id !== DEEPSEEK_PROVIDER_ID && provider.protocol === 'anthropic') {
    headers['anthropic-version'] = '2023-06-01'
    headers['anthropic-dangerous-direct-browser-access'] = 'true'
  }
  return { ...headers, ...(provider.extraHeaders ?? {}) }
}

/**
 * 拉取服务端的模型列表，同时用来验证密钥。
 * 兼容 OpenAI 的 { data: [{ id }] }、Anthropic 的 { data: [...] } 与 { models: [...] }。
 */
export const fetchProviderModels = async (
  provider: ModelProvider,
  signal?: AbortSignal
): Promise<string[]> => {
  const response = await request(providerModelsUrl(provider), {
    headers: authHeaders(provider),
    signal,
  })
  const body: unknown = await response.json()
  const entries =
    typeof body === 'object' && body !== null
      ? Array.isArray((body as { data?: unknown }).data)
        ? (body as { data: unknown[] }).data
        : Array.isArray((body as { models?: unknown }).models)
          ? (body as { models: unknown[] }).models
          : []
      : []
  const ids: string[] = []
  for (const entry of entries) {
    if (typeof entry === 'string' && entry) {
      ids.push(entry)
    } else if (
      typeof entry === 'object' &&
      entry !== null &&
      typeof (entry as { id?: unknown }).id === 'string'
    ) {
      const id = (entry as { id: string }).id
      if (id) {
        ids.push(id)
      }
    }
  }
  return ids
}
