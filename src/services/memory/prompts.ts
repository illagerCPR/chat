import type { MemoryDoc } from './types.js'
import { formatMemoryForPrompt } from './doc.js'

/**
 * 记忆相关的提示词。全部要求模型只回 JSON：
 * 输出之后由 request.ts 的 parseMemoryOps 容错解析，解析失败就当本次没有更新。
 */

const OUTPUT_CONTRACT = `只输出 JSON，不要解释，不要 Markdown 代码围栏：
{"profile":"更新后的完整画像（可选）","add":[{"kind":"preference|fact|project|instruction","content":"……"}],"update":[{"id":"已有条目 id","content":"……"}],"remove":["已有条目 id"]}`

const MEMORY_RULES = `记录规则：
1. 只记录用户本人的稳定信息：身份、偏好、长期习惯、正在做的项目、明确要求你记住或长期遵守的事。
2. 不记录：一次性的任务细节、助手自己说的话、临时上下文、你的猜测、密码与密钥等敏感凭据。
3. 每条记忆一句话，具体、可复用，不超过 80 字；同类信息已有条目时优先 update，不要重复 add。
4. 画像是一段连续的中文描述，把旧画像与新信息合并成完整版本（不超过 600 字），没有变化就不返回 profile。
5. 没有值得记录的内容时返回 {"add":[]}。`

const KIND_HINT = `kind 取值：preference=偏好/习惯，fact=关于用户的事实，project=用户正在做的事，instruction=用户要求长期遵守的规则。`

export const EXTRACTION_SYSTEM = `你是「记忆整理器」，负责维护用户的长期记忆。根据本轮对话与现有记忆，判断是否需要写入新记忆。

${MEMORY_RULES}
${KIND_HINT}

${OUTPUT_CONTRACT}`

export const buildExtractionUser = ({
  question,
  answer,
  sessionTitle,
  memory,
}: {
  question: string
  answer: string
  sessionTitle: string
  memory: string
}): string => `【现有记忆】
${memory}

【本轮对话】
会话标题：${sessionTitle || '（未命名）'}
用户：${question}

助手：${answer}

请判断是否需要更新记忆，并按约定输出 JSON。`

export const INITIAL_SYSTEM = `你在为用户建立长期记忆的初始画像。下面会给出用户过去与助手的若干段对话节选（只保留用户自己的话）。请从中总结关于用户的稳定信息。

${MEMORY_RULES}
${KIND_HINT}

${OUTPUT_CONTRACT}`

export type SessionDigest = {
  title: string
  /** 从用户消息里截取的节选 */
  text: string
}

export const buildInitialUser = (memory: string, digests: SessionDigest[]): string => `【现有记忆】
${memory}

【历史对话节选】
${digests.map((digest) => `### ${digest.title || '（未命名对话）'}\n${digest.text}`).join('\n\n')}

请更新画像与记忆条目，并按约定输出 JSON。`

export const PROFILE_SYSTEM = `你负责把用户记忆条目归纳成一段用户画像。只依据给出的条目，不要编造。

要求：一段连续的中文描述，覆盖用户的身份与背景、偏好、长期目标与项目、沟通偏好；不超过 600 字；不要罗列 id。

只输出 JSON，不要解释：{"profile":"……"}`

export const buildProfileUser = (doc: MemoryDoc): string => `【现有画像】
${doc.profile || '（还没有）'}

【记忆条目】
${
  doc.items.length === 0
    ? '（还没有条目）'
    : doc.items.map((item) => `- [${item.kind}] ${item.content}`).join('\n')
}

请输出更新后的完整画像。`

/** 模型需要知道的「当前记忆」文本，带条目 id 便于 update/remove。 */
export const memoryForPrompt = (doc: MemoryDoc): string => formatMemoryForPrompt(doc)

/** 一次整理允许的最大输入长度，避免把整段超长回答塞进请求。 */
export const EXTRACTION_QUESTION_CHARS = 1200
export const EXTRACTION_ANSWER_CHARS = 2000
