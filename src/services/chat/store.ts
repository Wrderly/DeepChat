import { create } from 'zustand'
import { translate } from '../../i18n/index.js'
import { getAbortReason, throwIfAborted } from '../../utils/abort.js'
import { createId } from '../../utils/id.js'
import { resizeUploadImage } from '../../utils/resizeUploadImage.js'
import { streamChat } from '../api/chat.js'
import { ApiError } from '../api/client.js'
import type { ApiOptions } from '../api/options.js'
import type { SafetyCheckLevel } from '../api/safety.js'
import { extractFileIds, getFileErrorCode, isRetryableApiError } from '../api/errors.js'
import {
  cancelUpload,
  checkImageFileIds,
  describeUploadError,
  isPdf,
  MAX_INLINE_DOCUMENT_SIZE_MB,
  uploadAttachment,
  useUploads,
} from '../attachments.js'
import {
  defaultModelRef,
  isDeepSeekProvider,
  isProviderReady,
  modelSupports,
  resolveModel,
  sessionModelRef,
  toModelRef,
} from '../providers/select.js'
import type { ModelRef } from '../providers/types.js'
import { useSettings } from '../settings.js'
import { notifyReply } from '../platform/desktop.js'
import { appendBranch, getVisibleMessages, normalizeSession, selectVersion } from './branches.js'
import * as db from './db.js'
import { describeReply } from './describe.js'
import {
  clearAllDrafts,
  clearDraft,
  clearSentDraft,
  getDraft,
  prepareDraftMessage,
  seedDraft,
  type SeededAttachment,
} from './drafts.js'
import { createLatestReminder } from './latestReminder.js'
import {
  applyEvent,
  canContinueReply,
  getContextRounds,
  getReplyText,
  settleReply,
  toRequestMessages,
  type InlineFile,
  type InlineFiles,
} from './reply.js'
import {
  CLIENT_TOOL_SYSTEM_PROMPT,
  MAX_TOOL_ROUNDS,
  executeToolCalls,
  pendingToolCalls,
} from './tools.js'
import { isSearchConfigured } from '../search.js'
import { finishStream, noteDelta, noteUsage, startStream } from './streamMetrics.js'
import {
  toSessionSummary,
  type AssistantMessage,
  type FileAttachment,
  type Message,
  type ReplyBlock,
  type Session,
  type SessionSummary,
  type TextPart,
  type ThinkingPart,
  type UserMessage,
} from './types.js'

/** 保留最近打开的详情；当前会话、生成中及尚未成功保存的会话不淘汰。 */
const SESSION_CACHE_LIMIT = 5
/** 服务端判定 file_id 失效后，重新补传并重发的最多次数（不含首次请求） */
const FILE_RETRY_LIMIT = 2
/** 退避基数，第 n 次重试等待 2^n 倍；连续失败达到上限就放弃，把原始报错展示出来 */
const FILE_RETRY_BASE_DELAY = 1000

/** 提供商不支持 tools 参数时，回退为不声明工具的普通请求 */
const isToolsUnsupportedError = (error: unknown): boolean =>
  error instanceof ApiError &&
  (error.status === 400 || error.status === 422) &&
  /tool|function/i.test(error.message)
/** 会话级设置改动写入 IndexedDB 的合并延迟：拖动滑块、逐字输入只落盘最后一次 */
const SESSION_SAVE_DELAY = 300

/** 允许自动补标题的请求；手动重命名后取消本轮标题写入，包含主动清空标题的情况。 */
const titleRequests = new Set<AbortController>()

/** 自定义提供商没有服务端标题：用首条提问（或附件名）做本地截断标题 */
const toLocalTitle = (question: UserMessage): string => {
  const line = (question.content || question.files[0]?.name || '').replace(/\s+/g, ' ').trim()
  const chars = Array.from(line)
  return chars.length > 30 ? `${chars.slice(0, 30).join('')}…` : line
}

type ChatState = {
  ready: boolean
  initError: boolean
  /** 历史导入或全部删除期间锁定交互，提交成功前仍展示原有记录。 */
  importingHistory: boolean
  /** 仅列表元数据，按 updatedAt 降序；流式消息更新不会改变此数组。 */
  sessions: SessionSummary[]
  sessionCache: Record<string, Session>
  sessionLoadErrors: Record<string, boolean>
  sessionSaveErrors: Record<string, boolean>
  /** null 表示新对话（欢迎页） */
  activeId: string | null
  /** 正在生成回复的会话 */
  streaming: Record<string, AbortController>
}

export const useChatStore = create<ChatState>(() => ({
  ready: false,
  initError: false,
  importingHistory: false,
  sessions: [],
  sessionCache: {},
  sessionLoadErrors: {},
  sessionSaveErrors: {},
  activeId: null,
  streaming: {},
}))

const { getState: get, setState: set } = useChatStore

const sortSessions = (sessions: SessionSummary[]) =>
  [...sessions].sort((a, b) => b.updatedAt - a.updatedAt)

const getSession = (id: string) => {
  const cache = get().sessionCache
  return Object.hasOwn(cache, id) ? cache[id] : undefined
}

const getStreamController = (id: string) => {
  const streams = get().streaming
  return Object.hasOwn(streams, id) ? streams[id] : undefined
}

const sameSummary = (a: SessionSummary, b: SessionSummary) =>
  a.title === b.title && a.createdAt === b.createdAt && a.updatedAt === b.updatedAt

const sessionAccess = new Map<string, number>()
const unsavedSessions = new Set<string>()
/** 保存失败时保留原件，重试成功后才释放。 */
const pendingFiles = new Map<string, db.StoredFile[]>()
/** 本轮刚发送、尚未落盘的附件原件；内联模式读取图片时优先使用，避免与异步保存竞态。 */
const inlineBlobs = new Map<string, Blob>()
const deletingSessions = new Set<string>()
const deletionTasks = new Set<Promise<boolean>>()
const pendingSaves = new Set<Promise<void>>()
const streamFlushes = new Map<string, () => void>()
let accessSequence = 0
let historyEpoch = 0
let initTask: Promise<void> | undefined
const sessionLoads = new Map<string, { promise: Promise<void> }>()

const touchSession = (id: string) => sessionAccess.set(id, ++accessSequence)

const trimSessionCache = () => {
  const state = get()
  const ids = Object.keys(state.sessionCache)
  if (ids.length <= SESSION_CACHE_LIMIT) {
    return
  }
  const removable = ids
    .filter(
      (id) =>
        id !== state.activeId &&
        !Object.hasOwn(state.streaming, id) &&
        !unsavedSessions.has(id) &&
        !deletingSessions.has(id)
    )
    .sort((a, b) => (sessionAccess.get(a) ?? 0) - (sessionAccess.get(b) ?? 0))
  const evicted = new Set(removable.slice(0, ids.length - SESSION_CACHE_LIMIT))
  for (const id of evicted) {
    sessionAccess.delete(id)
  }
  if (evicted.size > 0) {
    set({
      sessionCache: Object.fromEntries(
        Object.entries(state.sessionCache).filter(([id]) => !evicted.has(id))
      ),
    })
  }
}

