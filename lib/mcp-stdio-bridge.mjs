/**
 * lib/mcp-stdio-bridge.mjs —— 把本机 stdio MCP 客户端桥接到常驻 daemon 的 HTTP MCP 端点
 * ============================================================================
 * 数据流：
 *   父 MCP 客户端 ──stdio──> 本模块（MCP Server over StdioServerTransport）
 *                                │
 *                                └── StreamableHTTPClientTransport（Bearer 本地令牌）──> daemon /mcp
 *
 * 设计约束：
 *   · 只代理标准 MCP tools（tools/list、tools/call）；不提供 resources / prompts。
 *   · 不实例化 Automation Service / 调度器 / 锁 —— 调度只属于常驻 daemon。
 *   · 先连接并初始化上游（失败立即报错、不假装成功），再挂载 stdio 传输。
 *   · 任一侧断开都会清理两侧传输与 client；父端关闭视为正常结束，
 *     daemon 断开/报错则以明确错误拒绝 Promise。
 *   · endpoint 必须是回环 http(s) URL（避免把本地令牌发到远端），令牌不得为空或含空白；
 *     错误消息与日志中绝不出现令牌。
 *   · 上游请求默认不受 SDK 的 60s 默认超时限制（使用 Node 定时器允许的最大延迟，
 *     等价于禁用；可用 requestTimeoutMs 配置，0/Infinity 也视为禁用），由父客户端决定超时；
 *     父请求的 extra.signal 会透传给上游 Client，父端取消会中止上游调用；
 *     父请求带 progressToken 时透传 progress 通知并启用 resetTimeoutOnProgress。
 *
 * runStdioBridge({ endpoint, token, clientFactory, stdioTransportFactory,
 *                  clientTransportFactory, serverInfo, requestTimeoutMs }) -> Promise<void>
 * ============================================================================
 */
import { createRequire } from 'node:module'
import { isIP } from 'node:net'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import {
  CallToolRequestSchema,
  CallToolResultSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
} from '@modelcontextprotocol/sdk/types.js'

const require = createRequire(import.meta.url)
const pkg = require('../package.json')

const MAX_ERROR_CHARS = 300
const BEARER_RE = /\b(Bearer|Basic)\s+[^\s"',;]+/gi

/** Node setTimeout 允许的最大延迟（约 24.8 天）；作为默认值等价于禁用 SDK 的 60s 默认超时。 */
const MAX_TIMER_DELAY_MS = 2_147_483_647
export const DEFAULT_BRIDGE_REQUEST_TIMEOUT_MS = MAX_TIMER_DELAY_MS

function normalizeRequestTimeout(value) {
  if (value === undefined || value === null || value === 0 || value === Infinity) {
    return DEFAULT_BRIDGE_REQUEST_TIMEOUT_MS
  }
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new TypeError('requestTimeoutMs must be a non-negative finite number')
  }
  return Math.min(Math.max(1, Math.trunc(value)), MAX_TIMER_DELAY_MS)
}

const isPlainObject = (value) => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function bridgeError(code, message) {
  const error = new Error(message)
  error.name = 'StdioBridgeError'
  error.code = code
  return error
}

function sanitizeError(error, token) {
  let message
  if (error instanceof Error) message = error.message || error.name
  else if (typeof error === 'string') message = error
  else if (isPlainObject(error) && typeof error.message === 'string') message = error.message
  else if (error === undefined || error === null) message = 'unknown error'
  else message = String(error)
  if (typeof token === 'string' && token) message = message.split(token).join('[REDACTED]')
  message = message
    .replace(BEARER_RE, '$1 [REDACTED]')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!message) message = 'unknown error'
  return message.length <= MAX_ERROR_CHARS ? message : message.slice(0, MAX_ERROR_CHARS - 1) + '…'
}

