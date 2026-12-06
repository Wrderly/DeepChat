import { create } from 'zustand'
import { createDeepSeekProvider, DEEPSEEK_PROVIDER_ID, PROVIDERS_STORAGE_KEY } from './constants.js'
import type { AnthropicCompat, ApiProtocol, ModelProvider, ProviderModel } from './types.js'

type ProvidersState = {
  items: ModelProvider[]
  defaultProviderId: string | null
}

/** 新建/编辑时由 UI 提供的字段；id、preset、createdAt 由 store 维护 */
export type ProviderInput = Pick<ModelProvider, 'name' | 'protocol' | 'baseUrl' | 'apiPath'> & {
  apiKey?: string
  authRequired?: boolean
  models?: ProviderModel[]
  defaultModelId?: string | null
  extraHeaders?: Record<string, string>
  extraBody?: Record<string, unknown>
  anthropicCompat?: AnthropicCompat
}

const createId = (): string =>
  typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `p-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`

const isProtocol = (value: unknown): value is ApiProtocol =>
  value === 'anthropic' || value === 'openai'

/** 旧的 DeepSeek 兼容中转没有 anthropicCompat 字段，按端点自动沿用扩展字段 */
const isDeepSeekBaseUrl = (baseUrl: string): boolean => {
  try {
    return new URL(baseUrl).hostname.toLowerCase() === 'api.deepseek.com'
  } catch {
    return false
  }
}

const resolveCompat = (
  value: AnthropicCompat | undefined,
  baseUrl: string,
  builtin: boolean
): AnthropicCompat =>
  builtin || value === 'deepseek' || (value === undefined && isDeepSeekBaseUrl(baseUrl))
    ? 'deepseek'
    : 'standard'

/** 一次性迁移：早期版本的模型没有 tools 能力，补上后由“不支持时自动回退”兜底 */
const TOOLS_MIGRATION_KEY = 'deepchat:providers:tools-default-v1'

/** 一次性迁移：早期版本不校验图片能力，补上 vision 以保持已有图片会话可用 */
const VISION_MIGRATION_KEY = 'deepchat:providers:vision-default-v1'

const migrateCapability = (
  items: ModelProvider[],
  capability: 'tools' | 'vision'
): { items: ModelProvider[]; changed: boolean } => {
  let changed = false
  const next = items.map((provider) => {
    if (provider.preset === 'deepseek') {
      return provider
    }
    let providerChanged = false
    const models = provider.models.map((model) => {
      if (model.capabilities.includes(capability)) {
        return model
      }
      providerChanged = true
      return { ...model, capabilities: [...model.capabilities, capability] }
    })
    if (!providerChanged) {
      return provider
    }
    changed = true
    return { ...provider, models }
  })
  return { items: next, changed }
}

const migrateTools = (items: ModelProvider[]): { items: ModelProvider[]; changed: boolean } => {
  try {
    if (localStorage.getItem(TOOLS_MIGRATION_KEY)) {
      return { items, changed: false }
    }
  } catch {
    return { items, changed: false }
  }
  return migrateCapability(items, 'tools')
}

const migrateVision = (items: ModelProvider[]): { items: ModelProvider[]; changed: boolean } => {
  try {
    if (localStorage.getItem(VISION_MIGRATION_KEY)) {
      return { items, changed: false }
    }
  } catch {
    return { items, changed: false }
  }
  return migrateCapability(items, 'vision')
}

const normalizeModels = (value: unknown): ProviderModel[] => {
  if (!Array.isArray(value)) {
    return []
  }
  return value.flatMap((item): ProviderModel[] => {
    if (typeof item !== 'object' || item === null) {
      return []
    }
    const model = item as Partial<ProviderModel>
    if (typeof model.id !== 'string' || !model.id.trim()) {
      return []
    }
    return [
      {
        id: model.id.trim(),
        name: typeof model.name === 'string' && model.name.trim() ? model.name : model.id,
        capabilities: Array.isArray(model.capabilities) ? model.capabilities : [],
      },
    ]
  })
}

