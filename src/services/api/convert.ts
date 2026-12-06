import type { ChatRequest } from './adapter.js'
import type { ThinkingEffort } from './types.js'

type OpenAITextPart = { type: 'text'; text: string }
type OpenAIImagePart = { type: 'image_url'; image_url: { url: string } }
type OpenAIContent = string | (OpenAITextPart | OpenAIImagePart)[] | null

export type OpenAIToolCall = {
  id: string
  type: 'function'
  function: { name: string; arguments: string }
}

export type OpenAIToolDefinition = {
  type: 'function'
  function: {
    name: string
    description: string
    parameters: Record<string, unknown>
  }
}

export type OpenAIMessage =
  | {
      role: 'system' | 'user' | 'assistant'
      content: OpenAIContent
      tool_calls?: OpenAIToolCall[]
    }
  | { role: 'tool'; tool_call_id: string; content: string }

export type OpenAIChunk = {
  id?: string
  model?: string
  choices?: {
    delta?: {
      content?: string | null
      /** DeepSeek 与部分服务用这个字段返回思考过程 */
      reasoning_content?: string | null
      /** OpenRouter 等用这个字段 */
      reasoning?: string | null
      /** 流式工具调用：按 index 分片，name/arguments 可能跨多个 chunk 到达 */
      tool_calls?: {
        index?: number
        id?: string
        type?: string
        function?: { name?: string; arguments?: string }
      }[]
    }
    finish_reason?: string | null
  }[]
  usage?: {
    prompt_tokens?: number
    completion_tokens?: number
    prompt_tokens_details?: { cached_tokens?: number }
    /** DeepSeek 原生字段：命中/未命中缓存的输入 */
    prompt_cache_hit_tokens?: number
    prompt_cache_miss_tokens?: number
  }
}

/** 把内部消息转成 Chat Completions 的 messages；无法表达的块直接丢弃 */
export const toOpenAIMessages = (request: ChatRequest): OpenAIMessage[] => {
  let pending: string[] = []
  const messages: OpenAIMessage[] = []

  for (const message of request.messages) {
    if (message.role === 'latest_reminder') {
      pending.push(message.content)
      continue
    }
    if (message.role === 'user') {
      const reminder = pending.join('\n\n')
      pending = []
      if (typeof message.content === 'string') {
        messages.push({
          role: 'user',
          content: reminder ? `${reminder}\n\n${message.content}` : message.content,
        })
        continue
      }
      const parts: (OpenAITextPart | OpenAIImagePart)[] = []
      if (reminder) {
        parts.push({ type: 'text', text: reminder })
      }
      const toolResults: { tool_use_id: string; content: string }[] = []
      for (const block of message.content) {
        if (block.type === 'text') {
          parts.push({ type: 'text', text: block.text })
        } else if (block.type === 'tool_result') {
          toolResults.push({ tool_use_id: block.tool_use_id, content: block.content })
        } else if (block.type === 'image' && block.source.type === 'base64') {
          parts.push({
            type: 'image_url',
            image_url: { url: `data:${block.source.media_type};base64,${block.source.data}` },
          })
        }
        // document 与 file_id 引用无法在 Chat Completions 中表达，发送前已被上层拦截
      }
      // 工具结果必须作为 role: tool 单独回传，不能和用户正文混在一条消息里。
      for (const result of toolResults) {
        messages.push({
          role: 'tool',
          tool_call_id: result.tool_use_id,
          content: result.content,
        })
      }
      if (parts.length === 0) {
        continue
      }
      messages.push({
        role: 'user',
        content: parts.every((part) => part.type === 'text')
          ? parts.map((part) => (part as OpenAITextPart).text).join('\n\n')
          : parts,
      })
      continue
    }
    const text = message.content
      .map((block) => (block.type === 'text' ? block.text : ''))
      .filter(Boolean)
      .join('')
    const toolCalls = message.content.flatMap((block): OpenAIToolCall[] =>
      block.type === 'tool_use'
        ? [
            {
              id: block.id,
              type: 'function',
              function: {
                name: block.name,
                arguments: JSON.stringify(block.input ?? {}),
              },
            },
          ]
        : []
    )
    if (toolCalls.length > 0) {
      messages.push({ role: 'assistant', content: text || null, tool_calls: toolCalls })
    } else if (text) {
      messages.push({ role: 'assistant', content: text })
    }
  }

  const system = [request.system, ...pending].filter(Boolean).join('\n\n')
  return system ? [{ role: 'system', content: system }, ...messages] : messages
}

/** 思考强度映射到 OpenAI 的 reasoning_effort；未设置时不传 */
const mapEffort = (effort: ThinkingEffort | null): string | null => {
  switch (effort) {
    case 'none':
    case 'minimal':
      return 'minimal'
    case 'low':
      return 'low'
    case 'medium':
      return 'medium'
    case 'high':
    case 'xhigh':
    case 'ultra':
    case 'max':
      return 'high'
    default:
      return null
  }
}

export const toOpenAIBody = (
  request: ChatRequest,
  model: string,
  extraBody?: Record<string, unknown>,
  tools?: OpenAIToolDefinition[]
): Record<string, unknown> => {
  const { options } = request
  const effort = request.thinking ? mapEffort(options.effort) : null
  return {
    model,
    messages: toOpenAIMessages(request),
    stream: true,
    stream_options: { include_usage: true },
    ...(effort ? { reasoning_effort: effort } : {}),
    ...(options.temperature !== null ? { temperature: options.temperature } : {}),
    ...(options.topP !== null ? { top_p: options.topP } : {}),
    ...(options.maxTokens !== null ? { max_tokens: options.maxTokens } : {}),
    ...(options.stopSequences.length > 0 ? { stop: options.stopSequences } : {}),
    ...(tools && tools.length > 0 ? { tools, tool_choice: 'auto' } : {}),
    ...extraBody,
  }
}