const updateSession = (id: string, update: (session: Session) => Session) =>
  set((state) => {
    const previous = Object.hasOwn(state.sessionCache, id) ? state.sessionCache[id] : undefined
    if (!previous) {
      return state
    }
    const session = update(previous)
    if (session === previous) {
      return state
    }
    return {
      sessionCache: { ...state.sessionCache, [id]: session },
      sessions: sameSummary(previous, session)
        ? state.sessions
        : sortSessions(
            state.sessions.map((summary) =>
              summary.id === id ? toSessionSummary(session) : summary
            )
          ),
    }
  })

const updateReply = (sessionId: string, reply: AssistantMessage) =>
  updateSession(sessionId, (session) => ({
    ...session,
    messages: session.messages.map((message) =>
      message.id === reply.id
        ? { ...reply, parentId: message.parentId, selectedChildId: message.selectedChildId }
        : message
    ),
  }))

const persist = (sessionId: string) => {
  const session = getSession(sessionId)
  if (session) {
    unsavedSessions.add(sessionId)
    if (deletingSessions.has(sessionId)) {
      return
    }
    const epoch = historyEpoch
    const files = pendingFiles.get(sessionId)
    const task = db
      .saveSession(session, files)
      .then(() => {
        if (epoch !== historyEpoch || !getSession(sessionId)) {
          return
        }
        if (pendingFiles.get(sessionId) === files) {
          pendingFiles.delete(sessionId)
        }
        if (getSession(sessionId) === session) {
          unsavedSessions.delete(sessionId)
          set((state) => ({
            sessionSaveErrors: Object.fromEntries(
              Object.entries(state.sessionSaveErrors).filter(([id]) => id !== sessionId)
            ),
          }))
          trimSessionCache()
        }
      })
      .catch((error: unknown) => {
        db.reportStorageError('save session')(error)
        if (epoch === historyEpoch && getSession(sessionId)) {
          set((state) => ({
            sessionSaveErrors: { ...state.sessionSaveErrors, [sessionId]: true },
          }))
        }
      })
    pendingSaves.add(task)
    void task.then(
      () => pendingSaves.delete(task),
      () => pendingSaves.delete(task)
    )
  }
}

export const retrySaveSessions = () => {
  if (!get().importingHistory) {
    unsavedSessions.forEach(persist)
  }
}

/** 合并尚未绘制的增量并触发一次落盘；不等待 IndexedDB 事务完成。 */
const flushLiveSessions = (): void => {
  if (get().importingHistory) {
    return
  }
  for (const [id, flush] of streamFlushes) {
    flush()
    persist(id)
  }
  for (const id of unsavedSessions) {
    if (!streamFlushes.has(id)) {
      persist(id)
    }
  }
}

/**
 * 桌面端关窗前调用：先 flush 流式缓冲，再等待已提交的 IndexedDB 写入结束。
 * 最多重试三轮，避免 flush 过程中又产生新的待保存会话。
 */
export const flushChatPersistence = async (): Promise<void> => {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    flushLiveSessions()
    if (pendingSaves.size === 0 && unsavedSessions.size === 0) {
      return
    }
    await Promise.allSettled([...pendingSaves])
  }
}

/** 离开前先合并尚未绘制的增量；隐藏期间浏览器可能暂停动画帧。 */
export const bindChatPersistence = () => {
  const save = flushLiveSessions
  const onVisibilityChange = () => {
    if (document.visibilityState === 'hidden') {
      save()
    }
  }
  document.addEventListener('visibilitychange', onVisibilityChange)
  window.addEventListener('pagehide', save)
  return () => {
    document.removeEventListener('visibilitychange', onVisibilityChange)
    window.removeEventListener('pagehide', save)
  }
}

/**
 * 按当前开关创建回复：深度思考对应 thinking，智能搜索在 DeepSeek 提供商或（已配置内置
 * DeepSeek Key 且模型声明 tools）时开启（自定义提供商走客户端工具循环），
 * 参数与安全审核级别取会话覆盖值或设置页默认值；系统提示词只取会话值，缺省表示不发送。
 * 模型不可用时保留快照，由请求阶段给出提示。
 */
const createReply = (
  session: Pick<Session, 'options' | 'safetyCheck' | 'systemPrompt'> | null | undefined,
  requested: ModelRef | null
): AssistantMessage => {
  const { thinking, search, apiOptions, safetyCheck } = useSettings.getState()
  const resolved = resolveModel(requested)
  return {
    id: createId(),
    role: 'assistant',
    createdAt: Date.now(),
    model: resolved ? toModelRef(resolved.provider, resolved.model) : requested,
    thinking: Boolean(thinking && (!resolved || modelSupports(resolved.model, 'thinking'))),
    search: Boolean(
      search &&
        (isDeepSeekProvider(resolved?.provider) ||
          (isSearchConfigured() && modelSupports(resolved?.model, 'tools')))
    ),
    options: session?.options ?? apiOptions,
    safetyCheck: session?.safetyCheck ?? safetyCheck,
    systemPrompt: session?.systemPrompt,
    prefix: true,
    status: 'pending',
    blocks: [],
  }
}

/** 仍在生成中的回复（页面关闭或导出时未结束）按「已停止」处理 */
const settleInterrupted = (session: Session): Session => {
  if (
    !session.messages.some(
      (m) => m.role === 'assistant' && (m.status === 'pending' || m.status === 'streaming')
    )
  ) {
    return session
  }
  return {
    ...session,
    messages: session.messages.map((m) =>
      m.role === 'assistant' && (m.status === 'pending' || m.status === 'streaming')
        ? settleReply(m, 'stopped', session.updatedAt)
        : m
    ),
  }
}

export const initChat = (): Promise<void> => {
  if (get().ready) {
    return Promise.resolve()
  }
  if (initTask) {
    return initTask
  }
  const epoch = historyEpoch
  set({ initError: false })
  initTask = (async () => {
    try {
      const summaries = await db.loadSessionSummaries()
      if (epoch === historyEpoch) {
        set({ ready: true, sessions: sortSessions(summaries) })
      }
    } catch (error) {
      if (epoch === historyEpoch) {
        set({ initError: true })
        db.reportStorageError('read local sessions')(error)
      }
    } finally {
      if (epoch === historyEpoch) {
        initTask = undefined
      }
    }
  })()
  return initTask
}

/** 同一会话合并并发读取；切换只改变 activeId，旧请求不会把界面切回去。 */
const ensureSessionLoaded = (id: string): Promise<void> => {
  if (getSession(id)) {
    return Promise.resolve()
  }
  const pending = sessionLoads.get(id)
  if (pending) {
    return pending.promise
  }
  const epoch = historyEpoch
  set((state) => ({ sessionLoadErrors: { ...state.sessionLoadErrors, [id]: false } }))
  const load = { promise: Promise.resolve() }
  sessionLoads.set(id, load)
  load.promise = (async () => {
    try {
      const stored = await db.loadSession(id)
      if (epoch !== historyEpoch || sessionLoads.get(id) !== load) {
        return
      }
      const summary = get().sessions.find((session) => session.id === id)
      if (!summary) {
        return
      }
      if (!stored) {
        throw new Error(`Session ${id} is missing from local storage`)
      }
      const settled = settleInterrupted(normalizeSession(stored))
      // 读取期间可能已在列表重命名，保留最新元数据，不能让旧读取覆盖它。
      const session = sameSummary(settled, summary) ? settled : { ...settled, ...summary }
      touchSession(id)
      set((state) => ({ sessionCache: { ...state.sessionCache, [id]: session } }))
      if (session !== stored) {
        persist(id)
      }
      trimSessionCache()
    } catch (error) {
      if (epoch === historyEpoch && sessionLoads.get(id) === load) {
        set((state) => ({ sessionLoadErrors: { ...state.sessionLoadErrors, [id]: true } }))
        db.reportStorageError('read session')(error)
      }
    } finally {
      if (sessionLoads.get(id) === load) {
        sessionLoads.delete(id)
      }
    }
  })()
  return load.promise
}

