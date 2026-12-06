import { toRequestParams, type ApiOptions } from './options.js'
import { toSafetyCheckFields } from './safety.js'
import { readMessageEvent } from './parseEvent.js'
import { ApiError, FILES_BETA, readErrorResponse, request } from './client.js'
import { readServerSentEvents } from './sse.js'
import { toAnthropicTools } from './tools.js'
import {
  isDeepSeekEndpoint,
  isPresetProvider,
  joinUrl,
  type ChatRequest,
  type ChatTarget,
} from './adapter.js'
import type { CreateMessageRequest, MessageParam, MessageStreamEvent } from './types.js'

/** Anthropic 协议的 max_tokens 是必填项；DeepSeek 预设不传，沿用服务端默认 */
const DEFAULT_MAX_TOKENS = 4096

/** 标准 Anthropic 的思考预算：按强度档位映射，且必须小于 max_tokens */
const thinkingBudgetFor = (effort: ApiOptions['effort']): number => {
  switch (effort) {
    case 'minimal':
    case 'low':
      return 1024
    case 'high':
      return 4096
    case 'xhigh':
    case 'ultra':
    case 'max':
      return 8192
    case 'medium':
    case 'none':
    default:
      return 2048
  }
}

const serverTools = (search: boolean): CreateMessageRequest['tools'] => [
  { type: 'deepseek_read_url', name: 'deepseek_read_url' },
  ...(search
    ? [{ type: 'deepseek_web_search' as const, name: 'deepseek_web_search' as const }]
    : []),
]

/**
 * 非 DeepSeek 服务不认识 latest_reminder 角色，把提醒并进紧随其后的用户消息。
 * 这样 system 前缀保持稳定，提醒只影响最后一条用户消息，缓存更容易命中。
 */
const foldReminder = (
  messages: MessageParam[],
  system: string
): { messages: MessageParam[]; system: string } => {
  const folded: MessageParam[] = []
  let pending: string[] = []
  for (const message of messages) {
    if (message.role === 'latest_reminder') {
      pending.push(message.content)
      continue
    }
    if (message.role === 'user' && pending.length > 0) {
      const prefix = pending.join('\n\n')
      pending = []
      folded.push(
        typeof message.content === 'string'
          ? { role: 'user', content: `${prefix}\n\n${message.content}` }
          : { role: 'user', content: [{ type: 'text', text: prefix }, ...message.content] }
      )
      continue
    }
    folded.push(message)
  }
  // 没有后续用户消息时退回 system 末尾，保证提醒不丢。
  return {
    messages: folded,
    system: pending.length > 0 ? [system, ...pending].filter(Boolean).join('\n\n') : system,
  }
}

const hasFile = (messages: MessageParam[]): boolean =>
  messages.some(
    (message) =>
      typeof message.content !== 'string' &&
      message.content.some((block) => block.type === 'image' || block.type === 'document')
  )

/**
 * POST {baseUrl}{apiPath}（Anthropic Messages 兼容），逐个产出内部流式事件。
 * 内置 DeepSeek 额外发送工具与标题扩展；DeepSeek 端点按设置发送 safety_check。
 * 自定义提供商默认只发送标准 Anthropic 字段；选择 DeepSeek 兼容时才发送 thinking/output_config 扩展。
 */
export async function* streamAnthropic(
  target: ChatTarget,
  chatRequest: ChatRequest,
  signal: AbortSignal
): AsyncGenerator<MessageStreamEvent> {
  const preset = isPresetProvider(target)
  const deepseek = isDeepSeekEndpoint(target.provider)
  // 仅 DeepSeek 与显式选择「DeepSeek 兼容」的中转接受 thinking/output_config 扩展
  const compat = preset || target.provider.anthropicCompat === 'deepseek'
  const { messages, system } = preset
    ? { messages: chatRequest.messages, system: chatRequest.system }
    : foldReminder(chatRequest.messages, chatRequest.system)
  const maxTokens = chatRequest.options.maxTokens ?? DEFAULT_MAX_TOKENS
  const thinkingBudget = Math.min(
    thinkingBudgetFor(chatRequest.options.effort),
    Math.max(1024, maxTokens - 1024)
  )
  const body: CreateMessageRequest = {
    model: chatRequest.model,
    // 空提示词不发送该字段，由服务端使用自己的默认行为
    ...(system ? { system } : {}),
    messages,
    ...(compat
      ? { thinking: { type: chatRequest.thinking ? 'enabled' : 'disabled' } }
      : chatRequest.thinking
        ? { thinking: { type: 'enabled', budget_tokens: thinkingBudget } }
        : {}),
    ...toRequestParams(chatRequest.options, chatRequest.thinking, compat),
    // 安全审核级别由设置决定：low/high 显式携带，不传则不出现该字段
    ...(deepseek ? toSafetyCheckFields(chatRequest.safetyCheck) : {}),
    ...(preset
      ? {
          tools: serverTools(chatRequest.search),
          ...(chatRequest.requestTitle ? { title: { enabled: true } } : {}),
        }
      : chatRequest.clientTools
        ? { tools: toAnthropicTools() }
        : {}),
    ...target.provider.extraBody,
  }
  if (!preset) {
    body.max_tokens ??= DEFAULT_MAX_TOKENS
    // 标准 Anthropic 要求 max_tokens 严格大于 budget_tokens
    if (!compat && chatRequest.thinking) {
      body.max_tokens = Math.max(body.max_tokens, thinkingBudget + 1024)
    }
  }

  const headers: Record<string, string> = {
    ...(target.apiKey ? { 'x-api-key': target.apiKey } : {}),
    'content-type': 'application/json',
    accept: 'text/event-stream',
    // Anthropic 官方要求版本头与浏览器直连开关；其他兼容服务会忽略未知头
    ...(preset
      ? {}
      : {
          'anthropic-version': '2023-06-01',
          'anthropic-dangerous-direct-browser-access': 'true',
        }),
    ...(preset && hasFile(messages) ? { 'anthropic-beta': FILES_BETA } : {}),
    ...target.provider.extraHeaders,
  }
  const response = await request(joinUrl(target.provider.baseUrl, target.provider.apiPath), {
    method: 'POST',
    headers,
    body: JSON.stringify({ ...body, stream: true }),
    signal,
  })
  const contentType = response.headers.get('Content-Type') ?? ''
  if (!response.body || !contentType.includes('text/event-stream')) {
    throw await readErrorResponse(response, 'protocol', '')
  }
  for await (const { event: eventName, data } of readServerSentEvents(response.body, signal)) {
    let payload: unknown
    try {
      payload = JSON.parse(data)
    } catch {
      if (eventName !== 'error') {
        continue
      }
    }
    if (
      typeof payload === 'object' &&
      payload !== null &&
      'error' in payload &&
      typeof (payload as { error?: { message?: unknown } }).error?.message === 'string'
    ) {
      throw new ApiError('stream', (payload as { error: { message: string } }).error.message)
    }
    if (eventName === 'error') {
      throw new ApiError('stream', data)
    }
    const event = readMessageEvent(payload)
    if (!event) {
      continue
    }
    yield event
    if (event.type === 'message_stop') {
      return
    }
  }
  // 服务端没有提供错误内容时保持为空，不推测断流原因。
  throw new ApiError('interrupted', '')
}
