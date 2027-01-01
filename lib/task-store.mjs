/**
 * lib/task-store.mjs —— 独立版的持久化任务记录（跨客户端轮询契约的底座）
 * ============================================================================
 * 固定布局：
 *   <appHome>/tasks/<task-id>.json
 *
 * 任务 ID 只能由本模块生成（默认 crypto.randomUUID()），调用方只能用严格的 UUID v4
 * 形态去查询/迁移任务，**不能自己指定文件名或路径**。
 *
 * 状态机（只允许这几条边）：
 *   queued  -> running | cancelled
 *   running -> completed | failed | cancelled
 *   completed / failed / cancelled 为终态，不能再迁移。
 *
 * 记录里永远不保存 API key、B 站凭证或私信正文：创建时的 configSnapshot 与
 * transition 的 patch 都会递归剔除密钥/正文类字段、对字符串里的凭证样式做脱敏，
 * 并限制摘要、错误、报告引用与元数据的大小。
 *
 * 持久化：
 *   · create 先把完整 JSON 写进同目录临时文件，再用 linkSync 原子地「排他创建」目标文件；
 *     同 ID 并发创建只会有一个成功，另一个原子失败 task_exists（不支持硬链接的 FS 退回 'wx'）。
 *   · transition 先获取 tasks/<id>.json.lock 排他锁（openSync 'wx'，带陈旧锁回收），
 *     在锁内完成读-改-写（临时文件 + rename）；并发迁移不会丢更新，只有一个能成功。
 *   · get/list 只读完整文件；读到的永远是替换前或替换后的完整 JSON。
 *
 * 读取失败的可预期行为：
 *   · get / transition 遇到损坏或结构非法的任务文件 → 抛 TaskStoreError('corrupt_task')
 *   · list 跳过损坏文件（但游标指向损坏文件时仍抛 corrupt_task）
 *   · transition / list 游标指向不存在的任务 → TaskStoreError('not_found')
 *   · transition 等锁超时 → TaskStoreError('lock_timeout')
 * ============================================================================
 */