/** 等所有回复的收尾（落盘）完成 */
const waitForIdle = (sessionId?: string) =>
  new Promise<void>((resolve) => {
    const isIdle = (state: ChatState) =>
      sessionId === undefined
        ? Object.keys(state.streaming).length === 0
        : !Object.hasOwn(state.streaming, sessionId)
    if (isIdle(get())) {
      resolve()
      return
    }
    const unsubscribe = useChatStore.subscribe((state) => {
      if (isIdle(state)) {
        unsubscribe()
        resolve()
      }
    })
  })

/**
 * 替换历史对话：先写入暂存，成功后原子替换旧记录；写入为空即删除全部会话与附件。
 * 期间停止生成并禁止修改会话；失败时清除暂存，保留原有记录。
 */
export const replaceHistory = async (write: () => Promise<void>): Promise<number> => {
  if (get().importingHistory) {
    throw new Error('History replacement is already in progress')
  }
  set({ importingHistory: true })
  try {
    for (const controller of Object.values(get().streaming)) {
      controller.abort()
    }
    // 已开始的单条删除先同步到内存，避免本次替换失败后列表残留已被删除的记录。
    await Promise.all(deletionTasks)
    historyEpoch += 1
    initTask = undefined
    sessionLoads.clear()
    await waitForIdle()
    await db.clearStaging()
    let summaries: SessionSummary[]
    try {
      await write()
      summaries = await db.commitStaging()
    } catch (error) {
      await db.clearStaging().catch(db.reportStorageError('clear unfinished history replacement'))
      throw error
    }
    sessionAccess.clear()
    unsavedSessions.clear()
    pendingFiles.clear()
    clearAllDrafts()
    set({
      ready: true,
      initError: false,
      sessions: sortSessions(summaries),
      sessionCache: {},
      sessionLoadErrors: {},
      sessionSaveErrors: {},
      activeId: null,
    })
    return summaries.length
  } finally {
    set({ importingHistory: false })
    retrySaveSessions()
    const { activeId, ready } = get()
    // 替换失败时恢复被取消的详情读取，原有记录继续可用。
    if (activeId !== null) {
      void ensureSessionLoaded(activeId)
    } else if (!ready) {
      void initChat()
    }
  }
}

export const newChat = () => {
  if (!get().importingHistory) {
    set({ activeId: null })
    trimSessionCache()
  }
}

export const selectSession = (id: string) => {
  if (!get().importingHistory && get().sessions.some((session) => session.id === id)) {
    touchSession(id)
    set({ activeId: id })
    void ensureSessionLoaded(id)
    trimSessionCache()
  }
}

export const renameSession = (id: string, title: string) => {
  if (get().importingHistory || deletingSessions.has(id)) {
    return
  }
  const controller = getStreamController(id)
  if (controller) {
    titleRequests.delete(controller)
  }
  if (getSession(id)) {
    updateSession(id, (session) => ({ ...session, title }))
    persist(id)
  } else {
    set((state) => ({
      sessions: state.sessions.map((session) =>
        session.id === id ? { ...session, title } : session
      ),
    }))
    void db.renameSession(id, title).catch(db.reportStorageError('rename session'))
  }
}

/**
 * 删除会话；本地原件仅在没有其他会话引用时清理。远端文件不删：导入、编辑、重新生成都会复用同一个附件，
 * 同一服务端文件可能被多个会话引用，不维护引用计数。
 */
export const removeSession = (id: string): Promise<boolean> => {
  const task = removeSessionData(id).finally(() => deletionTasks.delete(task))
  deletionTasks.add(task)
  return task
}

const removeSessionData = async (id: string): Promise<boolean> => {
  if (get().importingHistory || deletingSessions.has(id)) {
    return false
  }
  const epoch = historyEpoch
  deletingSessions.add(id)
  try {
    getStreamController(id)?.abort()
    // 等本会话的流收尾，避免删除之后又被收尾保存写回来。
    await waitForIdle(id)
    if (epoch !== historyEpoch) {
      return false
    }
    await db.deleteSession(id)
    if (epoch !== historyEpoch) {
      return true
    }
    sessionLoads.delete(id)
    sessionAccess.delete(id)
    unsavedSessions.delete(id)
    pendingFiles.delete(id)
    clearDraft(id)
    set((state) => ({
      sessions: state.sessions.filter((session) => session.id !== id),
      sessionCache: Object.fromEntries(
        Object.entries(state.sessionCache).filter(([key]) => key !== id)
      ),
      sessionLoadErrors: Object.fromEntries(
        Object.entries(state.sessionLoadErrors).filter(([key]) => key !== id)
      ),
      sessionSaveErrors: Object.fromEntries(
        Object.entries(state.sessionSaveErrors).filter(([key]) => key !== id)
      ),
      activeId: state.activeId === id ? null : state.activeId,
    }))
    return true
  } catch (error) {
    db.reportStorageError('delete session')(error)
    return false
  } finally {
    deletingSessions.delete(id)
    // 删除失败时保留会话，并保存停止生成后的最新状态。
    if (getSession(id)) {
      if (get().importingHistory) {
        unsavedSessions.add(id)
      } else {
        persist(id)
      }
    }
  }
}

export const stopReply = (sessionId: string) => getStreamController(sessionId)?.abort()

/** 会话级设置的落盘定时器：滑块拖动、逐字输入时只写最后一次 */
const sessionSaveTimers = new Map<string, ReturnType<typeof setTimeout>>()

/** 合并短时间内的多次会话级设置改动，避免每敲一个字就写一次 IndexedDB */
const scheduleSessionSave = (sessionId: string) => {
  clearTimeout(sessionSaveTimers.get(sessionId))
  sessionSaveTimers.set(
    sessionId,
    setTimeout(() => {
      sessionSaveTimers.delete(sessionId)
      persist(sessionId)
    }, SESSION_SAVE_DELAY)
  )
}

/** 会话级生成参数：覆盖设置页默认值，传 undefined 恢复跟随默认值；不改变会话的更新顺序 */
export const setSessionApiOptions = (sessionId: string, options: ApiOptions | undefined) => {
  if (get().importingHistory || deletingSessions.has(sessionId) || !getSession(sessionId)) {
    return
  }
  updateSession(sessionId, (session) => {
    const next: Session = { ...session, options }
    if (!options) {
      delete next.options
    }
    return next
  })
  scheduleSessionSave(sessionId)
}

