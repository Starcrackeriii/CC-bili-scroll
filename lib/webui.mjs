/**
 * lib/webui.mjs —— 内置 WebUI 管理页面（静态页面 + 账号密码登录 / bearer 保护的 JSON API）
 * ============================================================================
 * 挂载在 daemon 同一个 HTTP 端口上：
 *   · GET /ui                → 管理页面（不需要令牌；页面本身不含任何密钥/数据）
 *   · GET /ui/app.js|style.css → 静态资源（固定白名单，不接受路径片段）
 *   · POST /api/login        → 账号密码登录（默认 admin / 1234，可用环境变量覆盖），签发 HttpOnly Session Cookie
 *   · /api/*                 → 管理 API，需要有效 Session Cookie 或 Authorization: Bearer <local-token>
 *
 * 安全边界：
 *   · 浏览器使用 HttpOnly + SameSite=Strict 的会话 Cookie（默认 7 天，daemon 重启失效）；
 *     同时保留 Authorization: Bearer <local-token> 以兼容脚本 / MCP 调试调用。
 *   · 登录失败有按 IP 的简单限速；Cookie 值随机 32 字节，不落盘，不写日志。
 *   · 所有写/读操作复用 lib/mcp-tool-definitions.mjs 的工具定义（参数校验、授权闸门、
 *     脱敏规则与 MCP 调用完全一致），本模块不另写业务规则。
 *   · 报告目录只按固定相对路径列出 YYYY-MM-DD.md 文件名，不接受任意路径。
 *   · 响应统一 no-store + 安全响应头；错误只返回固定文案，不泄露令牌/凭证。
 * ============================================================================
 */
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { isAuthorizedRequest } from './local-auth.mjs'
import { defaultMemoryDir, evidenceDirOf } from './memory-layout.mjs'

const WEBUI_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'webui')
const MAX_BODY_BYTES = 256 * 1024
const DAY_FILE_RE = /^(\d{4}-\d{2}-\d{2})\.md$/
const COVER_FILE_RE = /^BV[0-9A-Za-z]{10}\.(jpg|jpeg|png|webp)$/
const FRAME_FILE_RE = /^frames\/BV[0-9A-Za-z]{10}\/[A-Za-z0-9._-]{1,80}\.(jpg|jpeg|png|webp)$/
const SESSION_COOKIE = 'bili_webui_session'
const DEFAULT_SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000
const MAX_SESSIONS = 200
const LOGIN_WINDOW_MS = 5 * 60 * 1000
const MAX_LOGIN_FAILURES = 10

const STATIC_FILES = Object.freeze({
  '/ui': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/ui/': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/ui/index.html': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/ui/app.js': { file: 'app.js', type: 'text/javascript; charset=utf-8' },
  '/ui/style.css': { file: 'style.css', type: 'text/css; charset=utf-8' },
  '/login': { file: 'login.html', type: 'text/html; charset=utf-8' },
  '/login.html': { file: 'login.html', type: 'text/html; charset=utf-8' },
  '/login.js': { file: 'login.js', type: 'text/javascript; charset=utf-8' },
})

const SECURITY_HEADERS = Object.freeze({
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
})

