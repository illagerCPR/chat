import { chatUrl } from '../providers.js'
import { ApiError, readErrorResponse, request } from './client.js'
import { readServerSentEvents } from './sse.js'
import type { MessageStreamEvent, MessageUsage, StopReason } from './types.js'

/**
 * OpenAI Responses 兼容协议（POST /v1/responses，stream: true）。
 * 请求体用 instructions + input，流由 response.* 事件组成；这里把事件翻译成内部
 * MessageStreamEvent，会话层不必区分它来自 Chat Completions、Responses 还是 Messages。
 */

export type ResponsesContentPart =
  | { type: 'input_text'; text: string }
  | { type: 'input_image'; image_url: string }

export type ResponsesInputMessage = {
  role: 'system' | 'user' | 'assistant'
  content: string | ResponsesContentPart[]
}

export type ResponsesRequest = {
  model: string
  /** 系统提示词、记忆与官方检索摘要合成的一段说明 */
  instructions?: string
  input: ResponsesInputMessage[]
  stream: true
  /** 开启深度思考时发送；文档要求 effort，取中档 */
  reasoning?: { effort: 'low' | 'medium' | 'high' }
  /** 会话 ID 兼容开启时携带当前对话的稳定 ID */
  prompt_cache_key?: string
  /** 部分网关从通用字段读取会话 ID；开启会话 ID 兼容时一并发送 */
  session_id?: string
  sessionId?: string
}

