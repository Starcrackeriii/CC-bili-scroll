/**
 * lib/local-auth.mjs —— 本地 MCP HTTP 的 bearer 令牌与常数时间校验
 * ============================================================================
 * 令牌位置：<appHome>/secrets/local-token
 *   · 首次生成 32 字节加密随机数（hex，64 字符），落盘后跨重启复用；
 *   · POSIX 上目录收紧到 0700、文件收紧到 0600（已存在的宽松权限也会被收紧）；
 *   · Windows 上跳过 chmod（POSIX 模式位不适用），不因此报错；
 *   · 位置固定，不接受调用方提供的路径片段；逐段检查符号链接逃逸；
 *   · 持久化内容不是合法令牌（空 / 过短 / 含空白）时重新生成并原子替换；
 *   · 抛出的错误一律脱敏：只带错误码，不带令牌内容，也不挂 cause。
 *
 * HTTP 鉴权：只接受 `Authorization: Bearer <token>`；缺失、格式不对或令牌不匹配
 * 一律返回 false（调用方应在解析任何 MCP/JSON 请求体之前拒绝）。
 * 比较使用 crypto.timingSafeEqual（等长 UTF-8 缓冲区）。
 *
 * loadOrCreateLocalToken({ appHome, randomBytes, fsImpl }) -> string
 * verifyBearerToken(header, expected) -> boolean
 * isAuthorizedRequest(request, expected) -> boolean
 * ============================================================================
 */
import * as nodeFs from 'node:fs'
import { randomBytes as nodeRandomBytes, timingSafeEqual } from 'node:crypto'
import path from 'node:path'

const SECRETS_DIR = 'secrets'
const TOKEN_FILE = 'local-token'
const TOKEN_BYTES = 32
const TOKEN_RE = /^[A-Za-z0-9._~+/=-]{16,}$/
const BEARER_RE = /^Bearer[ \t]+(\S+)$/i

// 只透传常见 errno 码，避免调用方/文件系统抛出的任意 code 字段夹带令牌。
const SAFE_ERROR_CODES = new Set([
  'EACCES', 'EBUSY', 'EEXIST', 'EIO', 'EISDIR', 'ELOOP', 'EMFILE', 'ENAMETOOLONG',
  'ENFILE', 'ENOENT', 'ENOSPC', 'ENOTDIR', 'ENOTSUP', 'EOPNOTSUPP', 'EPERM', 'EROFS', 'EXDEV',
])

function safeErrorCode(err) {
  return typeof err?.code === 'string' && SAFE_ERROR_CODES.has(err.code) ? err.code : null
}

function isWithin(root, candidate) {
  const rel = path.relative(root, candidate)
  if (rel === '') return true
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
}

function assertAppHome(appHome) {
  if (typeof appHome !== 'string' || appHome.trim() === '') {
    throw new TypeError('appHome must be a non-empty string')
  }
  if (appHome.includes('\0')) throw new TypeError('appHome contains an invalid character')
  return path.resolve(appHome)
}

function targetPath(home, ...segments) {
  const file = path.resolve(home, ...segments)
  if (file === home || !isWithin(home, file)) throw new Error('path escapes appHome')
  return file
}

/** 脱敏包装：只保留白名单错误码，绝不带原始 message（可能含令牌）或 cause。 */
function redactFsError(message, err) {
  const code = safeErrorCode(err)
  const wrapped = new Error(`${message}${code ? ` (${code})` : ''}`)
  if (code) wrapped.code = code
  return wrapped
}

function fsCall(fs, message, fn) {
  try {
    return fn()
  } catch (err) {
    throw redactFsError(message, err)
  }
}

/** 逐段检查符号链接逃逸（与 state-store 规则一致；appHome 本身允许是链接）。 */
function ensureNoEscape(fs, home, file) {
  if (file === home || !isWithin(home, file)) throw new Error('path escapes appHome')
  let rootReal
  try {
    rootReal = fs.realpathSync(home)
  } catch (err) {
    if (err?.code === 'ENOENT') return
    throw redactFsError('failed to inspect local token path', err)
  }
  const segments = path.relative(home, file).split(path.sep).filter(Boolean)
  let cur = home
  for (const segment of segments) {
    cur = path.join(cur, segment)
    let stat
    try {
      stat = fs.lstatSync(cur)
    } catch (err) {
      if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') break
      throw redactFsError('failed to inspect local token path', err)
    }
    if (stat.isSymbolicLink()) {
      let real
      try {
        real = fs.realpathSync(cur)
      } catch {
        throw new Error('path escapes appHome')
      }
      if (!isWithin(rootReal, real)) throw new Error('path escapes appHome')
    }
  }
}

function cleanToken(raw) {
  if (typeof raw !== 'string') return null
  const value = raw.trim()
  if (!TOKEN_RE.test(value)) return null
  return value
}

function generateToken(randomBytes) {
  let bytes
  try {
    bytes = randomBytes(TOKEN_BYTES)
  } catch {
    throw new Error('failed to generate local token')
  }
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < TOKEN_BYTES) {
    throw new Error('failed to generate local token: insufficient entropy')
  }
  const token = Buffer.from(bytes).toString('hex')
  if (!TOKEN_RE.test(token)) throw new Error('failed to generate local token')
  return token
}

function tempPath(tokenPath) {
  return `${tokenPath}.${process.pid}.${nodeRandomBytes(6).toString('hex')}.tmp`
}