/** 存储的数据可能来自旧版本或被手工改坏，逐字段收敛；内置提供商始终补回 */
const normalizeProvider = (value: unknown): ModelProvider | null => {
  if (typeof value !== 'object' || value === null) {
    return null
  }
  const provider = value as Partial<ModelProvider>
  if (typeof provider.id !== 'string' || !provider.id) {
    return null
  }
  const builtin = provider.preset === 'deepseek' || provider.id === DEEPSEEK_PROVIDER_ID
  const baseUrl = typeof provider.baseUrl === 'string' ? provider.baseUrl : ''
  const models = normalizeModels(provider.models)
  return {
    id: provider.id,
    name: typeof provider.name === 'string' && provider.name ? provider.name : provider.id,
    protocol: isProtocol(provider.protocol) ? provider.protocol : 'anthropic',
    baseUrl,
    apiPath: typeof provider.apiPath === 'string' ? provider.apiPath : '',
    apiKey: typeof provider.apiKey === 'string' ? provider.apiKey : '',
    // 旧数据没有该字段时按需要密钥处理；内置提供商不允许关闭鉴权
    authRequired: builtin ? true : provider.authRequired !== false,
    preset: builtin ? 'deepseek' : 'custom',
    models,
    defaultModelId:
      typeof provider.defaultModelId === 'string'
        ? provider.defaultModelId
        : (models[0]?.id ?? null),
    extraHeaders: provider.extraHeaders,
    extraBody: provider.extraBody,
    anthropicCompat: resolveCompat(provider.anthropicCompat, baseUrl, builtin),
    createdAt: typeof provider.createdAt === 'number' ? provider.createdAt : Date.now(),
  }
}

const normalize = (items: ModelProvider[], defaultProviderId: unknown): ProvidersState => {
  const list = items.some((provider) => provider.id === DEEPSEEK_PROVIDER_ID)
    ? items
    : [createDeepSeekProvider(), ...items]
  return {
    items: list,
    defaultProviderId:
      typeof defaultProviderId === 'string' && list.some((item) => item.id === defaultProviderId)
        ? defaultProviderId
        : (list[0]?.id ?? null),
  }
}

const read = (): ProvidersState => {
  try {
    const raw = localStorage.getItem(PROVIDERS_STORAGE_KEY)
    if (raw) {
      const parsed = JSON.parse(raw) as { items?: unknown; defaultProviderId?: unknown }
      const items = Array.isArray(parsed.items)
        ? parsed.items.flatMap((item) => normalizeProvider(item) ?? [])
        : []
      const migration = migrateTools(items)
      const vision = migrateVision(migration.items)
      const state = normalize(vision.items, parsed.defaultProviderId)
      try {
        if (migration.changed || vision.changed) {
          localStorage.setItem(PROVIDERS_STORAGE_KEY, JSON.stringify({ version: 1, ...state }))
        }
        // 只有落盘成功后才记下迁移标记，避免写失败时下次不再补能力。
        localStorage.setItem(TOOLS_MIGRATION_KEY, '1')
        localStorage.setItem(VISION_MIGRATION_KEY, '1')
      } catch {
        // 隐私模式下写失败时保持原样，下次启动会再尝试
      }
      return state
    }
  } catch {
    // 存储不可用或内容损坏时退回内置提供商
  }
  const fresh = normalize([], null)
  try {
    // 全新安装也标记迁移完成，之后新建的模型由用户自己勾选能力。
    localStorage.setItem(TOOLS_MIGRATION_KEY, '1')
    localStorage.setItem(VISION_MIGRATION_KEY, '1')
  } catch {
    // 忽略存储不可用
  }
  return fresh
}

const write = (state: ProvidersState) => {
  try {
    localStorage.setItem(PROVIDERS_STORAGE_KEY, JSON.stringify({ version: 1, ...state }))
  } catch {
    // 隐私模式下 localStorage 可能不可写；内存状态仍然可用
  }
  useProviders.setState(state)
}

export const useProviders = create<ProvidersState>(read)

const current = () => useProviders.getState()

