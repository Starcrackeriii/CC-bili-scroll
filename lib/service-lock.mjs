/**
 * lib/service-lock.mjs —— 常驻 daemon 的跨进程单实例锁
 * ============================================================================
 * 固定位置：<appHome>/state/service.lock（JSON：{ pid, startedAt, token }）。
 *
 * 获取规则（先看 PID 存活，再看锁龄）：
 *   · 无锁 / 锁文件损坏（半截 JSON、字段不合法）⇒ 视为崩溃残留，回收后重建；
 *   · 持有者 PID 确认存活 ⇒ 视为有效锁，本次返回 acquired=false，不抢占
 *     （即使时间戳很旧 —— 常驻 daemon 可以连续运行很多天）；
 *   · 持有者 PID 确认已退出 ⇒ 回收（无论锁龄）；
 *   · 无法确认 PID 存活（注入的探针返回 undefined 或抛错）⇒ 用锁龄兜底：
 *     超过 STALE_LOCK_AGE_MS 才回收，较新的锁保守保留。
 *
 * 原子性：先用「同目录临时文件 + link」独占创建（EEXIST 即冲突；硬链接不可用时
 *         退回 writeFileSync flag='wx'），所以锁文件一旦可见就是完整内容。
 *         回收旧锁前会再次读取并确认内容没变，避免删掉别人刚建的新锁。
 *
 * 释放：release() 幂等；只有锁文件里的 pid + startedAt + token 与本次获取完全一致
 *       才会删除 —— 不会误删接管后的其他持有者的锁。
 *
 * 可注入 pid / now / isPidAlive，方便确定性测试；默认用 process.kill(pid, 0)。
 * ============================================================================
 */
import { randomBytes } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'

const LOCK_DIR = 'state'
const LOCK_FILE = 'service.lock'

/** 无法确认持有者存活时，锁龄超过它就按崩溃残留回收。 */
export const STALE_LOCK_AGE_MS = 24 * 60 * 60 * 1000

const MAX_ATTEMPTS = 3

// 只透传常见 errno 码，避免任意 code 字段夹带额外内容。
const SAFE_ERROR_CODES = new Set([
  'EACCES', 'EBUSY', 'EEXIST', 'EIO', 'EISDIR', 'ELOOP', 'EMFILE', 'ENAMETOOLONG',
  'ENFILE', 'ENOENT', 'ENOSPC', 'ENOTDIR', 'ENOTSUP', 'EOPNOTSUPP', 'EPERM', 'EROFS', 'EXDEV',
])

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

/**
 * 路径逃逸防护：逐段检查相对路径上的符号链接，指向 appHome 之外的拒绝。
 * 与 state-store 的规则一致（坏链接也拒绝，避免借链接绕路）。
 */
function ensureNoEscape(home, file) {
  if (file === home || !isWithin(home, file)) throw new Error('path escapes appHome')
  if (!existsSync(home)) return
  let rootReal
  try {
    rootReal = realpathSync(home)
  } catch {
    return
  }
  const segments = path.relative(home, file).split(path.sep).filter(Boolean)
  let cur = home
  for (const segment of segments) {
    cur = path.join(cur, segment)
    let stat
    try {
      stat = lstatSync(cur)
    } catch (err) {
      if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') break
      throw err
    }
    if (stat.isSymbolicLink()) {
      let real
      try {
        real = realpathSync(cur)
      } catch {
        throw new Error('path escapes appHome')
      }
      if (!isWithin(rootReal, real)) throw new Error('path escapes appHome')
    }
  }
}

function sanitizeError(message, err) {
  const code = typeof err?.code === 'string' && SAFE_ERROR_CODES.has(err.code) ? err.code : null
  const wrapped = new Error(`${message}${code ? ` (${code})` : ''}`)
  if (code) wrapped.code = code
  return wrapped
}

function readClock(now) {
  let raw
  try {
    raw = typeof now === 'function' ? now() : now
  } catch {
    throw new Error('clock threw while reading the current time')
  }
  const ms = raw instanceof Date ? raw.getTime() : Number(raw)
  if (!Number.isFinite(ms)) throw new Error('clock returned an invalid time')
  return Math.trunc(ms)
}

/** 默认 PID 探针：只发信号 0（不打扰目标进程），ESRCH 才算不存在。 */
export function defaultIsPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    if (err?.code === 'EPERM') return true // 进程存在，只是没权限发信号
    if (err?.code === 'ESRCH') return false
    return true // 其他错误保守当作存活
  }
}

/** 返回 true / false / null（无法确认）。 */
function probePid(isPidAlive, pid) {
  const probe = typeof isPidAlive === 'function' ? isPidAlive : defaultIsPidAlive
  try {
    const result = probe(pid)
    if (result === true) return true
    if (result === false) return false
    return null
  } catch {
    return null
  }
}

