/**
 * lib/mcp-tool-definitions.mjs —— MCP 工具契约（与 MCP SDK 传输层解耦）
 * ============================================================================
 * 每个工具定义：{ name, description, inputSchema, handler(args, context) }
 *   · handler 返回 { content, structuredContent?, isError? } —— MCP SDK adapter 只做注册转发；
 *     业务校验、授权闸门和参数限制全部在这里 / 注入的领域服务里完成，不在传输层重复。
 *   · 所有输入严格校验：未知字段一律拒绝（invalid_input），数值钳制/枚举/BVID/UID/
 *     taskId/day/pagination 在调用服务前验证。
 *   · 依赖均可注入且可为部分缺失：缺服务返回结构化 service_unavailable，不抛异常。
 *   · 写操作安全边界：
 *       - bili_reply 只接受 bvid/text/rpid；force/principal/roundId 只能来自宿主可信 context。
 *       - bili_send_message 只接受 text；收件人永远来自配置（dmUid 优先，其次 dmOwnerUid）。
 *       - bili_fav_today 走 bilibiliActions.favoriteToday（需要显式收藏夹配置）。
 *       - bili_config_update 拒绝任何密钥类字段，逐键返回 applied/rejected。
 *   · 诊断/状态输出递归脱敏（密钥字段、凭证样式字符串、PII 字段）。
 *   · 本模块不依赖 DSH，也不 import MCP SDK。
 *
 * configStore 适配形状（任一即可）：
 *   { get(): object, save(patch): object|void }        —— 推荐 / 测试替身
 *   { loadConfig(): object, saveConfig(patch) }         —— 兼容 config-store 函数名
 *   { get(): object, loadConfig(): object, ... }        —— 只读（更新返回 config_read_only）
 * 读出的配置一律经 normalizeConfig() 归一化，只保留 DEFAULT_CONFIG 里的文档字段。
 * save() 的返回值**不被信任**（可能是状态对象或部分补丁）：保存后总是重新 get() 完整配置；
 * 重读失败时用「保存前的配置 + 本次清洗后的补丁」合并，绝不把 save() 返回值当完整配置。
 *
 * login 注入形状（可选；缺省用 lib/login.mjs 的 loginStart/loginPoll）：
 *   { start()|loginStart(), poll(key)|loginPoll(key), saveCredential?(cred),
 *     renderQr?(url) }；凭证只落盘，永不回显。
 * ============================================================================
 */
import { DEFAULT_CONFIG, clampConfigPatch, normalizeConfig } from './config-store.mjs'
import { ownerSessionKey } from './conversation-store.mjs'
import { loginPoll, loginStart, saveCredential } from './login.mjs'
import { createMemoryStore, MEMORY_TYPES } from './memory-store.mjs'
import { createMemoryConsolidator } from './memory-consolidator.mjs'
import { createMemoryReflector } from './memory-reflector.mjs'
import { queryUp, followUp } from './up-query.mjs'

export const REQUIRED_TOOL_NAMES = Object.freeze([
  'bili_whoami',
  'bili_login_start',
  'bili_login_poll',
  'bili_search',
  'bili_subtitle',
  'bili_comments',
  'bili_video_info',
  'bili_danmaku',
  'bili_cover',
  'bili_frames',
  'bili_reply',
  'bili_send_message',
  'bili_send_image',
  'bili_fav_today',
  'bili_fav_folders',
  'bili_status',
  'bili_config_get',
  'bili_config_update',
  'bili_run_start',
  'bili_task_status',
  'bili_task_cancel',
  'bili_report_get',
  'bili_watched_list',
  'bili_dm_context_clear',
  'bili_setup',
  'bili_check',
  'bili_diagnose',
  'bili_selfcheck',
  'bili_verify',
  'bili_update_check',
])

const BVID_RE = /^BV[0-9A-Za-z]{10}$/
const TASK_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const JOB_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/
const LOGIN_KEY_RE = /^[A-Za-z0-9_-]{1,256}$/
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/
const UID_TEXT_RE = /^[1-9][0-9]{0,15}$/
const SEARCH_ORDERS = new Set(['totalrank', 'click', 'pubdate', 'dm'])
const WATCHED_STATES = new Set(['all', 'picked', 'skipped', 'commented'])
const WATCHED_TIERS = new Set(['值得看', '可以看', '不值当'])

const MAX_REPLY_TEXT_CHARS = 2000
const MAX_DM_TEXT_CHARS = 2000
const MAX_KEYWORD_CHARS = 200
const CONFIG_ARRAY_MAX_ITEMS = 100
const CONFIG_ARRAY_ITEM_MAX_LENGTH = 200
const DEFAULT_CONFIG_STRING_MAX_LENGTH = 1024
const CONFIG_STRING_MAX_LENGTHS = Object.freeze({
  personaPrompt: 60000,
  personaSource: 4096,
  providerBaseUrl: 2048,
  modelProvider: 120,
  modelName: 160,
  providerModel: 160,
  mentionName: 100,
  workspace: 1024,
  pythonPath: 1024,
  dshBin: 1024,
  headlessProfile: 120,
  asrModel: 120,
  commentLength: 64,
})
const SAFE_TASK_CONFIG_KEYS = Object.freeze([
  'perDay', 'manualMax', 'reportLevel', 'dmMode', 'autoComment', 'transcribe',
  'searchSort', 'searchPages', 'fetchPerRound', 'minPlay', 'watchFollowings',
  'commentPerRound', 'commentLength', 'replyToComments', 'replyPerRound',
])
const WATCHED_DEFAULT_LIMIT = 30
const WATCHED_MAX_LIMIT = 200
const WATCHED_MAX_OFFSET = 1_000_000
const MAX_DIAGNOSTIC_DEPTH = 8
const MAX_DIAGNOSTIC_ARRAY = 200
const MAX_ERROR_CHARS = 300

const BEARER_RE = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi
const TOKEN_SHAPE_RE = /\b(?:sk|rk|pk)[-_][A-Za-z0-9._-]{4,}\b/gi
const SECRET_PAIR_RE = /\b(api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|auth[_-]?token|token|tokens|secret|passw(?:or)?d|credential|authorization|cookie|sessdata|bili[_-]?jct|dedeuserid)\b\s*["']?\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi
const URL_CRED_RE = /(https?:\/\/[^/\s:@]+:)[^@\s/]+@/gi
const SECRET_KEY_RE = /(api[_-]?key|apikey|access[_-]?key|private[_-]?key|secret|passw(?:or)?d|credential|authorization|cookie|sessdata|bili[_-]?jct|dedeuserid|buvid)/i
const TOKEN_COUNT_KEYS = new Set([
  'inputtokens', 'outputtokens', 'totaltokens', 'prompttokens', 'completiontokens',
  'cachehittokens', 'cachemisstokens', 'promptcachehittokens', 'promptcachemisstokens',
  'reasoningtokens', 'cachedtokens', 'tokencount', 'tokenscount', 'tokensused',
  'tokenusage', 'tokenlimit', 'maxtokens', 'maxtoken',
])
const PII_KEYS = new Set([
  'personaprompt', 'personasource', 'mentionname', 'workspace', 'dshbin',
  'dmuid', 'dmowneruid', 'keywords', 'home', 'statedir', 'apphome', 'report',
  'log', 'installlog', 'asrlog', 'asrtail', 'installtail', 'pythonpath',
])

const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key)

const isPlainObject = (value) => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

class InputError extends Error {
  constructor(field, message) {
    super(message)
    this.name = 'InputError'
    this.field = field
  }
}

class ToolError extends Error {
  constructor(code, message, extra = {}) {
    const text = message instanceof Error
      ? (message.message || message.name || 'tool error')
      : (typeof message === 'string' ? message : String(message ?? 'tool error'))
    super(text)
    this.name = 'ToolError'
    this.code = code
    this.extra = extra
  }
}

function invalid(field, message) {
  throw new InputError(field, message)
}

function fail(code, message, extra = {}) {
  throw new ToolError(code, message, extra)
}

// ───────────────────────── redaction & result helpers ─────────────────────────

function redactText(text) {
  return String(text)
    .replace(BEARER_RE, '$1 [REDACTED]')
    .replace(TOKEN_SHAPE_RE, '[REDACTED]')
    .replace(SECRET_PAIR_RE, '$1=[REDACTED]')
    .replace(URL_CRED_RE, '$1[REDACTED]@')
}

function sanitizeMessage(error, fallback = 'unknown error') {
  let raw
  if (typeof error === 'string') raw = error
  else if (error instanceof Error) raw = error.message || error.name
  else if (isPlainObject(error) && typeof error.message === 'string') raw = error.message
  else if (error === undefined || error === null) raw = fallback
  else raw = String(error)
  const cleaned = redactText(raw)
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  const text = cleaned || fallback
  return text.length <= MAX_ERROR_CHARS ? text : text.slice(0, MAX_ERROR_CHARS - 1) + '…'
}

function isSecretKeyName(key) {
  if (typeof key !== 'string' || key === '') return false
  if (SECRET_KEY_RE.test(key)) return true
  const norm = key.toLowerCase().replace(/[_-]/g, '')
  if (TOKEN_COUNT_KEYS.has(norm)) return false
  return norm === 'token' || norm === 'tokens' || norm.endsWith('token') || norm.endsWith('tokens')
}

function isPiiKeyName(key) {
  return typeof key === 'string' && PII_KEYS.has(key.toLowerCase())
}

function redactValue(value, { pii = false, depth = 0, seen = new WeakSet() } = {}) {
  if (value === null || value === undefined) return value
  const type = typeof value
  if (type === 'string') return redactText(value)
  if (type === 'number' || type === 'boolean') return value
  if (type === 'bigint') return String(value)
  if (type !== 'object') return redactText(String(value))
  if (depth >= MAX_DIAGNOSTIC_DEPTH) return '[TRUNCATED]'
  if (seen.has(value)) return '[CIRCULAR]'
  seen.add(value)
  try {
    if (Array.isArray(value)) {
      return value.slice(0, MAX_DIAGNOSTIC_ARRAY).map((item) => redactValue(item, { pii, depth: depth + 1, seen }))
    }
    if (!isPlainObject(value)) return redactText(String(value))
    const out = {}
    let count = 0
    for (const key of Object.keys(value)) {
      if (count >= MAX_DIAGNOSTIC_ARRAY) break
      count++
      const raw = value[key]
      if (isSecretKeyName(key) || (pii && isPiiKeyName(key))) {
        const empty = raw === undefined || raw === null || raw === ''
          || (Array.isArray(raw) && raw.length === 0)
        out[key] = empty ? raw : '[REDACTED]'
      } else {
        out[key] = redactValue(raw, { pii, depth: depth + 1, seen })
      }
    }
    return out
  } finally {
    seen.delete(value)
  }
}

function safeStringify(value) {
  try {
    const json = JSON.stringify(value, null, 2)
    return typeof json === 'string' ? json : String(value)
  } catch {
    return String(value)
  }
}

function success(structuredContent, extraBlocks = []) {
  const structured = isPlainObject(structuredContent) ? structuredContent : { ok: true, data: structuredContent }
  return {
    content: [{ type: 'text', text: safeStringify(structured) }, ...extraBlocks],
    structuredContent: structured,
    isError: false,
  }
}

function failure(code, message, extra = {}) {
  const cleanCode = typeof code === 'string' && code.trim() ? code.trim().slice(0, 64) : 'error'
  const structured = {
    ...extra,
    ok: false,
    error: { code: cleanCode, message: sanitizeMessage(message) },
  }
  return {
    content: [{ type: 'text', text: safeStringify(structured) }],
    structuredContent: structured,
    isError: true,
  }
}

// ───────────────────────── schema helpers ─────────────────────────

function objectSchema(properties = {}, required = []) {
  const schema = { type: 'object', properties, additionalProperties: false }
  if (required.length > 0) schema.required = required
  return schema
}

const BVID_PROPERTY = Object.freeze({
  type: 'string',
  pattern: '^BV[0-9A-Za-z]{10}$',
  minLength: 12,
  maxLength: 12,
  description: '视频 BV 号（BV + 10 位字母数字）',
})

const TASK_ID_PROPERTY = Object.freeze({
  type: 'string',
  pattern: '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$',
  minLength: 36,
  maxLength: 36,
  description: '任务 ID（bili_run_start 返回的 UUID）',
})

function configStringMaxLength(key) {
  return CONFIG_STRING_MAX_LENGTHS[key] ?? DEFAULT_CONFIG_STRING_MAX_LENGTH
}

const CONFIG_PATCH_PROPERTIES = (() => {
  const props = {}
  for (const [key, def] of Object.entries(DEFAULT_CONFIG)) {
    if (Array.isArray(def)) {
      props[key] = {
        type: 'array',
        items: { type: 'string', maxLength: CONFIG_ARRAY_ITEM_MAX_LENGTH },
        maxItems: CONFIG_ARRAY_MAX_ITEMS,
      }
    } else if (typeof def === 'number') props[key] = { type: 'number' }
    else if (typeof def === 'boolean') props[key] = { type: 'boolean' }
    else props[key] = { type: 'string', maxLength: configStringMaxLength(key) }
  }
  props.dmMode = { type: 'string', enum: ['off', 'only', 'both'], maxLength: 16 }
  props.reportLevel = { type: 'string', enum: ['full', 'brief', 'off'], maxLength: 16 }
  return Object.freeze(props)
})()