/** 会话级安全审核级别：覆盖设置页默认值，传 undefined 恢复跟随默认值；不改变会话的更新顺序 */
export const setSessionSafetyCheck = (
  sessionId: string,
  safetyCheck: SafetyCheckLevel | undefined
) => {
  if (get().importingHistory || deletingSessions.has(sessionId) || !getSession(sessionId)) {
    return
  }
  updateSession(sessionId, (session) => {
    const next: Session = { ...session, safetyCheck }
    if (!safetyCheck) {
      delete next.safetyCheck
    }
    return next
  })
  scheduleSessionSave(sessionId)
}

/** 会话级系统提示词：空白视为未设置，表示不发送；不改变会话的更新顺序 */
export const setSessionSystemPrompt = (sessionId: string, prompt: string) => {
  if (get().importingHistory || deletingSessions.has(sessionId) || !getSession(sessionId)) {
    return
  }
  const trimmed = prompt.trim()
  updateSession(sessionId, (session) => {
    const next: Session = { ...session, systemPrompt: trimmed || undefined }
    if (!trimmed) {
      delete next.systemPrompt
    }
    return next
  })
  scheduleSessionSave(sessionId)
}

/**
 * 切换会话使用的模型。只影响之后发起的新回复，已生成消息的快照不变。
 */
export const setSessionModel = (sessionId: string, model: ModelRef) => {
  if (get().importingHistory || deletingSessions.has(sessionId) || !getSession(sessionId)) {
    return
  }
  updateSession(sessionId, (session) => ({ ...session, model }))
  scheduleSessionSave(sessionId)
}

/**
 * 提交指定会话的最新草稿；null 表示新建会话。
 * options、safetyCheck、systemPrompt、model 只在新建会话时写入，作为该会话第一条消息的初始设置；
 * 已有会话未传 model 时沿用会话选择的模型（失效时退回全局默认），传入 model 时同时更新会话选择。
 * 同步接收成功才清空草稿，附件原件由会话接管；保存失败仍通过保存入口重试。
 */
export const sendMessage = (
  targetSessionId: string | null,
  options?: ApiOptions,
  systemPrompt?: string,
  model?: ModelRef | null,
  safetyCheck?: SafetyCheckLevel
) => {
  if (get().importingHistory || !get().ready) {
    return false
  }
  const prepared = prepareDraftMessage(getDraft(targetSessionId), useUploads.getState().tasks)
  if (!prepared) {
    return false
  }
  const { text, files } = prepared
  const now = Date.now()
  let sessionId = targetSessionId
  if (
    sessionId !== null &&
    (deletingSessions.has(sessionId) || getStreamController(sessionId) || !getSession(sessionId))
  ) {
    return false
  }
  const requested =
    model === undefined
      ? sessionId === null
        ? defaultModelRef()
        : sessionModelRef(getSession(sessionId))
      : model
  if (requested === null) {
    return false
  }
  if (sessionId === null) {
    const session: Session = {
      id: createId(),
      title: '',
      createdAt: now,
      updatedAt: now,
      messages: [],
      rootMessageId: null,
      ...(options ? { options } : {}),
      ...(safetyCheck ? { safetyCheck } : {}),
      ...(systemPrompt ? { systemPrompt } : {}),
      model: requested,
    }
    sessionId = session.id
    touchSession(session.id)
    set((state) => ({
      sessions: [toSessionSummary(session), ...state.sessions],
      sessionCache: { ...state.sessionCache, [session.id]: session },
      activeId: session.id,
    }))
  }
  const current = getSession(sessionId)
  if (!current) {
    return false
  }
  if (model !== undefined) {
    updateSession(sessionId, (session) => ({ ...session, model: requested }))
  }
  const history = getVisibleMessages(current)
  const question: UserMessage = {
    id: createId(),
    role: 'user',
    content: text,
    files: files.map(({ id, serverId, name, size, isImage, mimeType }) => ({
      id,
      serverId,
      // 草稿附件已上传成功，每张图片都在上传前检查过长边，超限的已缩小。
      imageSizeChecked: isImage,
      name,
      size,
      isImage,
      mimeType,
    })),
    createdAt: now,
  }
  const reply = createReply(current, requested)
  updateSession(sessionId, (session) => ({
    ...appendBranch(session, history.at(-1)?.id ?? null, [question, reply]),
    updatedAt: now,
  }))
  if (files.length > 0) {
    files.forEach(({ id, blob }) => inlineBlobs.set(id, blob))
    pendingFiles.set(sessionId, [
      ...(pendingFiles.get(sessionId) ?? []),
      ...files.map(({ id, blob }) => ({ id, blob })),
    ])
  }
  persist(sessionId)
  clearSentDraft(targetSessionId)
  void streamReply(sessionId, reply, { history, question })
  return true
}

/** 重新生成当前路径上的回答：在原问题下新增版本，不覆盖旧回答和后续对话。 */
export const regenerateReply = (sessionId: string, messageId?: string) => {
  if (get().importingHistory || deletingSessions.has(sessionId)) {
    return
  }
  const session = getSession(sessionId)
  if (!session || getStreamController(sessionId)) {
    return
  }
  const path = getVisibleMessages(session)
  const index =
    messageId === undefined ? path.length - 1 : path.findIndex((m) => m.id === messageId)
  const question = path[index - 1]
  if (question?.role !== 'user' || path[index]?.role !== 'assistant') {
    return
  }
  const history = path.slice(0, index - 1)
  const reply = createReply(session, session.model ?? defaultModelRef())
  updateSession(sessionId, (s) => ({
    ...appendBranch(s, question.id, [reply]),
    updatedAt: Date.now(),
  }))
  persist(sessionId)
  void streamReply(sessionId, reply, { history, question })
}

/** 编辑提问后新增同父版本，保留原文件；旧问题的所有回答与后续对话仍可切回。 */
export const editMessage = (sessionId: string, messageId: string, content: string): boolean => {
  if (get().importingHistory || deletingSessions.has(sessionId)) {
    return false
  }
  const session = getSession(sessionId)
  if (!session || getStreamController(sessionId)) {
    return false
  }
  const path = getVisibleMessages(session)
  const index = path.findIndex((message) => message.id === messageId)
  const previous = path[index]
  const text = content.trim()
  if (previous?.role !== 'user' || (!text && previous.files.length === 0)) {
    return false
  }
  const question: UserMessage = {
    id: createId(),
    role: 'user',
    content: text,
    files: previous.files,
    createdAt: Date.now(),
  }
  const reply = createReply(session, sessionModelRef(session))
  updateSession(sessionId, (s) => ({
    ...appendBranch(s, path[index - 1]?.id ?? null, [question, reply]),
    updatedAt: Date.now(),
  }))
  persist(sessionId)
  void streamReply(sessionId, reply, { history: path.slice(0, index), question })
  return true
}

/**
 * 就地修改提问内容：直接改写上下文里的这条提问，不新增版本、不重新请求。
 * 后续对话保持不变，下一次请求会带上修改后的内容。
 */
