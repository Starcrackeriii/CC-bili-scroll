/**
 * lib/config-store.mjs —— 独立版的配置存储（不依赖 DSH context）
 * ============================================================================
 * 语义提取自旧 index.js 的 DEFAULTS / normalize / clampPatch：
 *   1. 逐字段按默认值的类型校验，拿不准就回退默认值（旧版踩过非标量配置把宿主带崩）✓
 *   2. 范围钳制收在一处（写和读两头都过一遍）✓
 *   3. 未知字段与密钥类字段一律丢弃 —— config.json 绝不存密钥（密钥走环境变量）✓
 *   4. 原子落盘：先写同目录临时文件，再 rename 覆盖，进程中断不会留下半截 JSON ✓
 * 不含 DSH 原生设置页对账（没有 ctx、没有 _set、没有 hostDiff）。
 * ============================================================================
 */
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import path from 'node:path'

const MAX_SAFE = Number.MAX_SAFE_INTEGER

const frozenEmpty = () => Object.freeze([])

export const DEFAULT_CONFIG = Object.freeze({
  dmWatch: true,
  dmWatchMinutes: 1,
  dmReplyPerDay: 0,
  dmOwnerUid: 0,
  personaPrompt: '',
  personaSource: '',
  perDay: 5,
  peakValley: false,
  noon: true,
  night: true,
  autoComment: false,
  transcribe: false,
  asrModel: 'small',
  dmMode: 'only',
  dmUid: 0,
  keywords: frozenEmpty(),
  commentPerRound: 1,
  mentionName: '',
  pythonPath: 'python',
  dshBin: '',
  headlessProfile: 'headless',
  overlayMcp: true,
  workspace: '',
  reportLevel: 'full',
  replyToComments: false,
  replyPerRound: 1,
  favFolderId: 0,
  manualMax: 3,
  manualCooldownMin: 3,
  searchSort: 'pubdate',
  searchPages: 2,
  fetchPerRound: 8,
  minPlay: 8000,
  watchFollowings: false,
  excludeWords: frozenEmpty(),
  commentLength: 'medium',
  modelProvider: '',
  modelName: '',
  providerBaseUrl: '',
  providerModel: '',
  providerSupportsImages: false,
  allowInsecureLocalProvider: false,
  runTimeoutMinutes: 20,
  agentMaxTurns: 40,
  agentMaxToolCalls: 80,
  memoryEnabled: false,
  memoryBudgetTokens: 1500,
  memoryReflectEnabled: true,
})

/** 数值字段的合法范围 —— 写补丁、读文件、保存后都走这一份。 */
const NUMERIC_BOUNDS = {
  dmWatchMinutes: [0.25, 120],
  dmReplyPerDay: [0, 20],
  dmOwnerUid: [0, MAX_SAFE],
  perDay: [0, 50],
  dmUid: [0, MAX_SAFE],
  commentPerRound: [0, 20],
  replyPerRound: [1, 10],
  favFolderId: [0, MAX_SAFE],
  manualMax: [1, 50],
  manualCooldownMin: [0, 120],
  searchPages: [1, 20],
  fetchPerRound: [1, 50],
  minPlay: [0, MAX_SAFE],
  runTimeoutMinutes: [1, 120],
  agentMaxTurns: [1, 200],
  agentMaxToolCalls: [0, 2000],
  memoryBudgetTokens: [200, 8000],
}

/** UID / 收藏夹 id / Agent 循环上限只取整数部分。 */
const INTEGER_KEYS = new Set(['dmOwnerUid', 'dmUid', 'favFolderId', 'agentMaxTurns', 'agentMaxToolCalls', 'minPlay', 'memoryBudgetTokens'])

/** 合法值枚举；非法字符串回退到旧版约定的默认值。 */
const ENUM_FIELDS = {
  reportLevel: { values: ['full', 'brief', 'off'], fallback: 'full' },
  dmMode: { values: ['off', 'only', 'both'], fallback: 'only' },
}

/** 字符串上限（与旧 index.js 一致；新增字段给一个足够宽松的安全上限）。 */
const STRING_LIMITS = {
  personaPrompt: 60000,
  modelProvider: 120,
  modelName: 160,
  providerBaseUrl: 2048,
  providerModel: 160,
  personaSource: 4096,
}

/** 路径 / 模型名之类的字符串去首尾空白（与旧 clampPatch 的模型字段一致）。 */
const TRIM_STRINGS = new Set(['modelProvider', 'modelName', 'providerBaseUrl', 'providerModel', 'personaSource'])

/** 密钥类字段：config.json 不接受，见到就丢。 */
const SECRET_KEY_RE = /(api[_-]?key|token|secret|credential|passw(?:or)?d)/i

const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key)
const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