/** 与 duty-agent 的 safeConfigSnapshot 同口径：只留非敏感、非路径的标量字段。 */
function safeTaskConfigSnapshot(cfg) {
  const out = {}
  if (!isPlainObject(cfg)) return out
  for (const key of SAFE_TASK_CONFIG_KEYS) {
    const value = cfg[key]
    if (typeof value === 'string' || typeof value === 'boolean') out[key] = value
    else if (typeof value === 'number' && Number.isFinite(value)) out[key] = value
  }
  return out
}

// ───────────────────────── validation helpers ─────────────────────────

function requiredString(args, key, { max = 1000, pattern = null, trim = true } = {}) {
  const raw = args[key]
  if (raw === undefined || raw === null) invalid(key, `${key} is required`)
  if (typeof raw !== 'string') invalid(key, `${key} must be a string`)
  const text = trim ? raw.trim() : raw
  if (!text) invalid(key, `${key} must not be empty`)
  if (text.length > max) invalid(key, `${key} is too long (max ${max})`)
  if (pattern && !pattern.test(text)) invalid(key, `invalid ${key}`)
  return text
}

function optionalInt(args, key, { fallback, min, max }) {
  const raw = args[key]
  if (raw === undefined || raw === null) return fallback
  if (typeof raw !== 'number' || !Number.isFinite(raw)) invalid(key, `${key} must be a finite number`)
  const int = Math.trunc(raw)
  return Math.max(min, Math.min(int, max))
}

function requiredBvid(args) {
  return requiredString(args, 'bvid', { max: 12, pattern: BVID_RE })
}

function optionalOwnerUid(args) {
  const raw = args.ownerUid
  if (raw === undefined || raw === null) return null
  if (typeof raw === 'number') {
    if (!Number.isSafeInteger(raw) || raw <= 0) invalid('ownerUid', 'invalid ownerUid')
    return raw
  }
  if (typeof raw === 'string') {
    const text = raw.trim()
    if (!UID_TEXT_RE.test(text)) invalid('ownerUid', 'invalid ownerUid')
    const num = Number(text)
    if (!Number.isSafeInteger(num) || num <= 0) invalid('ownerUid', 'invalid ownerUid')
    return num
  }
  invalid('ownerUid', 'invalid ownerUid')
}

function daysInMonth(year, month) {
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0
  return [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1]
}

function validCalendarDay(day) {
  if (typeof day !== 'string' || !DAY_RE.test(day)) return false
  const y = Number(day.slice(0, 4))
  const m = Number(day.slice(5, 7))
  const d = Number(day.slice(8, 10))
  return y >= 1 && m >= 1 && m <= 12 && d >= 1 && d <= daysInMonth(y, m)
}

function optionalDay(args) {
  const raw = args.day
  if (raw === undefined || raw === null || raw === '') return null
  if (typeof raw !== 'string') invalid('day', 'day must be a string')
  const day = raw.trim()
  if (!validCalendarDay(day)) invalid('day', 'invalid day (expected a real YYYY-MM-DD date)')
  return day
}

function positiveUid(value) {
  const num = Math.floor(Number(value) || 0)
  return Number.isSafeInteger(num) && num > 0 ? num : 0
}

function readConfigRaw(configStore) {
  if (!configStore) return { ok: false, code: 'service_unavailable', message: 'configStore is not available' }
  try {
    let raw
    if (typeof configStore.get === 'function') raw = configStore.get()
    else if (typeof configStore.loadConfig === 'function') raw = configStore.loadConfig()
    else if (typeof configStore.load === 'function') raw = configStore.load()
    else return { ok: false, code: 'service_unavailable', message: 'configStore exposes no read method' }
    return { ok: true, raw: isPlainObject(raw) ? raw : {} }
  } catch (error) {
    return { ok: false, code: 'config_read_failed', message: sanitizeMessage(error) }
  }
}

function saveConfigPatch(configStore, patch) {
  if (typeof configStore?.save === 'function') return configStore.save(patch)
  if (typeof configStore?.saveConfig === 'function') return configStore.saveConfig(patch)
  const error = new Error('configStore exposes no save method')
  error.code = 'config_read_only'
  throw error
}

function taskView(record) {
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
    result: record.result,
    error: record.error,
  }
}

// ───────────────────────── tool definition wrapper ─────────────────────────

function defineTool({ name, description, inputSchema, validate, run }) {
  return Object.freeze({
    name,
    description,
    inputSchema,
    async handler(rawArgs, rawContext) {
      let args = rawArgs
      if (args === undefined || args === null) args = {}
      if (!isPlainObject(args)) return failure('invalid_input', 'arguments must be an object')
      const props = inputSchema && isPlainObject(inputSchema.properties) ? inputSchema.properties : {}
      for (const key of Object.keys(args)) {
        if (!hasOwn(props, key)) {
          const field = String(key).slice(0, 40)
          return failure('invalid_input', `unexpected field: ${field}`, { field })
        }
      }
      let clean
      try {
        clean = validate ? validate(args) : {}
      } catch (error) {
        if (error instanceof InputError) {
          return failure('invalid_input', error.message, error.field ? { field: error.field } : {})
        }
        return failure('internal_error', error)
      }
      const context = isPlainObject(rawContext) ? rawContext : {}
      try {
        const out = await run(clean, context)
        if (out && typeof out === 'object' && Array.isArray(out.content) && typeof out.isError === 'boolean') return out
        return success(out)
      } catch (error) {
        if (error instanceof InputError) {
          return failure('invalid_input', error.message, error.field ? { field: error.field } : {})
        }
        if (error instanceof ToolError) return failure(error.code, error.message, error.extra)
        return failure('internal_error', error)
      }
    },
  })
}

/**
 * @param {object} deps
 * @param {object} [deps.bilibiliCore]
 * @param {object} [deps.bilibiliActions]
 * @param {object} [deps.historyService]
 * @param {object} [deps.configStore]
 * @param {object} [deps.taskStore]
 * @param {object} [deps.conversationStore]
 * @param {object} [deps.dutyAgent]
 * @param {object} [deps.diagnostics]
 * @param {object} [deps.updater]
 * @param {object|null} [deps.login] 可选登录服务注入（缺省用 lib/login.mjs）
 * @param {string} [deps.appHome] 未注入 login.saveCredential 时用于落盘凭证
 * @param {Function} [deps.cancelTask] 可选协作式任务取消钩子
 * @param {object} [deps.agentCore] 可选，复用其 cancel(taskId)
 * @param {Function} [deps.startManualDuty] 可选：由自动化服务托管手动轮（共享 run lock / 活动工作，
 *   返回 { action:'ran', taskId } 或 { action:'skipped', reason }）。提供时 bili_run_start 走这条路径。
 * @param {Function} [deps.runManualDuty] startManualDuty 的别名
 * @returns {ReadonlyArray<{name:string, description:string, inputSchema:object, handler:Function}>}
 */