function parseRecord(raw) {
  let value
  try {
    value = JSON.parse(raw)
  } catch {
    return null
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  if (!Number.isInteger(value.pid) || value.pid <= 0) return null
  if (typeof value.startedAt !== 'number' || !Number.isFinite(value.startedAt)) return null
  if (typeof value.token !== 'string' || value.token === '') return null
  return { pid: value.pid, startedAt: value.startedAt, token: value.token }
}

function sameOwner(a, b) {
  return Boolean(a && b)
    && a.pid === b.pid
    && a.startedAt === b.startedAt
    && a.token === b.token
}

function isStale(record, nowMs, maxAgeMs, isPidAlive) {
  const alive = probePid(isPidAlive, record.pid)
  if (alive === true) return false
  if (alive === false) return true
  // 无法确认存活：只有锁龄明确超过阈值才回收，较新的锁保守保留。
  return nowMs - record.startedAt > maxAgeMs
}

function serializeOwner(owner) {
  return JSON.stringify(owner, null, 2) + '\n'
}

function ensureLockPath(home, file) {
  try {
    ensureNoEscape(home, file)
  } catch (err) {
    if (err?.message === 'path escapes appHome') throw err
    throw sanitizeError('failed to inspect lock path', err)
  }
}

function readLockRaw(home, lockPath) {
  ensureLockPath(home, lockPath)
  try {
    return readFileSync(lockPath, 'utf8')
  } catch (err) {
    if (err?.code === 'ENOENT') return null
    throw sanitizeError('failed to read service lock', err)
  }
}

function tryCreateLock(home, lockPath, owner, body) {
  ensureLockPath(home, lockPath)
  const tmp = `${lockPath}.${process.pid}.${owner.token}.tmp`
  let tmpWritten = false
  try {
    writeFileSync(tmp, body, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    tmpWritten = true
    try {
      linkSync(tmp, lockPath)
      return 'created'
    } catch (err) {
      if (err?.code === 'EEXIST') return 'exists'
      // 某些文件系统不支持硬链接：退回独占写（flag='wx' 仍是原子的创建判定）
      try {
        writeFileSync(lockPath, body, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
        return 'created'
      } catch (err2) {
        if (err2?.code === 'EEXIST') return 'exists'
        throw err2
      }
    }
  } catch (err) {
    throw sanitizeError('failed to create service lock', err)
  } finally {
    if (tmpWritten || existsSync(tmp)) {
      try { rmSync(tmp, { force: true }) } catch { /* 清理尽力而为 */ }
    }
  }
}

function buildRelease(home, lockPath, owner) {
  let released = false
  return () => {
    if (released) return false
    let raw
    try {
      raw = readLockRaw(home, lockPath)
    } catch {
      return false
    }
    if (raw === null) {
      released = true
      return false
    }
    const current = parseRecord(raw)
    if (!current || !sameOwner(current, owner)) {
      // 锁已经不属于本次获取：绝不删别人的锁
      released = true
      return false
    }
    try {
      unlinkSync(lockPath)
    } catch (err) {
      if (err?.code === 'ENOENT') {
        released = true
        return false
      }
      throw sanitizeError('failed to release service lock', err)
    }
    released = true
    return true
  }
}

/**
 * 尝试取得单实例锁。
 * @returns {{ acquired: boolean, release: () => boolean, owner: {pid:number,startedAt:number,token:string}|null }}
 */
export function acquireServiceLock({
  appHome,
  pid = process.pid,
  now = Date.now,
  isPidAlive,
  maxAgeMs = STALE_LOCK_AGE_MS,
} = {}) {
  const home = assertAppHome(appHome)
  if (!Number.isInteger(pid) || pid <= 0) throw new TypeError('pid must be a positive integer')
  if (typeof maxAgeMs !== 'number' || !Number.isFinite(maxAgeMs) || maxAgeMs < 0) {
    throw new TypeError('maxAgeMs must be a non-negative finite number')
  }
  const nowMs = readClock(now)

  const stateDir = targetPath(home, LOCK_DIR)
  const lockPath = targetPath(home, LOCK_DIR, LOCK_FILE)

  try {
    mkdirSync(stateDir, { recursive: true })
  } catch (err) {
    throw sanitizeError('failed to prepare lock directory', err)
  }
  ensureLockPath(home, stateDir)
  ensureLockPath(home, lockPath)

  const owner = Object.freeze({
    pid,
    startedAt: nowMs,
    token: randomBytes(16).toString('hex'),
  })
  const body = serializeOwner(owner)
  const noopRelease = () => false

  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const outcome = tryCreateLock(home, lockPath, owner, body)
    if (outcome === 'created') {
      if (process.platform !== 'win32') {
        try { chmodSync(lockPath, 0o600) } catch (err) { throw sanitizeError('failed to secure service lock', err) }
      }
      return { acquired: true, release: buildRelease(home, lockPath, owner), owner }
    }

    const raw = readLockRaw(home, lockPath)
    if (raw === null) continue // 刚消失，重试创建

    const existing = parseRecord(raw)
    if (existing && !isStale(existing, nowMs, maxAgeMs, isPidAlive)) {
      return {
        acquired: false,
        release: noopRelease,
        owner: Object.freeze({ ...existing }),
      }
    }

    // 旧锁 / 损坏锁：确认期间没被别的进程换掉，再删除重试。
    let rawAgain
    try {
      rawAgain = readLockRaw(home, lockPath)
    } catch {
      continue
    }
    if (rawAgain !== raw) continue
    try {
      unlinkSync(lockPath)
    } catch (err) {
      if (err?.code !== 'ENOENT') throw sanitizeError('failed to remove stale service lock', err)
    }
  }

  // 竞争失败：尽量把当前持有者信息带回，便于上层如实报告「已被占用」
  let current = null
  try {
    const raw = readLockRaw(home, lockPath)
    current = raw ? parseRecord(raw) : null
  } catch {
    current = null
  }
  return {
    acquired: false,
    release: noopRelease,
    owner: current ? Object.freeze({ ...current }) : null,
  }
}