const providerReady = (provider: ModelProvider): boolean =>
  !provider.authRequired || Boolean(provider.apiKey)

const withDefault = (models: ProviderModel[], defaultModelId: string | null): string | null =>
  defaultModelId && models.some((model) => model.id === defaultModelId)
    ? defaultModelId
    : (models[0]?.id ?? null)

export const createProvider = (input: ProviderInput): ModelProvider => {
  const models = normalizeModels(input.models ?? [])
  return {
    id: createId(),
    name: input.name.trim(),
    protocol: input.protocol,
    baseUrl: input.baseUrl.trim(),
    apiPath: input.apiPath.trim(),
    apiKey: input.apiKey ?? '',
    authRequired: input.authRequired !== false,
    preset: 'custom',
    models,
    defaultModelId: withDefault(models, input.defaultModelId ?? null),
    extraHeaders: input.extraHeaders,
    extraBody: input.extraBody,
    anthropicCompat: resolveCompat(input.anthropicCompat, input.baseUrl, false),
    createdAt: Date.now(),
  }
}

export const addProvider = (provider: ModelProvider) => {
  const state = current()
  const currentDefault = state.items.find((item) => item.id === state.defaultProviderId)
  // 当前默认提供商还缺密钥时，直接让新加的可用提供商接管，避免刚配置完仍被带去填旧密钥
  const currentReady = currentDefault ? providerReady(currentDefault) : false
  const addedReady = providerReady(provider)
  write({
    items: [...state.items, provider],
    defaultProviderId:
      state.defaultProviderId === null || (!currentReady && addedReady)
        ? provider.id
        : state.defaultProviderId,
  })
}

export const updateProvider = (id: string, update: (provider: ModelProvider) => ModelProvider) => {
  const state = current()
  const previous = state.items.find((provider) => provider.id === id)
  const wasReady = previous ? providerReady(previous) : false
  const items = state.items.map((provider): ModelProvider => {
    if (provider.id !== id) {
      return provider
    }
    const next = update(provider)
    const models = normalizeModels(next.models)
    return {
      ...next,
      id: provider.id,
      preset: provider.preset,
      authRequired:
        provider.preset === 'deepseek' || provider.id === DEEPSEEK_PROVIDER_ID
          ? true
          : next.authRequired !== false,
      anthropicCompat: resolveCompat(
        next.anthropicCompat,
        next.baseUrl,
        provider.preset === 'deepseek' || provider.id === DEEPSEEK_PROVIDER_ID
      ),
      models,
      defaultModelId: withDefault(models, next.defaultModelId),
    }
  })
  const currentDefault = items.find((provider) => provider.id === state.defaultProviderId)
  const currentReady = currentDefault ? providerReady(currentDefault) : false
  const updated = items.find((provider) => provider.id === id)
  const updatedReady = updated ? providerReady(updated) : false
  // 把提供商改成可用（例如填了密钥或取消“需要 API Key”）时，如果默认项仍不可用，让它接管
  write({
    items,
    defaultProviderId:
      !currentReady && updatedReady && !wasReady ? id : state.defaultProviderId,
  })
}

/** 内置提供商不允许删除，返回是否真的删除了 */
export const removeProvider = (id: string): boolean => {
  if (id === DEEPSEEK_PROVIDER_ID) {
    return false
  }
  const state = current()
  const items = state.items.filter((provider) => provider.id !== id)
  write({
    items,
    defaultProviderId:
      state.defaultProviderId === id ? (items[0]?.id ?? null) : state.defaultProviderId,
  })
  return true
}

export const setDefaultProvider = (id: string) => {
  const state = current()
  if (!state.items.some((provider) => provider.id === id)) {
    return
  }
  write({ ...state, defaultProviderId: id })
}

export const setProviderApiKey = (id: string, apiKey: string) => {
  updateProvider(id, (provider) => ({ ...provider, apiKey }))
}

export const isBuiltinProvider = (provider: ModelProvider) =>
  provider.preset === 'deepseek' || provider.id === DEEPSEEK_PROVIDER_ID