function parseEndpoint(endpoint) {
  if (typeof endpoint !== 'string' || endpoint.trim() === '') {
    throw bridgeError('ERR_INVALID_ENDPOINT', 'endpoint must be a non-empty http(s) URL')
  }
  let url
  try {
    url = new URL(endpoint.trim())
  } catch {
    throw bridgeError('ERR_INVALID_ENDPOINT', 'endpoint must be a valid http(s) URL')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw bridgeError('ERR_INVALID_ENDPOINT', 'endpoint must use http or https')
  }
  if (url.username || url.password) {
    throw bridgeError('ERR_INVALID_ENDPOINT', 'endpoint must not include credentials')
  }
  let hostname = url.hostname.toLowerCase()
  if (hostname.startsWith('[') && hostname.endsWith(']')) hostname = hostname.slice(1, -1)
  const loopback = hostname === 'localhost'
    || hostname === '::1'
    || hostname === '::ffff:127.0.0.1'
    || (isIP(hostname) === 4 && hostname.startsWith('127.'))
  if (!loopback) {
    throw bridgeError(
      'ERR_INVALID_ENDPOINT',
      'endpoint must target a loopback daemon (127.0.0.1, localhost, or ::1)',
    )
  }
  return url
}

function displayEndpoint(url) {
  return `${url.protocol}//${url.host}${url.pathname}`
}

function validateToken(token) {
  if (typeof token !== 'string' || token.length === 0 || /[\s\u0000-\u001f\u007f]/.test(token)) {
    throw bridgeError('ERR_INVALID_TOKEN', 'local daemon token is missing or invalid')
  }
  return token
}

function daemonUnavailableError(error, label, token) {
  const status = typeof error?.code === 'number' ? error.code : null
  let message
  if (status === 401 || status === 403) {
    message = `daemon at ${label} rejected the local token (HTTP ${status})`
  } else {
    message = `cannot reach daemon at ${label}: ${sanitizeError(error, token)}`
  }
  return bridgeError('ERR_DAEMON_UNAVAILABLE', message)
}

async function closeQuietly(target) {
  if (!target || typeof target.close !== 'function') return
  try { await target.close() } catch { /* cleanup is best effort */ }
}

/**
 * 连接常驻 daemon 并把同一套 MCP tools 暴露到 stdio。
 * Promise 在父端正常断开后 resolve；连接失败、daemon 断开或传输错误时 reject。
 */
