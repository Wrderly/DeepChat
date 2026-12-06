import type {
  AssistantBlockParam,
  FileBlockParam,
  MessageParam,
  MessageStreamEvent,
  OutputBlockStart,
  TextBlockParam,
  ToolResultBlockParam,
} from '../api/types.js'
import type {
  AssistantMessage,
  FileAttachment,
  Message,
  ReplyBlock,
  ReplyStatus,
  UserMessage,
} from './types.js'

/** 内联文件：自定义提供商直接把本地图片或 PDF 转成 base64 传过去 */
export type InlineFile = { mediaType: string; data: string }
export type InlineFiles = ReadonlyMap<string, InlineFile>

/**
 * 文件按 Files API 的 file_id（附件的 serverId）引用：图片用 image 块，其余用 document 块。
 * 提供 inline 时改为 base64 块：图片来自缩放后的图片，文档仅支持 PDF。
 */
const toFileBlocks = (files: FileAttachment[], inline?: InlineFiles): FileBlockParam[] =>
  files.flatMap((file): FileBlockParam[] => {
    if (inline) {
      const inlined = inline.get(file.id)
      return inlined
        ? [
            {
              type: file.isImage ? 'image' : 'document',
              source: { type: 'base64', media_type: inlined.mediaType, data: inlined.data },
            },
          ]
        : []
    }
    if (!file.serverId) {
      return []
    }
    return [
      {
        type: file.isImage ? 'image' : 'document',
        source: { type: 'file', file_id: file.serverId },
      },
    ]
  })

const toReplyBlock = (block: OutputBlockStart, now: number): ReplyBlock | null => {
  switch (block.type) {
    case 'text':
      return { type: 'text', text: block.text, citations: block.citations ?? [] }
    case 'thinking':
      return {
        type: 'thinking',
        thinking: block.thinking,
        signature: block.signature,
        startedAt: now,
      }
    case 'server_tool_use':
    case 'web_search_tool_result':
    case 'web_fetch_tool_result':
      return block
    case 'tool_use':
      return {
        type: 'tool_call',
        id: block.id,
        name: block.name,
        input:
          typeof block.input === 'object' && block.input !== null && !Array.isArray(block.input)
            ? (block.input as Record<string, unknown>)
            : {},
        argued: '',
        status: 'wip',
      }
    default:
      return null
  }
}

const updateBlock = (
  reply: AssistantMessage,
  index: number,
  update: (block: ReplyBlock) => ReplyBlock
): AssistantMessage => {
  const block = reply.blocks[index]
  if (!block) {
    return reply
  }
  const blocks = [...reply.blocks]
  blocks[index] = update(block)
  return { ...reply, blocks }
}

/**
 * 把一个流式事件合并进回复：只追加可识别的内容块，用本次请求的临时索引映射处理增量。
 * 跳过的块不占位；续写直接追加到已有内容之后，message_delta 更新结束原因与累计用量。
 */
