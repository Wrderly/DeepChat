/** 'anthropic' = Anthropic Messages API；'openai' = OpenAI Chat Completions API */
export type ApiProtocol = 'anthropic' | 'openai'

/**
 * deepseek：内置 DeepSeek，启用 Files API、语音、搜索、服务端标题等私有扩展。
 * custom：只使用标准协议字段。
 */
export type ProviderPreset = 'deepseek' | 'custom'

export type ModelCapability = 'thinking' | 'vision' | 'document' | 'prefill' | 'tools'

/**
 * 仅对自定义 Anthropic 提供商生效：
 * standard 只发送标准 Messages 字段；deepseek 额外发送 thinking / output_config 等扩展。
 */
export type AnthropicCompat = 'standard' | 'deepseek'

export type ProviderModel = {
  /** 请求体里的 model 字段 */
  id: string
  /** 选择器里显示的名字 */
  name: string
  capabilities: ModelCapability[]
  /** 单轮上下文窗口（Token）；缺省按 DEFAULT_CONTEXT_WINDOW 计算占用百分比 */
  contextWindow?: number
}

export type ModelProvider = {
  id: string
  name: string
  protocol: ApiProtocol
  /** 例如 https://api.deepseek.com */
  baseUrl: string
  /** 例如 /anthropic/v1/messages、/v1/chat/completions */
  apiPath: string
  apiKey: string
  /**
   * 服务端是否校验 API Key。默认 true；本地或内网推理服务可设为 false，
   * 此时允许留空并省略认证头。内置 DeepSeek 始终为 true。
   */
  authRequired: boolean
  preset: ProviderPreset
  models: ProviderModel[]
  defaultModelId: string | null
  /** 少数服务需要额外请求头，如 OpenRouter 的 HTTP-Referer */
  extraHeaders?: Record<string, string>
  /** 少数服务需要额外请求体字段，如 enable_thinking */
  extraBody?: Record<string, unknown>
  /** 自定义 Anthropic 提供商的扩展字段兼容模式；内置 DeepSeek 固定 deepseek */
  anthropicCompat?: AnthropicCompat
  createdAt: number
}

/** 消息与会话里保存的模型快照；提供商被删除后仍能显示原名 */
export type ModelRef = {
  providerId: string
  modelId: string
  providerName?: string
  modelName?: string
}
