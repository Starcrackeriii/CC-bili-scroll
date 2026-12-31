/**
 * lib/updater.mjs —— 固定来源的版本检查（不下载、不安装、不执行升级）
 * ============================================================================
 * 契约：
 *   createUpdater({ currentVersion, fetchImpl = globalThis.fetch, timeoutMs = 8000 })
 *     -> { check() -> Promise<{ ok, current, latest, hasNew, source, error? }> }
 *
 * 安全边界：
 *   · 只查询固定的仓库 `Starcrackeriii/awesome-bilibili-bot` 的 GitHub latest release；
 *     createUpdater / check 都不接受 URL、仓库名或下载地址覆盖。
 *   · 请求带 8 秒超时（AbortSignal + 计时兜底，即使 fetchImpl 忽略 signal 也会结束）。
 *   · 网络 / HTTP / 超时 / 响应格式 / release tag 异常一律返回结构化错误，不抛异常。
 *   · 只做一次 GET + 解析 tag_name；从不下载资产、不调用子进程、不执行升级。
 * ============================================================================
 */

export const UPDATE_REPOSITORY = 'Starcrackeriii/awesome-bilibili-bot'
export const LATEST_RELEASE_URL = `https://api.github.com/repos/${UPDATE_REPOSITORY}/releases/latest`
export const UPDATE_TIMEOUT_MS = 8000

const USER_AGENT = 'awesome-bilibili-bot-updater'
const VERSION_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z][0-9A-Za-z.-]*))?$/
const MAX_ERROR_CHARS = 300

const isPlainObject = (value) => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function sanitizeErrorText(error, fallback = 'unknown error') {
  let raw
  if (typeof error === 'string') raw = error
  else if (error instanceof Error) raw = error.message || error.name
  else if (isPlainObject(error) && typeof error.message === 'string') raw = error.message
  else if (error === undefined || error === null) raw = fallback
  else raw = String(error)
  const cleaned = raw
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 [REDACTED]')
    .replace(/\b(?:sk|rk|pk)[-_][A-Za-z0-9._-]{4,}\b/gi, '[REDACTED]')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  const text = cleaned || fallback
  return text.length <= MAX_ERROR_CHARS ? text : text.slice(0, MAX_ERROR_CHARS - 1) + '…'
}

function normalizeVersion(raw) {
  if (typeof raw !== 'string') return null
  const text = raw.trim().replace(/^v/i, '')
  if (!VERSION_RE.test(text)) return null
  return text
}

function parseVersion(version) {
  const match = VERSION_RE.exec(version)
  if (!match) return null
  return {
    core: [Number(match[1]), Number(match[2]), Number(match[3])],
    pre: match[4] === undefined ? null : match[4],
  }
}

function comparePrerelease(a, b) {
  const left = a.split('.')
  const right = b.split('.')
  const length = Math.max(left.length, right.length)
  for (let i = 0; i < length; i++) {
    const x = left[i]
    const y = right[i]
    if (x === undefined) return -1
    if (y === undefined) return 1
    const xNum = /^\d+$/.test(x)
    const yNum = /^\d+$/.test(y)
    if (xNum && yNum) {
      const diff = Number(x) - Number(y)
      if (diff !== 0) return diff < 0 ? -1 : 1
    } else if (xNum !== yNum) {
      return xNum ? -1 : 1
    } else if (x !== y) {
      return x < y ? -1 : 1
    }
  }
  return 0
}

function compareVersions(a, b) {
  const pa = parseVersion(a)
  const pb = parseVersion(b)
  if (!pa || !pb) return 0
  for (let i = 0; i < 3; i++) {
    if (pa.core[i] !== pb.core[i]) return pa.core[i] < pb.core[i] ? -1 : 1
  }
  if (pa.pre === null && pb.pre === null) return 0
  if (pa.pre === null) return 1    // 正式版 > 同号预发布版
  if (pb.pre === null) return -1
  return comparePrerelease(pa.pre, pb.pre)
}

function failure(current, code, message, extra = {}) {
  return {
    ok: false,
    current,
    latest: '',
    hasNew: false,
    source: 'github',
    error: { code, message: sanitizeErrorText(message), ...extra },
  }
}

/**
 * @param {object} options
 * @param {string} options.currentVersion 当前安装版本（可带 v 前缀）
 * @param {Function} [options.fetchImpl] 注入的 fetch 实现（仅测试/宿主用）
 * @param {number} [options.timeoutMs] 仅用于测试覆盖默认 8 秒超时
 */
export function createUpdater({
  currentVersion,
  fetchImpl = globalThis.fetch,
  timeoutMs = UPDATE_TIMEOUT_MS,
} = {}) {
  const current = normalizeVersion(currentVersion)

  async function check() {
    if (!current) return failure('', 'invalid_version', 'currentVersion is not a valid semantic version')
    if (typeof fetchImpl !== 'function') return failure(current, 'unavailable', 'fetch implementation is not available')
    const timeout = typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0
      ? timeoutMs
      : UPDATE_TIMEOUT_MS

    const controller = new AbortController()
    let timer = null
    let timedOut = false

    const timeoutPromise = new Promise((_resolve, reject) => {
      timer = setTimeout(() => {
        timedOut = true
        try { controller.abort() } catch { /* ignore */ }
        const err = new Error(`update check timed out after ${timeout}ms`)
        err.code = 'TIMEOUT'
        reject(err)
      }, timeout)
    })

    try {
      let response
      try {
        response = await Promise.race([
          Promise.resolve().then(() => fetchImpl(LATEST_RELEASE_URL, {
            method: 'GET',
            headers: {
              'user-agent': USER_AGENT,
              accept: 'application/vnd.github+json',
            },
            signal: controller.signal,
          })),
          timeoutPromise,
        ])
      } catch (error) {
        if (timedOut || error?.code === 'TIMEOUT' || error?.name === 'TimeoutError' || error?.name === 'AbortError') {
          return failure(current, 'timeout', `update check timed out after ${timeout}ms`)
        }
        return failure(current, 'network', error)
      }

      if (!response || typeof response !== 'object') {
        return failure(current, 'invalid_response', 'release endpoint returned an invalid response')
      }
      if (response.ok === false) {
        const status = Number.isFinite(Number(response.status)) ? Number(response.status) : 0
        return failure(current, 'http_error', `release endpoint returned HTTP ${status || 'error'}`, { status })
      }

      let body
      try {
        body = await Promise.race([
          Promise.resolve().then(() => response.json()),
          timeoutPromise,
        ])
      } catch (error) {
        if (timedOut || error?.code === 'TIMEOUT') {
          return failure(current, 'timeout', `update check timed out after ${timeout}ms`)
        }
        return failure(current, 'invalid_response', error || 'release payload is not valid JSON')
      }

      if (!isPlainObject(body)) {
        return failure(current, 'invalid_release', 'release payload is not an object')
      }
      const latest = normalizeVersion(body.tag_name)
      if (!latest) {
        return failure(current, 'invalid_release', 'release tag is missing or malformed')
      }

      return {
        ok: true,
        current,
        latest,
        hasNew: compareVersions(latest, current) > 0,
        source: 'github',
      }
    } finally {
      if (timer !== null) clearTimeout(timer)
    }
  }

  return Object.freeze({ check })
}

export default createUpdater
