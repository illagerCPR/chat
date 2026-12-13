import { HttpError } from './errors.ts'
import {
  emptyResponse,
  errorResponse,
  jsonResponse,
  readBodyBytes,
  readJsonBody,
  readMimeType,
} from './http.ts'
import {
  parseFileTypesUpdate,
  parseId,
  parseMemoryInput,
  parseSearchLimit,
  parseSearchQuery,
  parseSessionInput,
  parseStagingCommitMode,
  parseTitleUpdate,
} from './validate.ts'
import type { ChatStore, StorageDescriptor } from '../store/types.ts'

export type RouterLimits = {
  maxSessionBytes: number
  maxFileBytes: number
  /** 记忆文档上限；前端把它限制在 256 KB 以内，服务端留一倍余量 */
  maxMemoryBytes: number
}

export type RouterDeps = {
  store: ChatStore
  limits: RouterLimits
  storage: StorageDescriptor
}

const assertMethod = (method: string, allowed: readonly string[]): void => {
  if (!allowed.includes(method)) {
    throw new HttpError(405, `Method ${method} is not allowed here`)
  }
}

/** 原样回传数据库里的 JSON（会话正文、记忆文档），避免多一次解析与序列化。 */
const sessionResponse = (json: string): Response =>
  new Response(json, {
    status: 200,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  })

const fileResponse = (file: { mimeType: string; size: number; body: ReadableStream<Uint8Array> }) =>
  new Response(file.body, {
    status: 200,
    headers: {
      'Content-Type': file.mimeType === '' ? 'application/octet-stream' : file.mimeType,
      'Content-Length': String(file.size),
      'Cache-Control': 'private, max-age=31536000, immutable',
      'X-Content-Type-Options': 'nosniff',
    },
  })

const handleRequest = async (request: Request, { store, limits, storage }: RouterDeps) => {
  const method = request.method
  const url = new URL(request.url)
  // 路径已由调用方确认以 /api 开头，这里只看后面的段
  const [, resource, first, second] = url.pathname.split('/').filter((part) => part !== '')

  if (resource === 'storage' && first === undefined) {
    assertMethod(method, ['GET'])
    return jsonResponse(200, {
      mode: 'server',
      version: 1,
      backend: storage.backend,
      dataDir: storage.dataDir,
      // 前端据此决定是否展示记忆入口；旧版本服务端没有这个字段，按「不支持」处理
      features: ['memory', 'search'],
    })
  }

  if (resource === 'memory' && first === undefined) {
    switch (method) {
      case 'GET': {
        const json = await store.readMemory()
        if (json === null) {
          throw new HttpError(404, 'Memory not found')
        }
        // 与读取会话一样原样回传数据库里的 JSON，不再解析一遍
        return sessionResponse(json)
      }
      case 'PUT': {
        const json = parseMemoryInput(await readJsonBody(request, limits.maxMemoryBytes))
        await store.writeMemory(json)
        return emptyResponse(204)
      }
      case 'DELETE': {
        await store.deleteMemory()
        return emptyResponse(204)
      }
      default:
        assertMethod(method, ['GET', 'PUT', 'DELETE'])
    }
  }

  if (resource === 'sessions') {
    if (first === undefined) {
      assertMethod(method, ['GET'])
      return jsonResponse(200, { sessions: await store.listSummaries() })
    }
    // 会话 id 由前端生成，不会与这个保留段撞名
    if (first === 'search' && second === undefined) {
      assertMethod(method, ['GET'])
      const query = parseSearchQuery(url.searchParams.get('q'))
      const limit = parseSearchLimit(url.searchParams.get('limit'))
      return jsonResponse(200, { sessions: await store.searchSessions(query, limit) })
    }
    const id = parseId(first)
    switch (method) {
      case 'GET': {
        const json = await store.readSession(id)
        if (json === null) {
          throw new HttpError(404, 'Session not found')
        }
        return sessionResponse(json)
      }
      case 'PUT': {
        const session = parseSessionInput(await readJsonBody(request, limits.maxSessionBytes))
        if (session.id !== id) {
          throw new HttpError(400, 'Session id in body does not match the path')
        }
        await store.writeSession(session)
        return emptyResponse(204)
      }
      case 'PATCH': {
        const title = parseTitleUpdate(await readJsonBody(request, limits.maxSessionBytes))
        if (!(await store.renameSession(id, title))) {
          throw new HttpError(404, 'Session not found')
        }
        return emptyResponse(204)
      }
      case 'DELETE': {
        await store.deleteSession(id)
        return emptyResponse(204)
      }
      default:
        assertMethod(method, ['GET', 'PUT', 'PATCH', 'DELETE'])
    }
  }

  if (resource === 'files' && first !== undefined) {
    const id = parseId(first)
    switch (method) {
      case 'GET': {
        const file = await store.readFile(id)
        if (file === null) {
          throw new HttpError(404, 'File not found')
        }
        return fileResponse(file)
      }
      case 'PUT': {
        const data = await readBodyBytes(request, limits.maxFileBytes)
        await store.writeFile({ id, mimeType: readMimeType(request), size: data.byteLength, data })
        return emptyResponse(204)
      }
      default:
        assertMethod(method, ['GET', 'PUT'])
    }
  }

  if (resource === 'staging') {
    if (first === undefined) {
      assertMethod(method, ['DELETE'])
      await store.clearStaging()
      return emptyResponse(204)
    }
    if (first === 'commit' && second === undefined) {
      assertMethod(method, ['POST'])
      // 缺省按覆盖提交，旧版客户端不带这个参数
      const mode = parseStagingCommitMode(url.searchParams.get('mode'))
      return jsonResponse(200, { sessions: await store.commitStaging(mode) })
    }
    if (first === 'file-types' && second === undefined) {
      assertMethod(method, ['PATCH'])
      await store.updateStagingFileTypes(
        parseFileTypesUpdate(await readJsonBody(request, limits.maxSessionBytes))
      )
      return emptyResponse(204)
    }
    if (first === 'sessions' && second !== undefined) {
      assertMethod(method, ['PUT'])
      const id = parseId(second)
      const session = parseSessionInput(await readJsonBody(request, limits.maxSessionBytes))
      if (session.id !== id) {
        throw new HttpError(400, 'Session id in body does not match the path')
      }
      await store.writeStagingSession(session)
      return emptyResponse(204)
    }
    if (first === 'files' && second !== undefined) {
      assertMethod(method, ['PUT'])
      const id = parseId(second)
      const data = await readBodyBytes(request, limits.maxFileBytes)
      await store.writeStagingFile({
        id,
        mimeType: readMimeType(request),
        size: data.byteLength,
        data,
      })
      return emptyResponse(204)
    }
  }

  throw new HttpError(404, 'Unknown API endpoint')
}

/**
 * 存储 API 的入口。Node 与 Cloudflare 两个入口只负责把平台请求变成
 * 标准 Request，路由、校验、错误转换都在这里，各端点只关心自己的业务分支。
 */
export const createRouter = (deps: RouterDeps) => {
  return async (request: Request): Promise<Response> => {
    try {
      return await handleRequest(request, deps)
    } catch (error) {
      return errorResponse(error)
    }
  }
}

/** 判断某个路径是否属于存储 API，两个平台的入口都用它决定谁来处理。 */
export const isApiPath = (pathname: string): boolean =>
  pathname === '/api' || pathname.startsWith('/api/')
