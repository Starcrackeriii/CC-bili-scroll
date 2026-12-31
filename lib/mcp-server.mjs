/**
 * lib/mcp-server.mjs —— MCP SDK 适配层（标准 tools + Streamable HTTP 挂载）
 * ============================================================================
 * 职责：
 *   · createMcpServer({ toolDefinitions, serverInfo, context }) -> MCP Server 实例
 *     只注册标准 tools（不注册 resources / prompts），作为 Task 3 工具定义的薄适配：
 *       - tools/list 原样暴露定义里的 name / description / inputSchema；
 *       - tools/call 先用 JSON Schema（AJV）校验参数，再转发给 definition.handler(args, context)；
 *       - 结果里的 content（含 image 块）、structuredContent、isError 原样透传；
 *       - 非法参数 / 未知工具返回明确的错误，不调用业务 handler；
 *       - context 只来自服务端宿主（对象或工厂函数），绝不从工具参数推导。
 *   · createMcpHttpHandler({ server, serverFactory, token, path, logger })
 *     返回 Node HTTP 请求处理器：先用 local-auth 的 bearer 校验鉴权，再解析/处理 MCP 请求；
 *     缺失令牌返回 401，令牌不匹配返回 403，未授权的请求体不会被解析，也不会构建 MCP server。
 *   · startMcpHttpServer({ ... }) -> { url, close() }
 *     在回环地址（默认 127.0.0.1）上启动 Streamable HTTP MCP 端点。
 *
 * Streamable HTTP 采用无状态模式：每个 POST 请求用新的 Server + Transport 实例处理，
 * 因此多个客户端（例如多个 stdio bridge）可以同时连接且互不干扰。
 * 传输层不重复实现业务授权/参数规则，业务规则仍在 lib/mcp-tool-definitions.mjs 与领域服务中。
 * 令牌只用于校验，绝不出现在日志、错误消息或响应里。
 * ============================================================================
 */
import http from 'node:http'
import { createRequire } from 'node:module'
import { isIP } from 'node:net'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv'
import {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
} from '@modelcontextprotocol/sdk/types.js'
import { isAuthorizedRequest } from './local-auth.mjs'

const require = createRequire(import.meta.url)
const pkg = require('../package.json')

export const DEFAULT_MCP_HOST = '127.0.0.1'
export const DEFAULT_MCP_PORT = 38473
export const DEFAULT_MCP_PATH = '/mcp'
export const DEFAULT_DAEMON_ENDPOINT = `http://${DEFAULT_MCP_HOST}:${DEFAULT_MCP_PORT}${DEFAULT_MCP_PATH}`

const SERVER_SPEC = Symbol('awesome-bilibili-bot.mcpServerSpec')
const MAX_MESSAGE_CHARS = 400

const isPlainObject = (value) => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function sanitizeMessage(value, fallback = 'error') {
  let raw
  if (typeof value === 'string') raw = value
  else if (value instanceof Error) raw = value.message || value.name
  else if (isPlainObject(value) && typeof value.message === 'string') raw = value.message
  else if (value === undefined || value === null) raw = fallback
  else raw = String(value)
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim() || fallback
  return cleaned.length <= MAX_MESSAGE_CHARS ? cleaned : cleaned.slice(0, MAX_MESSAGE_CHARS - 1) + '…'
}

function normalizeServerInfo(serverInfo) {
  const fallback = { name: 'awesome-bilibili-bot', version: typeof pkg.version === 'string' ? pkg.version : '0.0.0' }
  if (serverInfo === undefined || serverInfo === null) return fallback
  if (!isPlainObject(serverInfo)) throw new TypeError('serverInfo must be an object')
  const name = serverInfo.name === undefined ? fallback.name : serverInfo.name
  const version = serverInfo.version === undefined ? fallback.version : serverInfo.version
  if (typeof name !== 'string' || name.trim() === '') throw new TypeError('serverInfo.name must be a non-empty string')
  if (typeof version !== 'string' || version.trim() === '') throw new TypeError('serverInfo.version must be a non-empty string')
  return { name: name.trim(), version: version.trim() }
}