export const applyEvent = (
  reply: AssistantMessage,
  event: MessageStreamEvent,
  now: number,
  blockIndexes: Map<number, number>
): AssistantMessage => {
  const next: AssistantMessage =
    reply.status === 'streaming' ? reply : { ...reply, status: 'streaming' }
  switch (event.type) {
    case 'message_start': {
      const usage = event.message.usage
      const previous = next.usageRounds ?? (next.usage ? [next.usage] : [])
      return {
        ...next,
        usage: usage ?? next.usage,
        ...(usage ? { usageRounds: [...previous, usage] } : {}),
      }
    }
    case 'content_block_start': {
      blockIndexes.delete(event.index)
      const block = toReplyBlock(event.content_block, now)
      if (!block) {
        return event.content_block.type === 'tool_use' ? { ...next, prefix: false } : next
      }
      blockIndexes.set(event.index, next.blocks.length)
      return {
        ...next,
        // 调用过客户端工具的回复不能再作为续写前缀。
        ...(block.type === 'tool_call' ? { prefix: false } : {}),
        blocks: [...next.blocks, block],
      }
    }
    case 'content_block_delta': {
      const index = blockIndexes.get(event.index)
      if (index === undefined) {
        return next
      }
      const { delta } = event
      return updateBlock(next, index, (block) => {
        if (block.type === 'text' && delta.type === 'text_delta') {
          return { ...block, text: block.text + delta.text }
        }
        if (block.type === 'thinking' && delta.type === 'thinking_delta') {
          return { ...block, thinking: block.thinking + delta.thinking }
        }
        if (block.type === 'thinking' && delta.type === 'signature_delta') {
          return { ...block, signature: (block.signature ?? '') + delta.signature }
        }
        if (block.type === 'text' && delta.type === 'citations_delta') {
          return { ...block, citations: [...(block.citations ?? []), delta.citation] }
        }
        if (block.type === 'tool_call' && delta.type === 'input_json_delta') {
          return { ...block, argued: (block.argued ?? '') + delta.partial_json }
        }
        return block
      })
    }
    case 'content_block_stop': {
      const index = blockIndexes.get(event.index)
      if (index === undefined) {
        return next
      }
      blockIndexes.delete(event.index)
      return updateBlock(next, index, (block) => {
        if (block.type === 'tool_call') {
          // 参数在块结束时才完整；解析失败时保留空对象，由执行层返回错误结果。
          let input: Record<string, unknown> = {}
          try {
            const parsed: unknown = JSON.parse(block.argued || '{}')
            if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
              input = parsed as Record<string, unknown>
            }
          } catch {
            // 非法 JSON：按无参数处理，执行层会给出可读的错误
          }
          return { ...block, input, argued: undefined }
        }
        return block.type === 'thinking' &&
          block.startedAt !== undefined &&
          block.endedAt === undefined
          ? { ...block, endedAt: now }
          : block
      })
    }
    case 'message_delta': {
      const usage = event.usage
      let usageRounds = next.usageRounds
      if (usage) {
        const rounds = [...(usageRounds ?? [])]
        // 同一轮先收到 message_start 再收到 message_delta，合并到最后一轮。
        if (rounds.length > 0) {
          rounds[rounds.length - 1] = { ...rounds[rounds.length - 1], ...usage }
        } else {
          rounds.push(usage)
        }
        usageRounds = rounds
      }
      return {
        ...next,
        stopReason: event.delta.stop_reason,
        stopDetails: event.delta.stop_details,
        usage: usage ?? next.usage,
        ...(usageRounds ? { usageRounds } : {}),
      }
    }
    default:
      return next
  }
}

/**
 * 回复结束：未结束的思考块以当前时间收尾。
 * 安全拒绝（stop_reason: refusal）时已下发的思考与正文不能撤回，按协议要求由客户端丢弃，只保留工具块。
 */
export const settleReply = (
  reply: AssistantMessage,
  status: Extract<ReplyStatus, 'done' | 'stopped' | 'error'>,
  now: number,
  error?: AssistantMessage['error']
): AssistantMessage => ({
  ...reply,
  status,
  error,
  blocks: reply.blocks.flatMap((block): ReplyBlock[] => {
    if (reply.stopReason === 'refusal' && (block.type === 'thinking' || block.type === 'text')) {
      return []
    }
    return block.type === 'thinking' && block.startedAt !== undefined && block.endedAt === undefined
      ? [{ ...block, endedAt: now }]
      : [block]
  }),
})

/** 回复里所有文本块拼起来，用于复制与判断是否有回答 */
export const getReplyText = (reply: AssistantMessage) =>
  reply.blocks.map((block) => (block.type === 'text' ? block.text : '')).join('')

/**
 * 只有正常达到输出上限或被停止的回复可续写，报错回复不能续写。
 * 末条限制由调用方判断，拒绝和客户端工具调用不能续写。
 * 本轮含服务端工具调用或结果（含 READ_LINK 和孤立结果块）的回复不能续写。
 * 服务端模板提示不能作为续写前缀。
 */