/** Responses 的用量字段；缺字段时按 0 处理 */
type ResponsesUsage = {
  input_tokens?: number
  output_tokens?: number
  input_tokens_details?: { cached_tokens?: number }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const asString = (value: unknown): string | undefined =>
  typeof value === 'string' ? value : undefined

const toUsage = (usage: ResponsesUsage): MessageUsage => ({
  input_tokens: typeof usage.input_tokens === 'number' ? usage.input_tokens : 0,
  cache_creation_input_tokens: 0,
  cache_read_input_tokens:
    typeof usage.input_tokens_details?.cached_tokens === 'number'
      ? usage.input_tokens_details.cached_tokens
      : 0,
  output_tokens: typeof usage.output_tokens === 'number' ? usage.output_tokens : 0,
})

const toStopReason = (response: Record<string, unknown>): StopReason => {
  const status = asString(response.status)
  const incomplete = isRecord(response.incomplete_details)
    ? asString(response.incomplete_details.reason)
    : undefined
  if (status === 'incomplete') {
    if (incomplete === 'max_output_tokens') {
      return 'max_tokens'
    }
    if (incomplete === 'content_filter') {
      return 'refusal'
    }
  }
  return 'end_turn'
}

const errorMessage = (value: unknown): string | undefined => {
  if (!isRecord(value)) {
    return undefined
  }
  const error = isRecord(value.error) ? value.error : null
  return asString(error?.message) ?? asString(value.message)
}

const THINKING_BLOCK = { type: 'thinking', thinking: '', signature: '' } as const
const TEXT_BLOCK = { type: 'text', text: '' } as const

const REASONING_DELTA_EVENTS = new Set([
  'response.reasoning_summary_text.delta',
  'response.reasoning_text.delta',
  'response.reasoning_summary.delta',
])

/**
 * POST /v1/responses（stream: true），把 response.* SSE 事件翻译成内部事件：
 * response.created 转 message_start；response.output_text.delta 转文本块；
 * response.reasoning_summary_text.delta / reasoning_text.delta 转思考块；
 * response.completed / response.incomplete 转 message_delta（含结束原因与用量）；
 * error / response.failed 转流错误。
 */
export async function* streamResponsesMessage(
  apiKey: string,
  baseUrl: string,
  body: ResponsesRequest,
  signal: AbortSignal
): AsyncGenerator<MessageStreamEvent> {
  const response = await request(chatUrl(baseUrl, 'openai-responses'), {
    method: 'POST',
    headers: {
      ...(apiKey === '' ? {} : { Authorization: `Bearer ${apiKey}` }),
      'Content-Type': 'application/json',
      Accept: 'text/event-stream',
    },
    body: JSON.stringify(body),
    signal,
  })
  const contentType = response.headers.get('Content-Type') ?? ''
  if (!response.body || !contentType.includes('text/event-stream')) {
    // 200 但不是流（部分网关把 stream 参数吞掉了），按协议错误展示响应体
    throw await readErrorResponse(response, 'protocol', '')
  }

  let started = false
  let startId = ''
  let startModel = body.model
  let blockIndex = -1
  let blockType: 'text' | 'thinking' | null = null
  let terminal = false

  const startEvent = (id?: string, model?: string): MessageStreamEvent | null => {
    if (id && startId === '') {
      startId = id
    }
    if (model) {
      startModel = model
    }
    if (started) {
      return null
    }
    started = true
    return { type: 'message_start', message: { id: startId, model: startModel } }
  }

  function* appendDelta(kind: 'text' | 'thinking', text: string): Generator<MessageStreamEvent> {
    if (blockType === kind) {
      yield kind === 'text'
        ? { type: 'content_block_delta', index: blockIndex, delta: { type: 'text_delta', text } }
        : {
            type: 'content_block_delta',
            index: blockIndex,
            delta: { type: 'thinking_delta', thinking: text },
          }
      return
    }
    if (blockType !== null) {
      yield { type: 'content_block_stop', index: blockIndex }
    }
    blockIndex += 1
    blockType = kind
    yield {
      type: 'content_block_start',
      index: blockIndex,
      content_block: kind === 'text' ? TEXT_BLOCK : THINKING_BLOCK,
    }
    yield kind === 'text'
      ? { type: 'content_block_delta', index: blockIndex, delta: { type: 'text_delta', text } }
      : {
          type: 'content_block_delta',
          index: blockIndex,
          delta: { type: 'thinking_delta', thinking: text },
        }
  }

  for await (const { event: eventName, data: raw } of readServerSentEvents(response.body, signal)) {
    const data = raw.trim()
    if (data === '') {
      continue
    }
    if (data === '[DONE]') {
      break
    }
    let payload: unknown
    try {
      payload = JSON.parse(data)
    } catch {
      if (eventName === 'error') {
        throw new ApiError('stream', data)
      }
      continue
    }
    if (!isRecord(payload)) {
      continue
    }
    const type = asString(payload.type) ?? eventName ?? ''
    if (type === 'error' || eventName === 'error') {
      throw new ApiError('stream', errorMessage(payload) ?? data)
    }
    if (type === 'response.failed') {
      const failed = isRecord(payload.response) ? payload.response : payload
      throw new ApiError('stream', errorMessage(failed) ?? errorMessage(payload) ?? data)
    }
    if (type === 'response.created' || type === 'response.in_progress') {
      const created = isRecord(payload.response) ? payload.response : {}
      const start = startEvent(asString(created.id), asString(created.model) ?? body.model)
      if (start) {
        yield start
      }
      continue
    }
    if (type === 'response.completed' || type === 'response.incomplete') {
      const completed = isRecord(payload.response) ? payload.response : {}
      const start = startEvent(asString(completed.id), asString(completed.model) ?? body.model)
      if (start) {
        yield start
      }
      if (blockType !== null) {
        yield { type: 'content_block_stop', index: blockIndex }
        blockType = null
      }
      const usage = isRecord(completed.usage)
        ? toUsage(completed.usage as ResponsesUsage)
        : undefined
      yield {
        type: 'message_delta',
        delta: { stop_reason: toStopReason(completed), stop_sequence: null },
        ...(usage ? { usage } : {}),
      }
      terminal = true
      break
    }
    if (type === 'response.output_text.delta' || type === 'response.refusal.delta') {
      const delta = asString(payload.delta)
      if (!delta) {
        continue
      }
      const start = startEvent()
      if (start) {
        yield start
      }
      yield* appendDelta('text', delta)
      continue
    }
    if (REASONING_DELTA_EVENTS.has(type)) {
      const delta = asString(payload.delta)
      if (!delta) {
        continue
      }
      const start = startEvent()
      if (start) {
        yield start
      }
      yield* appendDelta('thinking', delta)
      continue
    }
  }

  if (blockType !== null) {
    yield { type: 'content_block_stop', index: blockIndex }
  }
  if (!started) {
    // 空流：既没有首帧也没有错误帧，按断流处理
    throw new ApiError('interrupted', '')
  }
  if (!terminal) {
    throw new ApiError('interrupted', '')
  }
  yield { type: 'message_stop' }
}