function normalizeToolDefinitions(toolDefinitions) {
  if (!Array.isArray(toolDefinitions)) throw new TypeError('toolDefinitions must be an array')
  const validatorProvider = new AjvJsonSchemaValidator()
  const seenNames = new Set()
  const tools = []
  for (const definition of toolDefinitions) {
    if (!isPlainObject(definition)) throw new TypeError('each tool definition must be an object')
    const { name, description, inputSchema, handler } = definition
    if (typeof name !== 'string' || name.trim() === '') {
      throw new TypeError('tool definition name must be a non-empty string')
    }
    if (seenNames.has(name)) throw new TypeError(`duplicate tool definition: ${name}`)
    seenNames.add(name)
    if (description !== undefined && typeof description !== 'string') {
      throw new TypeError(`tool ${name} description must be a string`)
    }
    if (!isPlainObject(inputSchema)) throw new TypeError(`tool ${name} inputSchema must be an object`)
    if (typeof handler !== 'function') throw new TypeError(`tool ${name} handler must be a function`)
    let validate
    try {
      validate = validatorProvider.getValidator(structuredClone(inputSchema))
    } catch {
      throw new TypeError(`tool ${name} has an invalid inputSchema`)
    }
    tools.push({
      name,
      description: description ?? '',
      inputSchema,
      handler,
      validate,
    })
  }
  return Object.freeze(tools)
}

function invalidInputResult(toolName, message) {
  const text = sanitizeMessage(message, 'invalid arguments')
  const structured = {
    ok: false,
    error: { code: 'invalid_input', message: `invalid arguments for tool ${toolName}: ${text}` },
  }
  return {
    content: [{ type: 'text', text: JSON.stringify(structured, null, 2) }],
    structuredContent: structured,
    isError: true,
  }
}

function internalErrorResult(toolName, error) {
  const message = `tool ${toolName} failed: ${sanitizeMessage(error, 'internal error')}`
  const structured = {
    ok: false,
    error: { code: 'internal_error', message },
  }
  return {
    content: [{ type: 'text', text: JSON.stringify(structured, null, 2) }],
    structuredContent: structured,
    isError: true,
  }
}

async function resolveTrustedContext(contextOption, input) {
  if (contextOption === undefined || contextOption === null) return {}
  if (isPlainObject(contextOption)) return { ...contextOption }
  if (typeof contextOption === 'function') {
    const value = await contextOption(input)
    return isPlainObject(value) ? { ...value } : {}
  }
  return {}
}

function normalizeHandlerResult(toolName, result) {
  if (!isPlainObject(result) || !Array.isArray(result.content)) {
    return internalErrorResult(toolName, 'handler returned an invalid result')
  }
  if (result.isError !== undefined && typeof result.isError !== 'boolean') {
    return internalErrorResult(toolName, 'handler returned an invalid isError flag')
  }
  const out = {
    content: result.content,
    isError: result.isError === true,
  }
  if (result.structuredContent !== undefined) {
    if (!isPlainObject(result.structuredContent)) {
      return internalErrorResult(toolName, 'handler returned invalid structuredContent')
    }
    out.structuredContent = result.structuredContent
  }
  if (isPlainObject(result._meta)) out._meta = result._meta
  return out
}

/**
 * 创建一个 MCP Server 实例（只暴露标准 tools）。
 * @param {object} options
 * @param {ReadonlyArray<{name:string, description?:string, inputSchema:object, handler:Function}>} options.toolDefinitions
 * @param {{name?:string, version?:string}} [options.serverInfo]
 * @param {object|Function} [options.context] 服务端可信上下文（对象或 ({request, extra}) => object）
 */
export function createMcpServer({ toolDefinitions, serverInfo, context } = {}) {
  if (context !== undefined && context !== null && typeof context !== 'function' && !isPlainObject(context)) {
    throw new TypeError('context must be an object or function')
  }
  const info = normalizeServerInfo(serverInfo)
  const tools = normalizeToolDefinitions(toolDefinitions)
  const byName = new Map(tools.map((tool) => [tool.name, tool]))

  const build = () => {
    const server = new Server(info, { capabilities: { tools: {} } })

    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
    }))

    server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
      const name = request?.params?.name
      const tool = typeof name === 'string' ? byName.get(name) : undefined
      if (!tool) {
        throw new McpError(ErrorCode.InvalidParams, `unknown tool: ${String(name ?? '').slice(0, 64)}`)
      }
      const rawArgs = request?.params?.arguments
      const args = rawArgs === undefined || rawArgs === null ? {} : rawArgs
      if (!isPlainObject(args)) return invalidInputResult(tool.name, 'arguments must be an object')

      let validation
      try {
        validation = tool.validate(structuredClone(args))
      } catch (error) {
        return internalErrorResult(tool.name, error)
      }
      if (!validation?.valid) {
        return invalidInputResult(tool.name, validation?.errorMessage || 'schema validation failed')
      }

      let trustedContext
      try {
        trustedContext = await resolveTrustedContext(context, { request, extra })
      } catch (error) {
        return internalErrorResult(tool.name, error)
      }

      try {
        const result = await tool.handler(args, trustedContext)
        return normalizeHandlerResult(tool.name, result)
      } catch (error) {
        return internalErrorResult(tool.name, error)
      }
    })

    return server
  }

  const server = build()
  Object.defineProperty(server, SERVER_SPEC, {
    value: Object.freeze({ build }),
    enumerable: false,
    configurable: false,
    writable: false,
  })
  return server
}