export const updateUserMessage = (
  sessionId: string,
  messageId: string,
  content: string
): boolean => {
  if (get().importingHistory || deletingSessions.has(sessionId) || getStreamController(sessionId)) {
    return false
  }
  const session = getSession(sessionId)
  if (!session) {
    return false
  }
  const target = getVisibleMessages(session).find((message) => message.id === messageId)
  const text = content.trim()
  if (target?.role !== 'user' || (!text && target.files.length === 0)) {
    return false
  }
  updateSession(sessionId, (current) => ({
    ...current,
    messages: current.messages.map((message) =>
      message.id === messageId && message.role === 'user' ? { ...message, content: text } : message
    ),
    updatedAt: Date.now(),
  }))
  persist(sessionId)
  return true
}

/** 同类型的多个块合并成一块：第一块承接编辑后的内容，其余同类块丢弃；没有同类块时返回 null。 */
const mergeParts = (
  blocks: ReplyBlock[],
  type: 'thinking' | 'text',
  value: string
): ReplyBlock[] | null => {
  const index = blocks.findIndex((block) => block.type === type)
  if (index < 0) {
    return null
  }
  const merged: ReplyBlock =
    type === 'thinking'
      ? { ...(blocks[index] as ThinkingPart), thinking: value, signature: undefined }
      : { ...(blocks[index] as TextPart), text: value, citations: undefined }
  return blocks.flatMap((block, position) => {
    if (block.type !== type) {
      return [block]
    }
    return position === index ? [merged] : []
  })
}

const editReplyParts = (
  sessionId: string,
  messageId: string,
  update: (reply: AssistantMessage) => AssistantMessage | null
) => {
  if (get().importingHistory || deletingSessions.has(sessionId) || getStreamController(sessionId)) {
    return
  }
  const session = getSession(sessionId)
  if (!session) {
    return
  }
  const reply = getVisibleMessages(session).find((message) => message.id === messageId)
  if (reply?.role !== 'assistant') {
    return
  }
  const next = update(reply)
  if (!next) {
    return
  }
  updateReply(sessionId, next)
  updateSession(sessionId, (current) => ({ ...current, updatedAt: Date.now() }))
  persist(sessionId)
}

/** 编辑思考内容：多段思考合并成一段；签名随内容失效，编辑后不再作为续写前缀。 */
export const editReplyThinking = (sessionId: string, messageId: string, thinking: string) => {
  const text = thinking.trim()
  if (!text) {
    return
  }
  editReplyParts(sessionId, messageId, (reply) => {
    const blocks = mergeParts(reply.blocks, 'thinking', text)
    return blocks ? { ...reply, blocks, prefix: false } : null
  })
}

/** 编辑回答内容：多段正文合并成一段，随内容失效的引用一并清除。 */
export const editReplyText = (sessionId: string, messageId: string, text: string) => {
  const content = text.trim()
  if (!content) {
    return
  }
  editReplyParts(sessionId, messageId, (reply) => {
    const blocks = mergeParts(reply.blocks, 'text', content)
    return blocks ? { ...reply, blocks } : null
  })
}

/**
 * 分支草稿的附件：读取本地原件重建 File，沿用原附件的 id 与 serverId；
 * 原件已缺失（如导入的文档附件只有元数据）时跳过，不会进入新会话的草稿。
 */
const loadBranchAttachments = async (question: UserMessage): Promise<SeededAttachment[]> => {
  const attachments: SeededAttachment[] = []
  for (const file of question.files) {
    const blob = await db.loadFile(file.id).catch(() => undefined)
    if (!blob) {
      continue
    }
    attachments.push({
      id: file.id,
      file: new File([blob], file.name, { type: blob.type || file.mimeType }),
      isImage: file.isImage,
      serverId: file.serverId,
    })
  }
  return attachments
}

/**
 * 从指定消息分支出新会话：提问消息分支到它之前，提问原文与附件带进新会话的输入框；
 * 回答消息分支到该回答为止。新会话沿用原会话的标题与全部设置，消息重新分配 id 并重建线性分支关系。
 */
export const branchSession = async (
  sessionId: string,
  messageId: string
): Promise<string | null> => {
  if (get().importingHistory || deletingSessions.has(sessionId) || getStreamController(sessionId)) {
    return null
  }
  const session = getSession(sessionId)
  if (!session) {
    return null
  }
  const path = getVisibleMessages(session)
  const index = path.findIndex((message) => message.id === messageId)
  if (index < 0) {
    return null
  }
  const clicked = path[index]
  const question = clicked.role === 'user' ? clicked : null
  const source = path.slice(0, question ? index : index + 1)
  // 先读取提问附件再建会话，避免新会话已经可以发送时草稿里的附件还没就位。
  const attachments = question ? await loadBranchAttachments(question) : []
  // 读取原件期间会话可能已被删除或开始生成，放弃这次分支。
  if (get().importingHistory || deletingSessions.has(sessionId) || getStreamController(sessionId)) {
    return null
  }
  const ids = source.map(() => createId())
  const messages: Message[] = source.map((message, position) => {
    const id = ids[position]
    const parentId = position === 0 ? null : ids[position - 1]
    const child = position < ids.length - 1 ? { selectedChildId: ids[position + 1] } : {}
    return message.role === 'assistant'
      ? { ...message, id, parentId, blocks: [...message.blocks], ...child }
      : { ...message, id, parentId, files: [...message.files], ...child }
  })
  const now = Date.now()
  const branch: Session = {
    id: createId(),
    title: session.title,
    createdAt: now,
    updatedAt: now,
    messages,
    rootMessageId: ids[0] ?? null,
    ...(session.options ? { options: session.options } : {}),
    ...(session.safetyCheck ? { safetyCheck: session.safetyCheck } : {}),
    ...(session.systemPrompt ? { systemPrompt: session.systemPrompt } : {}),
    ...(session.model ? { model: session.model } : {}),
  }
  if (question) {
    const resolved = resolveModel(sessionModelRef(session))
    seedDraft(branch.id, question.content, attachments, {
      apiKey: resolved?.provider.apiKey ?? '',
      filesApi: isDeepSeekProvider(resolved?.provider),
      documents:
        isDeepSeekProvider(resolved?.provider) ||
        (resolved?.provider.protocol === 'anthropic' &&
          modelSupports(resolved?.model, 'document')),
    })
  }
  touchSession(branch.id)
  set((state) => ({
    sessions: [toSessionSummary(branch), ...state.sessions],
    sessionCache: { ...state.sessionCache, [branch.id]: branch },
    activeId: branch.id,
  }))
  persist(branch.id)
  trimSessionCache()
  return branch.id
}

export const selectMessageVersion = (sessionId: string, messageId: string) => {
  if (get().importingHistory || deletingSessions.has(sessionId)) {
    return
  }
  if (getStreamController(sessionId)) {
    return
  }
  updateSession(sessionId, (session) => selectVersion(session, messageId))
  persist(sessionId)
}

