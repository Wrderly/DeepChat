import { ApiError } from '../api/client.js'
import type { ToolCallPart, ToolResultPart } from './types.js'
import type { AssistantMessage } from './types.js'
import { fetchPage, searchWeb } from '../search.js'
import type { FetchedPage, SearchResult } from '../search.js'

/** 追加到系统提示里的工具使用约定；只在自定义提供商开启联网工具时生效 */
export const CLIENT_TOOL_SYSTEM_PROMPT = [
  'You can call the web_search tool to look up current information, and the read_url tool to read a specific page in detail.',
  'Search results are numbered. When you rely on a result, cite it in your answer as [citation:N], using the number shown before the result.',
  'Only cite numbers that were given to you. If the tools cannot answer the question, say so instead of inventing facts.',
].join('\n')

/** 一轮工具调用最多执行的次数上限，避免模型无限搜索 */
export const MAX_TOOL_ROUNDS = 4

/** 同一轮里同时执行的工具数量上限，避免瞬时打满搜索接口的 QPS */
const MAX_CONCURRENT_TOOLS = 4

/** 读取待执行的客户端工具调用（参数已解析） */
export const pendingToolCalls = (reply: AssistantMessage): ToolCallPart[] =>
  reply.blocks.filter(
    (block): block is ToolCallPart => block.type === 'tool_call' && block.status === 'wip'
  )

type Options = {
  signal: AbortSignal
  oriQuestion: string
  /** 已分配引用编号的 URL → 编号，跨轮共享，保证 [citation:N] 稳定 */
  sourceIndex: Map<string, number>
}

type SearchOutcome = {
  kind: 'search'
  call: ToolCallPart
  query: string
  results: SearchResult[]
}

type PageOutcome = {
  kind: 'page'
  call: ToolCallPart
  url: string
  page: FetchedPage
}

type FailedOutcome = {
  kind: 'failed'
  call: ToolCallPart
  message: string
}

type Outcome = SearchOutcome | PageOutcome | FailedOutcome

const errorMessage = (error: unknown): string => {
  if (error instanceof ApiError) {
    return error.message
  }
  return error instanceof Error ? error.message : String(error)
}

const failed = (call: ToolCallPart, message: string): ToolResultPart => ({
  type: 'tool_result',
  tool_use_id: call.id,
  name: call.name,
  content: `Error: ${message}`,
  status: 'failed',
})

const searchOutcome = async (call: ToolCallPart, options: Options): Promise<Outcome> => {
  const query = typeof call.input.query === 'string' ? call.input.query.trim() : ''
  if (!query) {
    return { kind: 'failed', call, message: 'web_search requires a non-empty "query" string' }
  }
  const count =
    typeof call.input.count === 'number' && Number.isFinite(call.input.count)
      ? Math.min(10, Math.max(1, Math.round(call.input.count)))
      : 5
  const results = await searchWeb(query, {
    count,
    oriQuestion: options.oriQuestion,
    signal: options.signal,
  })
  return { kind: 'search', call, query, results }
}

const MAX_PAGE_CHARS = 12_000

const pageOutcome = async (call: ToolCallPart, options: Options): Promise<Outcome> => {
  const url = typeof call.input.url === 'string' ? call.input.url.trim() : ''
  if (!/^https?:\/\/\S+$/i.test(url)) {
    return { kind: 'failed', call, message: 'read_url requires an absolute HTTP or HTTPS "url"' }
  }
  const page = await fetchPage(url, options.signal)
  return { kind: 'page', call, url, page }
}

/** 只做取数，不分配引用编号，便于同一轮并发执行 */
const runOutcome = async (call: ToolCallPart, options: Options): Promise<Outcome> => {
  try {
    if (call.name === 'web_search') {
      return await searchOutcome(call, options)
    }
    if (call.name === 'read_url') {
      return await pageOutcome(call, options)
    }
    return { kind: 'failed', call, message: `unknown tool "${call.name}"` }
  } catch (error) {
    // 用户停止时让中止继续向上冒泡，由调用方把回复标记为 stopped。
    if (options.signal.aborted) {
      throw error
    }
    return { kind: 'failed', call, message: errorMessage(error) }
  }
}