// ───────────────────────── Streamable HTTP ─────────────────────────

function validateHttpToken(token) {
  if (typeof token !== 'string' || token.trim() === '' || /[\s\u0000-\u001f\u007f]/.test(token)) {
    throw new TypeError('token must be a non-empty string without whitespace')
  }
  return token
}

function validateHttpPath(mcpPath) {
  if (typeof mcpPath !== 'string' || !mcpPath.startsWith('/') || mcpPath.includes('?') || mcpPath.includes('#')) {
    throw new TypeError('path must start with "/" and contain no query or hash')
  }
  return mcpPath
}

function resolveServerFactory(server, serverFactory) {
  if (serverFactory !== undefined) {
    if (typeof serverFactory !== 'function') throw new TypeError('serverFactory must be a function')
    return async () => {
      const created = await serverFactory()
      if (!created || typeof created.connect !== 'function') {
        throw new TypeError('serverFactory must return an MCP server instance')
      }
      return created
    }
  }
  if (typeof server === 'function') return resolveServerFactory(undefined, server)
  if (server && typeof server.connect === 'function') {
    const spec = server[SERVER_SPEC]
    if (spec && typeof spec.build === 'function') return () => spec.build()
    throw new TypeError('server must be created by createMcpServer(), or pass serverFactory')
  }
  if (!server) throw new TypeError('server or serverFactory is required')
  throw new TypeError('server must be an MCP server instance or a factory')
}

function hasAuthorizationHeader(request) {
  const headers = request?.headers
  if (!headers || typeof headers !== 'object') return false
  let header
  if (typeof headers.get === 'function') {
    try { header = headers.get('authorization') } catch { return false }
  } else {
    header = headers.authorization ?? headers.Authorization
  }
  return typeof header === 'string' && header.trim() !== ''
}

function sendJson(res, status, body, headers = {}) {
  if (!res || typeof res.end !== 'function') return
  if (res.headersSent || res.writableEnded) return
  res.statusCode = status
  if (typeof res.setHeader === 'function') {
    res.setHeader('Content-Type', 'application/json; charset=utf-8')
    res.setHeader('Cache-Control', 'no-store')
    for (const [key, value] of Object.entries(headers)) res.setHeader(key, value)
  }
  res.end(JSON.stringify(body))
}

function drainRequest(request) {
  if (request && typeof request.resume === 'function') {
    try { request.resume() } catch { /* best effort */ }
  }
}

async function closeQuietly(target) {
  if (!target || typeof target.close !== 'function') return
  try { await target.close() } catch { /* cleanup is best effort */ }
}

/**
 * 创建 Node HTTP 处理器，在回环地址上挂载无状态 Streamable HTTP MCP 端点。
 * 鉴权在解析请求体之前完成：缺失 bearer -> 401，格式/令牌不匹配 -> 403。
 * @param {object} options
 * @param {object} [options.server] createMcpServer() 返回的实例
 * @param {Function} [options.serverFactory] 返回 MCP server 的工厂（可替代 server）
 * @param {string} options.token local-auth 本地令牌（不会写入日志）
 * @param {string} [options.path='/mcp']
 * @param {{warn?:Function, error?:Function}} [options.logger] 只记录固定文案，不记录令牌或请求内容
 */