export const canContinueReply = (reply: AssistantMessage): boolean => {
  if (
    !reply.prefix ||
    reply.stopReason === 'refusal' ||
    reply.stopReason === 'tool_use' ||
    reply.blocks.some(
      (block) =>
        block.type === 'server_tool_use' ||
        block.type === 'web_search_tool_result' ||
        block.type === 'web_fetch_tool_result' ||
        block.type === 'tool_call' ||
        block.type === 'tool_result' ||
        (block.type === 'text' && block.isTemplate)
    )
  ) {
    return false
  }
  return (
    reply.status === 'stopped' ||
    (reply.status === 'done' && reply.stopReason === 'max_tokens')
  )
}

/**
 * 已结束或停止且有回答文本的回复才放进上下文；被安全拒绝的轮次不回传。
 * 服务端模板提示不进入上下文。
 */
const isUsableReply = (message: Message): message is AssistantMessage =>
  message.role === 'assistant' &&
  (message.status === 'done' || message.status === 'stopped') &&
  message.stopReason !== 'refusal' &&
  !message.blocks.some((block) => block.type === 'text' && block.isTemplate) &&
  getReplyText(message) !== ''

/** 有文件时用内容块数组：先文件后文本，文件按 Files API 的 file_id 引用 */
const toUserParam = ({ content, files }: UserMessage, inline?: InlineFiles): MessageParam => {
  const blocks = toFileBlocks(files, inline)
  return blocks.length === 0
    ? { role: 'user', content }
    : {
        role: 'user',
        content: [...blocks, ...(content ? [{ type: 'text' as const, text: content }] : [])],
      }
}

/**
 * assistant 的内容块按历史与续写场景转换：
 * - 历史思考及其签名不回传；开启思考时续写只保留本轮非空白思考及其签名；
 * - 文本块去掉 citations（服务端忽略）。相邻文本直接拼接，被思考或工具隔开的文本用空行连接；
 *   省略历史思考后仍保留其前后正文的空行；
 * - 客户端工具调用转换成 assistant 的 tool_use，结果转换成紧随其后的 user 消息；
 *   一轮回复里的多次工具往返会展开成 assistant → user → assistant 的序列；
 * - 服务端工具与结果只保留 kind 为 read_link 的块，其他历史工具块不回传；
 * - 阅读链接结果原样回传，保留 signature：服务端解密后将页面拼回该轮提问末尾；
 */
const toAssistantParams = (
  { blocks }: AssistantMessage,
  prefix = false,
  thinking = false
): MessageParam[] => {
  const messages: MessageParam[] = []
  let content: AssistantBlockParam[] = []
  let text: TextBlockParam | null = null
  let toolResults: ToolResultBlockParam[] = []
  // 成功阅读的网页靠签名恢复正文；缺少有效签名时，调用与结果都不回传。
  const unsignedReadLinks = new Set(
    blocks.flatMap((block) =>
      block.type === 'web_fetch_tool_result' &&
      block.kind === 'read_link' &&
      block.content.type === 'web_fetch_result' &&
      !block.signature?.trim()
        ? [block.tool_use_id]
        : []
    )
  )

  /** 收尾当前 assistant 消息；空内容（例如只被丢弃的块）不发送 */
  const flushContent = () => {
    const cleaned = content.filter((block) => block.type !== 'text' || block.text !== '')
    if (cleaned.length > 0) {
      messages.push({ role: 'assistant', content: cleaned })
    }
    content = []
    text = null
  }
  /** 收尾工具结果消息；结果必须先于后续 assistant 消息回传 */
  const flushToolResults = () => {
    if (toolResults.length > 0) {
      messages.push({ role: 'user', content: toolResults })
      toolResults = []
    }
  }

  for (const block of blocks) {
    // 工具结果属于 user 消息，先结束上一条 assistant，再累积到本轮结果里。
    if (block.type === 'tool_result') {
      flushContent()
      toolResults.push({
        type: 'tool_result',
        tool_use_id: block.tool_use_id,
        content: block.content,
        ...(block.status === 'failed' ? { is_error: true } : {}),
      })
      continue
    }
    // 结果之后出现新的 assistant 块，说明这一轮工具往返结束。
    flushToolResults()
    // 空思考不改变续写位置，也不应把两段正文隔开，导致后端额外插入空行。
    if (prefix && thinking && block.type === 'thinking' && !block.thinking.trim()) {
      continue
    }
    if (block.type === 'text') {
      if (text) {
        text.text += block.text
      } else {
        const previous = content.at(-1)
        text = {
          type: 'text',
          text: `${previous?.type === 'text' ? '\n\n' : ''}${block.text}`,
        }
        content.push(text)
      }
      continue
    }
    text = null
    if (thinking && block.type === 'thinking') {
      // 续写保留本轮思考，历史轮次的思考省略。
      const { type, thinking, signature } = block
      content.push({ type, thinking, signature: signature ?? '' })
    } else if (block.type === 'tool_call') {
      content.push({
        type: 'tool_use',
        id: block.id,
        name: block.name,
        input: block.input,
      })
    } else if (
      block.type === 'server_tool_use' &&
      block.kind === 'read_link' &&
      !unsignedReadLinks.has(block.id)
    ) {
      const { type, id, name, input, kind } = block
      content.push({ type, id, name, input, kind })
    } else if (
      block.type === 'web_fetch_tool_result' &&
      block.kind === 'read_link' &&
      !unsignedReadLinks.has(block.tool_use_id)
    ) {
      content.push(block)
    }
  }
  flushContent()
  flushToolResults()
  return messages
}

