import type { MessageUsage } from '../api/types.js'
import { getVisibleMessages } from './branches.js'
import type { AssistantMessage, Message, Session } from './types.js'

export type UsageTotals = {
  /** 未命中缓存的输入 Token */
  input: number
  /** 写入缓存的输入 Token */
  cacheWrite: number
  /** 命中缓存的输入 Token */
  cacheRead: number
  output: number
  /** 输入 + 输出；缓存命中率的分母是输入 */
  total: number
  /** 0–1；没有任何输入时为 null */
  cacheHitRate: number | null
}

export type ContextUsage = {
  used: number
  window: number
  /** 0–100 */
  percent: number
  /** 是否因为缺少 usage 而使用字符估算 */
  estimated: boolean
}

const finite = (value: number | undefined): number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0

const isAssistant = (message: Message): message is AssistantMessage => message.role === 'assistant'

/** 输入侧 Token：未命中 + 缓存写入 + 缓存读取 */
export const promptTokens = (usage: MessageUsage): number =>
  finite(usage.input_tokens) +
  finite(usage.cache_creation_input_tokens) +
  finite(usage.cache_read_input_tokens)

/** 一次回复可能包含多轮请求（工具循环），优先按轮累计；旧数据退回单轮 usage */
const usageRounds = (message: AssistantMessage): MessageUsage[] =>
  message.usageRounds && message.usageRounds.length > 0
    ? message.usageRounds
    : message.usage
      ? [message.usage]
      : []

/** 当前分支的累计用量。 */
export const sumUsage = (session: Session): UsageTotals => {
  let input = 0
  let cacheWrite = 0
  let cacheRead = 0
  let output = 0
  for (const message of getVisibleMessages(session)) {
    if (!isAssistant(message)) {
      continue
    }
    for (const usage of usageRounds(message)) {
      input += finite(usage.input_tokens)
      cacheWrite += finite(usage.cache_creation_input_tokens)
      cacheRead += finite(usage.cache_read_input_tokens)
      output += finite(usage.output_tokens)
    }
  }
  const prompt = input + cacheWrite + cacheRead
  return {
    input,
    cacheWrite,
    cacheRead,
    output,
    total: prompt + output,
    cacheHitRate: prompt > 0 ? cacheRead / prompt : null,
  }
}

const CJK_PATTERN = /[\u2E80-\u9FFF\u3000-\u303F\uFF00-\uFFEF]/u

/** 粗略估算文本 Token：CJK 按 1 Token/字，其余按 4 字符/Token。 */
export const estimateTokens = (text: string): number => {
  if (!text) {
    return 0
  }
  const chars = Array.from(text)
  let cjk = 0
  for (const char of chars) {
    if (CJK_PATTERN.test(char)) {
      cjk += 1
    }
  }
  return Math.ceil(cjk + (chars.length - cjk) / 4)
}

const estimateSessionTokens = (session: Session, visible: Message[]): number => {
  let tokens = session.systemPrompt ? estimateTokens(session.systemPrompt) : 0
  for (const message of visible) {
    if (message.role === 'user') {
      tokens += estimateTokens(message.content)
    } else if (isAssistant(message)) {
      for (const block of message.blocks) {
        // 历史轮次不会回传思考，但本轮思考仍会计入上下文，估算时一并算上。
        tokens += block.type === 'text' ? estimateTokens(block.text) : 0
        tokens += block.type === 'thinking' ? estimateTokens(block.thinking) : 0
      }
    }
    // 角色、分隔符与请求框架的粗略开销。
    tokens += 4
  }
  return tokens
}

/**
 * 当前上下文占用。
 * 最后一条可见回复带 usage 时，prompt 部分是权威值；流式中的输出用实时估算补齐。
 * 否则退化为按可见文本估算，并标记 estimated。
 */
export const contextUsage = (
  session: Session,
  window: number,
  outputEstimate = 0
): ContextUsage => {
  const safeWindow = window > 0 ? window : 1
  const visible = getVisibleMessages(session)
  const last = visible.at(-1)
  let used: number
  let estimated: boolean

  if (last && isAssistant(last) && last.usage) {
    const prompt = promptTokens(last.usage)
    const exactOutput = finite(last.usage.output_tokens)
    const output =
      exactOutput > 0 ? exactOutput : last.status === 'done' ? 0 : Math.max(0, outputEstimate)
    used = prompt + output
    estimated = exactOutput === 0 && output > 0
  } else {
    used = estimateSessionTokens(session, visible)
    estimated = true
  }

  return {
    used,
    window: safeWindow,
    percent: Math.min(100, Math.max(0, (used / safeWindow) * 100)),
    estimated,
  }
}

const trimDecimal = (value: number): string => {
  const rounded = Math.round(value * 10) / 10
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1)
}

/** 1.2K / 11.7M；状态栏空间有限，最多一位小数。 */
export const formatTokens = (value: number): string => {
  if (!Number.isFinite(value) || value <= 0) {
    return '0'
  }
  if (value < 1000) {
    return String(Math.round(value))
  }
  const kilo = trimDecimal(value / 1000)
  if (value < 1_000_000 && kilo !== '1000') {
    return `${kilo}K`
  }
  return `${trimDecimal(value / 1_000_000)}M`
}

export const formatCacheHitRate = (rate: number | null): string | null => {
  if (rate === null || !Number.isFinite(rate)) {
    return null
  }
  if (rate <= 0) {
    return '0%'
  }
  if (rate < 0.01) {
    return '<1%'
  }
  return `${Math.min(100, Math.round(rate * 100))}%`
}

export const formatPercent = (percent: number): string => {
  if (!Number.isFinite(percent) || percent <= 0) {
    return '0%'
  }
  if (percent < 1) {
    return '<1%'
  }
  return `${Math.min(100, Math.round(percent))}%`
}
