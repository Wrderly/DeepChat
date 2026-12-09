import type { Session } from '../chat/types.js'
import { DEFAULT_CONTEXT_WINDOW, DEEPSEEK_PROVIDER_ID } from './constants.js'
import { useProviders } from './store.js'
import type { ModelCapability, ModelProvider, ModelRef, ProviderModel } from './types.js'

export type ResolvedModel = {
  provider: ModelProvider
  model: ProviderModel
}

export const findProvider = (providerId: string | null | undefined): ModelProvider | null => {
  if (!providerId) {
    return null
  }
  return useProviders.getState().items.find((provider) => provider.id === providerId) ?? null
}

export const modelSupports = (
  model: ProviderModel | null | undefined,
  capability: ModelCapability
): boolean => Boolean(model?.capabilities.includes(capability))

export const isDeepSeekProvider = (provider: ModelProvider | null | undefined): boolean =>
  provider?.preset === 'deepseek' || provider?.id === DEEPSEEK_PROVIDER_ID

/** 搜索能力的来源：预设走服务端工具；自定义提供商在已配置 Key 且模型声明 tools 时走客户端工具 */
export type SearchMode = 'server' | 'client' | 'none'

export const searchMode = (
  provider: ModelProvider | null | undefined,
  model: ProviderModel | null | undefined,
  configured: boolean
): SearchMode => {
  if (isDeepSeekProvider(provider)) {
    return 'server'
  }
  return configured && modelSupports(model, 'tools') ? 'client' : 'none'
}

/** 提供商是否可以直接发请求：不校验密钥的本地服务，或已经填写了密钥 */
export const isProviderReady = (provider: ModelProvider | null | undefined): boolean =>
  provider ? !provider.authRequired || Boolean(provider.apiKey) : false

export const toModelRef = (provider: ModelProvider, model: ProviderModel): ModelRef => ({
  providerId: provider.id,
  modelId: model.id,
  providerName: provider.name,
  modelName: model.name,
})

/**
 * 把快照解析成当前可用的提供商与模型。
 * 模型被删除时退回该提供商的默认模型；提供商被删除时返回 null。
 */
export const resolveModel = (ref: ModelRef | null | undefined): ResolvedModel | null => {
  const provider = findProvider(ref?.providerId)
  if (!provider || provider.models.length === 0) {
    return null
  }
  const model =
    provider.models.find((item) => item.id === ref?.modelId) ??
    provider.models.find((item) => item.id === provider.defaultModelId) ??
    provider.models[0]
  return model ? { provider, model } : null
}

/** 全局默认模型：默认提供商 → 其默认模型 */
export const defaultModelRef = (): ModelRef | null => {
  const { items, defaultProviderId } = useProviders.getState()
  const provider =
    items.find((item) => item.id === defaultProviderId) ??
    items.find((item) => isProviderReady(item)) ??
    items[0]
  if (!provider) {
    return null
  }
  const model =
    provider.models.find((item) => item.id === provider.defaultModelId) ?? provider.models[0]
  return model ? toModelRef(provider, model) : null
}

/** 会话使用的模型：会话快照优先，失效时退回全局默认 */
export const sessionModelRef = (session: Session | null | undefined): ModelRef | null =>
  resolveModel(session?.model) ? (session?.model ?? null) : defaultModelRef()

/** 上下文窗口：模型上的有效配置优先，缺失或非法时退回 1M 默认值 */
export const resolveContextWindow = (ref: ModelRef | null | undefined): number => {
  const configured = resolveModel(ref)?.model.contextWindow
  return typeof configured === 'number' && Number.isFinite(configured) && configured > 0
    ? configured
    : DEFAULT_CONTEXT_WINDOW
}

/** 语音（ASR/TTS）与会话模型无关，使用内置 DeepSeek 提供商的 Key；该 Key 也供自定义提供商的客户端搜索工具使用 */
export const deepSeekProvider = (): ModelProvider | null =>
  useProviders.getState().items.find((provider) => provider.id === DEEPSEEK_PROVIDER_ID) ?? null

export const deepSeekApiKey = (): string => deepSeekProvider()?.apiKey ?? ''

/** 历史消息里没有可用提供商时，用快照里的名字兜底显示 */
export const modelRefLabel = (ref: ModelRef | null | undefined): string => {
  if (!ref) {
    return ''
  }
  const provider = findProvider(ref.providerId)
  const resolved = provider ? resolveModel(ref) : null
  const modelName =
    resolved?.model.name ??
    ref.modelName ??
    provider?.models.find((m) => m.id === ref.modelId)?.name
  const providerName = provider?.name ?? ref.providerName
  return [providerName, modelName ?? ref.modelId].filter(Boolean).join(' / ')
}
