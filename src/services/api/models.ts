import { modelsUrl, type Provider } from '../providers.js'
import { ApiError, modelHeaders, request } from './client.js'

/**
 * GET /models 拉取模型列表。各协议端点都返回同一种结构：
 * `{ object: 'list', data: [{ id: '...' }, ...] }`，标准 Anthropic 额外带规范鉴权头。
 */
export const listModels = async (provider: Provider, signal?: AbortSignal): Promise<string[]> => {
  if (provider.baseUrl === '') {
    throw new ApiError('protocol', '')
  }
  const response = await request(modelsUrl(provider.baseUrl, provider.protocol), {
    method: 'GET',
    headers: modelHeaders(provider.apiKey, provider.protocol, provider.sessionIdCompat),
    signal,
  })
  const text = await response.text()
  let body: unknown
  try {
    body = JSON.parse(text)
  } catch {
    throw new ApiError('protocol', text)
  }
  const data =
    typeof body === 'object' && body !== null && Array.isArray((body as { data?: unknown }).data)
      ? ((body as { data: unknown[] }).data ?? [])
      : []
  const ids = new Set<string>()
  for (const item of data) {
    if (typeof item === 'object' && item !== null) {
      const id = (item as { id?: unknown }).id
      if (typeof id === 'string' && id !== '') {
        ids.add(id)
      }
    }
  }
  return [...ids].sort((a, b) => a.localeCompare(b))
}