import {
  closeSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import { randomBytes, randomUUID } from 'node:crypto'
import path from 'node:path'

/** 全部合法任务状态。 */
export const TASK_STATES = Object.freeze(['queued', 'running', 'completed', 'failed', 'cancelled'])

const TERMINAL_STATES = new Set(['completed', 'failed', 'cancelled'])

/** 允许的状态迁移表；未列出的边一律拒绝。 */
const TRANSITIONS = Object.freeze({
  queued: Object.freeze(['running', 'cancelled']),
  running: Object.freeze(['completed', 'failed', 'cancelled']),
  completed: Object.freeze([]),
  failed: Object.freeze([]),
  cancelled: Object.freeze([]),
})

const DEFAULT_STAGES = Object.freeze({
  queued: 'queued',
  running: 'running',
  completed: 'completed',
  failed: 'failed',
  cancelled: 'cancelled',
})

/** 记录字段与输入上限（测试与调用方可直接引用这些常量）。 */
export const TASK_STORE_LIMITS = Object.freeze({
  defaultListLimit: 20,
  maxListLimit: 100,
  maxStageChars: 40,
  maxSummaryChars: 1000,
  maxReportRefChars: 200,
  maxErrorCodeChars: 64,
  maxErrorMessageChars: 500,
  maxSnapshotDepth: 4,
  maxSnapshotKeys: 64,
  maxSnapshotArray: 64,
  maxSnapshotStringChars: 1000,
  maxMetadataDepth: 3,
  maxMetadataKeys: 32,
  maxMetadataArray: 32,
  maxMetadataStringChars: 300,
})

const SNAPSHOT_LIMITS = Object.freeze({
  maxDepth: TASK_STORE_LIMITS.maxSnapshotDepth,
  maxKeys: TASK_STORE_LIMITS.maxSnapshotKeys,
  maxArray: TASK_STORE_LIMITS.maxSnapshotArray,
  maxString: TASK_STORE_LIMITS.maxSnapshotStringChars,
})

const METADATA_LIMITS = Object.freeze({
  maxDepth: TASK_STORE_LIMITS.maxMetadataDepth,
  maxKeys: TASK_STORE_LIMITS.maxMetadataKeys,
  maxArray: TASK_STORE_LIMITS.maxMetadataArray,
  maxString: TASK_STORE_LIMITS.maxMetadataStringChars,
})

/** 任务 ID 必须是标准小写 UUID v4（randomUUID() 的形态）。 */
const TASK_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const LABEL_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/
const STAGE_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/
const ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/

const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const RESERVED_PATCH_KEYS = new Set([
  'task_id',
  'taskId',
  'id',
  'state',
  'kind',
  'trigger',
  'created_at',
  'updated_at',
  'started_at',
  'finished_at',
  'config_snapshot',
  'configSnapshot',
])
const RESERVED_CREATE_KEYS = ['task_id', 'taskId', 'id', 'path', 'file']

/** 锁参数：transition 的跨进程互斥（可用 createTaskStore 选项覆盖）。 */
const LOCK_STALE_MS = 10_000
const LOCK_WAIT_MS = 15_000
const LOCK_RETRY_MS = 5
const SLEEP_ARRAY = new Int32Array(new SharedArrayBuffer(4))

/**
 * 明确属于「数量/名称」类、而不是秘密的键（归一化后：小写、去掉 _ 和 -）。
 * 例如 usage 的 inputTokens/outputTokens/totalTokens 必须原样保留。
 */
const BENIGN_KEY_NAMES = new Set([
  'keywords',
  'keyword',
  'keyset',
  'keyboard',
  'keycode',
  'keymap',
  'keyname',
  'keypress',
  'hotkey',
  'hotkeys',
  'monkey',
  'tokenizer',
  'inputtokens',
  'inputtoken',
  'outputtokens',
  'outputtoken',
  'totaltokens',
  'totaltoken',
  'prompttokens',
  'completiontokens',
  'cachedtokens',
  'cachehittokens',
  'cachemisstokens',
  'promptcachehittokens',
  'promptcachemisstokens',
  'reasoningtokens',
  'maxtokens',
  'maxtoken',
  'tokencount',
  'tokenscount',
  'tokensused',
  'tokenusage',
  'tokenlimit',
])

/** 显式密钥类键名片段（大小写不敏感）。token/tokens 另见 isSecretKey 的后缀与前缀判断。 */
const SECRET_KEY_RE = /(?:api[_-]?key|apikey|access[_-]?key|private[_-]?key|secret|passw(?:or)?d|credential|authorization|cookie|sessdata|bili[_-]?jct|dedeuserid|buvid)/i

/** 私信正文 / 对话内容类键名：一律不进任务记录。 */
const MESSAGE_KEY_RE = /^(?:messages?|message[_-]?(?:body|bodies|text|content)|body|content|text|transcript|transcripts|conversation|conversations|history|private[_-]?messages?(?:[_-]?(?:body|text|content))?|dm[_-]?(?:messages?|history|text|body|content)(?:[_-]?(?:body|text|content))?)$/i

/** 字符串中的凭证样式（Bearer/Basic、key=value、裸 sk-/rk-/pk- 令牌、URL 内嵌凭据）。 */
const BEARER_RE = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi
const TOKEN_SHAPE_RE = /\b(?:sk|rk|pk)[-_][A-Za-z0-9._-]{4,}\b/gi
const SECRET_PAIR_RE = /\b(api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|auth[_-]?token|token|tokens|secret|passw(?:or)?d|credential|authorization|cookie|sessdata|bili[_-]?jct|dedeuserid)\b\s*["']?\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi
const URL_CRED_RE = /(https?:\/\/[^/\s:@]+:)[^@\s/]+@/gi

/** 任务存储的错误类型：code ∈ not_found | corrupt_task | invalid_transition | task_exists | lock_timeout。 */
export class TaskStoreError extends Error {
  constructor(code, message, options) {
    super(message, options)
    this.name = 'TaskStoreError'
    this.code = code
  }
}

const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key)

const isPlainObject = (value) => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function describe(value) {
  try {
    return typeof value === 'string' ? JSON.stringify(value) : String(value)
  } catch {
    return '<unprintable>'
  }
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

// ───────────────────────── 脱敏与字段清洗 ─────────────────────────

function redactText(text) {
  return String(text)
    .replace(BEARER_RE, '$1 [REDACTED]')
    .replace(TOKEN_SHAPE_RE, '[REDACTED]')
    .replace(SECRET_PAIR_RE, '$1=[REDACTED]')
    .replace(URL_CRED_RE, '$1[REDACTED]@')
}

/** 脱敏 + 去掉除换行外的控制字符；用于摘要与快照文本。 */
function cleanText(value) {
  return redactText(value)
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .trim()
}

/**
 * 判断键名是否属于密钥类：
 *   · openaiKey / deepseekKey / biliKey / api_key / providerKey 等以 key(s) 结尾的键；
 *   · token / tokens / authToken / refreshTokens 等令牌类键（保留 inputTokens 等计数键）；
 *   · auth / bearer / authorization / secret / password / credential / cookie / B 站凭证键。
 */
function isSecretKey(key) {
  if (typeof key !== 'string') return false
  const normalized = key.replace(/[_-]/g, '').toLowerCase()
  if (BENIGN_KEY_NAMES.has(normalized)) return false
  if (SECRET_KEY_RE.test(key)) return true
  if (normalized.endsWith('key') || normalized.endsWith('keys')) return true
  if (/(?:token|tokens)$/i.test(key)) return true
  if (/^tokens?(?:[A-Z0-9_]|$)/.test(key)) return true
  if (normalized === 'bearer' || normalized === 'authheader' || normalized === 'authentication' || normalized.endsWith('auth')) {
    return true
  }
  return false
}

function isMessageKey(key) {
  return typeof key === 'string' && MESSAGE_KEY_RE.test(key)
}

function truncate(text, max) {
  return text.length > max ? text.slice(0, max) : text
}

function sanitizeValue(value, limits, depth = 0, seen = new WeakSet()) {
  if (value === null) return null
  const type = typeof value
  if (type === 'string') return truncate(cleanText(value), limits.maxString)
  if (type === 'boolean') return value
  if (type === 'number') return Number.isFinite(value) ? value : undefined
  if (type !== 'object') return undefined
  if (value instanceof Date) {
    const ms = value.getTime()
    return Number.isFinite(ms) ? value.toISOString() : undefined
  }
  if (depth >= limits.maxDepth) return undefined
  if (seen.has(value)) return undefined
  if (Array.isArray(value)) {
    seen.add(value)
    const out = []
    for (const item of value) {
      if (out.length >= limits.maxArray) break
      const clean = sanitizeValue(item, limits, depth + 1, seen)
      if (clean !== undefined) out.push(clean)
    }
    seen.delete(value)
    return out
  }
  if (!isPlainObject(value)) return undefined
  seen.add(value)
  const out = {}
  let count = 0
  for (const key of Object.keys(value)) {
    if (count >= limits.maxKeys) break
    if (UNSAFE_KEYS.has(key) || isSecretKey(key) || isMessageKey(key)) continue
    const clean = sanitizeValue(value[key], limits, depth + 1, seen)
    if (clean === undefined) continue
    out[key] = clean
    count++
  }
  seen.delete(value)
  return out
}

function sanitizeConfigSnapshot(value) {
  if (value === undefined || value === null) return {}
  if (!isPlainObject(value)) throw new TypeError('configSnapshot must be a plain object')
  const clean = sanitizeValue(value, SNAPSHOT_LIMITS)
  return isPlainObject(clean) ? clean : {}
}

function normalizeLabel(value, name) {
  if (typeof value !== 'string') throw new TypeError(`${name} must be a non-empty string`)
  const text = value.trim()
  if (!LABEL_RE.test(text)) throw new TypeError(`invalid ${name}: ${describe(value)}`)
  return text
}

function normalizeStage(value) {
  if (value === undefined) return undefined
  if (typeof value !== 'string') throw new TypeError('stage must be a string')
  const text = value.trim().toLowerCase()
  if (!STAGE_RE.test(text)) throw new TypeError(`invalid stage: ${describe(value)}`)
  return text
}

function normalizeSummary(value) {
  if (value === undefined) return undefined
  if (value === null) return null
  if (typeof value !== 'string') throw new TypeError('summary must be a string or null')
  return truncate(cleanText(value), TASK_STORE_LIMITS.maxSummaryChars)
}

function normalizeReportRef(value) {
  if (value === undefined) return undefined
  if (value === null) return null
  if (typeof value === 'string') {
    if (/[\u0000-\u001f\u007f]/.test(value)) throw new TypeError('report ref contains a control character')
    const text = redactText(value.trim())
    if (!text) throw new TypeError('report ref must not be empty')
    if (text.includes('\\')) throw new TypeError('report ref must use forward slashes')
    if (text.startsWith('/') || text.startsWith('~') || /^[A-Za-z]:/.test(text)) {
      throw new TypeError('report ref must be a relative reference')
    }
    const segments = text.split('/')
    if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
      throw new TypeError('report ref must not contain empty or traversal segments')
    }
    return truncate(text, TASK_STORE_LIMITS.maxReportRefChars)
  }
  if (isPlainObject(value)) {
    const clean = sanitizeValue(value, METADATA_LIMITS)
    return isPlainObject(clean) ? clean : {}
  }
  throw new TypeError('report ref must be a string, object, or null')
}

function normalizeUsage(value) {
  if (value === undefined) return undefined
  if (value === null) return null
  if (!isPlainObject(value)) throw new TypeError('usage must be a plain object or null')
  const clean = sanitizeValue(value, METADATA_LIMITS)
  return isPlainObject(clean) ? clean : {}
}

function normalizeErrorCode(value) {
  if (typeof value !== 'string') return 'error'
  const cleaned = redactText(value)
    .trim()
    .replace(/[^A-Za-z0-9_.-]+/g, '_')
    .replace(/^_+|_+$/g, '')
  return truncate(cleaned, TASK_STORE_LIMITS.maxErrorCodeChars) || 'error'
}

function normalizeErrorMessage(value) {
  if (value === undefined || value === null) return ''
  const text = typeof value === 'string' ? value : String(value)
  return truncate(
    redactText(text).replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim(),
    TASK_STORE_LIMITS.maxErrorMessageChars,
  )
}

function normalizeError(value) {
  if (value === undefined) return undefined
  if (value === null) return null
  let code
  let message
  if (typeof value === 'string') {
    code = 'error'
    message = value
  } else if (value instanceof Error) {
    code = typeof value.code === 'string' && value.code ? value.code : 'error'
    message = value.message
  } else if (isPlainObject(value)) {
    code = typeof value.code === 'string' && value.code ? value.code : 'error'
    message = value.message
  } else {
    throw new TypeError('error must be an object, string, or null')
  }
  return { code: normalizeErrorCode(code), message: normalizeErrorMessage(message) }
}

function normalizePatch(patch) {
  if (!isPlainObject(patch)) throw new TypeError('task patch must be a plain object')
  for (const key of Object.keys(patch)) {
    if (RESERVED_PATCH_KEYS.has(key)) throw new TypeError(`cannot patch reserved field: ${describe(key)}`)
  }
  const out = {}
  if (hasOwn(patch, 'stage')) {
    const stage = normalizeStage(patch.stage)
    if (stage !== undefined) out.stage = stage
  }
  if (hasOwn(patch, 'summary')) {
    const summary = normalizeSummary(patch.summary)
    if (summary !== undefined) out.summary = summary
  }
  if (hasOwn(patch, 'report_ref')) {
    const ref = normalizeReportRef(patch.report_ref)
    if (ref !== undefined) out.report_ref = ref
  }
  if (hasOwn(patch, 'reportRef')) {
    const ref = normalizeReportRef(patch.reportRef)
    if (ref !== undefined) out.report_ref = ref
  }
  if (hasOwn(patch, 'usage')) {
    const usage = normalizeUsage(patch.usage)
    if (usage !== undefined) out.usage = usage
  }
  if (hasOwn(patch, 'result')) {
    if (!isPlainObject(patch.result)) throw new TypeError('result must be a plain object')
    const result = patch.result
    if (hasOwn(result, 'summary')) {
      const summary = normalizeSummary(result.summary)
      if (summary !== undefined) out.summary = summary
    }
    if (hasOwn(result, 'report_ref')) {
      const ref = normalizeReportRef(result.report_ref)
      if (ref !== undefined) out.report_ref = ref
    }
    if (hasOwn(result, 'reportRef')) {
      const ref = normalizeReportRef(result.reportRef)
      if (ref !== undefined) out.report_ref = ref
    }
    if (hasOwn(result, 'usage')) {
      const usage = normalizeUsage(result.usage)
      if (usage !== undefined) out.usage = usage
    }
  }
  if (hasOwn(patch, 'error')) {
    const error = normalizeError(patch.error)
    if (error !== undefined) out.error = error
  } else if (hasOwn(patch, 'errorCode') || hasOwn(patch, 'errorMessage')) {
    out.error = normalizeError({ code: patch.errorCode, message: patch.errorMessage })
  }
  // 其它字段（包括密钥类字段、私信正文类字段）一律不进入记录。
  return out
}

// ───────────────────────── 记录校验与路径安全 ─────────────────────────

function validateTaskId(taskId) {
  if (typeof taskId !== 'string' || !TASK_ID_RE.test(taskId)) {
    throw new TypeError(`invalid task id: ${describe(taskId)}`)
  }
  return taskId
}

function isIsoTimestamp(value) {
  return typeof value === 'string' && ISO_TIMESTAMP_RE.test(value) && Number.isFinite(Date.parse(value))
}

function isValidRecord(raw, expectedId) {
  if (!isPlainObject(raw)) return false
  if (raw.task_id !== expectedId) return false
  if (!TASK_STATES.includes(raw.state)) return false
  if (typeof raw.kind !== 'string' || raw.kind.trim() === '') return false
  if (typeof raw.trigger !== 'string' || raw.trigger.trim() === '') return false
  if (typeof raw.created_at !== 'string' || !Number.isFinite(Date.parse(raw.created_at))) return false
  if (raw.started_at !== undefined && raw.started_at !== null && typeof raw.started_at !== 'string') return false
  if (raw.finished_at !== undefined && raw.finished_at !== null && typeof raw.finished_at !== 'string') return false
  if (raw.updated_at !== undefined && raw.updated_at !== null && typeof raw.updated_at !== 'string') return false
  return true
}

function compareNewestFirst(a, b) {
  const ta = Date.parse(a.created_at)
  const tb = Date.parse(b.created_at)
  if (ta !== tb) return tb - ta
  if (a.task_id === b.task_id) return 0
  return a.task_id < b.task_id ? 1 : -1
}

function applyPatch(current, patch, nextState, now) {
  const next = { ...current }
  next.result = isPlainObject(current.result)
    ? { ...current.result }
    : { summary: null, report_ref: null, usage: null }
  for (const field of ['summary', 'report_ref', 'usage']) {
    if (!hasOwn(next.result, field)) next.result[field] = null
  }
  next.state = nextState
  next.updated_at = now
  if (nextState === 'running') next.started_at = now
  if (TERMINAL_STATES.has(nextState)) next.finished_at = now
  next.stage = patch.stage !== undefined ? patch.stage : (DEFAULT_STAGES[nextState] ?? nextState)
  if (patch.summary !== undefined) next.result.summary = patch.summary
  if (patch.report_ref !== undefined) next.result.report_ref = patch.report_ref
  if (patch.usage !== undefined) next.result.usage = patch.usage
  if (patch.error !== undefined) next.error = patch.error
  return next
}

/**
 * 创建任务存储。
 * @param {object} options
 * @param {string} options.appHome 应用家目录（数据写在 <appHome>/tasks/）
 * @param {() => Date|number|string} [options.clock] 可注入时钟，默认 Date.now
 * @param {() => string} [options.idFactory] 可注入 ID 生成器，默认 crypto.randomUUID
 * @param {number} [options.lockWaitMs] transition 等锁的最长时间，默认 15000
 * @param {number} [options.lockStaleMs] 陈旧的 .lock 文件多久后可回收，默认 10000
 * @param {number} [options.lockRetryMs] 等锁重试间隔，默认 5
 */
export function createTaskStore({
  appHome,
  memoryDir,
  clock = Date.now,
  idFactory = () => randomUUID(),
  lockWaitMs = LOCK_WAIT_MS,
  lockStaleMs = LOCK_STALE_MS,
  lockRetryMs = LOCK_RETRY_MS,
} = {}) {
  const home = assertAppHome(appHome)
  let memoryRoot = path.join(home, 'memory')
  if (memoryDir !== undefined && memoryDir !== null && memoryDir !== '') {
    if (typeof memoryDir !== 'string') throw new TypeError('memoryDir must be a string')
    memoryRoot = path.resolve(memoryDir)
    if (memoryRoot !== home && !isWithin(home, memoryRoot)) throw new Error('memoryDir must be inside appHome')
  }
  if (!(typeof clock === 'function' || clock instanceof Date || typeof clock === 'number' || typeof clock === 'string')) {
    throw new TypeError('clock must be a function, Date, number, or ISO string')
  }
  if (typeof idFactory !== 'function') throw new TypeError('idFactory must be a function')
  for (const [name, value, min] of [
    ['lockWaitMs', lockWaitMs, 0],
    ['lockStaleMs', lockStaleMs, 1],
    ['lockRetryMs', lockRetryMs, 1],
  ]) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < min) {
      throw new TypeError(`${name} must be a finite number >= ${min}`)
    }
  }

  function nowIso() {
    const raw = typeof clock === 'function' ? clock() : clock
    let ms
    if (raw instanceof Date) ms = raw.getTime()
    else if (typeof raw === 'number') ms = raw
    else if (typeof raw === 'string') ms = Date.parse(raw)
    else ms = Number.NaN
    if (!Number.isFinite(ms)) throw new Error('clock returned an invalid date')
    try {
      return new Date(ms).toISOString()
    } catch {
      throw new Error('clock returned an invalid date')
    }
  }

  function targetPath(...segments) {
    const file = path.resolve(memoryRoot, 'tasks', ...segments)
    if (file === home || !isWithin(home, file)) throw new Error('path escapes appHome')
    return file
  }

  const tasksDir = targetPath()

  /**
   * 路径逃逸防护（纵深防御）：词法上必须在 appHome 之内，且相对路径上的符号链接
   * 不能指向家目录之外。
   */
  function ensureNoEscape(file) {
    if (file === home || !isWithin(home, file)) throw new Error('path escapes appHome')
    if (!existsSync(home)) return
    let rootReal
    try { rootReal = realpathSync(home) } catch { return }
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
        try { real = realpathSync(cur) } catch { throw new Error('path escapes appHome') }
        if (!isWithin(rootReal, real)) throw new Error('path escapes appHome')
      }
    }
  }

  ensureNoEscape(tasksDir)
  mkdirSync(tasksDir, { recursive: true, mode: 0o700 })
  ensureNoEscape(tasksDir)

  function taskPath(id) {
    return targetPath(`${id}.json`)
  }

  function writeFileAtomic(file, content) {
    ensureNoEscape(file)
    mkdirSync(path.dirname(file), { recursive: true })
    ensureNoEscape(file)
    const tmp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
    let renamed = false
    try {
      writeFileSync(tmp, content, { encoding: 'utf8', mode: 0o600 })
      renameSync(tmp, file)
      renamed = true
    } finally {
      if (!renamed) {
        try { rmSync(tmp, { force: true }) } catch { /* 清理失败不掩盖原错误 */ }
      }
    }
  }

  /**
   * 排他创建任务文件：先写完整临时文件，再用 linkSync 原子地创建目标路径。
   * 目标已存在时 linkSync 原子失败 EEXIST（不会覆盖别的进程刚写好的任务）；
   * 某些不支持硬链接的文件系统退回到带 'wx' 标志的直接创建（同样排他）。
   */
  function writeNewTaskExclusive(file, content, id) {
    ensureNoEscape(file)
    mkdirSync(path.dirname(file), { recursive: true })
    ensureNoEscape(file)
    const tmp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
    try {
      writeFileSync(tmp, content, { encoding: 'utf8', mode: 0o600 })
      try {
        linkSync(tmp, file)
        return
      } catch (err) {
        if (err?.code === 'EEXIST') {
          throw new TaskStoreError('task_exists', `task already exists: ${id}`)
        }
        try {
          writeFileSync(file, content, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
          return
        } catch (wxErr) {
          if (wxErr?.code === 'EEXIST') {
            throw new TaskStoreError('task_exists', `task already exists: ${id}`)
          }
          throw wxErr
        }
      }
    } finally {
      try { rmSync(tmp, { force: true }) } catch { /* 清理失败不掩盖原错误 */ }
    }
  }

  function sleepSync(ms) {
    if (ms > 0) Atomics.wait(SLEEP_ARRAY, 0, 0, ms)
  }

  function lockPathFor(id) {
    return targetPath(`${id}.json.lock`)
  }

  /**
   * transition 的跨进程互斥锁：
   *   · openSync(..., 'wx') 原子抢锁，锁内容是随机 token；
   *   · 锁文件 mtime 超过 lockStaleMs 视为陈旧（例如持有进程崩了），回收后重试；
   *   · 等锁超过 lockWaitMs 抛 TaskStoreError('lock_timeout')，不修改任务记录。
   */
  function acquireLock(id) {
    const lockPath = lockPathFor(id)
    const token = randomBytes(16).toString('hex')
    const deadline = Date.now() + lockWaitMs
    for (;;) {
      ensureNoEscape(lockPath)
      let fd
      try {
        fd = openSync(lockPath, 'wx', 0o600)
      } catch (err) {
        if (err?.code !== 'EEXIST') throw err
        let stat
        try {
          stat = lstatSync(lockPath)
        } catch (statErr) {
          if (statErr?.code === 'ENOENT') continue
          throw statErr
        }
        if (Date.now() - stat.mtimeMs > lockStaleMs) {
          try {
            unlinkSync(lockPath)
          } catch (unlinkErr) {
            if (unlinkErr?.code !== 'ENOENT') throw unlinkErr
          }
          continue
        }
        if (Date.now() >= deadline) {
          throw new TaskStoreError('lock_timeout', `timed out waiting for task lock: ${id}`)
        }
        sleepSync(lockRetryMs)
        continue
      }
      let written = false
      try {
        writeSync(fd, token, null, 'utf8')
        written = true
      } finally {
        try { closeSync(fd) } catch { /* 关闭失败按写入失败处理 */ }
        if (!written) {
          try { unlinkSync(lockPath) } catch { /* 清理失败时交给陈旧锁回收 */ }
        }
      }
      return { lockPath, token }
    }
  }

  function releaseLock(lock) {
    if (!lock) return
    try {
      if (readFileSync(lock.lockPath, 'utf8').trim() === lock.token) unlinkSync(lock.lockPath)
    } catch {
      // 释放失败不掩盖主错误；锁被陈旧回收后换主时，token 不匹配也不会误删。
    }
  }

  function readRecord(id, { missing = 'null' } = {}) {
    const file = taskPath(id)
    if (!existsSync(file)) {
      if (missing === 'throw') throw new TaskStoreError('not_found', `task not found: ${id}`)
      return null
    }
    ensureNoEscape(file)
    let raw
    try {
      raw = JSON.parse(readFileSync(file, 'utf8'))
    } catch (cause) {
      throw new TaskStoreError('corrupt_task', `task record is unreadable: ${id}`, { cause })
    }
    if (!isValidRecord(raw, id)) {
      throw new TaskStoreError('corrupt_task', `task record is invalid: ${id}`)
    }
    return raw
  }

  function generateId() {
    const id = idFactory()
    if (typeof id !== 'string' || !TASK_ID_RE.test(id)) {
      throw new TypeError(`idFactory returned an invalid task id: ${describe(id)}`)
    }
    return id
  }

  function create(args) {
    if (!isPlainObject(args)) throw new TypeError('create expects an object')
    for (const key of RESERVED_CREATE_KEYS) {
      if (hasOwn(args, key)) throw new TypeError(`caller cannot set ${describe(key)}`)
    }
    const kind = normalizeLabel(args.kind, 'kind')
    const trigger = normalizeLabel(args.trigger, 'trigger')
    const configSnapshot = sanitizeConfigSnapshot(args.configSnapshot)
    const id = generateId()
    const file = taskPath(id)
    const now = nowIso()
    const task = {
      task_id: id,
      state: 'queued',
      kind,
      trigger,
      created_at: now,
      updated_at: now,
      started_at: null,
      finished_at: null,
      stage: 'queued',
      config_snapshot: configSnapshot,
      result: { summary: null, report_ref: null, usage: null },
      error: null,
    }
    writeNewTaskExclusive(file, JSON.stringify(task, null, 2) + '\n', id)
    return task
  }

  function get(taskId) {
    const id = validateTaskId(taskId)
    return readRecord(id)
  }

  function list(args = {}) {
    if (!isPlainObject(args)) throw new TypeError('list expects an object')
    let limit = args.limit
    if (limit === undefined || limit === null) limit = TASK_STORE_LIMITS.defaultListLimit
    if (!Number.isInteger(limit) || limit < 0) {
      throw new TypeError('limit must be a non-negative integer')
    }
    limit = Math.min(limit, TASK_STORE_LIMITS.maxListLimit)

    let before = args.before
    if (before === '') before = undefined
    let cursor = null
    if (before !== undefined && before !== null) {
      if (typeof before === 'string' && TASK_ID_RE.test(before)) {
        const ref = readRecord(before, { missing: 'throw' })
        cursor = { kind: 'record', record: ref }
      } else if (isIsoTimestamp(before)) {
        cursor = { kind: 'time', ms: Date.parse(before) }
      } else {
        throw new TypeError(`invalid before cursor: ${describe(before)}`)
      }
    }

    if (!existsSync(tasksDir)) return []
    const records = []
    for (const name of readdirSync(tasksDir)) {
      if (!name.endsWith('.json')) continue
      const id = name.slice(0, -'.json'.length)
      if (!TASK_ID_RE.test(id)) continue
      let record
      try {
        record = readRecord(id)
      } catch (err) {
        if (err instanceof TaskStoreError && err.code === 'corrupt_task') continue
        throw err
      }
      if (record) records.push(record)
    }
    records.sort(compareNewestFirst)

    let filtered = records
    if (cursor?.kind === 'record') {
      filtered = records.filter((record) => compareNewestFirst(record, cursor.record) > 0)
    } else if (cursor?.kind === 'time') {
      filtered = records.filter((record) => Date.parse(record.created_at) < cursor.ms)
    }
    return limit === 0 ? [] : filtered.slice(0, limit)
  }

  function transition(taskId, nextState, patch = {}) {
    const id = validateTaskId(taskId)
    if (typeof nextState !== 'string' || !TASK_STATES.includes(nextState)) {
      throw new TypeError(`invalid task state: ${describe(nextState)}`)
    }
    const cleanPatch = normalizePatch(patch)
    const lock = acquireLock(id)
    try {
      const current = readRecord(id, { missing: 'throw' })
      if (TERMINAL_STATES.has(current.state)) {
        throw new TaskStoreError(
          'invalid_transition',
          `task is terminal (${current.state}) and cannot transition to ${nextState}`,
        )
      }
      const allowed = TRANSITIONS[current.state] ?? []
      if (!allowed.includes(nextState)) {
        throw new TaskStoreError('invalid_transition', `invalid task transition: ${current.state} -> ${nextState}`)
      }
      const next = applyPatch(current, cleanPatch, nextState, nowIso())
      writeFileAtomic(taskPath(id), JSON.stringify(next, null, 2) + '\n')
      return next
    } finally {
      releaseLock(lock)
    }
  }

  /** 仅更新终态任务的 result.usage（例如值班轮结束后补入记忆反思 token），不改变任务状态。 */
  function updateUsage(taskId, usage) {
    const id = validateTaskId(taskId)
    const clean = normalizeUsage(usage)
    const lock = acquireLock(id)
    try {
      const current = readRecord(id, { missing: 'throw' })
      const nextUsage = clean === undefined ? current.result?.usage : clean
      const next = {
        ...current,
        result: { ...(isPlainObject(current.result) ? current.result : {}), usage: nextUsage },
        updated_at: nowIso(),
      }
      writeFileAtomic(taskPath(id), JSON.stringify(next, null, 2) + '\n')
      return next
    } finally {
      releaseLock(lock)
    }
  }

  return Object.freeze({ create, get, list, transition, updateUsage })
}