/** 继续最后一条未完成的回答：保留原消息与开关，仅将新流的内容追加到原块之后。 */
export const continueReply = (sessionId: string, messageId: string) => {
  if (get().importingHistory || deletingSessions.has(sessionId)) {
    return
  }
  const session = getSession(sessionId)
  if (!session || getStreamController(sessionId)) {
    return
  }
  const path = getVisibleMessages(session)
  const question = path.at(-2)
  const previous = path.at(-1)
  if (
    question?.role !== 'user' ||
    previous?.role !== 'assistant' ||
    previous.id !== messageId ||
    !canContinueReply(previous)
  ) {
    return
  }
  const { thinking, search, apiOptions, safetyCheck } = useSettings.getState()
  const reply: AssistantMessage = {
    ...previous,
    // 原模型被删除时改用会话当前模型，两者都不可用时保留旧快照，请求阶段给出提示。
    model: resolveModel(previous.model)
      ? previous.model
      : (sessionModelRef(session) ?? previous.model),
    thinking: previous.thinking ?? thinking,
    search: previous.search ?? search,
    options: previous.options ?? session.options ?? apiOptions,
    safetyCheck: previous.safetyCheck ?? session.safetyCheck ?? safetyCheck,
    systemPrompt: previous.systemPrompt ?? session.systemPrompt,
    status: 'pending',
    stopReason: undefined,
    stopDetails: undefined,
    error: undefined,
  }
  updateReply(sessionId, reply)
  updateSession(sessionId, (s) => ({ ...s, updatedAt: Date.now() }))
  persist(sessionId)
  void streamReply(sessionId, reply, { history: path.slice(0, -2), question, prefix: previous })
}

/** 附件补传失败后重试：保留原回答位置，重新补传并请求 */
export const retryUpload = (sessionId: string, messageId: string) => {
  if (get().importingHistory || deletingSessions.has(sessionId)) {
    return
  }
  const session = getSession(sessionId)
  if (!session || getStreamController(sessionId)) {
    return
  }
  const path = getVisibleMessages(session)
  const index = path.findIndex((message) => message.id === messageId)
  const question = path[index - 1]
  const previous = path[index]
  if (
    question?.role !== 'user' ||
    previous?.role !== 'assistant' ||
    previous.error?.kind !== 'upload'
  ) {
    return
  }
  const reply: AssistantMessage = { ...previous, status: 'pending', error: undefined }
  updateReply(sessionId, reply)
  persist(sessionId)
  void streamReply(sessionId, reply, { history: path.slice(0, index - 1), question })
}

type Request = { history: Message[]; question: UserMessage; prefix?: AssistantMessage }

/**
 * 将 serverId 写回所有引用同一附件的消息。传入 null 会清除超限旧图的 ID，触发补传。
 * 尺寸标记随有效 ID 保存，因为本地保留的是原图，刷新后可以直接复用已检查的上传副本。
 */
const saveServerIds = (sessionId: string, serverIds: ReadonlyMap<string, string | null>) => {
  if (serverIds.size === 0) {
    return
  }
  updateSession(sessionId, (session) => ({
    ...session,
    messages: session.messages.map((message) =>
      message.role === 'user' && message.files.some((file) => serverIds.has(file.id))
        ? {
            ...message,
            files: message.files.map((file) => {
              const serverId = serverIds.get(file.id)
              return serverId === undefined
                ? file
                : { ...file, serverId, imageSizeChecked: file.isImage && serverId !== null }
            }),
          }
        : message
    ),
  }))
  persist(sessionId)
}

/**
 * 附件的服务端 id：已有直接用；正在上传的等待同一任务；否则读取本地原件补传。
 * 本地也没有原件（导入的文档附件只有元数据）时返回 null，该附件只展示、不进入请求。
 */
const ensureServerId = async (apiKey: string, file: FileAttachment): Promise<string | null> => {
  if (file.serverId) {
    return file.serverId
  }
  const task = useUploads.getState().tasks[file.id]
  if (task?.status === 'done') {
    return task.serverId
  }
  const blob = await db.loadFile(file.id)
  if (!blob) {
    return null
  }
  return uploadAttachment(apiKey, file.id, blob, file.name, file.isImage)
}

/** 用会话里的最新消息替换请求快照：重传前会重置附件的 serverId，快照必须跟着更新 */
const refreshRequest = (sessionId: string, request: Request): Request => {
  const session = getSession(sessionId)
  if (!session) {
    return request
  }
  const byId = new Map(session.messages.map((message) => [message.id, message]))
  const pick = <T extends Message>(message: T): T =>
    (byId.get(message.id) as T | undefined) ?? message
  return {
    history: request.history.map(pick),
    question: pick(request.question),
    prefix: request.prefix,
  }
}

/**
 * 发送前补齐附件的 serverId。
 * - 本轮提问的附件并行补齐，任一失败则整体失败，已成功的照常写回，重试时复用成功结果；
 * - 历史轮次（仅进入上下文的）中没有 serverId 的附件，多为导入的图片：从最新的消息往前逐张补传，
 *   失败静默跳过，该附件不进入本次请求，下次发送时再试。
 */
const prepareFiles = async (
  sessionId: string,
  request: Request,
  apiKey: string,
  signal: AbortSignal
) => {
  const epoch = historyEpoch
  // 服务端判定 file_id 失效时会清掉会话里的 serverId，先用最新消息替换请求快照，
  // 否则快照里仍是旧 id，补传会直接复用它。
  request = refreshRequest(sessionId, request)
  const serverIds = new Map<string, string>()
  // 停止生成立即生效；上传本身不取消（输入框与其他消息可能共用同一任务），完成后照常写回 serverId
  const aborted = new Promise<never>((_, reject) => {
    signal.addEventListener('abort', () => reject(getAbortReason(signal)), { once: true })
  })
  // 旧图片超限时先清除 ID，交给下方已有的附件补传流程。
  const files = [
    ...request.question.files,
    ...getContextRounds(request.history).flatMap(([user]) => user.files),
  ]
  const checked = await Promise.race([checkImageFileIds(files, signal), aborted])
  if (checked.size > 0) {
    saveServerIds(sessionId, checked)
    request = refreshRequest(sessionId, request)
  }
  const uploads = Promise.allSettled(
    request.question.files.map(async (file) => {
      const serverId = await ensureServerId(apiKey, file)
      if (serverId && serverId !== file.serverId) {
        serverIds.set(file.id, serverId)
      }
    })
  )
  void uploads.then(() => {
    if (epoch === historyEpoch) {
      saveServerIds(sessionId, serverIds)
    }
  })
  const results = await Promise.race([uploads, aborted])
  const failed = results.find((result) => result.status === 'rejected')
  if (failed) {
    throw failed.reason
  }

  const pending = new Map<string, FileAttachment>()
  for (const [user] of getContextRounds(request.history).reverse()) {
    for (const file of user.files) {
      if (!file.serverId && !serverIds.has(file.id) && !pending.has(file.id)) {
        pending.set(file.id, file)
      }
    }
  }
  for (const file of pending.values()) {
    throwIfAborted(signal)
    try {
      const serverId = await Promise.race([ensureServerId(apiKey, file), aborted])
      if (serverId) {
        serverIds.set(file.id, serverId)
        saveServerIds(sessionId, new Map([[file.id, serverId]]))
      }
    } catch {
      throwIfAborted(signal)
    }
  }

  // 用补齐后的会话重新取历史与提问，保证请求里都是 serverId
  const session = getSession(sessionId)
  const resolve = <T extends Message>(message: T): T =>
    (session?.messages.find((m) => m.id === message.id) as T | undefined) ?? message
  return {
    history: request.history.map(resolve),
    question: resolve(request.question),
    prefix: request.prefix,
  }
}