function isSecretKey(key) {
  return typeof key === 'string' && SECRET_KEY_RE.test(key)
}

function parseFiniteNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (typeof value === 'string') {
    const text = value.trim()
    if (!text) return undefined
    const num = Number(text)
    return Number.isFinite(num) ? num : undefined
  }
  return undefined
}

function normalizeNumber(key, value) {
  const num = parseFiniteNumber(value)
  if (num === undefined) return undefined
  const [min, max] = NUMERIC_BOUNDS[key] || [-MAX_SAFE, MAX_SAFE]
  let out = Math.max(min, Math.min(num, max))
  if (INTEGER_KEYS.has(key)) out = Math.floor(out)
  return out
}

function hasQueryString(text) {
  const hashIndex = text.indexOf('#')
  const beforeHash = hashIndex === -1 ? text : text.slice(0, hashIndex)
  return beforeHash.includes('?')
}

function normalizeString(key, value) {
  if (typeof value !== 'string') return undefined
  let out = value
  if (TRIM_STRINGS.has(key)) out = out.trim()
  const enumSpec = ENUM_FIELDS[key]
  if (enumSpec) {
    const text = out.trim()
    return enumSpec.values.includes(text) ? text : enumSpec.fallback
  }
  // providerBaseUrl 不接受查询字符串：常见 ?api_key=... 之类密钥会被
  // config_get / status / diagnose 原样回显；清空后由 Provider 校验报告未配置。
  if (key === 'providerBaseUrl' && hasQueryString(out)) return ''
  const limit = STRING_LIMITS[key]
  if (limit !== undefined && out.length > limit) out = out.slice(0, limit)
  return out
}

function normalizeArray(value) {
  if (!Array.isArray(value)) return undefined
  return value.filter((item) => typeof item === 'string')
}

function normalizeField(key, value) {
  if (value === undefined || value === null) return undefined
  const def = DEFAULT_CONFIG[key]
  if (Array.isArray(def)) return normalizeArray(value)
  if (typeof def === 'number') return normalizeNumber(key, value)
  if (typeof def === 'boolean') return typeof value === 'boolean' ? value : undefined
  if (typeof def === 'string') return normalizeString(key, value)
  return undefined
}

/**
 * 把任意输入归一化成一份完整配置：
 * 缺失/无效字段回退默认值，越界数字钳到范围内，未知与密钥字段丢弃。
 */
export function normalizeConfig(input) {
  const src = isPlainObject(input) ? input : {}
  const out = {}
  for (const key of Object.keys(DEFAULT_CONFIG)) {
    const def = DEFAULT_CONFIG[key]
    const value = hasOwn(src, key) ? normalizeField(key, src[key]) : undefined
    if (value === undefined) out[key] = Array.isArray(def) ? [] : def
    else out[key] = value
  }
  return out
}

/**
 * 清洗一份待写入的配置补丁：
 * 只保留已知字段；类型不对的字段直接丢掉（不覆盖已有值）；越界值钳制；
 * 未知字段、旧 DSH 的 `_set`、以及任何密钥类字段全部剔除。
 */
export function clampConfigPatch(patch) {
  if (!isPlainObject(patch)) return {}
  const out = {}
  for (const key of Object.keys(patch)) {
    if (isSecretKey(key)) continue
    if (!hasOwn(DEFAULT_CONFIG, key)) continue
    const value = normalizeField(key, patch[key])
    if (value === undefined) continue
    out[key] = value
  }
  return out
}

function assertAppHome(appHome) {
  if (typeof appHome !== 'string' || appHome.trim() === '') {
    throw new TypeError('appHome must be a non-empty string')
  }
  return appHome
}

/** 读取 `<appHome>/config.json`；文件不存在 / 损坏 / 非对象时回退默认值。 */
export function loadConfig(appHome) {
  const file = path.join(assertAppHome(appHome), 'config.json')
  let raw
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    raw = undefined
  }
  return normalizeConfig(raw)
}

/**
 * 把补丁合并进现有配置并原子写入 `<appHome>/config.json`：
 * 先写同目录临时文件，再 rename 覆盖；失败时清掉临时文件。
 */
export function saveConfig(appHome, patch) {
  const home = assertAppHome(appHome)
  const current = loadConfig(home)
  const clean = clampConfigPatch(patch)
  const next = normalizeConfig({ ...current, ...clean })

  const file = path.join(home, 'config.json')
  mkdirSync(home, { recursive: true })
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
  let renamed = false
  try {
    writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
    renameSync(tmp, file)
    renamed = true
  } finally {
    if (!renamed) {
      try { rmSync(tmp, { force: true }) } catch { /* 清理临时文件失败不掩盖原错误 */ }
    }
  }
  return next
}