const isPlainObject = (value) => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function sendJson(res, status, body, headers = {}) {
  if (!res || typeof res.end !== 'function') return
  if (res.headersSent || res.writableEnded) return
  res.statusCode = status
  if (typeof res.setHeader === 'function') {
    res.setHeader('Content-Type', 'application/json; charset=utf-8')
    res.setHeader('Cache-Control', 'no-store')
    for (const [key, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(key, value)
    for (const [key, value] of Object.entries(headers)) res.setHeader(key, value)
  }
  res.end(JSON.stringify(body))
}

function sendText(res, status, text, type, headers = {}) {
  if (!res || typeof res.end !== 'function') return
  if (res.headersSent || res.writableEnded) return
  res.statusCode = status
  if (typeof res.setHeader === 'function') {
    res.setHeader('Content-Type', type)
    res.setHeader('Cache-Control', 'no-store')
    for (const [key, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(key, value)
    for (const [key, value] of Object.entries(headers)) res.setHeader(key, value)
  }
  res.end(text)
}

function sendRedirect(res, location) {
  if (!res || typeof res.end !== 'function') return
  if (res.headersSent || res.writableEnded) return
  res.statusCode = 302
  if (typeof res.setHeader === 'function') {
    res.setHeader('Location', location)
    res.setHeader('Cache-Control', 'no-store')
    for (const [key, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(key, value)
  }
  res.end()
}

function sendBuffer(res, status, buffer, type, headers = {}) {
  if (!res || typeof res.end !== 'function') return
  if (res.headersSent || res.writableEnded) return
  res.statusCode = status
  if (typeof res.setHeader === 'function') {
    res.setHeader('Content-Type', type)
    for (const [key, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(key, value)
    for (const [key, value] of Object.entries(headers)) res.setHeader(key, value)
  }
  res.end(buffer)
}

function drainRequest(req) {
  if (req && typeof req.resume === 'function') {
    try { req.resume() } catch { /* best effort */ }
  }
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    let done = false
    const fail = (code) => {
      if (done) return
      done = true
      const error = new Error(code)
      error.code = code
      reject(error)
    }
    req.on('data', (chunk) => {
      if (done) return
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        fail('body_too_large')
        try { req.resume() } catch { /* ignore */ }
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (done) return
      const raw = Buffer.concat(chunks).toString('utf8').trim()
      if (!raw) { done = true; resolve({}); return }
      let parsed
      try {
        parsed = JSON.parse(raw)
      } catch {
        fail('invalid_json')
        return
      }
      if (!isPlainObject(parsed)) { fail('invalid_body'); return }
      done = true
      resolve(parsed)
    })
    req.on('error', () => fail('read_error'))
  })
}

function toolResultValue(result) {
  if (!result || typeof result !== 'object') return null
  if (isPlainObject(result.structuredContent)) return result.structuredContent
  const first = Array.isArray(result.content) ? result.content[0] : null
  if (first && first.type === 'text' && typeof first.text === 'string') {
    try {
      const parsed = JSON.parse(first.text)
      return isPlainObject(parsed) ? parsed : { ok: true, value: parsed }
    } catch {
      return { ok: !result.isError, text: first.text }
    }
  }
  return { ok: !result.isError }
}

function listReports(outDir, limit = 60) {
  try {
    if (!existsSync(outDir)) return []
    const days = []
    for (const name of readdirSync(outDir)) {
      const m = DAY_FILE_RE.exec(name)
      if (m) days.push(m[1])
    }
    days.sort().reverse()
    return days.slice(0, limit)
  } catch {
    return []
  }
}

function taskSummary(record) {
  if (!isPlainObject(record)) return null
  const trunc = (value, max = 300) => (typeof value === 'string' && value.length > max ? `${value.slice(0, max - 1)}…` : (typeof value === 'string' ? value : ''))
  const err = isPlainObject(record.error)
    ? { code: typeof record.error.code === 'string' ? record.error.code : '', message: trunc(record.error.message) }
    : null
  const result = isPlainObject(record.result) ? record.result : {}
  return {
    taskId: record.task_id,
    state: record.state,
    kind: record.kind,
    trigger: record.trigger,
    stage: record.stage,
    createdAt: record.created_at,
    updatedAt: record.updated_at,
    startedAt: record.started_at,
    finishedAt: record.finished_at,
    error: err,
    summary: typeof result.summary === 'string' ? trunc(result.summary, 400) : null,
    reportRef: typeof result.report_ref === 'string' ? result.report_ref : null,
    usage: isPlainObject(result.usage) ? result.usage : null,
  }
}

/**
 * @param {object} options
 * @param {string} options.token 本地 bearer 令牌（不会写入日志/响应）
 * @param {ReadonlyArray<{name:string, handler:Function}>} options.toolDefinitions
 * @param {string} options.appHome
 * @param {string} [options.memoryDir]
 * @param {object} [options.taskStore]
 * @param {{warn?:Function, error?:Function}} [options.logger]
 */
export function createWebUiHandler({
  token,
  toolDefinitions,
  appHome,
  memoryDir,
  taskStore,
  memoryStore = null,
  stateStore = null,
  logger,
  username = 'admin',
  password = '1234',
  sessionTtlMs = DEFAULT_SESSION_TTL_MS,
} = {}) {
  if (typeof token !== 'string' || token.trim() === '') throw new TypeError('token is required')
  if (typeof username !== 'string' || username.trim() === '' || username.length > 200) {
    throw new TypeError('username must be a non-empty string')
  }
  if (typeof password !== 'string' || password === '' || password.length > 200) {
    throw new TypeError('password must be a non-empty string')
  }
  const webUiUser = username.trim()
  const webUiPass = password
  const sessionTtl = Number.isFinite(sessionTtlMs) && sessionTtlMs > 0 ? Math.trunc(sessionTtlMs) : DEFAULT_SESSION_TTL_MS
  const sessions = new Map()
  const loginFailures = new Map()
  const toolsByName = new Map((Array.isArray(toolDefinitions) ? toolDefinitions : []).map((def) => [def.name, def]))
  const root = typeof appHome === 'string' && appHome.trim() ? path.resolve(appHome) : ''
  const memRoot = typeof memoryDir === 'string' && memoryDir.trim()
    ? path.resolve(memoryDir)
    : (root ? defaultMemoryDir(root) : '')
  const outDir = memRoot ? path.join(evidenceDirOf(memRoot), 'out') : ''

  async function invokeTool(name, args = {}) {
    const def = toolsByName.get(name)
    if (!def || typeof def.handler !== 'function') {
      return { ok: false, error: { code: 'service_unavailable', message: `tool unavailable: ${name}` } }
    }
    try {
      const result = await def.handler(args, {})
      const value = toolResultValue(result)
      return isPlainObject(value) ? value : { ok: false, error: { code: 'invalid_result', message: 'tool returned an invalid result' } }
    } catch {
      return { ok: false, error: { code: 'internal_error', message: 'tool invocation failed' } }
    }
  }

  function parseCookies(req) {
    const header = req?.headers?.cookie
    const out = Object.create(null)
    if (typeof header !== 'string' || !header) return out
    for (const part of header.split(';')) {
      const idx = part.indexOf('=')
      if (idx < 0) continue
      const key = part.slice(0, idx).trim()
      if (!key) continue
      let value = part.slice(idx + 1).trim()
      if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1)
      out[key] = value
    }
    return out
  }

  function getSession(req) {
    const sid = parseCookies(req)[SESSION_COOKIE]
    if (typeof sid !== 'string' || !/^[a-f0-9]{64}$/.test(sid)) return null
    const session = sessions.get(sid)
    if (!session) return null
    if (session.expiresAt <= Date.now()) {
      sessions.delete(sid)
      return null
    }
    return session
  }

  function createSession(user) {
    if (sessions.size >= MAX_SESSIONS) {
      const oldest = sessions.keys().next().value
      if (oldest !== undefined) sessions.delete(oldest)
    }
    const sid = randomBytes(32).toString('hex')
    sessions.set(sid, { username: user, expiresAt: Date.now() + sessionTtl })
    return sid
  }

  function sessionCookieHeader(sid, maxAgeSeconds) {
    return `${SESSION_COOKIE}=${sid}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAgeSeconds}`
  }

  function clientKey(req) {
    const addr = req?.socket?.remoteAddress
    return typeof addr === 'string' && addr ? addr : 'unknown'
  }

  function loginBlocked(key) {
    const entry = loginFailures.get(key)
    if (!entry) return false
    if (entry.resetAt <= Date.now()) {
      loginFailures.delete(key)
      return false
    }
    return entry.count >= MAX_LOGIN_FAILURES
  }

  function recordLoginFailure(key) {
    const now = Date.now()
    const entry = loginFailures.get(key)
    if (!entry || entry.resetAt <= now) {
      loginFailures.set(key, { count: 1, resetAt: now + LOGIN_WINDOW_MS })
    } else {
      entry.count += 1
    }
  }

  function credentialMatches(input, expected) {
    if (typeof input !== 'string' || typeof expected !== 'string') return false
    const a = Buffer.from(input, 'utf8')
    const b = Buffer.from(expected, 'utf8')
    if (a.length !== b.length) return false
    return timingSafeEqual(a, b)
  }

  async function handleLogin(req, res, body) {
    const key = clientKey(req)
    if (loginBlocked(key)) {
      sendJson(res, 429, { ok: false, error: { code: 'too_many_attempts', message: '登录失败次数过多，请稍后再试' } }, { 'Retry-After': '300' })
      return
    }
    const userInput = typeof body.username === 'string' ? body.username.trim() : ''
    const passInput = typeof body.password === 'string' ? body.password : ''
    const userOk = credentialMatches(userInput, webUiUser)
    const passOk = credentialMatches(passInput, webUiPass)
    if (!userOk || !passOk) {
      recordLoginFailure(key)
      sendJson(res, 401, { ok: false, error: { code: 'invalid_credentials', message: '用户名或密码错误' } })
      return
    }
    loginFailures.delete(key)
    const sid = createSession(webUiUser)
    sendJson(res, 200, { ok: true, username: webUiUser }, {
      'Set-Cookie': sessionCookieHeader(sid, Math.floor(sessionTtl / 1000)),
    })
  }

  function handleLogout(req, res) {
    const sid = parseCookies(req)[SESSION_COOKIE]
    if (typeof sid === 'string' && sid) sessions.delete(sid)
    sendJson(res, 200, { ok: true }, {
      'Set-Cookie': sessionCookieHeader('', 0),
    })
  }

  async function handleApi(req, res, pathname, url) {
    const method = String(req.method || 'GET').toUpperCase()

    const requireMethod = (allowed) => {
      if (allowed.includes(method)) return true
      if (res && typeof res.setHeader === 'function' && !res.headersSent) res.setHeader('Allow', allowed.join(', '))
      sendJson(res, 405, { ok: false, error: { code: 'method_not_allowed', message: `allowed: ${allowed.join(', ')}` } })
      drainRequest(req)
      return false
    }

    const readBody = async () => {
      try {
        return await readJsonBody(req)
      } catch (error) {
        const code = error?.code || 'invalid_body'
        sendJson(res, code === 'body_too_large' ? 413 : 400, { ok: false, error: { code, message: 'invalid request body' } })
        return null
      }
    }

    // 登录 / 退出是公开入口：登录在读取请求体后校验账号密码并签发 HttpOnly Cookie。
    if (pathname === '/api/login') {
      if (method !== 'POST') {
        if (typeof res.setHeader === 'function' && !res.headersSent) res.setHeader('Allow', 'POST')
        sendJson(res, 405, { ok: false, error: { code: 'method_not_allowed', message: 'allowed: POST' } })
        drainRequest(req)
        return
      }
      let body
      try {
        body = await readJsonBody(req)
      } catch (error) {
        const code = error?.code || 'invalid_body'
        sendJson(res, code === 'body_too_large' ? 413 : 400, { ok: false, error: { code, message: 'invalid request body' } })
        return
      }
      await handleLogin(req, res, body)
      return
    }
    if (pathname === '/api/logout') {
      if (method !== 'POST') {
        if (typeof res.setHeader === 'function' && !res.headersSent) res.setHeader('Allow', 'POST')
        sendJson(res, 405, { ok: false, error: { code: 'method_not_allowed', message: 'allowed: POST' } })
        drainRequest(req)
        return
      }
      handleLogout(req, res)
      drainRequest(req)
      return
    }

    // 鉴权必须最先执行：在读取请求体之前拒绝未授权请求。
    // 浏览器用 HttpOnly Session Cookie；脚本/测试仍可用本地 bearer 令牌。
    const bearerOk = isAuthorizedRequest(req, token)
    const session = bearerOk ? null : getSession(req)
    if (!bearerOk && !session) {
      const headers = req.headers || {}
      const has = typeof headers.get === 'function' ? Boolean(headers.get('authorization')) : Boolean(headers.authorization ?? headers.Authorization)
      if (has) sendJson(res, 403, { ok: false, error: { code: 'forbidden', message: 'invalid bearer token' } })
      else sendJson(res, 401, { ok: false, error: { code: 'unauthorized', message: 'login required' } }, { 'WWW-Authenticate': 'Bearer realm="awesome-bilibili-bot-webui"' })
      drainRequest(req)
      return
    }

    const query = url.searchParams
    if (pathname === '/api/session') {
      if (!requireMethod(['GET'])) return
      sendJson(res, 200, { ok: true, username: session?.username || 'bearer' })
      return
    }

    try {
      if (pathname === '/api/overview') {
        if (!requireMethod(['GET'])) return
        const [status, selfcheck] = await Promise.all([
          invokeTool('bili_status', {}),
          invokeTool('bili_selfcheck', {}),
        ])
        sendJson(res, 200, { ok: true, status, selfcheck })
        return
      }
      if (pathname === '/api/whoami') {
        if (!requireMethod(['GET'])) return
        sendJson(res, 200, await invokeTool('bili_whoami', {}))
        return
      }
      if (pathname === '/api/login/start') {
        if (!requireMethod(['POST'])) return
        if ((await readBody()) === null) return
        sendJson(res, 200, await invokeTool('bili_login_start', {}))
        return
      }
      if (pathname === '/api/login/poll') {
        if (!requireMethod(['POST'])) return
        const body = await readBody()
        if (body === null) return
        sendJson(res, 200, await invokeTool('bili_login_poll', { key: body.key }))
        return
      }
      if (pathname === '/api/config') {
        if (!requireMethod(['GET', 'POST'])) return
        if (method === 'GET') { sendJson(res, 200, await invokeTool('bili_config_get', {})); return }
        const body = await readBody()
        if (body === null) return
        sendJson(res, 200, await invokeTool('bili_config_update', { patch: body.patch }))
        return
      }
      if (pathname === '/api/run') {
        if (!requireMethod(['POST'])) return
        if ((await readBody()) === null) return
        sendJson(res, 200, await invokeTool('bili_run_start', {}))
        return
      }
      if (pathname === '/api/tasks') {
        if (!requireMethod(['GET'])) return
        const limitRaw = Number(query.get('limit') || 20)
        const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(100, Math.trunc(limitRaw))) : 20
        let items = []
        if (taskStore && typeof taskStore.list === 'function') {
          try {
            items = (taskStore.list({ limit }) || []).map(taskSummary).filter(Boolean)
          } catch {
            items = []
          }
        }
        sendJson(res, 200, { ok: true, count: items.length, items })
        return
      }
      if (pathname === '/api/tasks/cancel') {
        if (!requireMethod(['POST'])) return
        const body = await readBody()
        if (body === null) return
        sendJson(res, 200, await invokeTool('bili_task_cancel', { taskId: body.taskId }))
        return
      }
      if (pathname === '/api/reports') {
        if (!requireMethod(['GET'])) return
        const days = listReports(outDir)
        sendJson(res, 200, { ok: true, count: days.length, items: days })
        return
      }
      if (pathname === '/api/report') {
        if (!requireMethod(['GET'])) return
        const day = query.get('day') || ''
        sendJson(res, 200, await invokeTool('bili_report_get', day ? { day } : {}))
        return
      }
      if (pathname === '/api/report-asset') {
        if (!requireMethod(['GET'])) return
        const name = query.get('name') || ''
        let filePath = null
        if (outDir && COVER_FILE_RE.test(name)) {
          filePath = path.join(outDir, 'covers', name)
        } else if (outDir && FRAME_FILE_RE.test(name)) {
          const [, bvid, fileName] = name.split('/')
          filePath = path.join(outDir, 'frames', bvid, fileName)
        }
        if (!filePath) {
          sendJson(res, 404, { ok: false, error: { code: 'not_found', message: 'asset not found' } })
          return
        }
        let buffer
        try { buffer = readFileSync(filePath) } catch {
          sendJson(res, 404, { ok: false, error: { code: 'not_found', message: 'asset not found' } })
          return
        }
        const ext = name.slice(name.lastIndexOf('.') + 1).toLowerCase()
        const mime = ext === 'png' ? 'image/png' : (ext === 'webp' ? 'image/webp' : 'image/jpeg')
        sendBuffer(res, 200, buffer, mime, { 'Cache-Control': 'private, max-age=3600' })
        return
      }
      if (pathname === '/api/memory/list') {
        if (!requireMethod(['GET'])) return
        if (!memoryStore || typeof memoryStore.listAll !== 'function') {
          sendJson(res, 200, { ok: false, error: { code: 'service_unavailable', message: 'memory store is not available' } })
          return
        }
        const typeParam = (query.get('types') || query.get('type') || '').trim()
        const types = typeParam ? typeParam.split(',').map((x) => x.trim()).filter((x) => ['user', 'semantic', 'episodic', 'procedural', 'persona'].includes(x)) : undefined
        const status = (query.get('status') || 'active').trim()
        const limitRaw = Number(query.get('limit') || 100)
        const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(300, Math.trunc(limitRaw))) : 100
        let items
        try {
          items = memoryStore.listAll({
            ...(types && types.length ? { types } : {}),
            includeCandidates: true,
            includeInactive: true,
          })
        } catch {
          sendJson(res, 200, { ok: false, error: { code: 'memory_list_failed', message: 'failed to list memory' } })
          return
        }
        const matchStatus = (item) => {
          if (status === 'active') return item.status === 'active'
          if (status === 'archived') return item.status === 'archived' || item.status === 'superseded'
          if (status === 'candidate') return item.status === 'candidate'
          return true
        }
        const view = items
          .filter(matchStatus)
          .sort((a, b) => String(b.updated_at || b.created_at || '').localeCompare(String(a.updated_at || a.created_at || '')))
          .slice(0, limit)
          .map((item) => ({
            id: item.id,
            type: item.type,
            content: item.content,
            tags: item.tags || [],
            entities: item.entities || [],
            scope: item.scope || {},
            status: item.status,
            confidence: item.confidence,
            importance: item.importance,
            source: { kind: item.source?.kind || '', trust: item.source?.trust || '', refs: item.source?.refs || [] },
            version: item.version,
            supersedes: item.supersedes || null,
            archived_reason: item.archived_reason || '',
            superseded_by: item.superseded_by || null,
            created_at: item.created_at,
            updated_at: item.updated_at,
          }))
        sendJson(res, 200, { ok: true, count: view.length, items: view })
        return
      }
      if (pathname === '/api/token-stats') {
        if (!requireMethod(['GET'])) return
        const limitRaw = Number(query.get('limit') || 20)
        const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(100, Math.trunc(limitRaw))) : 20
        let tu = null
        if (stateStore && typeof stateStore.readState === 'function') {
          try {
            const st = stateStore.readState()
            if (isPlainObject(st) && isPlainObject(st.tokenUsage)) tu = st.tokenUsage
          } catch { tu = null }
        }
        const num = (value) => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined)
        const pickUsage = (entry) => {
          if (!isPlainObject(entry)) return null
          const out = {
            taskId: typeof entry.taskId === 'string' ? entry.taskId : null,
            trigger: typeof entry.trigger === 'string' ? entry.trigger : '',
            at: typeof entry.at === 'string' ? entry.at : null,
            inputTokens: num(entry.inputTokens) ?? 0,
            outputTokens: num(entry.outputTokens) ?? 0,
            totalTokens: num(entry.totalTokens) ?? 0,
          }
          if (num(entry.cacheHitTokens) !== undefined) out.cacheHitTokens = num(entry.cacheHitTokens)
          if (num(entry.cacheMissTokens) !== undefined) out.cacheMissTokens = num(entry.cacheMissTokens)
          if (num(entry.memoryInputTokens) !== undefined) out.memoryInputTokens = num(entry.memoryInputTokens)
          if (num(entry.memoryOutputTokens) !== undefined) out.memoryOutputTokens = num(entry.memoryOutputTokens)
          if (num(entry.memoryTotalTokens) !== undefined) out.memoryTotalTokens = num(entry.memoryTotalTokens)
          return out
        }
        const today = isPlainObject(tu) ? {
          day: typeof tu.day === 'string' ? tu.day : null,
          rounds: num(tu.rounds) ?? 0,
          inputTokens: num(tu.inputTokens) ?? 0,
          outputTokens: num(tu.outputTokens) ?? 0,
          totalTokens: num(tu.totalTokens) ?? 0,
          ...(num(tu.cacheHitTokens) !== undefined ? { cacheHitTokens: num(tu.cacheHitTokens) } : {}),
          ...(num(tu.cacheMissTokens) !== undefined ? { cacheMissTokens: num(tu.cacheMissTokens) } : {}),
          ...(num(tu.memoryInputTokens) !== undefined ? { memoryInputTokens: num(tu.memoryInputTokens) } : {}),
          ...(num(tu.memoryOutputTokens) !== undefined ? { memoryOutputTokens: num(tu.memoryOutputTokens) } : {}),
          ...(num(tu.memoryTotalTokens) !== undefined ? { memoryTotalTokens: num(tu.memoryTotalTokens) } : {}),
        } : null
        const rawHistory = isPlainObject(tu) && Array.isArray(tu.history) ? tu.history : (isPlainObject(tu?.last) ? [tu.last] : [])
        const history = rawHistory.slice(-limit).reverse().map(pickUsage).filter(Boolean)
        sendJson(res, 200, { ok: true, today, history })
        return
      }
      if (pathname === '/api/persona') {
        if (!requireMethod(['GET'])) return
        const cfgRes = await invokeTool('bili_config_get', {})
        const cfg = cfgRes && cfgRes.ok !== false && isPlainObject(cfgRes.config) ? cfgRes.config : {}
        let memories = []
        if (memoryStore && typeof memoryStore.listAll === 'function') {
          try {
            memories = memoryStore.listAll({ types: ['persona'], includeCandidates: true, includeInactive: true })
              .filter((item) => item && (item.status === 'active' || item.status === 'candidate'))
              .map((item) => ({
                id: item.id,
                type: item.type,
                content: item.content,
                tags: item.tags || [],
                status: item.status,
                confidence: item.confidence,
                importance: item.importance,
                source: { kind: item.source?.kind || '', trust: item.source?.trust || '', refs: item.source?.refs || [] },
                updated_at: item.updated_at,
              }))
          } catch { memories = [] }
        }
        sendJson(res, 200, {
          ok: true,
          personaPrompt: typeof cfg.personaPrompt === 'string' ? cfg.personaPrompt : '',
          personaSource: typeof cfg.personaSource === 'string' ? cfg.personaSource : '',
          memories,
        })
        return
      }
      if (pathname === '/api/memory/stats') {
        if (!requireMethod(['GET'])) return
        sendJson(res, 200, await invokeTool('bili_memory_stats', {}))
        return
      }
      if (pathname === '/api/memory/profile') {
        if (!requireMethod(['GET'])) return
        sendJson(res, 200, await invokeTool('bili_memory_profile', {}))
        return
      }
      if (pathname === '/api/memory/search') {
        if (!requireMethod(['GET'])) return
        const args = {}
        const q = query.get('q')
        if (q) args.query = q
        const limitRaw = Number(query.get('limit') || 20)
        if (Number.isFinite(limitRaw)) args.limit = Math.max(1, Math.min(50, Math.trunc(limitRaw)))
        const type = query.get('type')
        if (type) args.types = [type]
        sendJson(res, 200, await invokeTool('bili_memory_search', args))
        return
      }
      if (pathname === '/api/memory/candidates') {
        if (!requireMethod(['GET'])) return
        const type = query.get('type')
        sendJson(res, 200, await invokeTool('bili_memory_candidates', type ? { type } : {}))
        return
      }
      if (pathname === '/api/memory/snapshots') {
        if (!requireMethod(['GET'])) return
        sendJson(res, 200, await invokeTool('bili_memory_snapshots', {}))
        return
      }
      sendJson(res, 404, { ok: false, error: { code: 'not_found', message: 'unknown api endpoint' } })
    } catch (error) {
      try { logger?.error?.('webui api request failed') } catch { /* ignore */ }
      sendJson(res, 500, { ok: false, error: { code: 'internal_error', message: 'request failed' } })
    }
  }

  function handleStatic(req, res, pathname) {
    const spec = STATIC_FILES[pathname]
    if (!spec) return false
    const method = String(req.method || 'GET').toUpperCase()
    if (method !== 'GET' && method !== 'HEAD') {
      if (typeof res.setHeader === 'function' && !res.headersSent) res.setHeader('Allow', 'GET, HEAD')
      sendText(res, 405, 'method not allowed', 'text/plain; charset=utf-8')
      drainRequest(req)
      return true
    }
    let content
    try {
      content = readFileSync(path.join(WEBUI_DIR, spec.file), 'utf8')
    } catch {
      sendText(res, 404, 'not found', 'text/plain; charset=utf-8')
      return true
    }
    if (typeof res.setHeader === 'function') {
      res.setHeader('Content-Type', spec.type)
      res.setHeader('Cache-Control', 'no-store')
      for (const [key, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(key, value)
    }
    res.statusCode = 200
    res.end(method === 'HEAD' ? undefined : content)
    return true
  }

  return function handleWebUiRequest(req, res) {
    let url
    try {
      url = new URL(req?.url || '/', 'http://127.0.0.1')
    } catch {
      return false
    }
    const pathname = url.pathname
    const method = String(req.method || 'GET').toUpperCase()
    if (pathname === '/favicon.ico') {
      res.statusCode = 204
      if (typeof res.end === 'function') res.end()
      return true
    }
    if (pathname === '/') {
      if (method !== 'GET' && method !== 'HEAD') {
        sendText(res, 405, 'method not allowed', 'text/plain; charset=utf-8')
        drainRequest(req)
        return true
      }
      sendRedirect(res, getSession(req) ? '/ui' : '/login')
      return true
    }
    if (pathname.startsWith('/api/')) {
      handleApi(req, res, pathname, url).catch(() => {
        if (!res.headersSent && !res.writableEnded) sendJson(res, 500, { ok: false, error: { code: 'internal_error', message: 'request failed' } })
      })
      return true
    }
    if (pathname === '/login' || pathname === '/login.html') {
      if (method !== 'GET' && method !== 'HEAD') {
        if (typeof res.setHeader === 'function' && !res.headersSent) res.setHeader('Allow', 'GET, HEAD')
        sendText(res, 405, 'method not allowed', 'text/plain; charset=utf-8')
        drainRequest(req)
        return true
      }
      if (getSession(req)) { sendRedirect(res, '/ui'); return true }
      handleStatic(req, res, pathname)
      return true
    }
    const pagePaths = new Set(['/ui', '/ui/', '/ui/index.html'])
    if (pagePaths.has(pathname)) {
      if (method !== 'GET' && method !== 'HEAD') {
        if (typeof res.setHeader === 'function' && !res.headersSent) res.setHeader('Allow', 'GET, HEAD')
        sendText(res, 405, 'method not allowed', 'text/plain; charset=utf-8')
        drainRequest(req)
        return true
      }
      const authed = Boolean(getSession(req)) || isAuthorizedRequest(req, token)
      if (!authed) {
        const next = encodeURIComponent(pathname === '/ui/' ? '/ui/' : '/ui')
        sendRedirect(res, `/login?next=${next}`)
        return true
      }
      handleStatic(req, res, '/ui')
      return true
    }
    if (pathname.startsWith('/ui/')) {
      if (handleStatic(req, res, pathname)) return true
      sendText(res, 404, 'not found', 'text/plain; charset=utf-8')
      return true
    }
    if (STATIC_FILES[pathname]) {
      handleStatic(req, res, pathname)
      return true
    }
    return false
  }
}

export default createWebUiHandler
