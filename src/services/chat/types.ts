import type { TranslationMessage } from '../../i18n/index.js'
import type { ApiErrorKind } from '../api/client.js'
import type { ApiOptions } from '../api/options.js'
import type { SafetyCheckLevel } from '../api/safety.js'
import type {
  MessageUsage,
  ServerToolBlock,
  StopDetails,
  StopReason,
  TextCitation,
} from '../api/types.js'
import type { SearchResult } from '../search.js'
import type { ModelRef } from '../providers/types.js'

/**
 * 消息附件。id 是本地标识（IndexedDB files 表的主键，原件按它存储，所有引用同一 id 的消息共用一份），
 * 导入的附件沿用导出产物里的文件 ID；本地没有原件的附件只展示文件名，不进入请求。
 * serverId 是 Files API 返回的 file_id，导入的数据或尚未上传成功的文件为 null，发送前补传。
 */
export type FileAttachment = {
  id: string
  serverId: string | null
  /** 当前 serverId 对应的上传图片已确认符合长边限制。旧记录缺少此字段。 */
  imageSizeChecked?: boolean
  name: string
  size: number
  /** 附件类别；导入时沿用归档的 is_image，不由 MIME 识别结果决定。 */
  isImage: boolean
  /** 具体 MIME；导入时没有原件或无法识别的为空字符串，不影响图片身份。 */
  mimeType: string
}

/** 本地消息的分支关系；字段缺省时按线性消息列表处理。 */
type MessageBranch = {
  parentId?: string | null
  /** 当前选中的下一条消息；切换版本时保留每条分支原有的选择。 */
  selectedChildId?: string
}

export type UserMessage = MessageBranch & {
  id: string
  role: 'user'
  content: string
  files: FileAttachment[]
  createdAt: number
}

/** 思考块：thinking_delta 累积，签名随 signature_delta 到达；历史轮次的思考服务端会丢弃，不回传 */
export type ThinkingPart = {
  type: 'thinking'
  thinking: string
  signature?: string
  /** content_block_start 的时间；没有事件时间的历史块缺省 */
  startedAt?: number
  /** content_block_stop（或回复结束）的时间 */
  endedAt?: number
  /** 仅有耗时、没有事件时间时保存秒数。 */
  elapsedSeconds?: number
}

/** 文本块：text_delta 累积，citations_delta 追加引用 */
export type TextPart = {
  type: 'text'
  text: string
  citations?: TextCitation[]
  /** 服务端提示文案，仅用于展示，不作为模型回答参与上下文或续写。 */
  isTemplate?: boolean
}

/** 服务端工具调用与结果块按协议原样保存；历史请求只回传 read_link 调用与结果 */
export type ReplyBlock = ThinkingPart | TextPart | ServerToolBlock | ToolCallPart | ToolResultPart

/** 客户端工具调用：参数经 input_json_delta 累积，块结束时解析 */
export type ToolCallPart = {
  type: 'tool_call'
  id: string
  name: string
  /** 解析后的参数；解析失败时为空对象 */
  input: Record<string, unknown>
  /** 流式累积的原始 JSON 字符串，仅供解析使用 */
  argued?: string
  status: 'wip' | 'done' | 'failed'
}

/** 客户端工具执行结果：既作为 user 消息回传给模型，也用于界面展示 */
export type ToolResultPart = {
  type: 'tool_result'
  tool_use_id: string
  name: string
  /** 回传给模型的文本 */
  content: string
  status: 'done' | 'failed'
  /** web_search 的结构化结果，用于渲染来源列表与引用编号 */
  results?: SearchResult[]
  /** read_url 的网页标题与 URL */
  title?: string
  url?: string
}

/**
 * pending：已发出请求，还没收到事件；streaming：正在接收；
 * done：收到 message_stop；stopped：用户停止或页面关闭；error：请求或流出错
 */
export type ReplyStatus = 'pending' | 'streaming' | 'done' | 'stopped' | 'error'

export type AssistantMessage = MessageBranch & {
  id: string
  role: 'assistant'
  createdAt: number
  /** 本轮使用的提供商与模型快照；提供商被删除后仍保留名字用于展示。 */
  model: ModelRef | null
  /** 请求时是否开启深度思考 */
  thinking?: boolean
  /** 请求时是否声明 deepseek_web_search；关闭时仍声明 deepseek_read_url */
  search?: boolean
  /** 本轮请求使用的安全审核级别快照；缺省表示按当时的会话/默认设置请求 */
  safetyCheck?: SafetyCheckLevel
  /** 本轮请求使用的生成参数快照，续写与重新生成各自独立；历史消息中缺省表示按默认值请求 */
  options?: ApiOptions
  /** 本轮请求使用的系统提示词快照；缺省表示不发送系统提示词 */
  systemPrompt?: string
  /** 本轮请求的系统信息快照；各回答版本独立保存，续写沿用。历史消息中缺省的快照保持为空。 */
  latestReminder?: string
  /** 是否允许作为续写前缀；仍需满足回复状态与内容限制。 */
  prefix: boolean
  status: ReplyStatus
  /** 可识别的内容块按接收顺序排列；续写产生的块追加在已有块之后 */
  blocks: ReplyBlock[]
  stopReason?: StopReason
  stopDetails?: StopDetails
  /** 最近一次请求的用量，续写后更新 */
  usage?: MessageUsage
  /** 本次回复每一轮请求的用量；工具循环会产生多轮，缺省时退回 usage */
  usageRounds?: MessageUsage[]
  error?: {
    /** upload：发送前补传附件失败，请求没有发出 */
    kind: ApiErrorKind | 'upload'
    message: string
    status?: number
    localMessage?: TranslationMessage
    /** 仅 upload：重新上传是否可能成功（网络、限流、服务端繁忙）；过大、格式不支持为 false */
    retryable?: boolean
  }
}

export type Message = UserMessage | AssistantMessage

export type Session = {
  id: string
  title: string
  createdAt: number
  updatedAt: number
  /** 包含所有分支的消息，按创建顺序存储。 */
  messages: Message[]
  /** undefined 表示线性消息列表；null 表示空会话。 */
  rootMessageId?: string | null
  /** 会话级生成参数；缺省时跟随设置页里的默认值 */
  options?: ApiOptions
  /** 会话级安全审核级别；缺省时跟随设置页里的默认值 */
  safetyCheck?: SafetyCheckLevel
  /** 会话级系统提示词；新建会话时从设置页的默认值复制，缺省表示不发送 */
  systemPrompt?: string
  /** 会话当前选择的模型；缺省时使用全局默认模型 */
  model?: ModelRef
}

/** 会话列表元数据；消息只在打开会话时加载。 */
export type SessionSummary = Pick<Session, 'id' | 'title' | 'createdAt' | 'updatedAt'>

/** 显式提取字段，避免将完整会话的消息带进列表。 */
export const toSessionSummary = (session: SessionSummary): SessionSummary => ({
  id: session.id,
  title: session.title,
  createdAt: session.createdAt,
  updatedAt: session.updatedAt,
})