/** 本次请求实际会用到的服务端 file_id */
const collectServerFileIds = (request: Request): Set<string> => {
  const ids = new Set<string>()
  const add = (files: FileAttachment[]) => {
    for (const file of files) {
      if (file.serverId) {
        ids.add(file.serverId)
      }
    }
  }
  add(request.question.files)
  for (const [user] of getContextRounds(request.history)) {
    add(user.files)
  }
  return ids
}

/**
 * 服务端判定 file_id 失效时，清掉对应附件的 serverId 并丢弃旧的上传任务，
 * 下一次补齐会重新读取本地原件上传。报错里点名了 file_id 就只重置这些，
 * 没点名（如 invalid file_id）则重置本次请求用到的全部附件。
 */
const reuploadInvalidatedFiles = (sessionId: string, request: Request, error: unknown): boolean => {
  if (!(error instanceof ApiError) || !getFileErrorCode(error)) {
    return false
  }
  const mentioned = extractFileIds(error.message)
  // 重试时原始快照里还是上一轮已被清掉的 serverId，先换成会话里的最新消息
  const targets =
    mentioned.length > 0
      ? new Set(mentioned)
      : collectServerFileIds(refreshRequest(sessionId, request))
  const session = getSession(sessionId)
  if (targets.size === 0 || !session) {
    return false
  }
  const localIds: string[] = []
  const messages = session.messages.map((message) => {
    if (message.role !== 'user') {
      return message
    }
    let changed = false
    const files = message.files.map((file) => {
      if (!file.serverId || !targets.has(file.serverId)) {
        return file
      }
      localIds.push(file.id)
      changed = true
      return { ...file, serverId: null }
    })
    return changed ? { ...message, files } : message
  })
  if (localIds.length === 0) {
    return false
  }
  updateSession(sessionId, (current) => ({ ...current, messages }))
  // 上传任务里可能还留着同一个失效的 serverId，清掉后 ensureServerId 才会重新上传
  localIds.forEach(cancelUpload)
  persist(sessionId)
  return true
}

/** 重传前的退避等待；停止生成时立即返回，由调用方按已停止收尾 */
const waitForRetry = (attempt: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    function onAbort() {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(
      () => {
        signal.removeEventListener('abort', onAbort)
        resolve()
      },
      FILE_RETRY_BASE_DELAY * 2 ** attempt
    )
    signal.addEventListener('abort', onAbort, { once: true })
  })

/** 本轮刚发送的附件可能还没完成落盘，先用内存里的原件 */
const loadInlineBlob = async (file: FileAttachment): Promise<Blob | null> => {
  const cached = inlineBlobs.get(file.id)
  if (cached) {
    return cached
  }
  return (await db.loadFile(file.id)) ?? null
}

const readBase64 = (blob: Blob): Promise<string> =>
  new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : ''
      resolve(result.slice(result.indexOf(',') + 1))
    }
    reader.onerror = () => reject(reader.error ?? new Error('Cannot read file'))
    reader.readAsDataURL(blob)
  })

/** 图片：缩放后转 base64；找不到原件时返回 null，该附件不进入请求 */
const readInlineImage = async (file: FileAttachment, signal: AbortSignal) => {
  const blob = await loadInlineBlob(file)
  if (!blob) {
    return null
  }
  const source = new File([blob], file.name, { type: blob.type || file.mimeType || 'image/png' })
  const resized = await resizeUploadImage(source, signal)
  return { mediaType: resized.type || 'image/png', data: await readBase64(resized) }
}

/** PDF：原样转 base64；超过内联上限时跳过，避免整个请求超限 */
const readInlineDocument = async (file: FileAttachment) => {
  const blob = await loadInlineBlob(file)
  if (!blob || blob.size > MAX_INLINE_DOCUMENT_SIZE_MB * 1024 * 1024) {
    return null
  }
  return { mediaType: 'application/pdf', data: await readBase64(blob) }
}

/** 非 Files API 提供商：把会进入上下文的历史提问与本轮提问里的图片内联；允许时也内联 PDF */
const loadInlineFiles = async (
  request: Request,
  signal: AbortSignal,
  documents = false
): Promise<InlineFiles> => {
  const inline = new Map<string, InlineFile>()
  const users = [...getContextRounds(request.history).map(([user]) => user), request.question]
  for (const user of users) {
    for (const file of user.files) {
      if (inline.has(file.id)) {
        continue
      }
      const supported =
        file.isImage || (documents && isPdf(file.name, file.mimeType))
      if (!supported) {
        continue
      }
      throwIfAborted(signal)
      try {
        const value = file.isImage
          ? await readInlineImage(file, signal)
          : await readInlineDocument(file)
        if (value) {
          inline.set(file.id, value)
        }
      } catch {
        throwIfAborted(signal)
      }
    }
  }
  return inline
}

/**
 * 请求并消费流：先补齐附件的 serverId，再发请求；流式增量按动画帧刷新内存，完成、失败或停止后落盘。
 * 补传失败时回复记为 upload 错误，可重试。
 * 服务端判定 file_id 失效时重新补传后重发，退避重试且次数有上限，超过则按原始报错收尾。
 */
