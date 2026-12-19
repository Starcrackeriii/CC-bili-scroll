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
 *
 * 回收互斥：回收旧锁/损坏锁时先独占创建旁路互斥文件 service.lock.reclaim
 *           （同一套临时文件 + link 原子创建）。只有拿到互斥的一方能在互斥内
 *           再次读取并确认锁内容没变，然后删除旧锁；任何成功、失败、提前 continue
 *           都经 finally 释放互斥。旁路文件自身损坏或持有者已死/过旧时会被清理。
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
const RECLAIM_SUFFIX = '.reclaim'
const RECLAIM_WAIT_ATTEMPTS = 30
const RECLAIM_WAIT_MS = 10

/** 无法确认持有者存活时，锁龄超过它就按崩溃残留回收。 */
export const STALE_LOCK_AGE_MS = 24 * 60 * 60 * 1000

const MAX_ATTEMPTS = 3

const sleepCell = new Int32Array(new SharedArrayBuffer(4))

function sleepSync(ms) {
  try {
    Atomics.wait(sleepCell, 0, 0, ms)
  } catch {
    const end = Date.now() + ms
    while (Date.now() < end) { /* 极短退避的兜底 */ }
  }
}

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

function exclusiveCreate(home, targetPath, owner, body, label) {
  ensureLockPath(home, targetPath)
  const tmp = `${targetPath}.${process.pid}.${owner.token}.tmp`
  let tmpWritten = false
  try {
    writeFileSync(tmp, body, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    tmpWritten = true
    try {
      linkSync(tmp, targetPath)
      return 'created'
    } catch (err) {
      if (err?.code === 'EEXIST') return 'exists'
      // 某些文件系统不支持硬链接：退回独占写（flag='wx' 仍是原子的创建判定）
      try {
        writeFileSync(targetPath, body, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
        return 'created'
      } catch (err2) {
        if (err2?.code === 'EEXIST') return 'exists'
        throw err2
      }
    }
  } catch (err) {
    throw sanitizeError(label, err)
  } finally {
    if (tmpWritten || existsSync(tmp)) {
      try { rmSync(tmp, { force: true }) } catch { /* 清理尽力而为 */ }
    }
  }
}

function tryCreateLock(home, lockPath, owner, body) {
  return exclusiveCreate(home, lockPath, owner, body, 'failed to create service lock')
}

function buildMutexRelease(home, reclaimPath, owner) {
  let released = false
  return () => {
    if (released) return
    released = true
    try {
      const raw = readLockRaw(home, reclaimPath)
      if (raw === null) return
      const current = parseRecord(raw)
      if (!current || !sameOwner(current, owner)) return
      try {
        unlinkSync(reclaimPath)
      } catch (err) {
        if (err?.code !== 'ENOENT') {
          try { rmSync(reclaimPath, { force: true }) } catch { /* 清理尽力而为 */ }
        }
      }
    } catch { /* 互斥文件已不存在或不可读：不掩盖原错误 */ }
  }
}

/**
 * 回收旧锁/损坏锁的旁路互斥。拿到后调用方必须 try/finally release。
 * 旁路文件存在时：
 *   · 持有者存活 ⇒ 短暂退避后重试（有界）；
 *   · 持有者已死 / 损坏 / 无法确认且过旧 ⇒ 清理旁路文件后重试；
 *   · 超出重试上限 ⇒ 返回 acquired=false（不冒进）。
 */
function acquireReclaimMutex(home, lockPath, owner, nowMs, maxAgeMs, isPidAlive) {
  const reclaimPath = `${lockPath}${RECLAIM_SUFFIX}`
  ensureLockPath(home, reclaimPath)
  const body = serializeOwner(owner)
  for (let attempt = 0; attempt < RECLAIM_WAIT_ATTEMPTS; attempt++) {
    const outcome = exclusiveCreate(home, reclaimPath, owner, body, 'failed to create reclaim mutex')
    if (outcome === 'created') {
      const release = buildMutexRelease(home, reclaimPath, owner)
      if (process.platform !== 'win32') {
        try {
          chmodSync(reclaimPath, 0o600)
        } catch (err) {
          release()
          throw sanitizeError('failed to secure reclaim mutex', err)
        }
      }
      return { acquired: true, path: reclaimPath, release }
    }

    let raw
    try {
      raw = readLockRaw(home, reclaimPath)
    } catch (err) {
      if (err?.message === 'path escapes appHome') throw err
      raw = null
    }
    if (raw === null) continue
    const record = parseRecord(raw)
    const stale = !record || isStale(record, nowMs, maxAgeMs, isPidAlive)
    if (!stale) {
      sleepSync(RECLAIM_WAIT_MS)
      continue
    }
    // 损坏/过期的旁路文件：确认内容未变后再清理，避免删掉别人刚创建的新互斥
    let rawAgain
    try {
      rawAgain = readLockRaw(home, reclaimPath)
    } catch {
      continue
    }
    if (rawAgain !== raw) continue
    try {
      unlinkSync(reclaimPath)
    } catch (err) {
      if (err?.code !== 'ENOENT') throw sanitizeError('failed to remove stale reclaim mutex', err)
    }
  }
  return { acquired: false, path: reclaimPath, release: () => {} }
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

    // 旧锁 / 损坏锁：先拿旁路互斥；确认性重读与删除都必须在互斥内完成，
    // 这样同一个旧锁最多只有一个进程能删，不会误删别人刚建好的新锁。
    const mutex = acquireReclaimMutex(home, lockPath, owner, nowMs, maxAgeMs, isPidAlive)
    if (!mutex.acquired) {
      let current = null
      try {
        const rawNow = readLockRaw(home, lockPath)
        current = rawNow ? parseRecord(rawNow) : null
      } catch {
        current = null
      }
      return {
        acquired: false,
        release: noopRelease,
        owner: current ? Object.freeze({ ...current }) : null,
      }
    }
    try {
      let rawAgain
      try {
        rawAgain = readLockRaw(home, lockPath)
      } catch {
        continue
      }
      if (rawAgain === null || rawAgain !== raw) continue
      try {
        unlinkSync(lockPath)
      } catch (err) {
        if (err?.code !== 'ENOENT') throw sanitizeError('failed to remove stale service lock', err)
      }
    } finally {
      mutex.release()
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