function readTokenIfExists(fs, home, tokenPath) {
  ensureNoEscape(fs, home, tokenPath)
  let stat
  try {
    stat = fs.lstatSync(tokenPath)
  } catch (err) {
    if (err?.code === 'ENOENT') return null
    throw redactFsError('failed to read local token', err)
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error('local token path is not a regular file')
  }
  try {
    return fs.readFileSync(tokenPath, 'utf8')
  } catch (err) {
    if (err?.code === 'ENOENT') return null
    throw redactFsError('failed to read local token', err)
  }
}

/** 独占创建：先写 0600 临时文件再硬链接到目标；已存在返回 'exists'。 */
function createTokenExclusive(fs, tokenPath, token) {
  const tmp = tempPath(tokenPath)
  const body = token + '\n'
  try {
    fs.writeFileSync(tmp, body, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    try {
      fs.linkSync(tmp, tokenPath)
      return 'created'
    } catch (err) {
      if (err?.code === 'EEXIST') return 'exists'
      // 不支持硬链接的文件系统：退回独占写（仍由 'wx' 做原子判定）
      try {
        fs.writeFileSync(tokenPath, body, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
        return 'created'
      } catch (err2) {
        if (err2?.code === 'EEXIST') return 'exists'
        throw err2
      }
    }
  } catch (err) {
    throw redactFsError('failed to create local token', err)
  } finally {
    try { fs.rmSync(tmp, { force: true }) } catch { /* 清理尽力而为 */ }
  }
}

/** 已有文件内容非法时：写临时文件再 rename 原子替换。 */
function replaceToken(fs, tokenPath, token) {
  const tmp = tempPath(tokenPath)
  try {
    fs.writeFileSync(tmp, token + '\n', { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    fs.renameSync(tmp, tokenPath)
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }) } catch { /* 清理尽力而为 */ }
    throw redactFsError('failed to replace local token', err)
  }
}

function hardenPermissions(fs, secretsDir, tokenPath) {
  if (process.platform === 'win32') return
  try {
    fs.chmodSync(secretsDir, 0o700)
  } catch (err) {
    throw redactFsError('failed to secure local token directory', err)
  }
  try {
    fs.chmodSync(tokenPath, 0o600)
  } catch (err) {
    throw redactFsError('failed to secure local token file', err)
  }
}

/**
 * 读取已持久化的本地令牌；不存在/不合法时生成新的并落盘。
 * 返回令牌字符串（供 daemon/stdio bridge 内部使用，不要交给 MCP 工具或日志）。
 */
export function loadOrCreateLocalToken({ appHome, randomBytes, fsImpl } = {}) {
  const home = assertAppHome(appHome)
  const fs = fsImpl ? { ...nodeFs, ...fsImpl } : nodeFs
  const gen = typeof randomBytes === 'function' ? randomBytes : nodeRandomBytes

  const secretsDir = targetPath(home, SECRETS_DIR)
  const tokenPath = targetPath(home, SECRETS_DIR, TOKEN_FILE)

  fsCall(fs, 'failed to prepare local token directory', () => {
    fs.mkdirSync(secretsDir, { recursive: true, mode: 0o700 })
  })
  ensureNoEscape(fs, home, secretsDir)
  ensureNoEscape(fs, home, tokenPath)

  const existing = readTokenIfExists(fs, home, tokenPath)
  if (existing !== null) {
    const cleaned = cleanToken(existing)
    if (cleaned) {
      hardenPermissions(fs, secretsDir, tokenPath)
      return cleaned
    }
    const token = generateToken(gen)
    replaceToken(fs, tokenPath, token)
    hardenPermissions(fs, secretsDir, tokenPath)
    return token
  }

  const token = generateToken(gen)
  const outcome = createTokenExclusive(fs, tokenPath, token)
  if (outcome === 'exists') {
    // 另一个进程抢先创建：以磁盘上那份为准
    const racedRaw = readTokenIfExists(fs, home, tokenPath)
    const raced = racedRaw !== null ? cleanToken(racedRaw) : null
    if (raced) {
      hardenPermissions(fs, secretsDir, tokenPath)
      return raced
    }
    replaceToken(fs, tokenPath, token)
  }
  hardenPermissions(fs, secretsDir, tokenPath)
  return token
}

/** 常数时间字符串比较（等长 UTF-8 缓冲区用 timingSafeEqual）。 */
export function constantTimeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false
  const left = Buffer.from(a, 'utf8')
  const right = Buffer.from(b, 'utf8')
  if (left.length !== right.length) return false
  return timingSafeEqual(left, right)
}

/** 从 Authorization 头提取 bearer 令牌；格式不合法返回 null。 */
export function extractBearerToken(header) {
  if (typeof header !== 'string') return null
  const match = BEARER_RE.exec(header.trim())
  return match ? match[1] : null
}

/** 校验 `Authorization: Bearer <token>`；任何缺失/畸形/不匹配都返回 false。 */
export function verifyBearerToken(header, expected) {
  if (typeof expected !== 'string' || expected.length === 0) return false
  const candidate = extractBearerToken(header)
  if (candidate === null) return false
  return constantTimeEqual(candidate, expected)
}

/** 直接从 Node http.IncomingMessage 或 Fetch Request 风格的 headers 取 Authorization。 */
export function isAuthorizedRequest(request, expected) {
  if (!request || typeof request !== 'object') return false
  if (typeof expected !== 'string' || expected.length === 0) return false
  const headers = request.headers
  if (!headers || typeof headers !== 'object') return false
  let header = null
  if (typeof headers.get === 'function') {
    try {
      header = headers.get('authorization')
    } catch {
      return false
    }
  } else {
    header = headers.authorization ?? headers.Authorization ?? null
  }
  return verifyBearerToken(header, expected)
}
