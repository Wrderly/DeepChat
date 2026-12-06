import { useCallback, useSyncExternalStore } from 'react'
import type { MessageUsage } from '../api/types.js'
import { estimateTokens } from './usage.js'

export type StreamMetric = {
  sessionId: string
  /** 正在接收；结束后保留最后速度，直到同一会话开始下一次生成 */
  running: boolean
  startedAt: number
  firstDeltaAt: number | null
  lastDeltaAt: number | null
  /** 流式期间为增量估算；结束后尽量替换为 usage 的权威输出 */
  outputTokens: number
  tps: number | null
}

type Entry = StreamMetric & {
  timer: number | null
  /** useSyncExternalStore 要求快照引用稳定 */
  snapshot: StreamMetric
}

const PUBLISH_INTERVAL = 300
const MIN_TOKENS = 20
const MIN_WINDOW = 500

const entries = new Map<string, Entry>()
const listeners = new Set<() => void>()

const notify = (): void => {
  for (const listener of listeners) {
    listener()
  }
}

const subscribe = (listener: () => void): (() => void) => {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

const toSnapshot = (entry: Entry): StreamMetric => ({
  sessionId: entry.sessionId,
  running: entry.running,
  startedAt: entry.startedAt,
  firstDeltaAt: entry.firstDeltaAt,
  lastDeltaAt: entry.lastDeltaAt,
  outputTokens: entry.outputTokens,
  tps: entry.tps,
})

const liveTps = (entry: Entry): number | null => {
  if (entry.firstDeltaAt === null || entry.outputTokens < MIN_TOKENS) {
    return null
  }
  const elapsed = Date.now() - entry.firstDeltaAt
  if (elapsed < MIN_WINDOW) {
    return null
  }
  return Math.round(entry.outputTokens / (elapsed / 1000))
}

const schedule = (entry: Entry): void => {
  if (!entry.running || entry.timer !== null) {
    return
  }
  entry.timer = window.setTimeout(() => {
    entry.timer = null
    if (!entry.running) {
      return
    }
    entry.tps = liveTps(entry)
    entry.snapshot = toSnapshot(entry)
    notify()
  }, PUBLISH_INTERVAL)
}

export const startStream = (sessionId: string, startedAt = Date.now()): void => {
  const snapshot: StreamMetric = {
    sessionId,
    running: true,
    startedAt,
    firstDeltaAt: null,
    lastDeltaAt: null,
    outputTokens: 0,
    tps: null,
  }
  const entry: Entry = { ...snapshot, timer: null, snapshot }
  entries.set(sessionId, entry)
  notify()
}

export const noteDelta = (sessionId: string, text: string): void => {
  const entry = entries.get(sessionId)
  if (!entry || !entry.running || !text) {
    return
  }
  entry.outputTokens += estimateTokens(text)
  const now = Date.now()
  entry.firstDeltaAt ??= now
  entry.lastDeltaAt = now
  schedule(entry)
}

export const noteUsage = (sessionId: string, usage: MessageUsage | undefined): void => {
  const entry = entries.get(sessionId)
  if (!entry || !usage) {
    return
  }
  if (Number.isFinite(usage.output_tokens) && usage.output_tokens > 0) {
    entry.outputTokens = usage.output_tokens
  }
  schedule(entry)
}

export const finishStream = (sessionId: string, usage?: MessageUsage): void => {
  const entry = entries.get(sessionId)
  if (!entry) {
    return
  }
  const output =
    usage && Number.isFinite(usage.output_tokens) && usage.output_tokens > 0
      ? usage.output_tokens
      : entry.outputTokens
  entry.outputTokens = output
  entry.running = false
  const elapsed =
    entry.firstDeltaAt !== null && entry.lastDeltaAt !== null
      ? entry.lastDeltaAt - entry.firstDeltaAt
      : 0
  entry.tps = output >= MIN_TOKENS && elapsed > 0 ? Math.round(output / (elapsed / 1000)) : null
  if (entry.timer !== null) {
    window.clearTimeout(entry.timer)
    entry.timer = null
  }
  entry.snapshot = toSnapshot(entry)
  notify()
}

export const getStreamMetric = (sessionId: string): StreamMetric | null =>
  entries.get(sessionId)?.snapshot ?? null

export const useStreamMetric = (sessionId: string): StreamMetric | null => {
  const getSnapshot = useCallback(() => getStreamMetric(sessionId), [sessionId])
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}