const formatSearch = (
  { call, query, results }: SearchOutcome,
  sourceIndex: Map<string, number>
): ToolResultPart => {
  if (results.length === 0) {
    return {
      type: 'tool_result',
      tool_use_id: call.id,
      name: call.name,
      content: `No web results matched "${query}".`,
      status: 'done',
      results: [],
    }
  }
  // 编号与界面来源列表一致：同一个 URL 在整段回复里复用第一次分配的编号。
  const lines = results.map((result) => {
    let index = sourceIndex.get(result.url)
    if (!index) {
      index = sourceIndex.size + 1
      sourceIndex.set(result.url, index)
    }
    const summary = result.summary || result.snippet || ''
    return `${index}. ${result.title}\nURL: ${result.url}\n${summary}`.trim()
  })
  return {
    type: 'tool_result',
    tool_use_id: call.id,
    name: call.name,
    content: [
      `Search results for "${query}":`,
      '',
      lines.join('\n\n'),
      '',
      'Cite a result as [citation:N] using the number shown above.',
    ].join('\n'),
    status: 'done',
    results,
  }
}

const formatPage = ({ call, url, page }: PageOutcome): ToolResultPart => {
  const truncated = page.content.length > MAX_PAGE_CHARS
  const body = page.content.slice(0, MAX_PAGE_CHARS)
  return {
    type: 'tool_result',
    tool_use_id: call.id,
    name: call.name,
    content: [
      `Read page: ${page.title || url}`,
      `URL: ${url}`,
      '',
      body,
      ...(truncated ? ['', '[Page truncated: only the first part is shown]'] : []),
    ].join('\n'),
    status: 'done',
    title: page.title ?? undefined,
    url,
  }
}

const formatOutcome = (outcome: Outcome, sourceIndex: Map<string, number>): ToolResultPart => {
  if (outcome.kind === 'failed') {
    return failed(outcome.call, outcome.message)
  }
  return outcome.kind === 'search' ? formatSearch(outcome, sourceIndex) : formatPage(outcome)
}

/** 并执行取数，结果按调用顺序回填，引用编号在回填时依次分配 */
const runWithLimit = async (
  calls: ToolCallPart[],
  options: Options
): Promise<PromiseSettledResult<Outcome>[]> => {
  const settled: PromiseSettledResult<Outcome>[] = new Array(calls.length)
  let cursor = 0
  const worker = async () => {
    while (cursor < calls.length) {
      const index = cursor
      cursor += 1
      try {
        settled[index] = {
          status: 'fulfilled',
          value: await runOutcome(calls[index], options),
        }
      } catch (reason) {
        settled[index] = { status: 'rejected', reason }
      }
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(MAX_CONCURRENT_TOOLS, calls.length) }, () => worker())
  )
  return settled
}

/** 并发执行本轮工具调用，按调用顺序把结果追加到回复块末尾，并更新调用状态 */
export const executeToolCalls = async (
  reply: AssistantMessage,
  calls: ToolCallPart[],
  options: Options
): Promise<AssistantMessage> => {
  const settled = await runWithLimit(calls, options)
  const results: ToolResultPart[] = []
  const statusById = new Map<string, 'done' | 'failed'>()
  for (let index = 0; index < calls.length; index += 1) {
    const call = calls[index]
    const outcome = settled[index]
    if (outcome.status === 'rejected') {
      if (options.signal.aborted) {
        throw outcome.reason
      }
      const result = failed(call, errorMessage(outcome.reason))
      results.push(result)
      statusById.set(call.id, result.status)
      continue
    }
    const result = formatOutcome(outcome.value, options.sourceIndex)
    results.push(result)
    statusById.set(call.id, result.status)
  }
  return {
    ...reply,
    blocks: [
      ...reply.blocks.map((block) =>
        block.type === 'tool_call' && statusById.has(block.id)
          ? { ...block, status: statusById.get(block.id) ?? 'done' }
          : block
      ),
      ...results,
    ],
  }
}