export function createMcpHttpHandler({
  server,
  serverFactory,
  token,
  path = DEFAULT_MCP_PATH,
  logger,
} = {}) {
  const expectedToken = validateHttpToken(token)
  const mcpPath = validateHttpPath(path)
  const createServer = resolveServerFactory(server, serverFactory)

  return async function handleMcpHttpRequest(req, res) {
    // 鉴权必须最先发生：这里不解析请求体，也不构建 MCP server / 调用任何工具。
    if (!isAuthorizedRequest(req, expectedToken)) {
      const missing = !hasAuthorizationHeader(req)
      try {
        if (missing) logger?.warn?.('mcp http request rejected: missing bearer token')
        else logger?.warn?.('mcp http request rejected: invalid bearer token')
      } catch { /* logging must not affect the response */ }
      if (missing) {
        sendJson(res, 401, { error: 'unauthorized' }, { 'WWW-Authenticate': 'Bearer realm="awesome-bilibili-bot"' })
      } else {
        sendJson(res, 403, { error: 'forbidden' })
      }
      drainRequest(req)
      return
    }

    let pathname
    try {
      pathname = new URL(req?.url || '/', 'http://127.0.0.1').pathname
    } catch {
      sendJson(res, 400, { error: 'bad_request' })
      return
    }
    if (pathname !== mcpPath) {
      sendJson(res, 404, { error: 'not_found' })
      drainRequest(req)
      return
    }
    if (req?.method !== 'POST') {
      if (res && typeof res.setHeader === 'function' && !res.headersSent) res.setHeader('Allow', 'POST')
      sendJson(res, 405, { error: 'method_not_allowed' })
      drainRequest(req)
      return
    }

    let sessionServer
    let transport
    try {
      sessionServer = await createServer()
      transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      })
      await sessionServer.connect(transport)
      await transport.handleRequest(req, res)
    } catch {
      try { logger?.error?.('mcp http request failed') } catch { /* ignore */ }
      if (!res?.headersSent && !res?.writableEnded) {
        sendJson(res, 500, { error: 'internal_error' })
      } else if (res && typeof res.destroy === 'function' && !res.writableEnded) {
        try { res.destroy() } catch { /* ignore */ }
      }
    } finally {
      await closeQuietly(transport)
      await closeQuietly(sessionServer)
    }
  }
}

function normalizeListenHost(host, allowNonLoopback = false) {
  if (typeof host !== 'string' || host.trim() === '') throw new TypeError('host must be a loopback address')
  const value = host.trim().toLowerCase().replace(/^\[|\]$/g, '')
  if (value === 'localhost') return 'localhost'
  if (value === '::1') return '::1'
  if (value === '::ffff:127.0.0.1') return '127.0.0.1'
  if (isIP(value) === 4 && value.startsWith('127.')) return value
  if (allowNonLoopback) {
    if (isIP(value) !== 0) return value
    throw new TypeError('host must be a valid IP address (e.g. 0.0.0.0, ::, or a LAN IP)')
  }
  throw new TypeError('host must be a loopback address (127.0.0.1, localhost, or ::1)')
}

function formatUrlHost(host) {
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host
}

/**
 * 启动 Streamable HTTP MCP 端点。
 * 默认只允许回环地址；显式传入 allowNonLoopback=true（由 daemon 的
 * BILI_DAEMON_ALLOW_REMOTE 开关控制）时才允许绑定非回环 IP（如容器内的 0.0.0.0）。
 * @returns {Promise<{url:string, endpoint:string, host:string, port:number, path:string, handler:Function, httpServer:object, close:Function}>}
 */
export async function startMcpHttpServer({
  server,
  serverFactory,
  token,
  host = DEFAULT_MCP_HOST,
  port = DEFAULT_MCP_PORT,
  path = DEFAULT_MCP_PATH,
  logger,
  httpServerFactory,
  allowNonLoopback = false,
} = {}) {
  const listenHost = normalizeListenHost(host, allowNonLoopback === true)
  const handler = createMcpHttpHandler({ server, serverFactory, token, path, logger })
  const createHttpServer = typeof httpServerFactory === 'function' ? httpServerFactory : http.createServer
  const httpServer = createHttpServer(handler)

  await new Promise((resolve, reject) => {
    const onError = (error) => {
      httpServer.off?.('listening', onListening)
      reject(error)
    }
    const onListening = () => {
      httpServer.off?.('error', onError)
      resolve()
    }
    httpServer.once('error', onError)
    httpServer.once('listening', onListening)
    try {
      httpServer.listen(port, listenHost)
    } catch (error) {
      httpServer.off?.('error', onError)
      httpServer.off?.('listening', onListening)
      reject(error)
    }
  })

  const address = httpServer.address()
  const actualPort = address && typeof address === 'object' ? address.port : port
  const url = `http://${formatUrlHost(listenHost)}:${actualPort}${path}`

  let closing = null
  const close = () => {
    if (closing) return closing
    closing = new Promise((resolve) => {
      if (!httpServer.listening) {
        resolve()
        return
      }
      let settled = false
      const finish = () => {
        if (settled) return
        settled = true
        resolve()
      }
      try { httpServer.close(() => finish()) } catch { finish() }
      try { httpServer.closeIdleConnections?.() } catch { /* ignore */ }
      try { httpServer.closeAllConnections?.() } catch { /* ignore */ }
      const timer = setTimeout(finish, 2000)
      timer.unref?.()
    })
    return closing
  }

  return {
    url,
    endpoint: url,
    host: listenHost,
    port: actualPort,
    path,
    handler,
    httpServer,
    close,
  }
}