/** 历史中会进入请求上下文的轮次：提问后紧跟可用回答的才保留 */
export const getContextRounds = (history: Message[]): [UserMessage, AssistantMessage][] => {
  const rounds: [UserMessage, AssistantMessage][] = []
  for (let i = 0; i + 1 < history.length; i++) {
    const [user, reply] = [history[i], history[i + 1]]
    if (user.role === 'user' && isUsableReply(reply)) {
      rounds.push([user, reply])
      i++
    }
  }
  return rounds
}

/**
 * 把会话转成请求的 messages：只保留「提问 + 有回答的回复」成对的轮次，最后接上本轮提问。
 * 失败或没有回答的轮次不进上下文。续写或工具往返时末尾再带上本轮 assistant；
 * 客户端工具调用会被展开成 assistant tool_use 与 user tool_result 消息序列。
 */
export const toRequestMessages = (
  history: Message[],
  question: UserMessage,
  assistant?: AssistantMessage,
  thinking = assistant?.thinking ?? false,
  latestReminder?: string,
  inlineFiles?: InlineFiles
): MessageParam[] => {
  const messages: MessageParam[] = []
  let previousReminder: string | undefined
  const appendReminder = (reminder: string | undefined) => {
    // 仅在当前分支首次出现或内容变化时插入快照；缺少快照的消息保持原有内容。
    if (reminder && reminder !== previousReminder) {
      messages.push({ role: 'latest_reminder', content: reminder })
      previousReminder = reminder
    }
  }
  for (const [user, reply] of getContextRounds(history)) {
    // 历史提问没有文字、附件也都没有可用文件时，提问为空，连同回答一起省略。
    if (!user.content && toFileBlocks(user.files, inlineFiles).length === 0) {
      continue
    }
    appendReminder(reply.latestReminder)
    messages.push(toUserParam(user, inlineFiles), ...toAssistantParams(reply))
  }
  appendReminder(latestReminder)
  messages.push(toUserParam(question, inlineFiles))
  if (assistant) {
    const params = toAssistantParams(assistant, true, thinking)
    // 没有非空白正文、有效思考或工具往返时直接重发原问题，避免服务端拒绝空 Prefill。
    if (
      params.length > 0 &&
      params.some((message) => {
        if (message.role !== 'assistant') {
          return true
        }
        return message.content.some(
          (block) =>
            (block.type === 'text' && block.text.trim()) ||
            (block.type === 'thinking' && block.thinking.trim()) ||
            block.type === 'tool_use'
        )
      })
    ) {
      messages.push(...params)
    }
  }
  return messages
}

/** 思考用时（秒），至少 1 秒 */
export const getThinkingSeconds = (startedAt: number, endedAt: number) =>
  Math.max(1, Math.round((endedAt - startedAt) / 1000))