const streamReply = async (sessionId: string, initial: AssistantMessage, request: Request) => {
  const controller = new AbortController()
  const resolved = resolveModel(initial.model)
  const preset = isDeepSeekProvider(resolved?.provider)
  if (preset && !getSession(sessionId)?.title) {
    titleRequests.add(controller)
  }
  // 自定义提供商不请求服务端标题，用首条提问补一个本地标题
  if (!preset && !request.prefix && !getSession(sessionId)?.title) {
    const title = toLocalTitle(request.question)
    if (title) {
      renameSession(sessionId, title)
    }
  }
  set((state) => ({ streaming: { ...state.streaming, [sessionId]: controller } }))
  startStream(sessionId)
  let reply = initial
  let frame = 0
  const flush = () => {
    cancelAnimationFrame(frame)
    frame = 0
    updateReply(sessionId, reply)
  }
  streamFlushes.set(sessionId, flush)

  try {
    if (!resolved) {
      reply = settleReply(reply, 'error', Date.now(), {
        kind: 'http',
        message: '',
        localMessage: { key: 'replyModelUnavailable' },
      })
      return
    }
    if (!isProviderReady(resolved.provider)) {
      reply = settleReply(reply, 'error', Date.now(), {
        kind: 'http',
        message: '',
        localMessage: { key: 'replyApiKeyMissing' },
      })
      return
    }
    const { provider, model } = resolved
    // 自定义提供商在开启搜索且配置了 DeepSeek Key 时，用客户端工具循环替代服务端搜索。
    let toolsEnabled =
      !preset &&
      Boolean(initial.search) &&
      isSearchConfigured() &&
      modelSupports(model, 'tools') &&
      !request.prefix
    let toolFallback = false
    for (let attempt = 0; ; attempt += 1) {
      /** 附件补齐前出错属于上传失败，请求还没有发出 */
      let preparing = true
      let receivedContent = false
      try {
        // 只有内置 DeepSeek 使用 Files API；其他提供商直接内联图片，不需要上传
        const prepared = preset
          ? await prepareFiles(sessionId, request, provider.apiKey, controller.signal)
          : request
        preparing = false
        // 附件就绪后获取本轮信息；续写沿用原回答快照，重新生成的快照独立保存。
        // 时间注入关闭时新回答不带快照，历史里已有的快照仍随上下文回传。
        const { latestReminder: reminderEnabled, latestReminderLocation } = useSettings.getState()
        const latestReminder = prepared.prefix
          ? prepared.prefix.latestReminder
          : reminderEnabled
            ? createLatestReminder(useSettings.getState(), { withLocation: latestReminderLocation })
            : undefined
        reply = { ...reply, latestReminder }
        updateReply(sessionId, reply)
        persist(sessionId)
        const inlineDocuments =
          !preset &&
          provider.protocol === 'anthropic' &&
          modelSupports(model, 'document')
        const inlineFiles = preset
          ? undefined
          : await loadInlineFiles(prepared, controller.signal, inlineDocuments)
        const system = toolsEnabled
          ? [initial.systemPrompt, CLIENT_TOOL_SYSTEM_PROMPT].filter(Boolean).join('\n\n')
          : (initial.systemPrompt ?? '')
        // 引用编号跨工具轮次保持稳定：先沿用本轮已出现的搜索结果编号。
        const sourceIndex = new Map<string, number>()
        for (const block of reply.blocks) {
          if (block.type === 'tool_result' && block.results) {
            for (const result of block.results) {
              if (!sourceIndex.has(result.url)) {
                sourceIndex.set(result.url, sourceIndex.size + 1)
              }
            }
          }
        }
        let messages = toRequestMessages(
          prepared.history,
          prepared.question,
          prepared.prefix,
          initial.thinking ?? false,
          latestReminder,
          inlineFiles
        )
        for (let round = 0; ; round += 1) {
          // 最后一轮不再声明工具，强制模型基于已有结果作答。
          const allowTools = toolsEnabled && round < MAX_TOOL_ROUNDS
          const events = streamChat(
            { provider, apiKey: provider.apiKey },
            {
              model: model.id,
              system,
              messages,
              thinking: initial.thinking ?? false,
              search: preset && Boolean(initial.search),
              clientTools: allowTools,
              options: initial.options ?? useSettings.getState().apiOptions,
              safetyCheck: initial.safetyCheck ?? useSettings.getState().safetyCheck,
              requestTitle: preset && titleRequests.has(controller),
            },
            controller.signal
          )
          const blockIndexes = new Map<number, number>()
          for await (const event of events) {
            receivedContent ||= event.type === 'content_block_start'
            if (
              event.type === 'message_delta' &&
              (event.delta.stop_reason === 'end_turn' ||
                event.delta.stop_reason === 'max_tokens') &&
              event.delta.title?.trim() &&
              titleRequests.has(controller) &&
              !controller.signal.aborted &&
              !get().importingHistory
            ) {
              const title = event.delta.title.trim()
              updateSession(sessionId, (session) =>
                session.title ? session : { ...session, title }
              )
              titleRequests.delete(controller)
            }
            reply = applyEvent(reply, event, Date.now(), blockIndexes)
            if (event.type === 'message_start') {
              noteUsage(sessionId, event.message.usage)
            } else if (event.type === 'message_delta') {
              noteUsage(sessionId, event.usage)
            } else if (event.type === 'content_block_delta') {
              noteDelta(
                sessionId,
                event.delta.type === 'text_delta'
                  ? event.delta.text
                  : event.delta.type === 'thinking_delta'
                    ? event.delta.thinking
                    : ''
              )
            }
            if (document.visibilityState === 'hidden') {
              flush()
            } else {
              frame ||= requestAnimationFrame(flush)
            }
          }
          if (controller.signal.aborted) {
            reply = settleReply(reply, 'stopped', Date.now())
            break
          }
          const calls = allowTools ? pendingToolCalls(reply) : []
          if (calls.length === 0) {
            reply = settleReply(reply, 'done', Date.now())
            break
          }
          flush()
          reply = await executeToolCalls(reply, calls, {
            signal: controller.signal,
            oriQuestion: prepared.question.content,
            sourceIndex,
          })
          updateReply(sessionId, reply)
          persist(sessionId)
          // 带上本轮 assistant（含 tool_use）与工具结果，继续让模型作答。
          messages = toRequestMessages(
            prepared.history,
            prepared.question,
            reply,
            initial.thinking ?? false,
            latestReminder,
            inlineFiles
          )
        }
        break
      } catch (error) {
        if (controller.signal.aborted) {
          reply = settleReply(reply, 'stopped', Date.now())
          break
        }
        if (preparing) {
          reply = settleReply(reply, 'error', Date.now(), {
            kind: 'upload',
            message: '',
            localMessage: describeUploadError(error),
            retryable: isRetryableApiError(error),
          })
          break
        }
        // 自定义提供商不支持 tools 参数：关闭工具后按普通请求重发一次。
        if (toolsEnabled && !receivedContent && !toolFallback && isToolsUnsupportedError(error)) {
          toolsEnabled = false
          toolFallback = true
          continue
        }
        // 附件失效：重新补传后重发。收到过内容块（含丢弃的客户端工具）后不自动重发。
        if (
          attempt < FILE_RETRY_LIMIT &&
          !receivedContent &&
          reuploadInvalidatedFiles(sessionId, request, error)
        ) {
          await waitForRetry(attempt, controller.signal)
          if (controller.signal.aborted) {
            reply = settleReply(reply, 'stopped', Date.now())
            break
          }
          continue
        }
        if (error instanceof ApiError && error.kind === 'interrupted' && reply.stopReason) {
          // 已收到 message_delta 的结束原因，只是缺了结尾的 message_stop
          reply = settleReply(reply, 'done', Date.now())
        } else if (error instanceof ApiError) {
          reply = settleReply(reply, 'error', Date.now(), {
            kind: error.kind,
            message: error.message,
            status: error.status,
            localMessage: error.localMessage,
          })
        } else {
          reply = settleReply(reply, 'error', Date.now(), {
            kind: 'protocol',
            message: error instanceof Error ? error.message : String(error),
          })
        }
        break
      }
    }
  } finally {
    titleRequests.delete(controller)
    streamFlushes.delete(sessionId)
    cancelAnimationFrame(frame)
    finishStream(sessionId, reply.usage)
    updateReply(sessionId, reply)
    if (reply.status === 'done' || reply.status === 'error') {
      const title = getSession(sessionId)?.title?.trim() || translate('untitledChat')
      const body =
        reply.status === 'error'
          ? (describeReply(reply)?.text ?? translate('desktopNotificationReplyFailed'))
          : getReplyText(reply).replace(/\s+/g, ' ').trim().slice(0, 180) ||
            translate('desktopNotificationReplyDone')
      notifyReply({ sessionId, title, body })
    }
    set((state) => ({
      streaming: Object.fromEntries(
        Object.entries(state.streaming).filter(([id]) => id !== sessionId)
      ),
    }))
    persist(sessionId)
  }
}
