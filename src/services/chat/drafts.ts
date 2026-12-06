import { create } from 'zustand'
import type { TranslationMessage } from '../../i18n/index.js'
import { createId } from '../../utils/id.js'
import {
  cancelUpload,
  isImage,
  isPdf,
  MAX_INLINE_DOCUMENT_SIZE_MB,
  markUploadDone,
  markUploadInline,
  resolveMimeType,
  uploadAttachment,
  validateFiles,
  type UploadTask,
} from '../attachments.js'
import type { FileAttachment } from './types.js'

export type DraftAttachment = {
  /** 本地标识，也是 IndexedDB 原件与上传任务的 key */
  id: string
  file: File
  isImage: boolean
}

/** 分支会话带过来的附件：沿用原附件的 id、原件与 serverId。 */
export type SeededAttachment = DraftAttachment & { serverId: string | null }

type Draft = { text: string; attachments: DraftAttachment[] }

export const EMPTY_DRAFT: Draft = { text: '', attachments: [] }

/** 草稿只保存在本次页面的内存中，独立于会话详情缓存；null 是新对话的草稿。 */
export const useDrafts = create<{ drafts: Map<string | null, Draft> }>(() => ({
  drafts: new Map(),
}))

export const getDraft = (sessionId: string | null): Draft =>
  useDrafts.getState().drafts.get(sessionId) ?? EMPTY_DRAFT

const updateDraft = (sessionId: string | null, update: (draft: Draft) => Draft) =>
  useDrafts.setState((state) => {
    const draft = update(state.drafts.get(sessionId) ?? EMPTY_DRAFT)
    const drafts = new Map(state.drafts)
    if (draft.text || draft.attachments.length > 0) {
      drafts.set(sessionId, draft)
    } else {
      drafts.delete(sessionId)
    }
    return { drafts }
  })

export const setDraftText = (sessionId: string | null, text: string) =>
  updateDraft(sessionId, (draft) => ({ ...draft, text }))

const upload = (attachment: DraftAttachment, apiKey: string) => {
  // 上传任务负责记录错误，输入框的附件卡片展示失败及重试入口。
  void uploadAttachment(
    apiKey,
    attachment.id,
    attachment.file,
    attachment.file.name,
    attachment.isImage
  ).catch(() => {})
}

/**
 * 整批校验通过后才加入草稿。
 * filesApi 为 false 时不走 Files API：图片始终可内联；documents 为 true 时额外允许 PDF。
 * vision 为 false 时拒绝图片，避免发给不支持视觉的模型。
 */
export const addDraftFiles = (
  sessionId: string | null,
  files: File[],
  target: { apiKey: string; filesApi: boolean; documents?: boolean; vision?: boolean }
): TranslationMessage | null => {
  if (files.length === 0) {
    return null
  }
  const error = validateFiles(files, getDraft(sessionId).attachments.length)
  if (error) {
    return error
  }
  const added = files.map(
    (file): DraftAttachment => ({
      id: createId(),
      file,
      isImage: isImage(resolveMimeType(file)),
    })
  )
  if (target.vision === false && added.some((attachment) => attachment.isImage)) {
    return { key: 'uploadVisionUnsupported' }
  }
  if (!target.filesApi) {
    const supported = (attachment: DraftAttachment) =>
      attachment.isImage ||
      (Boolean(target.documents) &&
        isPdf(attachment.file.name, resolveMimeType(attachment.file)))
    if (added.some((attachment) => !supported(attachment))) {
      return { key: 'uploadDocumentUnsupported' }
    }
    const oversized = added.find(
      (attachment) =>
        !attachment.isImage &&
        attachment.file.size > MAX_INLINE_DOCUMENT_SIZE_MB * 1024 * 1024
    )
    if (oversized) {
      return { key: 'uploadMaxMBSize', params: { size: MAX_INLINE_DOCUMENT_SIZE_MB } }
    }
    updateDraft(sessionId, (draft) => ({ ...draft, attachments: [...draft.attachments, ...added] }))
    added.forEach((attachment) => markUploadInline(attachment.id))
    return null
  }
  updateDraft(sessionId, (draft) => ({ ...draft, attachments: [...draft.attachments, ...added] }))
  added.forEach((attachment) => upload(attachment, target.apiKey))
  return null
}

export const retryDraftAttachment = (
  sessionId: string | null,
  attachmentId: string,
  apiKey: string
) => {
  const attachment = getDraft(sessionId).attachments.find((item) => item.id === attachmentId)
  if (attachment) {
    upload(attachment, apiKey)
  }
}

/**
 * 分支会话的初始草稿：把一条提问的原文与附件直接放进输入框。
 * 附件沿用原 id 与 serverId：已有 serverId 的直接标记完成；其余按提供商补传或内联，
 * 规则与选择附件时一致（非 Files API 提供商只能内联图片；声明文档能力且为 Anthropic 协议时还允许 PDF）。
 */
export const seedDraft = (
  sessionId: string,
  text: string,
  attachments: SeededAttachment[],
  target: { apiKey: string; filesApi: boolean; documents?: boolean }
) => {
  const kept = target.filesApi
    ? attachments
    : attachments.filter(
        (item) =>
          item.isImage ||
          (Boolean(target.documents) && isPdf(item.file.name, resolveMimeType(item.file)))
      )
  updateDraft(sessionId, (draft) => ({ ...draft, text, attachments: kept }))
  for (const attachment of kept) {
    if (attachment.serverId) {
      markUploadDone(attachment.id, attachment.serverId)
    } else if (target.filesApi) {
      upload(attachment, target.apiKey)
    } else {
      markUploadInline(attachment.id)
    }
  }
}

/** 发送按钮和实际提交共用规则：有内容，且全部附件已上传成功。 */
export const prepareDraftMessage = (draft: Draft, tasks: Record<string, UploadTask>) => {
  const text = draft.text.trim()
  if (!text && draft.attachments.length === 0) {
    return null
  }
  const files: (FileAttachment & { serverId: string; blob: Blob })[] = []
  for (const attachment of draft.attachments) {
    const task = tasks[attachment.id]
    // 内联模式下 serverId 为空串，只要有本地原件即可发送
    if (task?.status !== 'done') {
      return null
    }
    files.push({
      id: attachment.id,
      serverId: task.serverId,
      name: attachment.file.name,
      size: attachment.file.size,
      isImage: attachment.isImage,
      mimeType: resolveMimeType(attachment.file),
      blob: attachment.file,
    })
  }
  return { text, files }
}

export const removeDraftAttachment = (sessionId: string | null, attachmentId: string) => {
  const attachment = getDraft(sessionId).attachments.find((item) => item.id === attachmentId)
  if (!attachment) {
    return
  }
  cancelUpload(attachment.id)
  updateDraft(sessionId, (draft) => ({
    ...draft,
    attachments: draft.attachments.filter((item) => item.id !== attachmentId),
  }))
}

/** 发送成功后原件与 serverId 已交给会话，保留上传完成态。 */
export const clearSentDraft = (sessionId: string | null) => {
  updateDraft(sessionId, () => EMPTY_DRAFT)
}

/** 删除会话或替换历史成功后，释放尚未发送的草稿及上传任务。 */
export const clearDraft = (sessionId: string | null) => {
  getDraft(sessionId).attachments.forEach((attachment) => cancelUpload(attachment.id))
  updateDraft(sessionId, () => EMPTY_DRAFT)
}

export const clearAllDrafts = () => {
  for (const draft of useDrafts.getState().drafts.values()) {
    draft.attachments.forEach((attachment) => cancelUpload(attachment.id))
  }
  useDrafts.setState({ drafts: new Map() })
}