export async function runStdioBridge({
  endpoint,
  token,
  clientFactory,
  stdioTransportFactory,
  clientTransportFactory,
  serverInfo,
  requestTimeoutMs,
} = {}) {
  const url = parseEndpoint(endpoint)
  const expectedToken = validateToken(token)
  const upstreamTimeoutMs = normalizeRequestTimeout(requestTimeoutMs)
  const label = displayEndpoint(url)

  if (clientFactory !== undefined && typeof clientFactory !== 'function') {
    throw new TypeError('clientFactory must be a function')
  }
  if (stdioTransportFactory !== undefined && typeof stdioTransportFactory !== 'function') {
    throw new TypeError('stdioTransportFactory must be a function')
  }
  if (clientTransportFactory !== undefined && typeof clientTransportFactory !== 'function') {
    throw new TypeError('clientTransportFactory must be a function')
  }

  const defaultInfo = isPlainObject(serverInfo) && typeof serverInfo.name === 'string' && serverInfo.name.trim()
    && typeof serverInfo.version === 'string' && serverInfo.version.trim()
    ? { name: serverInfo.name.trim(), version: serverInfo.version.trim() }
    : { name: 'awesome-bilibili-bot-mcp-stdio', version: typeof pkg.version === 'string' ? pkg.version : '0.0.0' }

  let upstreamTransport
  let client
  let stdioTransport
  let proxyServer

  let stopping = false
  let settled = false
  let resolveDone
  let rejectDone
  const done = new Promise((resolve, reject) => {
    resolveDone = resolve
    rejectDone = reject
  })

  let resourcesPromise = null
  const closeResources = () => {
    if (!resourcesPromise) {
      resourcesPromise = (async () => {
        await closeQuietly(proxyServer)
        await closeQuietly(stdioTransport)
        await closeQuietly(client)
        await closeQuietly(upstreamTransport)
      })()
    }
    return resourcesPromise
  }

  let detachStdin = () => {}
  const detachClientHandlers = () => {
    if (client) {
      try { client.onclose = undefined } catch { /* ignore */ }
      try { client.onerror = undefined } catch { /* ignore */ }
    }
  }

  const stop = (error) => {
    if (stopping) return
    stopping = true
    try { detachStdin() } catch { /* ignore */ }
    detachClientHandlers()
    closeResources().then(
      () => {
        if (settled) return
        settled = true
        if (error) rejectDone(error)
        else resolveDone()
      },
      () => {
        if (settled) return
        settled = true
        rejectDone(error || bridgeError('ERR_BRIDGE_CLEANUP', 'bridge cleanup failed'))
      },
    )
  }

  // ── 1. 创建并连接上游客户端（daemon 不可用/令牌错误在这里直接失败）──
  try {
    upstreamTransport = clientTransportFactory
      ? await clientTransportFactory({ url: new URL(url), endpoint: label, token: expectedToken })
      : new StreamableHTTPClientTransport(new URL(url), {
          requestInit: { headers: { Authorization: `Bearer ${expectedToken}` } },
        })
    if (!upstreamTransport || typeof upstreamTransport !== 'object') {
      throw new Error('client transport factory returned an invalid transport')
    }
  } catch (error) {
    stopping = true
    throw daemonUnavailableError(error, label, expectedToken)
  }

  try {
    client = clientFactory
      ? clientFactory({ transport: upstreamTransport, endpoint: label, serverInfo: defaultInfo })
      : new Client(defaultInfo)
    if (!client || typeof client.connect !== 'function') {
      throw new Error('client factory returned an invalid client')
    }
    if (typeof client.listTools !== 'function' || typeof client.callTool !== 'function') {
      throw new Error('client is missing required tool methods')
    }
    await client.connect(upstreamTransport)
  } catch (error) {
    stopping = true
    detachClientHandlers()
    await closeResources()
    throw daemonUnavailableError(error, label, expectedToken)
  }

  const onUpstreamClose = () => {
    if (stopping) return
    stop(bridgeError('ERR_DAEMON_DISCONNECTED', `daemon at ${label} closed the connection`))
  }
  const onUpstreamError = (error) => {
    if (stopping) return
    stop(daemonUnavailableError(error, label, expectedToken))
  }
  client.onclose = onUpstreamClose
  client.onerror = onUpstreamError

  // ── 2. 创建 stdio 传输与代理 Server ──
  try {
    stdioTransport = stdioTransportFactory
      ? stdioTransportFactory({ endpoint: label, serverInfo: defaultInfo })
      : new StdioServerTransport()
    if (!stdioTransport || typeof stdioTransport !== 'object'
      || typeof stdioTransport.start !== 'function' || typeof stdioTransport.send !== 'function') {
      throw new Error('stdio transport factory returned an invalid transport')
    }
  } catch (error) {
    stopping = true
    detachClientHandlers()
    await closeResources()
    throw bridgeError('ERR_STDIO_TRANSPORT', `failed to create stdio transport: ${sanitizeError(error, expectedToken)}`)
  }

  let proxyInfo = defaultInfo
  try {
    const upstreamInfo = typeof client.getServerVersion === 'function' ? client.getServerVersion() : null
    if (isPlainObject(upstreamInfo)
      && typeof upstreamInfo.name === 'string' && upstreamInfo.name.trim()
      && typeof upstreamInfo.version === 'string' && upstreamInfo.version.trim()) {
      proxyInfo = { name: upstreamInfo.name.trim(), version: upstreamInfo.version.trim() }
    }
  } catch { /* fall back to default server info */ }

  proxyServer = new Server(proxyInfo, { capabilities: { tools: {} } })

  const buildUpstreamOptions = (request, extra) => {
    const options = { timeout: upstreamTimeoutMs }
    const signal = extra?.signal
    if (signal && typeof signal.aborted === 'boolean') options.signal = signal
    const progressToken = request?.params?._meta?.progressToken ?? extra?._meta?.progressToken
    if (progressToken !== undefined && typeof extra?.sendNotification === 'function') {
      options.onprogress = (progress) => {
        try {
          const progressParams = isPlainObject(progress)
            ? { ...progress, progressToken }
            : { progress: Number(progress) || 0, progressToken }
          Promise.resolve(extra.sendNotification({
            method: 'notifications/progress',
            params: progressParams,
          })).catch(() => { /* progress is best effort */ })
        } catch { /* progress is best effort */ }
      }
      options.resetTimeoutOnProgress = true
    }
    return options
  }

  proxyServer.setRequestHandler(ListToolsRequestSchema, async (request, extra) => {
    const cursor = typeof request?.params?.cursor === 'string' ? request.params.cursor : undefined
    let result
    try {
      result = await client.listTools(
        cursor === undefined ? undefined : { cursor },
        buildUpstreamOptions(request, extra),
      )
    } catch (error) {
      throw new McpError(
        ErrorCode.InternalError,
        `failed to list tools from daemon: ${sanitizeError(error, expectedToken)}`,
      )
    }
    if (!isPlainObject(result) || !Array.isArray(result.tools)) {
      throw new McpError(ErrorCode.InternalError, 'daemon returned an invalid tool list')
    }
    const out = { tools: result.tools }
    if (typeof result.nextCursor === 'string') out.nextCursor = result.nextCursor
    return out
  })

  proxyServer.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const params = request?.params || {}
    const name = params.name
    if (typeof name !== 'string' || name === '') {
      throw new McpError(ErrorCode.InvalidParams, 'tool name is required')
    }
    const args = params.arguments === undefined || params.arguments === null ? {} : params.arguments
    let result
    try {
      result = await client.callTool(
        { name, arguments: args },
        CallToolResultSchema,
        buildUpstreamOptions(request, extra),
      )
    } catch (error) {
      throw new McpError(
        ErrorCode.InternalError,
        `daemon tool call failed: ${sanitizeError(error, expectedToken)}`,
      )
    }
    if (!isPlainObject(result) || !Array.isArray(result.content)) {
      throw new McpError(ErrorCode.InternalError, 'daemon returned an invalid tool result')
    }
    const out = { content: result.content }
    if (result.structuredContent !== undefined) out.structuredContent = result.structuredContent
    if (typeof result.isError === 'boolean') out.isError = result.isError
    if (isPlainObject(result._meta)) out._meta = result._meta
    return out
  })

  proxyServer.onclose = () => {
    if (stopping) return
    stop(null)
  }
  proxyServer.onerror = (error) => {
    if (stopping) return
    stop(bridgeError('ERR_STDIO_CONNECTION', `stdio connection error: ${sanitizeError(error, expectedToken)}`))
  }

  // StdioServerTransport 不会在 stdin 结束时自行触发 onclose；父客户端关闭 stdin 时主动收尾。
  const stdin = stdioTransport._stdin
  if (stdin && typeof stdin.once === 'function') {
    const onStdinEnd = () => {
      if (stopping) return
      stop(null)
    }
    stdin.once('end', onStdinEnd)
    stdin.once('close', onStdinEnd)
    detachStdin = () => {
      stdin.off?.('end', onStdinEnd)
      stdin.off?.('close', onStdinEnd)
    }
  }

  try {
    await proxyServer.connect(stdioTransport)
  } catch (error) {
    stop(bridgeError('ERR_STDIO_CONNECT', `failed to start stdio bridge: ${sanitizeError(error, expectedToken)}`))
    return await done
  }

  return await done
}

export default runStdioBridge
