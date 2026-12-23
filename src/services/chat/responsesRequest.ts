import { ApiError } from '../api/client.js'
import type {
  ResponsesContentPart,
  ResponsesInputMessage,
  ResponsesRequest,
} from '../api/responses.js'
import { openAiSessionField, resolveSystemPrompt, type Provider } from '../providers.js'
import { getContextRounds, getReplyText } from './reply.js'
import type { FileAttachment, Message, UserMessage } from './types.js'
import { INLINE_BUDGET, loadImageDataUrl } from './inlineImage.js'

/**
 * 把会话转成 OpenAI Responses 兼容协议的请求体。
 * 与 Chat Completions 一样只保留「文本 + 图片」：图片从本地原件读取并编码成 data URL 内联，
 * 智能搜索由官方检索预取完成，结果与系统提示词、记忆一起放进 instructions。
 */

const loadImagePart = async (
  file: FileAttachment,
  loadBlob: (id: string) => Promise<Blob | undefined>,
  signal: AbortSignal
): Promise<ResponsesContentPart | null> => {
  const url = await loadImageDataUrl(file, loadBlob, signal)
  return url === null ? null : { type: 'input_image', image_url: url }
}

/** 文本与图片合成消息内容；纯文本时用字符串，兼容只认简单消息的端点 */
const toContent = (
  text: string,
  images: ResponsesContentPart[]
): string | ResponsesContentPart[] | null => {
  if (images.length === 0) {
    return text === '' ? null : text
  }
  return [...(text === '' ? [] : [{ type: 'input_text' as const, text }]), ...images]
}

export type ResponsesRequestContext = {
  history: Message[]
  question: UserMessage
  /** 官方检索结果的摘要；与系统提示词合成 instructions */
  context?: string
  /** 本轮注入的长期记忆；与系统提示词、检索结果合成 instructions */
  memoryContext?: string
  /** 本轮是否开启深度思考；开启时发送 reasoning */
  thinking?: boolean
  /** 当前对话的会话 ID，会话 ID 兼容开启时写入 prompt_cache_key */
  sessionId?: string
}

/**
 * 构建 Responses 请求体。当前提问里带文档（非图片）时直接报错：
 * Responses 兼容协议无法随请求发送文档，静默丢掉会让用户以为已经送出；
 * 历史轮次里的文档则跳过，避免旧会话卡死。
 */
export const createResponsesRequest = async (
  provider: Provider,
  { history, question, context, memoryContext, thinking, sessionId }: ResponsesRequestContext,
  loadBlob: (id: string) => Promise<Blob | undefined>,
  signal: AbortSignal
): Promise<ResponsesRequest> => {
  if (question.files.some((file) => !file.isImage)) {
    throw new ApiError('protocol', { key: 'openAiDocumentUnsupported' })
  }

  let budget = INLINE_BUDGET
  const inlineImages = async (files: FileAttachment[]): Promise<ResponsesContentPart[]> => {
    const images: ResponsesContentPart[] = []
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
  const historyImages = new Map<string, ResponsesContentPart[]>()
  for (let index = rounds.length - 1; index >= 0; index -= 1) {
    const [user] = rounds[index]
    historyImages.set(user.id, await inlineImages(user.files))
  }

  const input: ResponsesInputMessage[] = []
  for (const [user, reply] of rounds) {
    const content = toContent(user.content, historyImages.get(user.id) ?? [])
    const answer = getReplyText(reply)
    if (content === null) {
      // 没有文字也没有可用图片的空轮次不进入上下文
      continue
    }
    input.push({ role: 'user', content })
    if (answer !== '') {
      input.push({ role: 'assistant', content: answer })
    }
  }
  // 系统提示词、长期记忆与检索结果合成一段 instructions；都没有就不带
  const instructions = [resolveSystemPrompt(provider), memoryContext ?? '', context ?? '']
    .filter((part) => part !== '')
    .join('\n\n')
  input.push({ role: 'user', content: toContent(question.content, questionImages) ?? '' })

  return {
    model: provider.model,
    ...(instructions === '' ? {} : { instructions }),
    input,
    stream: true,
    ...(thinking ? { reasoning: { effort: 'medium' as const } } : {}),
    ...openAiSessionField(provider, sessionId),
  }
}
