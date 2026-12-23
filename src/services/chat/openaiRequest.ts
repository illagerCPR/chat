import { ApiError } from '../api/client.js'
import type { OpenAiChatRequest, OpenAiContentPart, OpenAiMessage } from '../api/openai.js'
import { openAiSessionField, resolveSystemPrompt, type Provider } from '../providers.js'
import { getContextRounds, getReplyText } from './reply.js'
import type { FileAttachment, Message, UserMessage } from './types.js'
import { INLINE_BUDGET, loadImageDataUrl } from './inlineImage.js'

/**
 * 把会话转成 OpenAI Chat Completions 兼容协议的请求体。
 * 该协议没有 Files API、latest_reminder 角色、服务端工具与 assistant 预填充，
 * 所以只保留「文本 + 图片」：图片从本地原件读取（发送前已缩到长边 4096），编码成 data URL 内联。
 * 智能搜索由官方检索预取完成，结果以首条 system 消息注入。
 */

/** 图片读本地原件，按上传时同一套规则缩放到长边上限后编码成 data URL */
const loadImagePart = async (
  file: FileAttachment,
  loadBlob: (id: string) => Promise<Blob | undefined>,
  signal: AbortSignal
): Promise<OpenAiContentPart | null> => {
  const url = await loadImageDataUrl(file, loadBlob, signal)
  return url === null ? null : { type: 'image_url', image_url: { url } }
}

/** 文本与图片合成消息内容；纯文本时用字符串，兼容不认识内容块的旧端点 */
const toContent = (
  text: string,
  images: OpenAiContentPart[]
): string | OpenAiContentPart[] | null => {
  if (images.length === 0) {
    return text === '' ? null : text
  }
  return [...(text === '' ? [] : [{ type: 'text' as const, text }]), ...images]
}

export type OpenAiRequestContext = {
  history: Message[]
  question: UserMessage
  /** 官方检索结果的摘要；与系统提示词合成首条 system 消息 */
  context?: string
  /** 本轮注入的长期记忆；与系统提示词、检索结果合成同一条 system */
  memoryContext?: string
  /** 本轮是否开启深度思考；开启时发送 reasoning_effort */
  thinking?: boolean
  /** 当前对话的会话 ID，会话 ID 兼容开启时写入 prompt_cache_key */
  sessionId?: string
}

/**
 * 构建请求体。当前提问里带文档（非图片）时直接报错：OpenAI 兼容协议无法随请求发送文档，
 * 静默丢掉会让用户以为已经送出；历史轮次里的文档则跳过，避免旧会话卡死。
 */
export const createOpenAiRequest = async (
  provider: Provider,
  { history, question, context, memoryContext, thinking, sessionId }: OpenAiRequestContext,
  loadBlob: (id: string) => Promise<Blob | undefined>,
  signal: AbortSignal
): Promise<OpenAiChatRequest> => {
  if (question.files.some((file) => !file.isImage)) {
    throw new ApiError('protocol', { key: 'openAiDocumentUnsupported' })
  }

  let budget = INLINE_BUDGET
  const inlineImages = async (files: FileAttachment[]): Promise<OpenAiContentPart[]> => {
    const images: OpenAiContentPart[] = []
    for (const file of files) {
      if (!file.isImage) {
        continue
      }
      signal.throwIfAborted()
      if (file.size > budget) {
        continue
      }
      const image = await loadImagePart(file, loadBlob, signal)
      if (image) {
        budget -= file.size
        images.push(image)
      }
    }
    return images
  }

  // 预算从最新的内容开始分配，图片过多时先保住最近几轮
  const questionImages = await inlineImages(question.files)
  const rounds = getContextRounds(history)
  const historyImages = new Map<string, OpenAiContentPart[]>()
  for (let index = rounds.length - 1; index >= 0; index -= 1) {
    const [user] = rounds[index]
    historyImages.set(user.id, await inlineImages(user.files))
  }

  const messages: OpenAiMessage[] = []
  for (const [user, reply] of rounds) {
    const content = toContent(user.content, historyImages.get(user.id) ?? [])
    const answer = getReplyText(reply)
    if (content === null) {
      // 没有文字也没有可用图片的空轮次不进入上下文
      continue
    }
    messages.push({ role: 'user', content })
    if (answer !== '') {
      messages.push({ role: 'assistant', content: answer })
    }
  }
  // 系统提示词、长期记忆与检索结果合成一条 system 消息放在最前面：端点看到的是一段
  // 「角色设定 + 用户背景 + 本轮资料」，历史轮次里不会重复出现；都没有就不带 system
  const system = [resolveSystemPrompt(provider), memoryContext ?? '', context ?? '']
    .filter((part) => part !== '')
    .join('\n\n')
  if (system !== '') {
    messages.unshift({ role: 'system', content: system })
  }
  messages.push({ role: 'user', content: toContent(question.content, questionImages) ?? '' })

  return {
    model: provider.model,
    messages,
    stream: true,
    stream_options: { include_usage: true },
    ...(thinking ? { reasoning_effort: 'medium' as const } : {}),
    ...openAiSessionField(provider, sessionId),
  }
}