export function createToolDefinitions(options = {}) {
  const {
    bilibiliCore,
    bilibiliActions,
    historyService,
    configStore,
    taskStore,
    conversationStore,
    dutyAgent,
    diagnostics,
    updater,
    appHome,
    cancelTask,
    agentCore,
    startManualDuty,
    runManualDuty,
    memoryDir,
    exposedGroups,
    routerOnly,
    provider,
  } = isPlainObject(options) ? options : {}

  const manualDutyStarter = typeof startManualDuty === 'function'
    ? startManualDuty
    : (typeof runManualDuty === 'function' ? runManualDuty : null)

  const loginAPI = options && options.login !== undefined
    ? options.login
    : { start: loginStart, poll: loginPoll, saveCredential: null, renderQr: null }

  const hasCoreCall = () => Boolean(bilibiliCore && typeof bilibiliCore.call === 'function')

  async function callCore(name, args, context) {
    if (!hasCoreCall()) fail('service_unavailable', 'bilibiliCore is not available')
    try {
      return await bilibiliCore.call(name, args, { signal: context?.signal })
    } catch (error) {
      fail('upstream_error', error)
    }
  }

  async function callReadCore(name, args, context, failureCode) {
    const result = await callCore(name, args, context)
    if (isPlainObject(result)) {
      if (result.ok === false) {
        fail(failureCode, result.error || result.message || `${name} failed`)
      }
      if (result.ok === undefined && typeof result.error === 'string' && result.error.trim() && result.success !== true) {
        fail(failureCode, result.error)
      }
      return success({ ...result, ok: result.ok !== undefined ? result.ok : true })
    }
    return success({ ok: true, data: result })
  }

  function requireReadService(service, method, label) {
    if (!service || typeof service[method] !== 'function') fail('service_unavailable', `${label} is not available`)
    return service[method].bind(service)
  }

  function requireDiagnosticsMethod(method, failureCode) {
    if (!diagnostics || typeof diagnostics[method] !== 'function') {
      fail('service_unavailable', `diagnostics.${method} is not available`)
    }
    return async () => {
      try {
        return await diagnostics[method]()
      } catch (error) {
        fail(failureCode, error)
      }
    }
  }

  async function markTaskFailed(taskId, error) {
    try {
      const current = taskStore.get(taskId)
      if (!current) return
      if (current.state === 'queued') {
        taskStore.transition(taskId, 'running', { stage: 'running' })
      }
      const latest = taskStore.get(taskId)
      if (latest && (latest.state === 'queued' || latest.state === 'running')) {
        taskStore.transition(taskId, 'failed', {
          stage: 'failed',
          error: { code: 'run_start_failed', message: sanitizeMessage(error) },
        })
      }
    } catch {
      // 任务状态补记失败不覆盖原始错误
    }
  }

  function safeTaskGet(taskId) {
    try { return taskStore.get(taskId) } catch { return null }
  }

  function selectCancelHook() {
    for (const candidate of [cancelTask, diagnostics?.cancelTask, agentCore?.cancel, dutyAgent?.cancel]) {
      if (typeof candidate === 'function') return candidate
    }
    return null
  }

  // ───────────────────────── definitions ─────────────────────────

  const tools = []

  const memoryStoreCache = new Map()
  function getMemoryStore() {
    if (typeof appHome !== 'string' || appHome.trim() === '') {
      fail('service_unavailable', 'appHome is not available for the memory store')
    }
    try {
      const key = `${appHome}|${memoryDir || ''}`
      if (!memoryStoreCache.has(key)) {
        memoryStoreCache.set(key, createMemoryStore({ appHome, memoryDir }))
      }
      return memoryStoreCache.get(key)
    } catch (error) {
      fail('memory_store_failed', error)
    }
  }
  function getMemoryConsolidator() {
    const store = getMemoryStore()
    try {
      return createMemoryConsolidator({
        memoryStore: store,
        appHome: store.appHome,
        memoryDir: store.memoryDir,
      })
    } catch (error) {
      fail('memory_consolidator_failed', error)
    }
  }
  function getMemoryReflector() {
    const store = getMemoryStore()
    try {
      return createMemoryReflector({
        memoryStore: store,
        provider: provider || null,
        configStore: configStore || null,
      })
    } catch (error) {
      fail('memory_reflector_failed', error)
    }
  }
  function memoryFail(error, fallback = 'memory_failed') {
    const code = typeof error?.code === 'string' && /^[a-z][a-z0-9_]{1,48}$/.test(error.code)
      ? error.code
      : fallback
    fail(code, error)
  }
  function memoryIdOf(args) {
    return requiredString(args, 'id', { max: 68, pattern: /^mem_[A-Za-z0-9_-]{6,64}$/ })
  }
  function optionalMemoryStringArray(args, key, { maxItems = 20, itemMax = 60 } = {}) {
    const raw = args[key]
    if (raw === undefined || raw === null) return undefined
    if (!Array.isArray(raw)) invalid(key, `${key} must be an array of strings`)
    if (raw.length > maxItems) invalid(key, `${key} may contain at most ${maxItems} items`)
    const out = []
    for (const item of raw) {
      if (typeof item !== 'string') invalid(key, `${key} entries must be strings`)
      const text = item.trim()
      if (!text) invalid(key, `${key} entries must not be empty`)
      if (text.length > itemMax) invalid(key, `${key} entry is too long (max ${itemMax})`)
      if (!out.includes(text)) out.push(text)
    }
    return out
  }

  tools.push(defineTool({
    name: 'bili_whoami',
    description: '查看当前 B站登录的是谁（凭证是否有效、昵称、UID）。凭证本身永不返回。',
    inputSchema: objectSchema({}),
    validate() { return {} },
    async run(_args, context) {
      if (!hasCoreCall()) fail('service_unavailable', 'bilibiliCore is not available')
      let result
      try {
        result = await bilibiliCore.call('bili_check_credential', {}, { signal: context?.signal })
      } catch (error) {
        fail('whoami_failed', error)
      }
      if (isPlainObject(result) && result.ok === false) {
        fail('whoami_failed', result.error || result.message || 'whoami failed')
      }
      if (!isPlainObject(result)) {
        return success({ ok: true, loggedIn: false, message: typeof result === 'string' ? sanitizeMessage(result) : '' })
      }
      const loggedIn = result.logged_in === true || result.loggedIn === true || result.login === true
      const out = { ok: true, loggedIn }
      const uid = result.uid ?? result.mid
      if (typeof uid === 'string' || typeof uid === 'number') out.uid = uid
      if (typeof result.username === 'string') out.username = result.username
      else if (typeof result.uname === 'string') out.username = result.uname
      if (typeof result.message === 'string' && result.message) out.message = sanitizeMessage(result.message)
      return success(out)
    },
  }))

  tools.push(defineTool({
    name: 'bili_login_start',
    description: '开始 B站扫码登录：返回二维码 key 与登录 URL（可选 data URL 二维码图片）。之后用 bili_login_poll 轮询。',
    inputSchema: objectSchema({}),
    validate() { return {} },
    async run() {
      const startFn = typeof loginAPI?.loginStart === 'function'
        ? loginAPI.loginStart.bind(loginAPI)
        : (typeof loginAPI?.start === 'function' ? loginAPI.start.bind(loginAPI) : null)
      if (!startFn) fail('service_unavailable', 'login service is not available')
      let started
      try {
        started = await startFn()
      } catch (error) {
        fail('login_start_failed', error)
      }
      if (!isPlainObject(started) || typeof started.key !== 'string' || !started.key || typeof started.url !== 'string' || !started.url) {
        fail('login_start_failed', 'login service returned an invalid QR payload')
      }
      const out = { ok: true, key: started.key, url: started.url }
      const render = loginAPI?.renderQr ?? loginAPI?.renderQrPng
      if (typeof render === 'function') {
        try {
          const qr = await render(started.url)
          const dataUrl = typeof qr === 'string'
            ? qr
            : (isPlainObject(qr) && typeof qr.dataUrl === 'string' ? qr.dataUrl : null)
          if (dataUrl) out.qr = dataUrl
        } catch {
          // 二维码渲染是可选项，失败不影响 key/url
        }
      }
      out.hint = out.qr
        ? '扫描 qr 图片或打开 url，然后调用 bili_login_poll 轮询结果。'
        : '打开 url 或用 B站 App 扫码，然后调用 bili_login_poll 轮询结果。'
      return success(out)
    },
  }))

  tools.push(defineTool({
    name: 'bili_login_poll',
    description: '轮询扫码登录结果：waiting / scanned / ok / expired。成功后凭证只写入服务端存储，绝不在结果中返回。',
    inputSchema: objectSchema({
      key: { type: 'string', pattern: '^[A-Za-z0-9_-]{1,256}$', description: 'bili_login_start 返回的 key' },
    }, ['key']),
    validate(args) {
      return { key: requiredString(args, 'key', { max: 256, pattern: LOGIN_KEY_RE }) }
    },
    async run(clean) {
      const pollFn = typeof loginAPI?.loginPoll === 'function'
        ? loginAPI.loginPoll.bind(loginAPI)
        : (typeof loginAPI?.poll === 'function' ? loginAPI.poll.bind(loginAPI) : null)
      if (!pollFn) fail('service_unavailable', 'login service is not available')
      let result
      try {
        result = await pollFn(clean.key)
      } catch (error) {
        fail('login_poll_failed', error)
      }
      if (!isPlainObject(result)) fail('login_poll_failed', 'login service returned an invalid result')
      const state = typeof result.state === 'string' ? result.state : 'unknown'
      if (state === 'ok') {
        const credential = result.credential
        if (!isPlainObject(credential)) fail('login_poll_failed', 'login succeeded but no credential was returned')
        let saver = typeof loginAPI?.saveCredential === 'function'
          ? () => loginAPI.saveCredential(credential)
          : null
        if (!saver && typeof appHome === 'string' && appHome.trim() !== '') {
          saver = () => saveCredential(appHome, credential)
        }
        if (!saver) fail('login_store_unconfigured', 'credential storage is not configured for this server')
        let saved
        try {
          saved = await saver()
        } catch (error) {
          fail('login_save_failed', error)
        }
        if (saved === false || (isPlainObject(saved) && saved.ok === false)) {
          fail('login_save_failed', (isPlainObject(saved) && saved.error) || 'credential could not be saved')
        }
        return success({ ok: true, state: 'ok', saved: true })
      }
      if (state === 'unknown') {
        fail('login_poll_failed', result.message || 'unknown login state', { state: 'unknown', code: result.code })
      }
      const out = { ok: true, state }
      if (result.code !== undefined) out.code = result.code
      if (typeof result.message === 'string' && result.message) out.message = sanitizeMessage(result.message)
      return success(out)
    },
  }))

  tools.push(defineTool({
    name: 'bili_search',
    description: '搜索 B站视频（综合/播放/最新/弹幕排序，可翻页）。num 自动钳制到 1-50，page 钳制到 1-50。',
    inputSchema: objectSchema({
      keyword: { type: 'string', minLength: 1, maxLength: MAX_KEYWORD_CHARS, description: '搜索关键词' },
      num: { type: 'integer', minimum: 1, maximum: 50, description: '返回条数（默认 10，最多 50）' },
      order: { type: 'string', enum: ['totalrank', 'click', 'pubdate', 'dm'], description: '排序方式（默认 totalrank）' },
      page: { type: 'integer', minimum: 1, maximum: 50, description: '页码（默认 1，最多 50）' },
    }, ['keyword']),
    validate(args) {
      const keyword = requiredString(args, 'keyword', { max: MAX_KEYWORD_CHARS })
      const num = optionalInt(args, 'num', { fallback: 10, min: 1, max: 50 })
      let order = 'totalrank'
      if (args.order !== undefined && args.order !== null && args.order !== '') {
        if (typeof args.order !== 'string') invalid('order', 'order must be a string')
        const text = args.order.trim()
        if (!SEARCH_ORDERS.has(text)) invalid('order', 'invalid order')
        order = text
      }
      const page = optionalInt(args, 'page', { fallback: 1, min: 1, max: 50 })
      return { keyword, num, order, page }
    },
    async run(clean, context) {
      return await callReadCore('bili_search', clean, context, 'search_failed')
    },
  }))

  tools.push(defineTool({
    name: 'bili_subtitle',
    description: '读取一个视频的字幕（AI 字幕）全文。',
    inputSchema: objectSchema({ bvid: BVID_PROPERTY }, ['bvid']),
    validate(args) { return { bvid: requiredBvid(args) } },
    async run(clean, context) {
      return await callReadCore('bili_subtitle', clean, context, 'subtitle_failed')
    },
  }))

  tools.push(defineTool({
    name: 'bili_comments',
    description: '读取一个视频的热门评论（num 钳制到 1-100，默认 30）。',
    inputSchema: objectSchema({
      bvid: BVID_PROPERTY,
      num: { type: 'integer', minimum: 1, maximum: 100, description: '返回条数（默认 30，最多 100）' },
    }, ['bvid']),
    validate(args) {
      return {
        bvid: requiredBvid(args),
        num: optionalInt(args, 'num', { fallback: 30, min: 1, max: 100 }),
      }
    },
    async run(clean, context) {
      return await callReadCore('bili_comments', clean, context, 'comments_failed')
    },
  }))

  tools.push(defineTool({
    name: 'bili_video_info',
    description: '读取一个视频的基本信息（标题、UP、简介、时长等）。',
    inputSchema: objectSchema({ bvid: BVID_PROPERTY }, ['bvid']),
    validate(args) { return { bvid: requiredBvid(args) } },
    async run(clean, context) {
      return await callReadCore('bili_video_info', clean, context, 'video_info_failed')
    },
  }))

  tools.push(defineTool({
    name: 'bili_danmaku',
    description: '读取一个视频的弹幕（num 钳制到 1-500，默认 100）。',
    inputSchema: objectSchema({
      bvid: BVID_PROPERTY,
      num: { type: 'integer', minimum: 1, maximum: 500, description: '返回条数（默认 100，最多 500）' },
    }, ['bvid']),
    validate(args) {
      return {
        bvid: requiredBvid(args),
        num: optionalInt(args, 'num', { fallback: 100, min: 1, max: 500 }),
      }
    },
    async run(clean, context) {
      return await callReadCore('bili_danmaku', clean, context, 'danmaku_failed')
    },
  }))

  tools.push(defineTool({
    name: 'bili_cover',
    description: '获取视频封面（512px 宽）。返回单个图片内容块与元数据；没有图片时明确降级。',
    inputSchema: objectSchema({ bvid: BVID_PROPERTY }, ['bvid']),
    validate(args) { return { bvid: requiredBvid(args) } },
    async run(clean) {
      const getCover = requireReadService(historyService, 'getCover', 'historyService.getCover')
      let result
      try {
        result = await getCover({ bvid: clean.bvid })
      } catch (error) {
        fail('cover_failed', error)
      }
      if (!isPlainObject(result)) fail('cover_failed', 'cover service returned an invalid result')
      if (result.ok === false) fail('cover_failed', result.error || 'cover failed')
      const blocks = []
      const image = result.image
      if (isPlainObject(image) && typeof image.data === 'string' && image.data) {
        const mimeType = typeof image.mimeType === 'string' && image.mimeType
          ? image.mimeType
          : (typeof image.mime_type === 'string' && image.mime_type ? image.mime_type : 'image/jpeg')
        blocks.push({ type: 'image', data: image.data, mimeType })
      }
      const meta = { ...result }
      delete meta.image
      delete meta.images
      delete meta.data
      const structured = {
        ...meta,
        ok: true,
        bvid: clean.bvid,
        images_available: blocks.length > 0,
        image_count: blocks.length,
      }
      if (!blocks.length) structured.hint = '没有取到封面图片（可能视频没有封面或图片通道不可用）；以上只有元数据。'
      return success(structured, blocks)
    },
  }))

  tools.push(defineTool({
    name: 'bili_frames',
    description: '从故事板裁取视频画面帧（1-6 帧，默认 3 帧，每帧 480×270）。可传 at 指定时间点（秒）。',
    inputSchema: objectSchema({
      bvid: BVID_PROPERTY,
      num: { type: 'integer', minimum: 1, maximum: 6, description: '取几帧（默认 3，最多 6）' },
      at: {
        type: 'array',
        items: { type: 'number', minimum: 0 },
        maxItems: 6,
        description: '指定时间点（秒）列表',
      },
    }, ['bvid']),
    validate(args) {
      const bvid = requiredBvid(args)
      const num = optionalInt(args, 'num', { fallback: 3, min: 1, max: 6 })
      const rawAt = args.at
      if (rawAt === undefined || rawAt === null) return { bvid, num }
      if (!Array.isArray(rawAt)) invalid('at', 'at must be an array of numbers')
      if (rawAt.length > 6) invalid('at', 'at may contain at most 6 timestamps')
      const at = []
      for (const item of rawAt) {
        if (typeof item !== 'number' || !Number.isFinite(item) || item < 0) {
          invalid('at', 'at entries must be non-negative finite numbers')
        }
        at.push(item)
      }
      return at.length ? { bvid, num, at } : { bvid, num }
    },
    async run(clean, context) {
      if (!bilibiliCore || (typeof bilibiliCore.callRaw !== 'function' && typeof bilibiliCore.call !== 'function')) {
        fail('service_unavailable', 'bilibiliCore is not available')
      }
      const payload = { bvid: clean.bvid, num: clean.num }
      if (clean.at) payload.at = clean.at
      let response
      try {
        if (typeof bilibiliCore.callRaw === 'function') {
          response = await bilibiliCore.callRaw('bili_frames', payload, { signal: context?.signal })
        } else {
          response = { json: await bilibiliCore.call('bili_frames', payload, { signal: context?.signal }), images: [] }
        }
      } catch (error) {
        fail('frames_failed', error)
      }
      const meta = isPlainObject(response?.json)
        ? { ...response.json }
        : (typeof response?.json === 'string' ? { text: response.json } : {})
      if (meta.ok === false || (meta.ok === undefined && typeof meta.error === 'string' && meta.error.trim())) {
        fail('frames_failed', meta.error || 'frames failed')
      }
      const images = Array.isArray(response?.images) ? response.images : []
      const blocks = []
      for (const img of images) {
        if (blocks.length >= 6) break
        if (!isPlainObject(img) || typeof img.data !== 'string' || !img.data) continue
        const mimeType = typeof img.mimeType === 'string' && img.mimeType
          ? img.mimeType
          : (typeof img.mime_type === 'string' && img.mime_type ? img.mime_type : 'image/jpeg')
        blocks.push({ type: 'image', data: img.data, mimeType })
      }
      delete meta.images
      delete meta.image
      delete meta.data
      const structured = {
        ...meta,
        ok: true,
        bvid: clean.bvid,
        num: clean.num,
        images_available: blocks.length > 0,
        image_count: blocks.length,
      }
      if (clean.at) structured.at = clean.at
      if (!blocks.length) structured.hint = '没有取到画面帧（可能视频没有故事板或图片通道不可用）；以上只有元数据。'
      return success(structured, blocks)
    },
  }))

  tools.push(defineTool({
    name: 'bili_transcribe_start',
    description: '开始一条本地转写任务并返回 job_id（需要配置开启 transcribe 且 ASR 已安装）。',
    inputSchema: objectSchema({ bvid: BVID_PROPERTY }, ['bvid']),
    validate(args) { return { bvid: requiredBvid(args) } },
    async run(clean, context) {
      const read = readConfigRaw(configStore)
      if (!read.ok) fail(read.code === 'config_read_failed' ? 'config_read_failed' : 'service_unavailable', read.message)
      if (read.raw.transcribe !== true || read.raw.asrInstalled !== true) {
        fail('transcribe_disabled', '本地转写未开启或依赖未安装（需要 transcribe=true 且 asrInstalled=true）', { blocked: true })
      }
      return await callReadCore('bili_transcribe_start', clean, context, 'transcribe_failed')
    },
  }))

  tools.push(defineTool({
    name: 'bili_transcribe_result',
    description: '查询一条本地转写任务的结果（running / done / error）。',
    inputSchema: objectSchema({
      job_id: { type: 'string', pattern: '^[A-Za-z0-9_.:-]{1,128}$', description: 'bili_transcribe_start 返回的 job_id' },
    }, ['job_id']),
    validate(args) {
      return { job_id: requiredString(args, 'job_id', { max: 128, pattern: JOB_ID_RE }) }
    },
    async run(clean, context) {
      const read = readConfigRaw(configStore)
      if (!read.ok) fail(read.code === 'config_read_failed' ? 'config_read_failed' : 'service_unavailable', read.message)
      if (read.raw.transcribe !== true || read.raw.asrInstalled !== true) {
        fail('transcribe_disabled', '本地转写未开启或依赖未安装（需要 transcribe=true 且 asrInstalled=true）', { blocked: true })
      }
      return await callReadCore('bili_transcribe_result', clean, context, 'transcribe_failed')
    },
  }))

  tools.push(defineTool({
    name: 'bili_download_pack_start',
    description: '开始把一条视频下载并打包成标准 video-pack（原视频 + 音频 + 每 2 秒画面帧 + 本地音频转写 + B站字幕 + 元数据/README；目录名：<视频名称>-<BV号>-package）。立即返回 job_id，用 bili_download_pack_result 查进度/结果。',
    inputSchema: objectSchema({
      bvid: BVID_PROPERTY,
      out_dir: { type: 'string', minLength: 1, maxLength: 1024, description: '输出目录（默认 MCP 服务工作目录；建议传当前工作区的绝对路径）' },
      lang: { type: 'string', pattern: '^(?:auto|[a-z]{2,3})$', description: '本地转写语言（默认 auto；可传 zh / en / ja 等）' },
      overwrite: { type: 'boolean', description: '目标 package 目录已存在时是否覆盖（默认 false）' },
    }, ['bvid']),
    validate(args) {
      const bvid = requiredBvid(args)
      const clean = { bvid }
      if (args.out_dir !== undefined && args.out_dir !== null) {
        const outDir = requiredString(args, 'out_dir', { max: 1024 })
        if (/[\u0000-\u001f\u007f]/.test(outDir)) invalid('out_dir', 'out_dir contains control characters')
        clean.out_dir = outDir
      }
      if (args.lang !== undefined && args.lang !== null) {
        clean.lang = requiredString(args, 'lang', { max: 8, pattern: /^(?:auto|[a-z]{2,3})$/ })
      }
      if (args.overwrite !== undefined && args.overwrite !== null) {
        if (typeof args.overwrite !== 'boolean') invalid('overwrite', 'overwrite must be a boolean')
        clean.overwrite = args.overwrite
      }
      return clean
    },
    async run(clean, context) {
      return await callReadCore('bili_download_pack_start', clean, context, 'download_pack_failed')
    },
  }))

  tools.push(defineTool({
    name: 'bili_download_pack_result',
    description: '查询一条 video-pack 下载任务的状态/结果（running / done / error）。',
    inputSchema: objectSchema({
      job_id: { type: 'string', pattern: '^[A-Za-z0-9_.:-]{1,128}$', description: 'bili_download_pack_start 返回的 job_id' },
    }, ['job_id']),
    validate(args) {
      return { job_id: requiredString(args, 'job_id', { max: 128, pattern: JOB_ID_RE }) }
    },
    async run(clean, context) {
      return await callReadCore('bili_download_pack_result', clean, context, 'download_pack_failed')
    },
  }))

  tools.push(defineTool({
    name: 'bili_reply',
    description: '在视频下发表公开评论或回复某条评论。受服务端闸门限制：默认关闭，dm-only 模式禁止，长度与额度受限；模型不能传 force/principal/roundId。',
    inputSchema: objectSchema({
      bvid: BVID_PROPERTY,
      text: { type: 'string', minLength: 1, maxLength: MAX_REPLY_TEXT_CHARS, description: '评论正文（最大 2000 字）' },
      rpid: { type: 'integer', minimum: 0, description: '要回复的评论 id（不填或 0 = 发新评论）' },
    }, ['bvid', 'text']),
    validate(args) {
      const bvid = requiredBvid(args)
      const text = requiredString(args, 'text', { max: MAX_REPLY_TEXT_CHARS })
      let rpid
      if (args.rpid !== undefined && args.rpid !== null) {
        if (typeof args.rpid !== 'number' || !Number.isSafeInteger(args.rpid) || args.rpid < 0) {
          invalid('rpid', 'invalid rpid')
        }
        rpid = args.rpid
      }
      return { bvid, text, rpid }
    },
    async run(clean, context) {
      if (!bilibiliActions || typeof bilibiliActions.reply !== 'function') {
        fail('service_unavailable', 'bilibiliActions is not available')
      }
      const payload = { bvid: clean.bvid, text: clean.text }
      if (clean.rpid !== undefined) payload.rpid = clean.rpid
      if (context.principal !== undefined) payload.principal = context.principal
      if (context.force === true) payload.force = true
      const roundId = typeof context.roundId === 'string' && context.roundId
        ? context.roundId
        : (typeof context.taskId === 'string' && context.taskId ? context.taskId : null)
      if (roundId) payload.roundId = roundId
      let result
      try {
        result = await bilibiliActions.reply(payload)
      } catch (error) {
        fail('reply_failed', error)
      }
      if (!isPlainObject(result)) fail('reply_failed', 'reply service returned an invalid result')
      if (result.ok !== true) {
        const code = typeof result.reason === 'string' && result.reason ? result.reason : 'reply_failed'
        const message = result.error || result.hint || 'reply was not sent'
        const extra = { blocked: result.blocked === true, sent: false }
        if (typeof result.hint === 'string' && result.hint) extra.hint = sanitizeMessage(result.hint)
        if (typeof result.duplicate === 'boolean') extra.duplicate = result.duplicate
        fail(code, message, extra)
      }
      const out = { ok: true, sent: true, bvid: result.bvid ?? clean.bvid, rpid: result.rpid ?? clean.rpid ?? 0 }
      for (const key of ['rpid_str', 'root', 'parent', 'message']) {
        const value = result[key]
        if (typeof value === 'string' || typeof value === 'number') out[key] = key === 'message' ? sanitizeMessage(value) : value
      }
      return success(out)
    },
  }))

  tools.push(defineTool({
    name: 'bili_send_message',
    description: '发送私信给配置里指定的收件人（dmUid，缺省回退 dmOwnerUid）。收件人由服务端固定，调用方不能选择 UID。',
    inputSchema: objectSchema({
      text: { type: 'string', minLength: 1, maxLength: MAX_DM_TEXT_CHARS, description: '私信正文（最大 2000 字）' },
    }, ['text']),
    validate(args) {
      return { text: requiredString(args, 'text', { max: MAX_DM_TEXT_CHARS }) }
    },
    async run(clean, context) {
      const read = readConfigRaw(configStore)
      if (!read.ok) fail(read.code === 'config_read_failed' ? 'config_read_failed' : 'service_unavailable', read.message)
      const cfg = read.raw
      const dmMode = typeof cfg.dmMode === 'string' ? cfg.dmMode.trim() : ''
      if (dmMode === 'off') fail('dm_disabled', '私信已关闭（dmMode=off）', { blocked: true })
      const recipient = positiveUid(cfg.dmUid) || positiveUid(cfg.dmOwnerUid)
      if (!recipient) fail('dm_recipient_unconfigured', '未配置私信收件人 UID（dmUid / dmOwnerUid）', { blocked: true })
      if (!hasCoreCall()) fail('service_unavailable', 'bilibiliCore is not available')
      let result
      try {
        result = await bilibiliCore.call('bili_send_message', { receiver_uid: recipient, text: clean.text }, { signal: context?.signal })
      } catch (error) {
        fail('send_failed', error)
      }
      if (isPlainObject(result)) {
        if (result.success === true || result.ok === true) {
          const out = { ok: true, sent: true }
          if (typeof result.message === 'string' && result.message) out.message = sanitizeMessage(result.message)
          return success(out)
        }
        fail('send_failed', result.error || result.message || 'send_message returned no success receipt')
      }
      fail('send_failed', 'send_message returned an invalid result')
    },
  }))

  tools.push(defineTool({
    name: 'bili_send_image',
    description: '把某个视频的封面图作为图片私信发给配置里指定的收件人（收件人固定，调用方只需给 bvid；发不发由调用方决定）。',
    inputSchema: objectSchema({
      bvid: BVID_PROPERTY,
    }, ['bvid']),
    validate(args) {
      return { bvid: requiredBvid(args) }
    },
    async run(clean, context) {
      const read = readConfigRaw(configStore)
      if (!read.ok) fail(read.code === 'config_read_failed' ? 'config_read_failed' : 'service_unavailable', read.message)
      const cfg = read.raw
      const dmMode = typeof cfg.dmMode === 'string' ? cfg.dmMode.trim() : ''
      if (dmMode === 'off') fail('dm_disabled', '私信已关闭（dmMode=off）', { blocked: true })
      const recipient = positiveUid(cfg.dmUid) || positiveUid(cfg.dmOwnerUid)
      if (!recipient) fail('dm_recipient_unconfigured', '未配置私信收件人 UID（dmUid / dmOwnerUid）', { blocked: true })
      if (!hasCoreCall()) fail('service_unavailable', 'bilibiliCore is not available')
      let result
      try {
        result = await bilibiliCore.call('bili_send_image', { receiver_uid: recipient, bvid: clean.bvid }, { signal: context?.signal })
      } catch (error) {
        fail('send_failed', error)
      }
      if (isPlainObject(result)) {
        if (result.success === true || result.ok === true) {
          const out = { ok: true, sent: true, bvid: clean.bvid, image: true }
          if (typeof result.message === 'string' && result.message) out.message = sanitizeMessage(result.message)
          return success(out)
        }
        fail('send_failed', result.error || result.message || 'send_image returned no success receipt')
      }
      fail('send_failed', 'send_image returned an invalid result')
    },
  }))

  tools.push(defineTool({
    name: 'bili_fav_today',
    description: '把今天日报里挑中的视频收藏到配置的收藏夹（必须有显式 favFolderId）。',
    inputSchema: objectSchema({}),
    validate() { return {} },
    async run() {
      if (!bilibiliActions || typeof bilibiliActions.favoriteToday !== 'function') {
        fail('service_unavailable', 'bilibiliActions is not available')
      }
      let result
      try {
        result = await bilibiliActions.favoriteToday({ trigger: 'manual' })
      } catch (error) {
        fail('favorite_failed', error)
      }
      if (!isPlainObject(result)) fail('favorite_failed', 'favorite service returned an invalid result')
      if (result.ok !== true) fail('favorite_failed', result.error || '收藏失败')
      const failures = Array.isArray(result.failures) ? result.failures.map((item) => sanitizeMessage(item)) : []
      return success({
        ok: true,
        added: Number.isFinite(Number(result.added)) ? Number(result.added) : 0,
        total: Number.isFinite(Number(result.total)) ? Number(result.total) : 0,
        failures,
      })
    },
  }))

  tools.push(defineTool({
    name: 'bili_triple',
    description: '给视频一键三连（点赞 + 投币 1 枚 + 收藏到默认收藏夹）。写操作，会修改当前登录账号的点赞/投币/收藏记录；仅手动显式调用，不参与自动值班轮。',
    inputSchema: objectSchema({
      bvid: { type: 'string', pattern: '^BV[0-9A-Za-z]{10}$', description: '视频 BV 号' },
    }, ['bvid']),
    validate(args) {
      const bvid = requiredString(args, 'bvid', { max: 12, pattern: BVID_RE })
      return { bvid }
    },
    async run(clean, context) {
      const result = await callCore('bili_triple', { bvid: clean.bvid }, context)
      if (isPlainObject(result)) {
        if (result.ok === false) fail('triple_failed', result.error || result.message || 'triple action failed')
        return success({ ...result, ok: true, bvid: clean.bvid })
      }
      return success({ ok: true, bvid: clean.bvid, result })
    },
  }))

  tools.push(defineTool({
    name: 'bili_fav_folders',
    description: '列出当前账号的 B站收藏夹（id / 名称 / 数量），用于选择自动收藏目标。',
    inputSchema: objectSchema({}),
    validate() { return {} },
    async run(_clean, context) {
      const result = await callCore('bili_favorite_lists', {}, context)
      if (isPlainObject(result) && result.ok === false) {
        fail('fav_folders_failed', result.error || result.message || 'favorite folders failed')
      }
      const lists = Array.isArray(result)
        ? result
        : (isPlainObject(result) && Array.isArray(result.lists) ? result.lists
          : (isPlainObject(result) && Array.isArray(result.folders) ? result.folders : []))
      const folders = lists.filter(isPlainObject).map((item) => {
        const idNum = Number(item.id)
        const countNum = Number(item.media_count ?? item.count)
        return {
          id: Number.isFinite(idNum) ? Math.trunc(idNum) : 0,
          title: typeof item.title === 'string' ? item.title : '',
          count: Number.isFinite(countNum) ? Math.trunc(countNum) : 0,
        }
      })
      return success({ ok: true, folders })
    },
  }))

  tools.push(defineTool({
    name: 'bili_status',
    description: '查看服务状态：版本、运行状态、已脱敏配置与最近任务（密钥与隐私字段会被遮蔽）。',
    inputSchema: objectSchema({}),
    validate() { return {} },
    async run() {
      if (diagnostics && typeof diagnostics.status === 'function') {
        let value
        try {
          value = await diagnostics.status()
        } catch (error) {
          fail('status_failed', error)
        }
        const redacted = redactValue(value, { pii: true })
        if (typeof redacted === 'string') return success({ ok: true, text: redacted })
        const out = isPlainObject(redacted) ? { ...redacted } : { ok: true, data: redacted }
        if (out.ok === undefined) out.ok = true
        return success(out)
      }
      const read = readConfigRaw(configStore)
      const config = normalizeConfig(read.ok ? read.raw : {})
      let tasks = []
      if (taskStore && typeof taskStore.list === 'function') {
        try {
          const list = taskStore.list({ limit: 5 })
          if (Array.isArray(list)) tasks = list.slice(0, 5).map((record) => (isPlainObject(record) ? taskView(record) : record))
        } catch {
          tasks = []
        }
      }
      return success(redactValue({ ok: true, config, tasks }, { pii: true }))
    },
  }))

  tools.push(defineTool({
    name: 'bili_config_get',
    description: '读取当前配置（仅文档化字段；永不返回密钥）。',
    inputSchema: objectSchema({}),
    validate() { return {} },
    async run() {
      const read = readConfigRaw(configStore)
      if (!read.ok) fail(read.code === 'config_read_failed' ? 'config_read_failed' : 'service_unavailable', read.message)
      return success({ ok: true, config: normalizeConfig(read.raw) })
    },
  }))

  tools.push(defineTool({
    name: 'bili_config_update',
    description: '更新文档化配置字段。仅接受默认配置里的字段；密钥类字段（apiKey、token、BILI_AGENT_API_KEY 等）一律拒绝。逐键返回 applied / rejected。',
    inputSchema: objectSchema({
      patch: {
        type: 'object',
        properties: CONFIG_PATCH_PROPERTIES,
        additionalProperties: false,
        description: '要更新的配置字段（只允许文档化键）',
      },
    }, ['patch']),
    validate(args) {
      if (args.patch === undefined || args.patch === null) invalid('patch', 'patch is required')
      if (!isPlainObject(args.patch)) invalid('patch', 'patch must be an object')
      return { patch: { ...args.patch } }
    },
    async run(clean) {
      const read = readConfigRaw(configStore)
      if (!read.ok) fail(read.code === 'config_read_failed' ? 'config_read_failed' : 'service_unavailable', read.message)
      const currentConfig = normalizeConfig(read.raw)
      const keys = Object.keys(clean.patch)
      const secretKeys = keys.filter((key) => isSecretKeyName(key))
      if (secretKeys.length > 0) {
        const rejected = secretKeys.map((key) => ({ key, reason: 'secret_field' }))
        fail('secret_field_rejected', 'secret fields cannot be stored in config; use environment variables instead', {
          applied: {},
          rejected,
          config: currentConfig,
        })
      }
      if (keys.length === 0) {
        return success({ ok: true, applied: {}, rejected: [], config: currentConfig })
      }

      const candidates = {}
      const rejected = []
      for (const key of keys) {
        if (!hasOwn(DEFAULT_CONFIG, key)) {
          rejected.push({ key, reason: 'unknown_field' })
          continue
        }
        const value = clean.patch[key]
        if (Array.isArray(value) && (
          value.length > CONFIG_ARRAY_MAX_ITEMS
          || value.some((item) => typeof item !== 'string' || item.length > CONFIG_ARRAY_ITEM_MAX_LENGTH)
        )) {
          rejected.push({ key, reason: 'invalid_value' })
          continue
        }
        if (typeof value === 'string' && value.length > configStringMaxLength(key)) {
          rejected.push({ key, reason: 'invalid_value' })
          continue
        }
        const single = clampConfigPatch({ [key]: value })
        if (!hasOwn(single, key)) {
          rejected.push({ key, reason: 'invalid_value' })
          continue
        }
        if (typeof value === 'string' && single[key] !== value && single[key] !== value.trim()) {
          // 枚举字段的非法值会被 config-store 回退到兜底值 —— 这里要明确拒绝而不是静默回退
          rejected.push({ key, reason: 'invalid_value' })
          continue
        }
        candidates[key] = single[key]
      }

      const candidateKeys = Object.keys(candidates)
      if (candidateKeys.length === 0) {
        fail('no_valid_fields', 'no valid config fields were provided', {
          applied: {},
          rejected,
          config: currentConfig,
        })
      }

      try {
        await saveConfigPatch(configStore, candidates)
      } catch (error) {
        if (error?.code === 'config_read_only') {
          fail('config_read_only', error.message, {
            applied: {},
            rejected: [...rejected, ...candidateKeys.map((key) => ({ key, reason: 'not_saved' }))],
            config: currentConfig,
          })
        }
        fail('config_save_failed', error, {
          applied: {},
          rejected: [...rejected, ...candidateKeys.map((key) => ({ key, reason: 'save_failed' }))],
          config: currentConfig,
        })
      }
      // save() 的返回值不作为完整配置：总是重读；重读失败时用旧配置 + 本次清洗补丁兜底。
      const reread = readConfigRaw(configStore)
      const nextRaw = reread.ok
        ? { ...read.raw, ...reread.raw, ...candidates }
        : { ...read.raw, ...candidates }
      return success({ ok: true, applied: candidates, rejected, config: normalizeConfig(nextRaw) })
    },
  }))

  tools.push(defineTool({
    name: 'bili_run_start',
    description: '启动一轮内置 Agent Core 任务（manual）。任务先持久化再返回 taskId；用 bili_task_status 轮询。',
    inputSchema: objectSchema({}),
    validate() { return {} },
    async run() {
      if (manualDutyStarter) {
        let outcome
        try {
          outcome = await manualDutyStarter()
        } catch (error) {
          fail('run_start_failed', error)
        }
        if (!isPlainObject(outcome)) {
          fail('run_start_failed', 'manual run service returned an invalid result')
        }
        if (outcome.action === 'ran' && typeof outcome.taskId === 'string' && outcome.taskId) {
          return success({ ok: true, taskId: outcome.taskId, state: 'queued', kind: 'duty_round' })
        }
        const reason = typeof outcome.reason === 'string' && outcome.reason ? outcome.reason : 'run_start_failed'
        if (reason === 'run_busy') {
          const activeTaskId = typeof outcome.activeTaskId === 'string' && outcome.activeTaskId
            ? outcome.activeTaskId
            : (typeof outcome.taskId === 'string' && outcome.taskId ? outcome.taskId : undefined)
          fail('run_busy', 'another duty round is already running', activeTaskId ? { activeTaskId } : {})
        }
        if (reason === 'stopped') {
          fail('service_stopped', 'service is stopping or stopped', { reason })
        }
        if (reason === 'lock_not_acquired') {
          fail('lock_not_acquired', 'service lock is not held', { reason })
        }
        fail('run_start_failed', `manual run was not started: ${sanitizeMessage(reason)}`, { reason })
      }
      if (!taskStore || typeof taskStore.create !== 'function' || typeof taskStore.get !== 'function') {
        fail('service_unavailable', 'taskStore is not available')
      }
      if (!dutyAgent || typeof dutyAgent.runDuty !== 'function') {
        fail('service_unavailable', 'dutyAgent is not available')
      }
      const read = readConfigRaw(configStore)
      const configSnapshot = safeTaskConfigSnapshot(read.ok ? read.raw : {})
      let task
      try {
        task = taskStore.create({ kind: 'duty_round', trigger: 'manual', configSnapshot })
      } catch (error) {
        fail('task_create_failed', error)
      }
      const taskId = task.task_id
      let runOut
      try {
        runOut = dutyAgent.runDuty({ taskId, trigger: 'manual' })
      } catch (error) {
        await markTaskFailed(taskId, error)
        fail('run_start_failed', error, { taskId, state: 'failed' })
      }
      Promise.resolve(runOut).catch(async (error) => {
        await markTaskFailed(taskId, error)
      })
      return success({ ok: true, taskId, state: 'queued', kind: 'duty_round' })
    },
  }))

  tools.push(defineTool({
    name: 'bili_task_status',
    description: '查询持久化任务状态（queued / running / completed / failed / cancelled）与结果摘要。未知 taskId 返回 not_found。',
    inputSchema: objectSchema({ taskId: TASK_ID_PROPERTY }, ['taskId']),
    validate(args) {
      return { taskId: requiredString(args, 'taskId', { max: 36, pattern: TASK_ID_RE }) }
    },
    async run(clean) {
      if (!taskStore || typeof taskStore.get !== 'function') fail('service_unavailable', 'taskStore is not available')
      let record
      try {
        record = taskStore.get(clean.taskId)
      } catch (error) {
        if (error?.code === 'not_found') fail('not_found', `task not found: ${clean.taskId}`, { taskId: clean.taskId })
        if (error?.code === 'corrupt_task') fail('corrupt_task', error, { taskId: clean.taskId })
        fail('task_lookup_failed', error)
      }
      if (!record) fail('not_found', `task not found: ${clean.taskId}`, { taskId: clean.taskId })
      return success({ ok: true, ...taskView(record) })
    },
  }))

  tools.push(defineTool({
    name: 'bili_task_cancel',
    description: '请求取消任务（协作式）。queued 直接标记 cancelled；running 需要运行中的执行器接受取消请求。已完成任务不可取消。',
    inputSchema: objectSchema({ taskId: TASK_ID_PROPERTY }, ['taskId']),
    validate(args) {
      return { taskId: requiredString(args, 'taskId', { max: 36, pattern: TASK_ID_RE }) }
    },
    async run(clean) {
      if (!taskStore || typeof taskStore.get !== 'function' || typeof taskStore.transition !== 'function') {
        fail('service_unavailable', 'taskStore is not available')
      }
      const taskId = clean.taskId
      let record
      try {
        record = taskStore.get(taskId)
      } catch (error) {
        if (error?.code === 'not_found') fail('not_found', `task not found: ${taskId}`, { taskId })
        if (error?.code === 'corrupt_task') fail('corrupt_task', error, { taskId })
        fail('task_lookup_failed', error)
      }
      if (!record) fail('not_found', `task not found: ${taskId}`, { taskId })
      if (record.state === 'cancelled') {
        return success({ ok: true, taskId, state: 'cancelled', already: true })
      }
      if (record.state === 'completed' || record.state === 'failed') {
        fail('not_cancellable', `task is already ${record.state}`, { taskId, state: record.state })
      }

      const hook = selectCancelHook()
      if (record.state === 'running') {
        if (!hook) {
          fail('cancel_unavailable', 'running task has no active runner to cancel', { taskId, state: 'running' })
        }
        let hookResult
        try {
          hookResult = await hook(taskId)
        } catch (error) {
          fail('cancel_failed', error, { taskId, state: 'running' })
        }
        const accepted = hookResult === true
          || (isPlainObject(hookResult) && (hookResult.cancelled === true || hookResult.ok === true))
        const latest = safeTaskGet(taskId)
        if (!accepted) {
          if (latest && latest.state === 'cancelled') {
            return success({ ok: true, taskId, state: 'cancelled', cancelled: true, cancelRequested: true })
          }
          if (latest && (latest.state === 'completed' || latest.state === 'failed')) {
            fail('not_cancellable', `task is already ${latest.state}`, { taskId, state: latest.state })
          }
          fail('cancel_unavailable', 'task runner did not accept cancel request', { taskId, state: latest?.state || 'running' })
        }
        const finalState = latest?.state || 'running'
        return success({ ok: true, taskId, state: finalState, cancelRequested: true, cancelled: finalState === 'cancelled' })
      }

      // queued：先通知可能已挂起的 runner，再确保任务记录进入 cancelled
      if (hook) {
        try { await hook(taskId) } catch { /* 取消记录仍由 taskStore 落盘 */ }
      }
      let latest = safeTaskGet(taskId)
      if (latest && latest.state === 'queued') {
        try {
          latest = taskStore.transition(taskId, 'cancelled', {
            stage: 'cancelled',
            error: { code: 'cancelled', message: 'Task cancelled' },
          })
        } catch (error) {
          fail('cancel_failed', error, { taskId, state: latest.state })
        }
      }
      const state = latest?.state || 'cancelled'
      return success({ ok: true, taskId, state, cancelled: state === 'cancelled', cancelRequested: true })
    },
  }))

  tools.push(defineTool({
    name: 'bili_report_get',
    description: '读取某天的日报 Markdown（day 为 YYYY-MM-DD，缺省今天）。',
    inputSchema: objectSchema({
      day: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$', description: '日期 YYYY-MM-DD（缺省今天）' },
    }),
    validate(args) {
      const day = optionalDay(args)
      return day ? { day } : {}
    },
    async run(clean) {
      const getReport = requireReadService(historyService, 'getReport', 'historyService.getReport')
      let result
      try {
        result = await getReport(clean.day ? { day: clean.day } : {})
      } catch (error) {
        fail('report_failed', error)
      }
      if (isPlainObject(result)) {
        return success({ ...result, ok: result.ok !== false })
      }
      return success({ ok: true, data: result })
    },
  }))

  tools.push(defineTool({
    name: 'bili_watched_list',
    description: '列出看过的视频（可按 state/tier 筛选，分页 limit 默认 30、最大 200；offset 最大 1000000）。',
    inputSchema: objectSchema({
      state: { type: 'string', enum: ['all', 'picked', 'skipped', 'commented'], description: '状态筛选' },
      tier: { type: 'string', enum: ['值得看', '可以看', '不值当'], description: '档位筛选' },
      limit: { type: 'integer', minimum: 1, maximum: WATCHED_MAX_LIMIT, description: '每页条数（默认 30，最多 200）' },
      offset: { type: 'integer', minimum: 0, maximum: WATCHED_MAX_OFFSET, description: '偏移量（默认 0）' },
    }),
    validate(args) {
      let state
      if (args.state !== undefined && args.state !== null && args.state !== '') {
        if (typeof args.state !== 'string') invalid('state', 'state must be a string')
        const text = args.state.trim()
        if (!WATCHED_STATES.has(text)) invalid('state', 'invalid state')
        state = text
      }
      let tier
      if (args.tier !== undefined && args.tier !== null && args.tier !== '') {
        if (typeof args.tier !== 'string') invalid('tier', 'tier must be a string')
        const text = args.tier.trim()
        if (!WATCHED_TIERS.has(text)) invalid('tier', 'invalid tier')
        tier = text
      }
      const limit = optionalInt(args, 'limit', { fallback: WATCHED_DEFAULT_LIMIT, min: 1, max: WATCHED_MAX_LIMIT })
      const offset = optionalInt(args, 'offset', { fallback: 0, min: 0, max: WATCHED_MAX_OFFSET })
      const payload = { limit, offset }
      if (state !== undefined) payload.state = state
      if (tier !== undefined) payload.tier = tier
      return payload
    },
    async run(clean) {
      const listWatched = requireReadService(historyService, 'listWatched', 'historyService.listWatched')
      let result
      try {
        result = await listWatched(clean)
      } catch (error) {
        fail('watched_failed', error)
      }
      if (isPlainObject(result)) {
        return success({ ...result, ok: result.ok !== false })
      }
      return success({ ok: true, data: result })
    },
  }))

  tools.push(defineTool({
    name: 'bili_dm_context_clear',
    description: '清除指定主人（ownerUid，缺省取配置的 dmOwnerUid / dmUid）的私信对话上下文；只删除该主人的哈希上下文文件。',
    inputSchema: objectSchema({
      ownerUid: { type: 'integer', minimum: 1, description: '主人 UID（省略则用配置里的主人 UID）' },
    }),
    validate(args) {
      const ownerUid = optionalOwnerUid(args)
      return ownerUid === null ? {} : { ownerUid }
    },
    async run(clean) {
      let uid = clean.ownerUid
      if (uid === undefined) {
        const read = readConfigRaw(configStore)
        if (!read.ok) fail(read.code === 'config_read_failed' ? 'config_read_failed' : 'service_unavailable', read.message)
        uid = positiveUid(read.raw.dmOwnerUid) || positiveUid(read.raw.dmUid)
        if (!uid) fail('owner_unconfigured', 'no configured owner UID to clear')
      }
      if (conversationStore && typeof conversationStore.clear === 'function') {
        let cleared
        try {
          cleared = conversationStore.clear(ownerSessionKey(uid))
        } catch (error) {
          fail('clear_failed', error)
        }
        return success({ ok: true, ownerUid: uid, cleared: Boolean(cleared) })
      }
      if (dutyAgent && typeof dutyAgent.clearDmContext === 'function') {
        let cleared
        try {
          cleared = await dutyAgent.clearDmContext({ ownerUid: uid })
        } catch (error) {
          fail('clear_failed', error)
        }
        return success({ ok: true, ownerUid: uid, cleared: Boolean(cleared) })
      }
      fail('service_unavailable', 'conversationStore/dutyAgent is not available')
    },
  }))

  tools.push(defineTool({
    name: 'bili_setup',
    description: '检查运行环境是否已就绪（Python、运行脚本与依赖；只做只读探针，不会自动安装或启动安装）。若依赖缺失，请按项目文档手动安装 Python/uv 依赖。返回脱敏的就绪信息。',
    inputSchema: objectSchema({}),
    validate() { return {} },
    async run() {
      const call = requireDiagnosticsMethod('setup', 'setup_failed')
      const value = await call()
      const redacted = redactValue(value, { pii: true })
      if (isPlainObject(value) && value.ok === false) {
        fail('setup_failed', typeof value.error === 'string' ? value.error : 'setup failed', { details: redacted })
      }
      if (typeof redacted === 'string') return success({ ok: true, text: redacted })
      const out = isPlainObject(redacted) ? { ...redacted } : { ok: true, data: redacted }
      if (out.ok === undefined) out.ok = true
      return success(out)
    },
  }))

  tools.push(defineTool({
    name: 'bili_check',
    description: '执行环境检查（Python / 登录 / 网络 / 配置等），返回逐项结果（输出已脱敏）。',
    inputSchema: objectSchema({}),
    validate() { return {} },
    async run() {
      const call = requireDiagnosticsMethod('check', 'check_failed')
      const value = await call()
      const redacted = redactValue(value, { pii: true })
      if (typeof redacted === 'string') return success({ ok: true, text: redacted })
      const out = isPlainObject(redacted) ? { ...redacted } : { ok: true, data: redacted }
      if (out.ok === undefined) out.ok = true
      return success(out)
    },
  }))

  tools.push(defineTool({
    name: 'bili_diagnose',
    description: '生成脱敏的诊断信息（版本、环境、日志尾部等；密钥与隐私字段会被遮蔽）。',
    inputSchema: objectSchema({}),
    validate() { return {} },
    async run() {
      const call = requireDiagnosticsMethod('diagnose', 'diagnose_failed')
      const value = await call()
      const redacted = redactValue(value, { pii: true })
      if (typeof redacted === 'string') return success({ ok: true, text: redacted })
      const out = isPlainObject(redacted) ? { ...redacted } : { ok: true, data: redacted }
      if (out.ok === undefined) out.ok = true
      return success(out)
    },
  }))

  tools.push(defineTool({
    name: 'bili_selfcheck',
    description: '执行完整自检，返回逐项结果（输出已脱敏）。',
    inputSchema: objectSchema({}),
    validate() { return {} },
    async run() {
      const call = requireDiagnosticsMethod('selfcheck', 'selfcheck_failed')
      const value = await call()
      const redacted = redactValue(value, { pii: true })
      if (typeof redacted === 'string') return success({ ok: true, text: redacted })
      const out = isPlainObject(redacted) ? { ...redacted } : { ok: true, data: redacted }
      if (out.ok === undefined) out.ok = true
      return success(out)
    },
  }))

  tools.push(defineTool({
    name: 'bili_verify',
    description: '复核最近发过的评论是否公开可见；如实报告可见 / 不可见 / 没查到（不把没查到说成没发出）。',
    inputSchema: objectSchema({}),
    validate() { return {} },
    async run() {
      let result
      if (bilibiliActions && typeof bilibiliActions.verifyComments === 'function') {
        try {
          result = await bilibiliActions.verifyComments({ trigger: 'manual' })
        } catch (error) {
          fail('verify_failed', error)
        }
      } else if (diagnostics && typeof diagnostics.verify === 'function') {
        try {
          result = await diagnostics.verify({})
        } catch (error) {
          fail('verify_failed', error)
        }
      } else {
        fail('service_unavailable', 'verify service is not available')
      }
      const redacted = redactValue(result, { pii: false })
      if (isPlainObject(redacted)) {
        return success({ ...redacted, ok: redacted.ok !== undefined ? redacted.ok : true })
      }
      if (typeof redacted === 'string') return success({ ok: true, text: redacted })
      return success({ ok: true, data: redacted })
    },
  }))

  tools.push(defineTool({
    name: 'bili_update_check',
    description: '检查 GitHub 固定仓库是否有新版本（只查版本，不下载、不执行升级）。',
    inputSchema: objectSchema({}),
    validate() { return {} },
    async run() {
      if (!updater || typeof updater.check !== 'function') fail('service_unavailable', 'updater is not available')
      let result
      try {
        result = await updater.check()
      } catch (error) {
        fail('update_check_failed', error)
      }
      if (!isPlainObject(result)) fail('update_check_failed', 'updater returned an invalid result')
      if (result.ok === false) {
        const code = typeof result.error?.code === 'string' && result.error.code
          ? result.error.code
          : 'update_check_failed'
        const message = typeof result.error?.message === 'string' ? result.error.message : 'update check failed'
        fail(code, message, {
          current: result.current,
          latest: result.latest,
          hasNew: false,
          source: result.source || 'github',
        })
      }
      return success({
        ok: true,
        current: result.current,
        latest: result.latest,
        hasNew: result.hasNew === true,
        source: result.source || 'github',
      })
    },
  }))


  // ───────────────────────── UP 主查询 ─────────────────────────

  tools.push(defineTool({
    name: 'bili_query_up',
    description: '按 UID 或自然语言查询 UP 主，并默认返回该 UP 的综合候选视频（0.65×播放量 log 归一化 + 0.35×时效性 180 天半衰期）。返回 UP 资料、候选视频列表（带 candidate_score/score_parts）。',
    inputSchema: objectSchema({
      uid: { type: 'integer', minimum: 1, description: 'UP 主的 UID（与 query 二选一）' },
      query: { type: 'string', maxLength: 100, description: '自然语言 / UP 名（与 uid 二选一，例如「查一下 UP主何同学」）' },
      limit: { type: 'integer', minimum: 1, maximum: 20, description: '返回候选视频条数（默认 5，最多 20）' },
      keyword: { type: 'string', maxLength: 60, description: '可选：在该 UP 的视频里按关键词过滤' },
    }),
    validate(args) {
      const hasUid = args.uid !== undefined && args.uid !== null
      const hasQuery = args.query !== undefined && args.query !== null
      if (hasUid === hasQuery) invalid('uid', 'provide exactly one of uid or query')
      const clean = {}
      if (hasUid) {
        if (!Number.isSafeInteger(args.uid) || args.uid <= 0) invalid('uid', 'uid must be a positive integer')
        clean.uid = args.uid
      }
      if (hasQuery) clean.query = requiredString(args, 'query', { max: 100 })
      if (args.limit !== undefined && args.limit !== null) {
        if (!Number.isFinite(Number(args.limit))) invalid('limit', 'limit must be a number')
        clean.limit = Math.max(1, Math.min(20, Math.trunc(Number(args.limit))))
      }
      if (args.keyword !== undefined && args.keyword !== null) clean.keyword = requiredString(args, 'keyword', { max: 60 })
      return clean
    },
    async run(clean, context) {
      if (!hasCoreCall()) fail('service_unavailable', 'bilibiliCore is not available')
      let res
      try {
        res = await queryUp({ bilibiliCore, ...clean })
      } catch (error) {
        fail('up_query_failed', error)
      }
      if (!res || res.ok === false) fail('up_query_failed', res?.error || 'up query failed')
      return success(redactValue(res, { pii: false }))
    },
  }))

  tools.push(defineTool({
    name: 'bili_follow_up',
    description: '关注（或取关）一个 UP 主：支持 uid 或自然语言 query 二选一（与 bili_query_up 相同的解析规则）；写操作，会修改当前登录账号的关注关系。',
    inputSchema: objectSchema({
      uid: { type: 'integer', minimum: 1, description: 'UP 主 UID（与 query 二选一）' },
      query: { type: 'string', maxLength: 100, description: '自然语言 / UP 名（与 uid 二选一，例如「关注一下 UP主何同学」）' },
      unfollow: { type: 'boolean', description: 'true=取关，默认 false=关注' },
    }),
    validate(args) {
      const hasUid = args.uid !== undefined && args.uid !== null
      const hasQuery = args.query !== undefined && args.query !== null
      if (hasUid === hasQuery) invalid('uid', 'provide exactly one of uid or query')
      const clean = {}
      if (hasUid) {
        if (!Number.isSafeInteger(args.uid) || args.uid <= 0) invalid('uid', 'uid must be a positive integer')
        clean.uid = args.uid
      }
      if (hasQuery) clean.query = requiredString(args, 'query', { max: 100 })
      if (args.unfollow !== undefined && args.unfollow !== null) {
        if (typeof args.unfollow !== 'boolean') invalid('unfollow', 'unfollow must be a boolean')
        clean.unfollow = args.unfollow
      }
      return clean
    },
    async run(clean, context) {
      if (!hasCoreCall()) fail('service_unavailable', 'bilibiliCore is not available')
      let res
      try {
        res = await followUp({ bilibiliCore, ...clean })
      } catch (error) {
        fail('up_follow_failed', error)
      }
      if (!res || res.ok === false) fail('up_follow_failed', res?.error || 'up follow failed')
      return success(redactValue(res, { pii: false }))
    },
  }))

  // ───────────────────────── memory system (Phase 0/1) ─────────────────────────

  const MEMORY_WRITE_TYPES = ['user', 'semantic', 'procedural', 'persona']

  tools.push(defineTool({
    name: 'bili_memory_remember',
    description: '写入一条长期记忆（主人显式记忆/知识/技能）。默认自动生效，并自动归档同类型/同 scope 内被新内容取代的矛盾旧记忆；凭证或密钥类内容会被拒绝。',
    inputSchema: objectSchema({
      type: { type: 'string', enum: MEMORY_WRITE_TYPES, description: '记忆类型' },
      content: { type: 'string', minLength: 1, maxLength: 4000, description: '记忆内容（人类可读）' },
      tags: { type: 'array', items: { type: 'string', maxLength: 60 }, maxItems: 20 },
      entities: { type: 'array', items: { type: 'string', maxLength: 80 }, maxItems: 20 },
      confidence: { type: 'number', minimum: 0, maximum: 1 },
      importance: { type: 'number', minimum: 0, maximum: 10 },
      ttl_days: { type: 'integer', minimum: 0, maximum: 3650 },
      candidate: { type: 'boolean', description: '显式暂存到候选区（默认自动生效，不需要人工审核）' },
      sensitivity: { type: 'string', enum: ['public', 'owner_private'] },
      source_refs: { type: 'array', items: { type: 'string', maxLength: 120 }, maxItems: 10 },
      scope: {
        type: 'object',
        additionalProperties: false,
        properties: {
          owner: { type: 'string', maxLength: 120 },
          topic: { type: 'array', items: { type: 'string', maxLength: 60 }, maxItems: 10 },
          up_uid: { type: 'integer', minimum: 1 },
          bvid: { type: 'string', pattern: '^BV[0-9A-Za-z]{10}$' },
        },
      },
    }, ['type', 'content']),
    validate(args) {
      const type = requiredString(args, 'type', { max: 20, pattern: /^[a-z]+$/ })
      if (!MEMORY_WRITE_TYPES.includes(type)) invalid('type', 'invalid memory type')
      const content = requiredString(args, 'content', { max: 4000 })
      const clean = { type, content }
      const tags = optionalMemoryStringArray(args, 'tags', { maxItems: 20, itemMax: 60 })
      if (tags !== undefined) clean.tags = tags
      const entities = optionalMemoryStringArray(args, 'entities', { maxItems: 20, itemMax: 80 })
      if (entities !== undefined) clean.entities = entities
      const refs = optionalMemoryStringArray(args, 'source_refs', { maxItems: 10, itemMax: 120 })
      if (refs !== undefined) clean.source_refs = refs
      for (const [key, min, max] of [['confidence', 0, 1], ['importance', 0, 10]]) {
        const raw = args[key]
        if (raw === undefined || raw === null) continue
        if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < min || raw > max) {
          invalid(key, `${key} must be a number in [${min}, ${max}]`)
        }
        clean[key] = raw
      }
      if (args.ttl_days !== undefined && args.ttl_days !== null) {
        if (!Number.isInteger(args.ttl_days) || args.ttl_days < 0 || args.ttl_days > 3650) {
          invalid('ttl_days', 'ttl_days must be an integer in [0, 3650]')
        }
        clean.ttl_days = args.ttl_days
      }
      if (args.candidate !== undefined && args.candidate !== null) {
        if (typeof args.candidate !== 'boolean') invalid('candidate', 'candidate must be a boolean')
        clean.candidate = args.candidate
      }
      if (args.sensitivity !== undefined && args.sensitivity !== null) {
        const sens = requiredString(args, 'sensitivity', { max: 20 })
        if (!['public', 'owner_private'].includes(sens)) invalid('sensitivity', 'invalid sensitivity')
        clean.sensitivity = sens
      }
      if (args.scope !== undefined && args.scope !== null) {
        if (!isPlainObject(args.scope)) invalid('scope', 'scope must be an object')
        const raw = args.scope
        for (const key of Object.keys(raw)) {
          if (!['owner', 'topic', 'up_uid', 'bvid'].includes(key)) invalid('scope', `unexpected field in scope: ${key}`)
        }
        const scope = {}
        if (raw.owner !== undefined) scope.owner = requiredString(raw, 'owner', { max: 120 })
        if (raw.topic !== undefined) scope.topic = optionalMemoryStringArray(raw, 'topic', { maxItems: 10, itemMax: 60 })
        if (raw.up_uid !== undefined) {
          if (!Number.isSafeInteger(raw.up_uid) || raw.up_uid <= 0) invalid('scope', 'invalid up_uid')
          scope.up_uid = raw.up_uid
        }
        if (raw.bvid !== undefined) scope.bvid = requiredString(raw, 'bvid', { max: 12, pattern: BVID_RE })
        clean.scope = scope
      }
      return clean
    },
    async run(clean) {
      const store = getMemoryStore()
      let res
      try {
        const input = { ...clean, source: { kind: 'owner_feedback', refs: clean.source_refs || [], trust: 'user_explicit' } }
        delete input.source_refs
        res = store.remember(input, { actor: 'owner' })
      } catch (error) {
        memoryFail(error, 'memory_remember_failed')
      }
      return success(redactValue(res, { pii: false }))
    },
  }))

  tools.push(defineTool({
    name: 'bili_memory_search',
    description: '检索长期记忆（关键词/CJK 二元组 + 类型/标签/视频过滤；只返回 active 条目，默认不含候选；记录召回账本）。',
    inputSchema: objectSchema({
      query: { type: 'string', maxLength: 200, description: '查询关键词（留空=按重要度/时间列出近期记忆）' },
      types: { type: 'array', items: { type: 'string', enum: MEMORY_TYPES }, maxItems: 5 },
      limit: { type: 'integer', minimum: 1, maximum: 50, description: '返回条数（默认 10，最多 50）' },
      include_candidates: { type: 'boolean', description: '是否包含候选审核区条目（默认 false）' },
      tag: { type: 'string', maxLength: 60 },
      bvid: { type: 'string', pattern: '^BV[0-9A-Za-z]{10}$' },
    }),
    validate(args) {
      const clean = {}
      if (args.query !== undefined && args.query !== null) clean.query = requiredString(args, 'query', { max: 200, trim: true })
      const types = optionalMemoryStringArray(args, 'types', { maxItems: 5, itemMax: 20 })
      if (types !== undefined) {
        for (const t of types) if (!MEMORY_TYPES.includes(t)) invalid('types', 'invalid memory type')
        clean.types = types
      }
      if (args.limit !== undefined && args.limit !== null) {
        if (typeof args.limit !== 'number' || !Number.isFinite(args.limit)) invalid('limit', 'limit must be a number')
        clean.limit = Math.max(1, Math.min(50, Math.trunc(args.limit)))
      }
      if (args.include_candidates !== undefined && args.include_candidates !== null) {
        if (typeof args.include_candidates !== 'boolean') invalid('include_candidates', 'include_candidates must be a boolean')
        clean.includeCandidates = args.include_candidates
      }
      if (args.tag !== undefined && args.tag !== null) clean.tag = requiredString(args, 'tag', { max: 60 })
      if (args.bvid !== undefined && args.bvid !== null) clean.bvid = requiredString(args, 'bvid', { max: 12, pattern: BVID_RE })
      return clean
    },
    async run(clean) {
      const store = getMemoryStore()
      let res
      try {
        res = store.search(clean.query || '', {
          types: clean.types,
          limit: clean.limit,
          includeCandidates: clean.includeCandidates,
          tag: clean.tag,
          bvid: clean.bvid,
          context: 'mcp',
        })
      } catch (error) {
        memoryFail(error, 'memory_search_failed')
      }
      return success(redactValue(res, { pii: false }))
    },
  }))

  tools.push(defineTool({
    name: 'bili_memory_get',
    description: '按 id 读取一条记忆的完整内容，并更新访问计数/召回账本。',
    inputSchema: objectSchema({
      id: { type: 'string', pattern: '^mem_[A-Za-z0-9_-]{6,64}$', minLength: 10, maxLength: 68 },
    }, ['id']),
    validate(args) { return { id: memoryIdOf(args) } },
    async run(clean) {
      const store = getMemoryStore()
      let res
      try { res = store.get(clean.id, { context: 'mcp' }) } catch (error) { memoryFail(error, 'memory_get_failed') }
      return success(redactValue(res, { pii: false }))
    },
  }))

  tools.push(defineTool({
    name: 'bili_memory_feedback',
    description: '对一条记忆给出反馈（useful / not_useful / corrected），写入召回账本并调整置信度/重要度。',
    inputSchema: objectSchema({
      id: { type: 'string', pattern: '^mem_[A-Za-z0-9_-]{6,64}$', minLength: 10, maxLength: 68 },
      signal: { type: 'string', enum: ['useful', 'not_useful', 'corrected'] },
      note: { type: 'string', maxLength: 200 },
    }, ['id', 'signal']),
    validate(args) {
      const clean = { id: memoryIdOf(args), signal: requiredString(args, 'signal', { max: 20 }) }
      if (!['useful', 'not_useful', 'corrected'].includes(clean.signal)) invalid('signal', 'invalid signal')
      if (args.note !== undefined && args.note !== null) clean.note = requiredString(args, 'note', { max: 200 })
      return clean
    },
    async run(clean) {
      const store = getMemoryStore()
      let res
      try { res = store.feedback(clean.id, clean.signal, { note: clean.note || '', context: 'mcp' }) } catch (error) { memoryFail(error, 'memory_feedback_failed') }
      if (res && res.ok === false) fail('memory_not_found', res.error || 'memory not found')
      return success(redactValue(res, { pii: false }))
    },
  }))

  tools.push(defineTool({
    name: 'bili_memory_forget',
    description: '遗忘/软删除一条记忆（保留审计事件，移出索引与检索）。',
    inputSchema: objectSchema({
      id: { type: 'string', pattern: '^mem_[A-Za-z0-9_-]{6,64}$', minLength: 10, maxLength: 68 },
      reason: { type: 'string', maxLength: 200 },
    }, ['id']),
    validate(args) {
      const clean = { id: memoryIdOf(args) }
      if (args.reason !== undefined && args.reason !== null) clean.reason = requiredString(args, 'reason', { max: 200 })
      return clean
    },
    async run(clean) {
      const store = getMemoryStore()
      let res
      try { res = store.forget(clean.id, { reason: clean.reason || '' }) } catch (error) { memoryFail(error, 'memory_forget_failed') }
      if (res && res.ok === false) fail('memory_not_found', res.error || 'memory not found')
      return success(redactValue(res, { pii: false }))
    },
  }))

  tools.push(defineTool({
    name: 'bili_memory_profile',
    description: '读取主人记忆摘要（user 条目 + USER.md）。',
    inputSchema: objectSchema({}),
    validate() { return {} },
    async run() {
      const store = getMemoryStore()
      let res
      try { res = store.profile() } catch (error) { memoryFail(error, 'memory_profile_failed') }
      return success(redactValue(res, { pii: false }))
    },
  }))

  tools.push(defineTool({
    name: 'bili_memory_candidates',
    description: '列出候选区（candidates/）里的待审核记忆条目（自动生效模式下通常为空，仅显式暂存时出现）。',
    inputSchema: objectSchema({
      type: { type: 'string', enum: MEMORY_TYPES },
    }),
    validate(args) {
      if (args.type === undefined || args.type === null) return {}
      const type = requiredString(args, 'type', { max: 20 })
      if (!MEMORY_TYPES.includes(type)) invalid('type', 'invalid memory type')
      return { type }
    },
    async run(clean) {
      const store = getMemoryStore()
      let res
      try { res = store.listCandidates(clean) } catch (error) { memoryFail(error, 'memory_candidates_failed') }
      return success(redactValue(res, { pii: false }))
    },
  }))

  tools.push(defineTool({
    name: 'bili_memory_review',
    description: '可选的人工审核：approve 后进入生效区并自动归档矛盾旧记忆、重建索引；reject 归档拒绝。',
    inputSchema: objectSchema({
      id: { type: 'string', pattern: '^mem_[A-Za-z0-9_-]{6,64}$', minLength: 10, maxLength: 68 },
      decision: { type: 'string', enum: ['approve', 'reject'] },
      note: { type: 'string', maxLength: 200 },
    }, ['id', 'decision']),
    validate(args) {
      const clean = { id: memoryIdOf(args), decision: requiredString(args, 'decision', { max: 16 }) }
      if (!['approve', 'reject'].includes(clean.decision)) invalid('decision', 'invalid decision')
      if (args.note !== undefined && args.note !== null) clean.note = requiredString(args, 'note', { max: 200 })
      return clean
    },
    async run(clean) {
      const store = getMemoryStore()
      let res
      try { res = store.reviewCandidate(clean.id, clean.decision, { note: clean.note || '' }) } catch (error) { memoryFail(error, 'memory_review_failed') }
      if (res && res.ok === false) fail('memory_not_found', res.error || 'candidate not found')
      return success(redactValue(res, { pii: false }))
    },
  }))

  tools.push(defineTool({
    name: 'bili_memory_stats',
    description: '查看记忆库统计（各类 active 数、候选数、索引大小、memoryDir）。',
    inputSchema: objectSchema({}),
    validate() { return {} },
    async run() {
      const store = getMemoryStore()
      let res
      try { res = store.stats() } catch (error) { memoryFail(error, 'memory_stats_failed') }
      return success(redactValue(res, { pii: false }))
    },
  }))


  tools.push(defineTool({
    name: 'bili_memory_consolidate',
    description: '运行记忆整合（本地确定性）：把未处理的情景事件按天汇总成摘要，规则提取反思记忆并自动生效，归档过期条目；默认 force=true 立即执行。',
    inputSchema: objectSchema({
      dry_run: { type: 'boolean', description: '只预览不落盘（默认 false）' },
      force: { type: 'boolean', description: '忽略冷却时间立即整合（默认 true）' },
    }),
    validate(args) {
      const clean = {}
      if (args.dry_run !== undefined && args.dry_run !== null) {
        if (typeof args.dry_run !== 'boolean') invalid('dry_run', 'dry_run must be a boolean')
        clean.dryRun = args.dry_run
      }
      if (args.force !== undefined && args.force !== null) {
        if (typeof args.force !== 'boolean') invalid('force', 'force must be a boolean')
        clean.force = args.force
      }
      return clean
    },
    async run(clean) {
      const cons = getMemoryConsolidator()
      let res
      try { res = cons.consolidate({ dryRun: clean.dryRun === true, force: clean.force !== false }) } catch (error) { memoryFail(error, 'memory_consolidate_failed') }
      return success(redactValue(res, { pii: false }))
    },
  }))

  tools.push(defineTool({
    name: 'bili_memory_snapshot',
    description: '创建记忆快照（保存所有记忆条目与候选区，文件在 memory/core/snapshots/，0600）。',
    inputSchema: objectSchema({}),
    validate() { return {} },
    async run() {
      const store = getMemoryStore()
      let res
      try { res = store.createSnapshot() } catch (error) { memoryFail(error, 'memory_snapshot_failed') }
      return success(redactValue(res, { pii: false }))
    },
  }))

  tools.push(defineTool({
    name: 'bili_memory_snapshots',
    description: '列出已有记忆快照。',
    inputSchema: objectSchema({}),
    validate() { return {} },
    async run() {
      const store = getMemoryStore()
      let items
      try { items = store.listSnapshots() } catch (error) { memoryFail(error, 'memory_snapshots_failed') }
      return success({ ok: true, count: items.length, items })
    },
  }))

  tools.push(defineTool({
    name: 'bili_memory_rollback',
    description: '回滚到某个记忆快照（恢复各类型 JSONL 与候选区并重建索引；需传 snapshot 文件名）。',
    inputSchema: objectSchema({
      snapshot: { type: 'string', pattern: '^[A-Za-z0-9._-]{3,120}\.json$', maxLength: 120 },
    }, ['snapshot']),
    validate(args) {
      const snapshot = requiredString(args, 'snapshot', { max: 120, pattern: /^[A-Za-z0-9._-]{3,120}\.json$/ })
      return { snapshot }
    },
    async run(clean) {
      const store = getMemoryStore()
      let res
      try { res = store.rollbackSnapshot(clean.snapshot) } catch (error) { memoryFail(error, 'memory_rollback_failed') }
      if (res && res.ok === false) fail('memory_snapshot_not_found', res.error || 'snapshot not found')
      return success(redactValue(res, { pii: false }))
    },
  }))

  tools.push(defineTool({
    name: 'bili_memory_export',
    description: '导出记忆库到 memory/exports/export-<时间>.json（可能含 owner-private 隐私内容，分享前请检查）。',
    inputSchema: objectSchema({}),
    validate() { return {} },
    async run() {
      const store = getMemoryStore()
      let res
      try { res = store.exportBundle() } catch (error) { memoryFail(error, 'memory_export_failed') }
      return success(redactValue({ ...res, warning: 'memory export may contain owner-private data; check before sharing' }, { pii: false }))
    },
  }))


  tools.push(defineTool({
    name: 'bili_memory_reflect',
    description: '运行记忆反思提取（模型）：把未处理的情景事件 + 本轮日报增量交给 Provider，严格 JSON 提炼 semantic/procedural/persona 记忆并自动写入长期记忆（自动归档矛盾旧记忆；semantic 标记为低信任 untrusted_content，注入时仅作参考）。Provider 未配置/未开启 memoryEnabled 时安全跳过。',
    inputSchema: objectSchema({
      dry_run: { type: 'boolean', description: '只预览不落盘（默认 false）' },
      force: { type: 'boolean', description: '忽略冷却立即执行（默认 true）' },
      report_text: { type: 'string', maxLength: 4000, description: '可选：本轮日报新增文本（缺省用已记录情景事件）' },
    }),
    validate(args) {
      const clean = {}
      if (args.dry_run !== undefined && args.dry_run !== null) {
        if (typeof args.dry_run !== 'boolean') invalid('dry_run', 'dry_run must be a boolean')
        clean.dryRun = args.dry_run
      }
      if (args.force !== undefined && args.force !== null) {
        if (typeof args.force !== 'boolean') invalid('force', 'force must be a boolean')
        clean.force = args.force
      }
      if (args.report_text !== undefined && args.report_text !== null) {
        clean.reportText = requiredString(args, 'report_text', { max: 4000 })
      }
      return clean
    },
    async run(clean) {
      const reflector = getMemoryReflector()
      let res
      try {
        res = await reflector.reflect({
          reportText: clean.reportText || '',
          dryRun: clean.dryRun === true,
          force: clean.force !== false,
        })
      } catch (error) {
        memoryFail(error, 'memory_reflect_failed')
      }
      return success(redactValue(res, { pii: false }))
    },
  }))

  // ───────────────────────── 工具路由 / 分组编排 ─────────────────────────

  const TOOL_GROUP_SPECS = Object.freeze([
    { group: 'account', title: '账号 / 登录', description: '当前登录身份、扫码登录流程', tools: ['bili_whoami', 'bili_login_start', 'bili_login_poll'] },
    { group: 'content', title: '内容阅读', description: '搜索、字幕、评论、视频信息、弹幕、封面、画面帧、收藏夹列表', tools: ['bili_search', 'bili_subtitle', 'bili_comments', 'bili_video_info', 'bili_danmaku', 'bili_cover', 'bili_frames', 'bili_fav_folders'] },
    { group: 'user', title: 'UP 主查询 / 关注', description: '按 UID 或自然语言查询 UP 主、返回综合候选视频，并支持关注/取关', tools: ['bili_query_up', 'bili_follow_up'] },
    { group: 'media', title: '转写 / 下载', description: '本地 ASR 转写与标准 video-pack 打包下载', tools: ['bili_transcribe_start', 'bili_transcribe_result', 'bili_download_pack_start', 'bili_download_pack_result'] },
    { group: 'actions', title: '受闸门写操作', description: '评论、私信、封面图片私信、收藏、评论复核', tools: ['bili_reply', 'bili_send_message', 'bili_send_image', 'bili_triple', 'bili_fav_today', 'bili_verify'] },
    { group: 'tasks', title: '整轮任务', description: '触发/查看/取消内置 Agent Core 值班轮任务', tools: ['bili_run_start', 'bili_task_status', 'bili_task_cancel'] },
    { group: 'history', title: '历史 / 报告', description: '日报读取、看过的视频、私信上下文清除', tools: ['bili_report_get', 'bili_watched_list', 'bili_dm_context_clear'] },
    { group: 'memory', title: '长期记忆系统', description: '记忆检索/写入/反馈/遗忘/画像/自动更新与矛盾归档/整合/快照回滚/导出', tools: ['bili_memory_remember', 'bili_memory_search', 'bili_memory_get', 'bili_memory_feedback', 'bili_memory_forget', 'bili_memory_profile', 'bili_memory_candidates', 'bili_memory_review', 'bili_memory_stats', 'bili_memory_consolidate', 'bili_memory_snapshot', 'bili_memory_snapshots', 'bili_memory_rollback', 'bili_memory_export', 'bili_memory_reflect'] },
    { group: 'system', title: '配置 / 状态 / 诊断', description: '状态、配置读写、就绪探针、自检、诊断、更新检查', tools: ['bili_status', 'bili_config_get', 'bili_config_update', 'bili_setup', 'bili_check', 'bili_diagnose', 'bili_selfcheck', 'bili_update_check'] },
  ])
  const routerRegistry = new Map(tools.map((def) => [def.name, def]))
  const routerGroupOfTool = new Map()
  const routerGroups = TOOL_GROUP_SPECS.map((spec) => {
    const members = spec.tools.filter((name) => routerRegistry.has(name))
    for (const name of members) {
      if (!routerGroupOfTool.has(name)) routerGroupOfTool.set(name, spec.group)
    }
    return { ...spec, tools: members }
  })
  const ungrouped = [...routerRegistry.keys()].filter((name) => !routerGroupOfTool.has(name))
  if (ungrouped.length) {
    routerGroups.push({ group: 'other', title: '其他', description: '未分组工具', tools: ungrouped })
    for (const name of ungrouped) routerGroupOfTool.set(name, 'other')
  }

  tools.push(defineTool({
    name: 'bili_tool_router',
    description: 'MCP 工具路由/分组编排：按分组发现工具、查看工具 schema，并通过统一入口调用组内工具（原有各工具保持注册与行为不变）。action: list_groups（默认）| list_tools | describe | call。',
    inputSchema: objectSchema({
      action: { type: 'string', enum: ['list_groups', 'list_tools', 'describe', 'call'], description: '路由动作（省略时：给了 tool 视为 call，否则按 group/list_groups 推断）' },
      group: { type: 'string', maxLength: 40, description: '工具分组名（account/content/media/actions/tasks/history/memory/system）' },
      tool: { type: 'string', maxLength: 80, description: '要查看或调用的工具名（如 bili_memory_search）' },
      args: { type: 'object', description: '调用目标工具时的参数对象（与直接调用该工具完全一致）' },
    }),
    validate(args) {
      const clean = {}
      if (args.action !== undefined && args.action !== null) {
        const action = requiredString(args, 'action', { max: 20 })
        if (!['list_groups', 'list_tools', 'describe', 'call'].includes(action)) invalid('action', 'invalid router action')
        clean.action = action
      }
      if (args.group !== undefined && args.group !== null) {
        const group = requiredString(args, 'group', { max: 40 })
        if (!routerGroups.some((g) => g.group === group)) invalid('group', 'unknown tool group')
        clean.group = group
      }
      if (args.tool !== undefined && args.tool !== null) {
        const tool = requiredString(args, 'tool', { max: 80 })
        if (!routerRegistry.has(tool)) invalid('tool', 'unknown tool')
        if (clean.group) {
          const owner = routerGroupOfTool.get(tool)
          if (owner !== clean.group) invalid('tool', 'tool does not belong to the specified group')
        }
        clean.tool = tool
      }
      if (args.args !== undefined && args.args !== null) {
        if (!isPlainObject(args.args)) invalid('args', 'args must be an object')
        clean.args = args.args
      }
      const action = clean.action || (clean.tool ? 'call' : (clean.group ? 'list_tools' : 'list_groups'))
      if (action === 'describe' && !clean.tool) invalid('tool', 'describe requires tool')
      if (action === 'call') {
        if (!clean.tool) invalid('tool', 'call requires tool')
        if (clean.tool === 'bili_tool_router') invalid('tool', 'router cannot call itself')
      }
      clean.action = action
      return clean
    },
    async run(clean, context) {
      if (clean.action === 'list_groups') {
        return success({
          ok: true,
          totalTools: routerRegistry.size,
          groups: routerGroups.map((g) => ({
            group: g.group,
            title: g.title,
            description: g.description,
            count: g.tools.length,
            tools: g.tools,
          })),
        })
      }
      if (clean.action === 'list_tools') {
        const specs = clean.group
          ? routerGroups.filter((g) => g.group === clean.group)
          : routerGroups
        const out = []
        for (const g of specs) {
          for (const name of g.tools) {
            const def = routerRegistry.get(name)
            out.push({
              name,
              group: g.group,
              description: def.description || '',
              schema_available: true,
            })
          }
        }
        return success({ ok: true, count: out.length, ...(clean.group ? { group: clean.group } : {}), tools: out })
      }
      if (clean.action === 'describe') {
        const def = routerRegistry.get(clean.tool)
        return success({
          ok: true,
          tool: {
            name: def.name,
            group: routerGroupOfTool.get(def.name),
            description: def.description || '',
            inputSchema: def.inputSchema,
          },
        })
      }
      if (clean.action === 'call') {
        const def = routerRegistry.get(clean.tool)
        const targetArgs = clean.args || {}
        // 目标工具自己的 handler 会做与直接调用完全一致的参数校验、权限/服务检查与错误包装
        return await def.handler(targetArgs, context)
      }
      fail('invalid_input', 'invalid router action')
    },
  }))

  // 工具暴露过滤（可选）：菜单仍然建全量工具（router 的 registry 保持完整），
  // 只把对外 tools/list 的列表按 BILI_MCP_EXPOSED_GROUPS / BILI_MCP_ROUTER_ONLY 过滤。
  let exposedTools = tools
  if (routerOnly === true) {
    exposedTools = tools.filter((def) => def.name === 'bili_tool_router')
  } else if (Array.isArray(exposedGroups) && exposedGroups.length > 0) {
    const allowedGroups = new Set(exposedGroups.map((g) => String(g).trim()).filter(Boolean))
    const allowedNames = new Set(['bili_tool_router'])
    for (const g of routerGroups) {
      if (allowedGroups.has(g.group)) {
        for (const name of g.tools) allowedNames.add(name)
      }
    }
    exposedTools = tools.filter((def) => allowedNames.has(def.name))
  }

  // WebUI 等内部管理面需要全量工具定义（不受 MCP tools/list 暴露过滤影响）；
  // 用不可枚举属性挂上，序列化/遍历/测试断言仍只看到对外暴露的列表。
  Object.defineProperty(exposedTools, 'allTools', {
    value: Object.freeze(tools.slice()),
    enumerable: false,
    configurable: false,
    writable: false,
  })
  return Object.freeze(exposedTools)
}

export default createToolDefinitions
