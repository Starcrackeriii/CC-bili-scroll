/**
 * lib/webui.mjs —— 内置 WebUI 管理页面（静态页面 + 受 bearer 保护的 JSON API）
 * ============================================================================
 * 挂载在 daemon 同一个 HTTP 端口上：
 *   · GET /ui                → 管理页面（不需要令牌；页面本身不含任何密钥/数据）
 *   · GET /ui/app.js|style.css → 静态资源（固定白名单，不接受路径片段）
 *   · /api/*                 → 管理 API，必须携带 Authorization: Bearer <local-token>
 *
 * 安全边界：
 *   · /api/* 在解析请求体前先校验本地 bearer 令牌（与 MCP HTTP 共用 local-auth）；
 *     缺失 401，不匹配 403；浏览器通过页面输入令牌后以 header 发送，不放在 URL 里。
 *   · 所有写/读操作复用 lib/mcp-tool-definitions.mjs 的工具定义（参数校验、授权闸门、
 *     脱敏规则与 MCP 调用完全一致），本模块不另写业务规则。
 *   · 报告目录只按固定相对路径列出 YYYY-MM-DD.md 文件名，不接受任意路径。
 *   · 响应统一 no-store + 安全响应头；错误只返回固定文案，不泄露令牌/凭证。
 * ============================================================================
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { isAuthorizedRequest } from './local-auth.mjs'
import { defaultMemoryDir, evidenceDirOf } from './memory-layout.mjs'

const WEBUI_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'webui')
const MAX_BODY_BYTES = 256 * 1024
const DAY_FILE_RE = /^(\d{4}-\d{2}-\d{2})\.md$/

const STATIC_FILES = Object.freeze({
  '/ui': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/ui/': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/ui/index.html': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/ui/app.js': { file: 'app.js', type: 'text/javascript; charset=utf-8' },
  '/ui/style.css': { file: 'style.css', type: 'text/css; charset=utf-8' },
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
export function createWebUiHandler({ token, toolDefinitions, appHome, memoryDir, taskStore, logger } = {}) {
  if (typeof token !== 'string' || token.trim() === '') throw new TypeError('token is required')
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

  async function handleApi(req, res, pathname, url) {
    // 鉴权最先执行：在读取请求体之前拒绝未授权请求。
    if (!isAuthorizedRequest(req, token)) {
      const headers = req.headers || {}
      const has = typeof headers.get === 'function' ? Boolean(headers.get('authorization')) : Boolean(headers.authorization ?? headers.Authorization)
      if (has) sendJson(res, 403, { ok: false, error: { code: 'forbidden', message: 'invalid bearer token' } })
      else sendJson(res, 401, { ok: false, error: { code: 'unauthorized', message: 'missing bearer token' } }, { 'WWW-Authenticate': 'Bearer realm="awesome-bilibili-bot-webui"' })
      drainRequest(req)
      return
    }

    const method = String(req.method || 'GET').toUpperCase()
    const query = url.searchParams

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
      if (pathname === '/api/memory/review') {
        if (!requireMethod(['POST'])) return
        const body = await readBody()
        if (body === null) return
        const args = { id: body.id, decision: body.decision }
        if (body.note !== undefined) args.note = body.note
        sendJson(res, 200, await invokeTool('bili_memory_review', args))
        return
      }
      if (pathname === '/api/memory/snapshots') {
        if (!requireMethod(['GET'])) return
        sendJson(res, 200, await invokeTool('bili_memory_snapshots', {}))
        return
      }
      if (pathname === '/api/memory/snapshot') {
        if (!requireMethod(['POST'])) return
        if ((await readBody()) === null) return
        sendJson(res, 200, await invokeTool('bili_memory_snapshot', {}))
        return
      }
      if (pathname === '/api/memory/rollback') {
        if (!requireMethod(['POST'])) return
        const body = await readBody()
        if (body === null) return
        sendJson(res, 200, await invokeTool('bili_memory_rollback', { snapshot: body.snapshot }))
        return
      }
      if (pathname === '/api/memory/consolidate') {
        if (!requireMethod(['POST'])) return
        const body = await readBody()
        if (body === null) return
        sendJson(res, 200, await invokeTool('bili_memory_consolidate', { force: true, dry_run: body.dry_run === true }))
        return
      }
      if (pathname === '/api/triple') {
        if (!requireMethod(['POST'])) return
        const body = await readBody()
        if (body === null) return
        sendJson(res, 200, await invokeTool('bili_triple', { bvid: body.bvid }))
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
    if (pathname === '/' || pathname === '/favicon.ico') {
      const method = String(req.method || 'GET').toUpperCase()
      if (pathname === '/' && (method === 'GET' || method === 'HEAD')) {
        if (typeof res.setHeader === 'function') {
          res.statusCode = 302
          res.setHeader('Location', '/ui')
          res.setHeader('Cache-Control', 'no-store')
          for (const [key, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(key, value)
        }
        res.end()
        return true
      }
      if (pathname === '/favicon.ico') {
        res.statusCode = 204
        if (typeof res.end === 'function') res.end()
        return true
      }
    }
    if (!pathname.startsWith('/ui') && !pathname.startsWith('/api/')) return false
    if (pathname.startsWith('/api/')) {
      handleApi(req, res, pathname, url).catch(() => {
        if (!res.headersSent && !res.writableEnded) sendJson(res, 500, { ok: false, error: { code: 'internal_error', message: 'request failed' } })
      })
      return true
    }
    if (pathname === '/ui' || pathname.startsWith('/ui/')) {
      if (handleStatic(req, res, pathname)) return true
      sendText(res, 404, 'not found', 'text/plain; charset=utf-8')
      return true
    }
    return false
  }
}

export default createWebUiHandler
