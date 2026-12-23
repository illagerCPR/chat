import type { TranslationMessage } from '../../i18n/index.js'
import { ApiError, streamMessage } from '../api/client.js'
import { streamOpenAiMessage, type OpenAiChatRequest } from '../api/openai.js'
import { streamResponsesMessage, type ResponsesRequest } from '../api/responses.js'
import type { CreateMessageRequest } from '../api/types.js'
import type { AssistantMessage } from '../chat/types.js'
import { applyEvent, getReplyText } from '../chat/reply.js'
import { createId } from '../../utils/id.js'
import {
  anthropicSessionField,
  getProviderShape,
  openAiSessionField,
  type Provider,
} from '../providers.js'
import type { MemoryOps } from './types.js'

/**
 * 记忆整理/画像生成所需的「一次性文本补全」：
 * 与聊天共用同一套 SSE 解析，但不挂搜索、标题、工具等扩展字段，
 * 输出只取正文（模型被要求只回 JSON）。四种协议形态各拼一份最小请求。
 */

const DEFAULT_MAX_TOKENS = 900
/** 后台整理不应长时间占着连接；超时就放弃本次整理 */
const DEFAULT_TIMEOUT_MS = 60_000

/** 合并外部中止信号与超时：任意一方触发都中止请求。 */
const withTimeout = (signal: AbortSignal, timeoutMs: number) => {
  const controller = new AbortController()
  const abort = (reason: unknown) => {
    if (!controller.signal.aborted) {
      controller.abort(reason)
    }
  }
  if (signal.aborted) {
    abort(signal.reason)
  } else {
    signal.addEventListener('abort', () => abort(signal.reason), { once: true })
  }
  const timer = setTimeout(
    () => abort(new ApiError('network', 'memory request timed out')),
    timeoutMs
  )
  return {
    signal: controller.signal,
    dispose: () => clearTimeout(timer),
  }
}

const createScratch = (provider: Provider): AssistantMessage => ({
  id: 'memory-task',
  role: 'assistant',
  createdAt: 0,
  model: provider.model,
  providerId: provider.id,
  thinking: false,
  search: false,
  prefix: false,
  status: 'pending',
  blocks: [],
})

export type CompletionInput = {
  system: string
  user: string
  maxTokens?: number
  timeoutMs?: number
}

/** 发起一次非流式语义的补全，返回拼接后的正文。 */
export const requestCompletion = async (
  provider: Provider,
  { system, user, maxTokens = DEFAULT_MAX_TOKENS, timeoutMs = DEFAULT_TIMEOUT_MS }: CompletionInput,
  signal: AbortSignal,
  sessionId?: string
): Promise<string> => {
  const shape = getProviderShape(provider)
  // 一次补全没有外部会话时也要满足要求会话 ID 的端点；同一任务的多批由调用方传入同一个会话 ID
  const compatSessionId = provider.sessionIdCompat ? (sessionId ?? createId()) : undefined
  const bounded = withTimeout(signal, timeoutMs)
  let scratch = createScratch(provider)
  const blockIndexes = new Map<number, number>()
  try {
    if (shape === 'openai') {
      const body: OpenAiChatRequest = {
        model: provider.model,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
        stream: true,
        stream_options: { include_usage: true },
        ...openAiSessionField(provider, compatSessionId),
      }
      for await (const event of streamOpenAiMessage(
        provider.apiKey,
        provider.baseUrl,
        body,
        bounded.signal
      )) {
        scratch = applyEvent(scratch, event, Date.now(), blockIndexes)
      }
    } else if (shape === 'responses') {
      const body: ResponsesRequest = {
        model: provider.model,
        ...(system === '' ? {} : { instructions: system }),
        input: [{ role: 'user', content: user }],
        stream: true,
        ...openAiSessionField(provider, compatSessionId),
      }
      for await (const event of streamResponsesMessage(
        provider.apiKey,
        provider.baseUrl,
        body,
        bounded.signal
      )) {
        scratch = applyEvent(scratch, event, Date.now(), blockIndexes)
      }
    } else {
      const body: CreateMessageRequest = {
        model: provider.model,
        system,
        messages: [{ role: 'user', content: user }],
        // 标准 Anthropic 必须给输出上限；DeepSeek 扩展接口可省略
        ...(shape === 'anthropic' ? { max_tokens: maxTokens } : {}),
        // 只要 JSON，不需要思考；不挂搜索/安全审核等可选扩展，最大限度兼容 DeepSeek 形态的转发端点
        ...(shape === 'deepseek' ? { thinking: { type: 'disabled' } } : {}),
        ...anthropicSessionField(provider, compatSessionId),
      }
      for await (const event of streamMessage(
        provider.baseUrl,
        provider.apiKey,
        body,
        bounded.signal,
        shape === 'anthropic' ? 'anthropic' : 'deepseek',
        provider.sessionIdCompat
      )) {
        scratch = applyEvent(scratch, event, Date.now(), blockIndexes)
      }
    }
  } finally {
    bounded.dispose()
  }
  return getReplyText(scratch)
}

/** 从模型输出里抠出第一个完整的 JSON 对象：容忍代码围栏与前后说明文字。 */
export const extractJsonObject = (text: string): string | null => {
  const start = text.indexOf('{')
  if (start === -1) {
    return null
  }
  let depth = 0
  let inString = false
  let escaped = false
  for (let index = start; index < text.length; index += 1) {
    const char = text[index]
    if (inString) {
      if (escaped) {
        escaped = false
      } else if (char === '\\') {
        escaped = true
      } else if (char === '"') {
        inString = false
      }
      continue
    }
    if (char === '"') {
      inString = true
    } else if (char === '{') {
      depth += 1
    } else if (char === '}') {
      depth -= 1
      if (depth === 0) {
        return text.slice(start, index + 1)
      }
    }
  }
  return null
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * 解析模型返回的整理结果。只做结构收窄，内容长度的裁剪在 applyMemoryOps 里统一处理；
 * 完全解析不了时返回 null，调用方按「本次没有更新」处理，不报错。
 */
export const parseMemoryOps = (text: string): MemoryOps | null => {
  const json = extractJsonObject(text)
  if (json === null) {
    return null
  }
  let value: unknown
  try {
    value = JSON.parse(json)
  } catch {
    return null
  }
  if (!isRecord(value)) {
    return null
  }
  const ops: MemoryOps = {}
  if (typeof value.profile === 'string') {
    ops.profile = value.profile
  }
  if (Array.isArray(value.add)) {
    ops.add = value.add.flatMap((entry) =>
      isRecord(entry) && typeof entry.content === 'string'
        ? [{ kind: entry.kind, content: entry.content }]
        : []
    )
  }
  if (Array.isArray(value.update)) {
    ops.update = value.update.flatMap((entry) =>
      isRecord(entry) && typeof entry.id === 'string' && typeof entry.content === 'string'
        ? [{ id: entry.id, kind: entry.kind, content: entry.content }]
        : []
    )
  }
  if (Array.isArray(value.remove)) {
    ops.remove = value.remove.filter((entry): entry is string => typeof entry === 'string')
  }
  return ops
}

/** 记忆相关的失败提示；初始化向导里弹一次，之后静默。 */
export const memoryNotice = (
  key: TranslationMessage['key'],
  params?: TranslationMessage['params']
) => ({
  key,
  params,
})
