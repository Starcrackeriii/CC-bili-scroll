/**
 * server/daemon.mjs —— 独立版常驻服务的组合根（composition root）
 * ============================================================================
 * 把 App Home、配置、Bilibili Core、Provider / Agent Core、任务与会话存储、
 * MCP 工具定义、Streamable HTTP 端点、本地 bearer 令牌、单实例锁、更新检查与
 * 自动化服务组装成一个常驻 daemon。本身不依赖 DSH，也不写插件包目录。
 *
 * 生命周期：
 *   · startDaemon({ appHome, env, logger, httpServerFactory, ...deps }) ->
 *     { endpoint, url, host, port, path, setupHints, stop(), ... }
 *   · 启动前先校验配置与绑定参数（无效即明确报错）；随后抢占单实例锁，再读取/创建
 *     本地令牌、铺运行脚本与值班章程、构造各服务，先监听 HTTP，最后启动自动化服务。
 *   · 任何启动失败都按逆序清理已打开资源（自动化 -> HTTP -> Bilibili Core -> 锁）。
 *   · stop() 幂等，按逆序关闭：AutomationService -> HTTP transport -> Bilibili Core -> 锁；
 *     返回的 Promise 相同；单步失败只记录脱敏错误，绝不抛出未处理的拒绝。
 *
 * 安全边界：
 *   · 本地 bearer 令牌与 BILI_AGENT_API_KEY 绝不出现在日志、返回值、setupHints、
 *     诊断输出或错误消息中；
 *   · Provider 未配置时 daemon 仍正常启动，只读 MCP 工具照常可用；手动 Agent 任务以
 *     provider_unconfigured 明确失败，自动调度直接跳过且不消耗窗口，绝不假装成功；
 *   · 工具处理器只拿得到空的可信上下文（没有任何模型可填的 principal/force/roundId）；
 *   · Python MCP 子进程通过 BILI_MCP_TOOLS 白名单只拿到必要的工具，且不继承 API key。
 * ============================================================================
 */
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import http from 'node:http'
import { isIP } from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveAppHome } from '../lib/app-home.mjs'
import { loadConfig, normalizeConfig, saveConfig } from '../lib/config-store.mjs'
import { cleanupLegacyRuntimeFiles, ensureCharter } from '../lib/state.mjs'
import { defaultMemoryDir, ensureMemoryLayout, migrateLegacyMemoryLayout, personaDirOf } from '../lib/memory-layout.mjs'
import { createBilibiliCore } from '../lib/bilibili-core.mjs'
import { createStateStore } from '../lib/state-store.mjs'
import { createMemoryStore } from '../lib/memory-store.mjs'
import { createMemoryConsolidator } from '../lib/memory-consolidator.mjs'
import { createMemoryReflector } from '../lib/memory-reflector.mjs'
import { createTaskStore } from '../lib/task-store.mjs'
import { createConversationStore } from '../lib/conversation-store.mjs'
import { createHistoryService } from '../lib/history-service.mjs'
import { createBilibiliActions } from '../lib/bilibili-actions.mjs'
import { createUpdater } from '../lib/updater.mjs'
import { createDutyAgent } from '../lib/duty-agent.mjs'
import { createAgentCore } from '../lib/agent-core.mjs'
import { createToolDefinitions } from '../lib/mcp-tool-definitions.mjs'
import {
  DEFAULT_MCP_HOST,
  DEFAULT_MCP_PATH,
  DEFAULT_MCP_PORT,
  createMcpServer,
  startMcpHttpServer,
} from '../lib/mcp-server.mjs'
import { loadOrCreateLocalToken } from '../lib/local-auth.mjs'
import { acquireServiceLock } from '../lib/service-lock.mjs'
import { createAutomationService } from '../lib/automation-service.mjs'
import { createWebUiHandler } from '../lib/webui.mjs'
import { loadProviderConfig } from '../lib/provider-config.mjs'
import { ProviderError, createOpenAICompatibleProvider } from '../lib/provider/openai-compatible.mjs'
import { loadCred } from '../lib/dm.mjs'
import { loginPoll, loginStart, renderQrPng, saveCredential } from '../lib/login.mjs'

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PACKAGE_MCP_SERVER = path.join(PACKAGE_ROOT, 'vendor', 'bilibili-mcp', 'mcp_server.py')
const PACKAGE_PY_LIB_DIR = path.join(PACKAGE_ROOT, 'lib')
const require = createRequire(import.meta.url)
const pkg = (() => {
  try { return require('../package.json') } catch { return { version: '0.0.0' } }
})()

/** Python MCP 子进程允许注册/调用的工具（bili_favorite_add 只供受闸门的收藏动作使用，不暴露给模型）。 */
export const BILI_CORE_TOOLS = Object.freeze([
  'bili_check_credential',
  'bili_search',
  'bili_subtitle',
  'bili_comments',
  'bili_video_info',
  'bili_danmaku',
  'bili_cover',
  'bili_frames',
  'bili_recommend',
  'bili_followings',
  'bili_user_videos',
  'bili_user_info',
  'bili_search_user',
  'bili_follow_user',
  'bili_transcribe',
  'bili_transcribe_start',
  'bili_transcribe_result',
  'bili_download_pack_start',
  'bili_download_pack_result',
  'bili_reply',
  'bili_send_message',
  'bili_send_image',
  'bili_favorite_lists',
  'bili_favorite_add',
  'bili_triple',
])

export class DaemonError extends Error {
  constructor(code, message, extra = {}) {
    super(message)
    this.name = 'DaemonError'
    this.code = code
    if (extra && typeof extra === 'object') {
      for (const [key, value] of Object.entries(extra)) {
        if (key !== 'message' && key !== 'name' && key !== 'code') this[key] = value
      }
    }
  }
}

const isPlainObject = (value) => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

const BEARER_RE = /\b(Bearer|Basic)\s+[^\s"',;]+/gi
const TOKEN_SHAPE_RE = /\b(?:sk|rk|pk)[-_][A-Za-z0-9._-]{4,}\b/gi
const SECRET_PAIR_RE = /\b(api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|auth[_-]?token|token|tokens|secret|passw(?:or)?d|credential|authorization|cookie|sessdata|bili[_-]?jct|dedeuserid)\b\s*["']?\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi
const URL_CRED_RE = /(https?:\/\/[^/\s:@]+:)[^@\s/]+@/gi
const SECRET_ENV_KEY_RE = /(api[_-]?key|token|secret|passw(?:or)?d|credential)/i
const MAX_ERROR_CHARS = 300

/** 只做文本脱敏（保留换行，供诊断/日志尾部使用）。 */
export function redactSecretsText(input, secrets = []) {
  let text
  if (input === undefined || input === null) text = ''
  else if (input instanceof Error) text = input.message || input.name || 'error'
  else if (typeof input === 'string') text = input
  else text = String(input)
  const values = Array.from(new Set(
    (Array.isArray(secrets) ? secrets : [secrets])
      .filter((value) => typeof value === 'string' && value.length >= 4),
  )).sort((a, b) => b.length - a.length)
  for (const value of values) text = text.split(value).join('[REDACTED]')
  return text
    .replace(BEARER_RE, '$1 [REDACTED]')
    .replace(TOKEN_SHAPE_RE, '[REDACTED]')
    .replace(SECRET_PAIR_RE, '$1=[REDACTED]')
    .replace(URL_CRED_RE, '$1[REDACTED]@')
}

function sanitizeErrorMessage(error, secrets = []) {
  let raw
  if (typeof error === 'string') raw = error
  else if (error instanceof Error) raw = error.message || error.name
  else if (isPlainObject(error) && typeof error.message === 'string') raw = error.message
  else if (error === undefined || error === null) raw = 'unknown error'
  else raw = String(error)
  const cleaned = redactSecretsText(raw, secrets)
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim() || 'unknown error'
  return cleaned.length <= MAX_ERROR_CHARS ? cleaned : cleaned.slice(0, MAX_ERROR_CHARS - 1) + '…'
}

function serializeLogArg(arg) {
  if (typeof arg === 'string') return arg
  if (arg instanceof Error) return arg.message || arg.name || 'Error'
  if (arg === undefined || arg === null) return String(arg)
  if (typeof arg === 'object') {
    try { return JSON.stringify(arg) } catch { return String(arg) }
  }
  return String(arg)
}

function createSafeLogger(logger, getSecrets) {
  const secrets = () => (typeof getSecrets === 'function' ? getSecrets() : [])
  const emit = (level, args) => {
    const target = logger && typeof logger === 'object' ? (logger[level] || logger.log) : null
    if (typeof target !== 'function') return
    const redacted = args.map((arg) => redactSecretsText(serializeLogArg(arg), secrets())
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim())
    try { target.apply(logger, redacted) } catch { /* 日志失败不能影响服务 */ }
  }
  return {
    info: (...args) => emit('info', args),
    warn: (...args) => emit('warn', args),
    error: (...args) => emit('error', args),
    debug: (...args) => emit('debug', args),
    log: (...args) => emit('log', args),
  }
}

// ───────────────────────── 配置存储适配 ─────────────────────────

/**
 * 默认 configStore 适配器：
 *   · get() 每次从 appHome/config.json 读取并归一化，再带上运行时 asrInstalled；
 *   · save(patch) 走 config-store 的原子写入与密钥字段剔除；
 *   · refresh() 不缓存（get 始终读盘），返回 undefined。
 */
export function createDaemonConfigStore({ appHome } = {}) {
  if (typeof appHome !== 'string' || appHome.trim() === '') {
    throw new TypeError('appHome must be a non-empty string')
  }
  const home = path.resolve(appHome)
  const asrPythonChecks = new Map()
  const pythonHasAsr = (cfg) => {
    const python = typeof cfg?.pythonPath === 'string' && cfg.pythonPath.trim() ? cfg.pythonPath.trim() : 'python'
    if (!asrPythonChecks.has(python)) asrPythonChecks.set(python, checkAsrDependencies(python))
    return asrPythonChecks.get(python)
  }
  const detectAsrInstalled = (cfg) => existsSync(path.join(home, '.venv-asr')) || pythonHasAsr(cfg)
  const get = () => {
    const cfg = loadConfig(home)
    return { ...cfg, asrInstalled: detectAsrInstalled(cfg) }
  }
  const save = (patch) => saveConfig(home, patch)
  return Object.freeze({
    get,
    loadConfig: get,
    refresh: () => undefined,
    save,
    saveConfig: save,
  })
}

function readStrictConfigFile(home, secrets) {
  const file = path.join(home, 'config.json')
  let text
  try {
    text = readFileSync(file, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return normalizeConfig({})
    throw new DaemonError('invalid_config', `config.json could not be read (${error?.code || 'error'})`)
  }
  let raw
  try {
    raw = JSON.parse(text)
  } catch {
    throw new DaemonError('invalid_config', 'config.json is not valid JSON')
  }
  if (!isPlainObject(raw)) {
    throw new DaemonError('invalid_config', 'config.json must contain a JSON object')
  }
  return normalizeConfig(raw)
}

function loadInitialConfig({ home, configStore, injected, secrets }) {
  if (injected) {
    try {
      if (typeof configStore.refresh === 'function') configStore.refresh()
      let raw
      if (typeof configStore.get === 'function') raw = configStore.get()
      else if (typeof configStore.loadConfig === 'function') raw = configStore.loadConfig()
      else throw new Error('configStore exposes no read method')
      if (!isPlainObject(raw)) throw new Error('configuration is not an object')
      return normalizeConfig(raw)
    } catch (error) {
      if (error instanceof DaemonError) throw error
      throw new DaemonError('invalid_config', `configuration could not be read: ${sanitizeErrorMessage(error, secrets)}`)
    }
  }
  return readStrictConfigFile(home, secrets)
}

function isLoopbackHost(value) {
  if (typeof value !== 'string' || value.trim() === '') return false
  const host = value.trim().toLowerCase().replace(/^\[|\]$/g, '')
  if (host === 'localhost' || host === '::1' || host === '::ffff:127.0.0.1') return true
  return isIP(host) === 4 && host.startsWith('127.')
}

function isBareIpHost(value) {
  if (typeof value !== 'string' || value.trim() === '') return false
  return isIP(value.trim().toLowerCase().replace(/^\[|\]$/g, '')) !== 0
}

function isTruthyFlag(value) {
  if (value === true || value === 1) return true
  if (typeof value === 'number') return value === 1
  if (typeof value !== 'string') return false
  return ['1', 'true', 'yes', 'on'].includes(value.trim().toLowerCase())
}

function readBindConfig({ env, options }) {
  const source = env && typeof env === 'object' ? env : {}
  const pick = (names) => {
    for (const name of names) {
      const value = source[name]
      if (typeof value === 'string' && value.trim() !== '') return value.trim()
    }
    return undefined
  }
  const rawHost = options.host !== undefined ? options.host : pick(['BILI_DAEMON_HOST', 'BILI_MCP_HOST'])
  const host = rawHost === undefined ? DEFAULT_MCP_HOST : String(rawHost).trim()
  const allowRemoteRaw = options.allowRemote !== undefined
    ? options.allowRemote
    : pick(['BILI_DAEMON_ALLOW_REMOTE'])
  const allowNonLoopback = isTruthyFlag(allowRemoteRaw)
  if (!isLoopbackHost(host)) {
    if (!allowNonLoopback) {
      throw new DaemonError(
        'invalid_config',
        'daemon bind host must be a loopback address (127.0.0.1, localhost, or ::1); set BILI_DAEMON_ALLOW_REMOTE=1 to allow a non-loopback bind (HTTP MCP bearer token still required)',
      )
    }
    if (!isBareIpHost(host)) {
      throw new DaemonError(
        'invalid_config',
        'daemon bind host must be a valid IP address (e.g. 0.0.0.0, ::, or a LAN IP) when BILI_DAEMON_ALLOW_REMOTE=1',
      )
    }
  }

  const pickPortValue = () => {
    for (const name of ['BILI_DAEMON_PORT', 'BILI_MCP_PORT']) {
      const value = source[name]
      if (typeof value === 'number' && Number.isFinite(value)) return value
      if (typeof value === 'string' && value.trim() !== '') return value.trim()
    }
    return undefined
  }
  const rawPort = options.port !== undefined ? options.port : pickPortValue()
  let port = DEFAULT_MCP_PORT
  if (rawPort !== undefined) {
    if (typeof rawPort === 'number') {
      if (!Number.isInteger(rawPort) || rawPort < 0 || rawPort > 65535) {
        throw new DaemonError('invalid_config', 'daemon port must be an integer between 0 and 65535')
      }
      port = rawPort
    } else {
      const text = String(rawPort).trim()
      if (!/^\d{1,5}$/.test(text) || Number(text) > 65535) {
        throw new DaemonError('invalid_config', 'daemon port must be an integer between 0 and 65535')
      }
      port = Number(text)
    }
  }

  const rawPath = options.path !== undefined ? options.path : pick(['BILI_DAEMON_PATH', 'BILI_MCP_PATH'])
  const mcpPath = rawPath === undefined ? DEFAULT_MCP_PATH : String(rawPath).trim()
  if (!mcpPath.startsWith('/') || mcpPath.includes('?') || mcpPath.includes('#') || /\s/.test(mcpPath)) {
    throw new DaemonError('invalid_config', 'daemon MCP path must start with "/" and contain no query, hash, or whitespace')
  }
  return { host, port, path: mcpPath, allowNonLoopback: allowNonLoopback && !isLoopbackHost(host) }
}

function resolveMemoryDir({ home, env, options }) {
  const source = env && typeof env === 'object' ? env : {}
  let raw
  if (options && options.memoryDir !== undefined && options.memoryDir !== null) raw = options.memoryDir
  else raw = typeof source.BILI_MEMORY_DIR === 'string' ? source.BILI_MEMORY_DIR.trim() : ''
  if (raw === undefined || raw === null || raw === '') return defaultMemoryDir(home)
  if (typeof raw !== 'string' || raw.includes('\0')) {
    throw new DaemonError('invalid_config', 'BILI_MEMORY_DIR must be a non-empty path string')
  }
  const dir = path.resolve(home, raw)
  const rel = path.relative(home, dir)
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new DaemonError('invalid_config', 'BILI_MEMORY_DIR must be inside the app home')
  }
  return dir
}

// ───────────────────────── Provider ─────────────────────────

function providerReasons(loaded) {
  const reasons = []
  if (!loaded.baseUrl) reasons.push('missing_or_invalid_base_url')
  if (!loaded.model) reasons.push('missing_model')
  if (!loaded.apiKey) reasons.push('missing_api_key')
  return reasons
}

export function providerStatusFromConfig({ config, env }) {
  const loaded = loadProviderConfig({ config: normalizeConfig(config), env })
  const reasons = providerReasons(loaded)
  return {
    configured: loaded.configured === true,
    status: loaded.configured === true ? 'configured' : 'unconfigured',
    baseUrl: loaded.baseUrl,
    model: loaded.model,
    supportsImages: loaded.supportsImages === true,
    keyConfigured: loaded.hasApiKey === true,
    reasons,
  }
}

function createDynamicProvider({ configStore, env, fetchImpl }) {
  let cached = null
  let cachedSignature = ''
  const readLoaded = () => {
    let raw
    try {
      raw = typeof configStore.get === 'function' ? configStore.get() : configStore.loadConfig()
    } catch {
      throw new ProviderError('Provider configuration could not be read', { code: 'invalid_config' })
    }
    return loadProviderConfig({ config: normalizeConfig(raw), env })
  }
  return {
    capabilities() {
      try {
        const loaded = readLoaded()
        return { tools: true, images: loaded.supportsImages === true, parallelToolCalls: false }
      } catch {
        return { tools: true, images: false, parallelToolCalls: false }
      }
    },
    async complete(input) {
      const loaded = readLoaded()
      if (!loaded.configured) {
        const reasons = providerReasons(loaded).join(', ')
        throw new ProviderError(
          `Provider is not configured (configuration incomplete: ${reasons || 'missing configuration'}); configure providerBaseUrl/providerModel and set BILI_AGENT_API_KEY`,
          { code: 'unconfigured' },
        )
      }
      const signature = `${loaded.baseUrl}|${loaded.model}|${loaded.supportsImages ? '1' : '0'}|${loaded.apiKey}`
      if (!cached || cachedSignature !== signature) {
        cached = createOpenAICompatibleProvider({
          baseUrl: loaded.baseUrl,
          model: loaded.model,
          apiKey: loaded.apiKey,
          supportsImages: loaded.supportsImages,
          fetchImpl: typeof fetchImpl === 'function' ? fetchImpl : globalThis.fetch,
        })
        cachedSignature = signature
      }
      return cached.complete(input)
    },
  }
}

async function resolveProvider({ options, configStore, env, fetchImpl }) {
  if (options.provider !== undefined && options.provider !== null) {
    if (typeof options.provider.complete !== 'function') {
      throw new DaemonError('provider_invalid', 'injected provider must expose complete()')
    }
    return options.provider
  }
  if (typeof options.providerFactory === 'function') {
    let cfg
    try {
      const raw = typeof configStore.get === 'function' ? configStore.get() : configStore.loadConfig()
      cfg = normalizeConfig(raw)
    } catch {
      throw new DaemonError('invalid_config', 'configuration could not be read')
    }
    const loaded = loadProviderConfig({ config: cfg, env })
    let created
    try {
      created = await options.providerFactory({ config: cfg, loaded, env, fetchImpl })
    } catch (error) {
      throw new DaemonError('provider_factory_failed', `providerFactory failed: ${sanitizeErrorMessage(error)}`)
    }
    if (!created || typeof created.complete !== 'function') {
      throw new DaemonError('provider_invalid', 'providerFactory must return a provider with complete()')
    }
    return created
  }
  return createDynamicProvider({ configStore, env, fetchImpl })
}

// ───────────────────────── 诊断 ─────────────────────────

const SENSITIVE_CONFIG_KEYS = new Set([
  'personaPrompt',
  'personaSource',
  'mentionName',
  'workspace',
  'dshBin',
  'dmUid',
  'dmOwnerUid',
  'keywords',
  'excludeWords',
  'pythonPath',
])

export function maskConfigForOutput(cfg) {
  if (!isPlainObject(cfg)) return cfg
  const out = {}
  for (const [key, value] of Object.entries(cfg)) {
    if (!SENSITIVE_CONFIG_KEYS.has(key)) {
      out[key] = value
      continue
    }
    if (value === undefined || value === null || value === '' || (Array.isArray(value) && value.length === 0)) {
      out[key] = Array.isArray(value) ? [] : ''
    } else if (Array.isArray(value)) {
      out[key] = `(已填 ${value.length} 项)`
    } else if (typeof value === 'string') {
      out[key] = `(已填 ${value.length} 字)`
    } else {
      out[key] = '(已填)'
    }
  }
  return out
}

function collectRedactionSecrets({ appHome, env }) {
  const secrets = []
  if (env && typeof env.BILI_AGENT_API_KEY === 'string' && env.BILI_AGENT_API_KEY.trim()) {
    secrets.push(env.BILI_AGENT_API_KEY.trim())
  }
  if (env && typeof env.BILI_LOCAL_TOKEN === 'string' && env.BILI_LOCAL_TOKEN.trim()) {
    secrets.push(env.BILI_LOCAL_TOKEN.trim())
  }
  try {
    const tokenFile = path.join(appHome, 'secrets', 'local-token')
    if (existsSync(tokenFile)) {
      const text = readFileSync(tokenFile, 'utf8').trim()
      if (text) secrets.push(text)
    }
  } catch { /* 读不到就不加 */ }
  return secrets
}

function credentialPresent(appHome) {
  try { return Boolean(loadCred(appHome)) } catch { return false }
}

function runtimeScriptPresent() {
  return existsSync(PACKAGE_MCP_SERVER)
}

function asrInstalledOf(configStore) {
  try {
    const raw = typeof configStore?.get === 'function' ? configStore.get() : null
    return isPlainObject(raw) && raw.asrInstalled === true
  } catch {
    return false
  }
}

function pythonCommandOf(configStore) {
  try {
    const cfg = typeof configStore?.get === 'function' ? configStore.get() : null
    const raw = isPlainObject(cfg) ? cfg.pythonPath : ''
    return typeof raw === 'string' && raw.trim() ? raw.trim() : 'python'
  } catch {
    return 'python'
  }
}

export function checkPython(pythonCommand) {
  const command = typeof pythonCommand === 'string' && pythonCommand.trim() ? pythonCommand.trim() : 'python'
  try {
    const result = spawnSync(command, ['--version'], {
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    if (result.error || result.status !== 0) return { ok: false, version: '' }
    const text = `${result.stdout || ''} ${result.stderr || ''}`.trim()
    const firstLine = text.split(/\r?\n/).find((line) => line.trim()) || ''
    return { ok: true, version: firstLine.slice(0, 120) }
  } catch {
    return { ok: false, version: '' }
  }
}

function checkPythonDependencies(pythonCommand) {
  const command = typeof pythonCommand === 'string' && pythonCommand.trim() ? pythonCommand.trim() : 'python'
  try {
    const result = spawnSync(command, ['-c', 'import mcp, bilibili_api'], {
      encoding: 'utf8',
      timeout: 15000,
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'ignore'],
    })
    return !result.error && result.status === 0
  } catch {
    return false
  }
}

/**
 * 转写依赖也可以装在主 pythonPath 指向的同一个虚拟环境里（例如项目根 ./.venv），
 * 不一定要单独建 `<appHome>/.venv-asr`。这里探测该解释器能否 import 三个包。
 */
function checkAsrDependencies(pythonCommand) {
  const command = typeof pythonCommand === 'string' && pythonCommand.trim() ? pythonCommand.trim() : 'python'
  try {
    const result = spawnSync(command, ['-c', 'import faster_whisper, yt_dlp, av'], {
      encoding: 'utf8',
      timeout: 20000,
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'ignore'],
    })
    return !result.error && result.status === 0
  } catch {
    return false
  }
}

function readLogTail(appHome, secrets) {
  try {
    const file = path.join(appHome, 'duty.log')
    if (!existsSync(file)) return '(no duty.log)'
    const tail = readFileSync(file, 'utf8').slice(-6000)
    return tail.split(/\r?\n/).map((line) => {
      if (/收到新消息|私信内容|私信监听：收到/.test(line)) return '（一行私信内容已略去）'
      return redactSecretsText(line, secrets)
    }).join('\n')
  } catch {
    return '(duty.log unreadable)'
  }
}

function recentTaskSummary(taskStore) {
  if (!taskStore || typeof taskStore.list !== 'function') return []
  try {
    return taskStore.list({ limit: 5 }).map((record) => ({
      taskId: record.task_id,
      state: record.state,
      kind: record.kind,
      trigger: record.trigger,
      stage: record.stage,
      updatedAt: record.updated_at,
      error: isPlainObject(record.error)
        ? { code: typeof record.error.code === 'string' ? record.error.code : 'error', message: typeof record.error.message === 'string' ? record.error.message.slice(0, 300) : '' }
        : null,
    }))
  } catch {
    return []
  }
}

/**
 * 诊断对象工厂：daemon 与 CLI diagnose 共用同一套脱敏口径。
 */
export function createDaemonDiagnostics({
  appHome,
  env = process.env,
  configStore,
  taskStore = null,
  automationService = null,
  bilibiliActions = null,
} = {}) {
  const home = typeof appHome === 'string' && appHome.trim() ? path.resolve(appHome) : ''
  const collectedSecrets = () => {
    const values = collectRedactionSecrets({ appHome: home, env })
    if (configStore && typeof configStore.get === 'function') {
      try {
        const raw = configStore.get()
        // 运行时凭证若被误写进配置也一并遮蔽（配置本身不会存密钥）。
        if (isPlainObject(raw)) {
          for (const key of ['apiKey', 'token', 'secret', 'password']) {
            if (typeof raw[key] === 'string' && raw[key]) values.push(raw[key])
          }
        }
      } catch { /* ignore */ }
    }
    return values
  }
  const redact = (text) => redactSecretsText(text, collectedSecrets())

  const readConfig = () => {
    try {
      const raw = typeof configStore?.get === 'function' ? configStore.get() : configStore?.loadConfig?.()
      return isPlainObject(raw) ? normalizeConfig(raw) : null
    } catch {
      return null
    }
  }
  const providerStatus = () => {
    const cfg = readConfig()
    if (!cfg) {
      return {
        configured: false,
        status: 'unconfigured',
        baseUrl: '',
        model: '',
        supportsImages: false,
        keyConfigured: false,
        reasons: ['config_unavailable'],
      }
    }
    return providerStatusFromConfig({ config: cfg, env })
  }
  const automationStatus = () => {
    if (!automationService || typeof automationService.getStatus !== 'function') return null
    try { return automationService.getStatus() } catch { return null }
  }

  function status() {
    const cfg = readConfig()
    return {
      ok: true,
      version: typeof pkg.version === 'string' ? pkg.version : '0.0.0',
      platform: process.platform,
      arch: process.arch,
      node: process.versions.node,
      provider: providerStatus(),
      config: cfg ? maskConfigForOutput(cfg) : null,
      bilibili: {
        loginConfigured: home ? credentialPresent(home) : false,
        runtimeScriptPresent: home ? runtimeScriptPresent(home) : false,
        asrInstalled: asrInstalledOf(configStore),
      },
      automation: automationStatus(),
      tasks: recentTaskSummary(taskStore),
    }
  }

  function checkItems() {
    const cfg = readConfig()
    const items = []
    items.push({
      name: 'config',
      ok: cfg !== null,
      detail: cfg !== null ? 'config.json is readable' : 'config.json could not be read',
      fix: cfg !== null ? '' : 'fix or remove appHome/config.json',
    })
    const py = checkPython(pythonCommandOf(configStore))
    items.push({
      name: 'python',
      ok: py.ok,
      detail: py.ok ? py.version : 'python executable is not runnable',
      fix: py.ok ? '' : 'install Python 3.10+ or set pythonPath in config',
    })
    const scriptOk = home ? runtimeScriptPresent(home) : false
    items.push({
      name: 'runtime scripts',
      ok: scriptOk,
      detail: scriptOk ? 'bundled mcp_server.py is available' : 'bundled mcp_server.py is missing',
      fix: scriptOk ? '' : 'restart the daemon to stage runtime scripts',
    })
    const credOk = home ? credentialPresent(home) : false
    items.push({
      name: 'bilibili login',
      ok: credOk,
      detail: credOk ? 'credential file has a session' : 'no bilibili credential found',
      fix: credOk ? '' : 'run bili_login_start and bili_login_poll to scan the QR code',
    })
    const provider = providerStatus()
    items.push({
      name: 'provider',
      ok: provider.configured,
      detail: provider.configured
        ? `${provider.model} @ ${provider.baseUrl}`
        : `unconfigured (${provider.reasons.join(', ') || 'missing configuration'})`,
      fix: provider.configured ? '' : 'configure providerBaseUrl/providerModel and set BILI_AGENT_API_KEY',
    })
    return items
  }

  function check() {
    const items = checkItems()
    return { ok: items.every((item) => item.ok), items }
  }

  function selfcheck() {
    const items = checkItems()
    if (automationService) {
      const auto = automationStatus()
      const state = auto && typeof auto.state === 'string' ? auto.state : 'unknown'
      items.push({
        name: 'daemon',
        ok: state === 'running',
        detail: `automation state: ${state}`,
        fix: state === 'running' ? '' : 'start awesome-bilibili-bot daemon',
      })
    } else {
      items.push({
        name: 'daemon',
        ok: true,
        optional: true,
        detail: 'standalone check (daemon not attached)',
        fix: '',
      })
    }
    if (taskStore) {
      let ok = true
      try { taskStore.list({ limit: 1 }) } catch { ok = false }
      items.push({
        name: 'task store',
        ok,
        detail: ok ? 'task store is readable' : 'task store is not readable',
        fix: ok ? '' : 'check app home permissions',
      })
    }
    const ok = items.every((item) => item.ok || item.optional === true)
    return { ok, items }
  }

  async function setup() {
    const scriptOk = home ? runtimeScriptPresent(home) : false
    const command = pythonCommandOf(configStore)
    const py = checkPython(command)
    const depsOk = py.ok ? checkPythonDependencies(command) : false
    const installed = scriptOk && py.ok && depsOk
    const result = {
      ok: installed,
      mode: 'probe',
      probeOnly: true,
      started: false,
      installed,
      message: installed
        ? 'runtime probe: Python scripts and dependencies are available (probe only; no installation was started)'
        : 'runtime probe: Python runtime dependencies are unavailable (probe only; no installation was started)',
      items: [
        { name: 'runtime scripts', ok: scriptOk },
        { name: 'python', ok: py.ok, detail: py.ok ? py.version : '' },
        { name: 'python dependencies', ok: depsOk },
      ],
    }
    if (!installed) {
      result.error = 'Python runtime dependencies are unavailable (probe only; no installation was started); install Python 3.10+ and the packages listed in vendor/bilibili-mcp/requirements.txt'
    }
    return result
  }

  function diagnose() {
    const cfg = readConfig()
    const provider = providerStatus()
    const auto = automationStatus()
    const lines = [
      '=== awesome-bilibili-bot diagnostics ===',
      `version: ${typeof pkg.version === 'string' ? pkg.version : '0.0.0'}`,
      `platform: ${process.platform} ${process.arch} · node ${process.versions.node}`,
      `provider: ${provider.status} (baseUrl=${provider.baseUrl || '(empty)'}, model=${provider.model || '(empty)'}, images=${provider.supportsImages ? 'on' : 'off'}, key=${provider.keyConfigured ? 'set' : 'missing'})`,
      provider.reasons.length ? `provider missing: ${provider.reasons.join(', ')}` : 'provider missing: none',
      `bilibili: credential=${home && credentialPresent(home) ? 'present' : 'missing'} · runtimeScript=${home && runtimeScriptPresent(home) ? 'present' : 'missing'} · asrInstalled=${asrInstalledOf(configStore) ? 'yes' : 'no'}`,
      '',
      '--- config (redacted) ---',
      cfg ? JSON.stringify(maskConfigForOutput(cfg), null, 2) : '(unavailable)',
      '',
      '--- automation ---',
      auto ? JSON.stringify(auto, null, 2) : '(not attached)',
      '',
      '--- recent tasks ---',
      JSON.stringify(recentTaskSummary(taskStore), null, 2),
      '',
      '--- duty.log tail (redacted) ---',
      home ? readLogTail(home, collectedSecrets()) : '(no app home)',
    ]
    return redact(lines.join('\n'))
  }

  async function verify(args = {}) {
    if (bilibiliActions && typeof bilibiliActions.verifyComments === 'function') {
      return bilibiliActions.verifyComments(args)
    }
    return { ok: false, error: 'verify service is unavailable' }
  }

  return Object.freeze({ status, check, selfcheck, setup, diagnose, verify })
}

// ───────────────────────── 启动 / 停止 ─────────────────────────

/**
 * 启动常驻 daemon。
 * @param {object} options
 * @param {string} [options.appHome] 应用家目录；缺省按 env / 平台默认解析
 * @param {object} [options.env] 环境变量（默认 process.env）
 * @param {object} [options.logger] { info, warn, error, debug, log }，日志自动脱敏
 * @param {Function} [options.httpServerFactory] 测试/嵌入用 HTTP server 工厂
 * @param {string} [options.host] / [options.port] / [options.path] 绑定覆盖
 * @param {object} [options.bilibiliCore] / [options.bilibiliCoreFactory] Bilibili Core 注入
 * @param {object} [options.provider] / [options.providerFactory] Provider 注入
 * @param {object} [options.configStore] / [options.stateStore] / [options.taskStore] /
 *   [options.conversationStore] / [options.historyService] / [options.bilibiliActions] /
 *   [options.updater] / [options.dutyAgent] / [options.agentCore] / [options.automationService] 注入
 * @param {Function} [options.acquireLock] 单实例锁注入（默认 acquireServiceLock）
 * @param {Function} [options.fetchImpl] Provider / updater 的 fetch 注入
 * @param {Function} [options.clock] 时钟注入
 */
export async function startDaemon(options = {}) {
  const opts = isPlainObject(options) ? options : {}
  const env = isPlainObject(opts.env) || (opts.env && typeof opts.env === 'object') ? opts.env : process.env
  const secretValues = new Set()
  if (typeof env.BILI_AGENT_API_KEY === 'string' && env.BILI_AGENT_API_KEY.trim()) {
    secretValues.add(env.BILI_AGENT_API_KEY.trim())
  }
  const getSecrets = () => Array.from(secretValues)
  const safeLogger = createSafeLogger(opts.logger, getSecrets)
  const rawLogger = opts.logger

  let home
  if (opts.appHome !== undefined && opts.appHome !== null) {
    if (typeof opts.appHome !== 'string' || opts.appHome.trim() === '' || opts.appHome.includes('\0')) {
      throw new DaemonError('invalid_config', 'appHome must be a non-empty path string')
    }
    home = path.resolve(opts.appHome)
  } else {
    try {
      home = resolveAppHome({ env })
    } catch (error) {
      throw new DaemonError('invalid_config', `cannot resolve app home: ${sanitizeErrorMessage(error, getSecrets())}`)
    }
  }
  try {
    mkdirSync(home, { recursive: true })
  } catch (error) {
    throw new DaemonError('invalid_config', `cannot prepare app home (${error?.code || 'error'})`)
  }
  let memoryDir
  try {
    memoryDir = resolveMemoryDir({ home, env, options: opts })
    mkdirSync(memoryDir, { recursive: true, mode: 0o700 })
    ensureMemoryLayout(memoryDir)
    migrateLegacyMemoryLayout({ home, memoryDir, log: (m) => safeLogger.info(m) })
  } catch (error) {
    const wrapped = error instanceof DaemonError
      ? error
      : new DaemonError('invalid_config', `cannot prepare memory directory (${error?.code || 'error'})`)
    safeLogger.error(`daemon startup failed: ${wrapped.message}`)
    throw wrapped
  }

  const configStore = opts.configStore ?? createDaemonConfigStore({ appHome: home })
  const injectedConfigStore = opts.configStore !== undefined && opts.configStore !== null

  // 启动前校验：配置与绑定参数无效时不打开任何资源。
  let initialConfig
  let bind
  try {
    initialConfig = loadInitialConfig({ home, configStore, injected: injectedConfigStore, secrets: getSecrets() })
    bind = readBindConfig({ env, options: opts })
  } catch (error) {
    const wrapped = error instanceof DaemonError
      ? error
      : new DaemonError('invalid_config', sanitizeErrorMessage(error, getSecrets()))
    safeLogger.error(`daemon startup failed: ${wrapped.message}`)
    throw wrapped
  }

  let lockResult = null
  let lockHeld = false
  let core = null
  let httpStarted = null
  let createdHttpServers = []
  let automationService = null
  let automationStartCalled = false
  let realAgentCore = null
  let dutyAgent = null
  let stopPromise = null

  const cancelActiveTask = (taskId) => {
    if (typeof taskId !== 'string' || !taskId) return false
    if (typeof opts.cancelTask === 'function') {
      try { return opts.cancelTask(taskId) } catch { return false }
    }
    if (realAgentCore && typeof realAgentCore.cancel === 'function') return realAgentCore.cancel(taskId)
    if (dutyAgent && typeof dutyAgent.cancel === 'function') return dutyAgent.cancel(taskId)
    return false
  }

  const releaseLock = async (errors) => {
    if (!lockHeld || !lockResult) return
    lockHeld = false
    try {
      if (typeof lockResult.release === 'function') await lockResult.release()
    } catch (error) {
      const message = sanitizeErrorMessage(error, getSecrets())
      errors.push({ component: 'lock', message })
      safeLogger.warn(`lock release failed: ${message}`)
    }
  }

  const closeHttp = async (errors) => {
    if (!httpStarted) return
    const target = httpStarted
    httpStarted = null
    try {
      if (typeof target.close === 'function') await target.close()
    } catch (error) {
      const message = sanitizeErrorMessage(error, getSecrets())
      errors.push({ component: 'http', message })
      safeLogger.warn(`http close failed: ${message}`)
    }
  }

  const closeOrphanHttpServers = () => {
    if (!createdHttpServers.length) return
    const servers = createdHttpServers
    createdHttpServers = []
    for (const server of servers) {
      if (!server || typeof server.close !== 'function' || server.listening === false) continue
      try {
        const result = server.close()
        if (result && typeof result.catch === 'function') result.catch(() => {})
      } catch { /* 启动失败的清理尽力而为 */ }
    }
  }

  const stopCore = async (errors) => {
    if (!core) return
    const target = core
    core = null
    try {
      if (typeof target.stop === 'function') await target.stop()
    } catch (error) {
      const message = sanitizeErrorMessage(error, getSecrets())
      errors.push({ component: 'bilibili_core', message })
      safeLogger.warn(`bilibili core stop failed: ${message}`)
    }
  }

  const stopAutomation = async (reason, errors) => {
    if (!automationService || !automationStartCalled) return
    const target = automationService
    automationStartCalled = false
    // 先对活动任务发出协作取消（agentCore.cancel 让任务进入 cancelled），
    // 再由自动化服务统一中止、等待并落终态；这样在途的手动轮也能优雅收尾。
    try {
      const status = typeof target.getStatus === 'function' ? target.getStatus() : null
      const items = status && status.active && Array.isArray(status.active.items) ? status.active.items : []
      for (const item of items) {
        if (item && typeof item.taskId === 'string' && item.taskId) {
          try { await cancelActiveTask(item.taskId) } catch { /* 取消失败仍由 stop 兜底 */ }
        }
      }
    } catch { /* 状态读取失败不阻碍停止 */ }
    try {
      if (typeof target.stop === 'function') await target.stop({ reason })
    } catch (error) {
      const message = sanitizeErrorMessage(error, getSecrets())
      errors.push({ component: 'automation', message })
      safeLogger.warn(`automation stop failed: ${message}`)
    }
  }

  const shutdown = async (reason) => {
    const errors = []
    await stopAutomation(reason, errors) // 1. AutomationService
    await closeHttp(errors) // 2. HTTP transport
    await stopCore(errors) // 3. Bilibili Core
    await releaseLock(errors) // 4. lock
    return { ok: errors.length === 0, errors }
  }

  const cleanupOnStartupFailure = async () => {
    const errors = []
    await stopAutomation('startup_failed', errors)
    await closeHttp(errors)
    closeOrphanHttpServers()
    await stopCore(errors)
    await releaseLock(errors)
    return errors
  }

  try {
    // 1. 单实例锁：其它 daemon 持有时明确失败，不碰任何其他资源。
    const acquire = typeof opts.acquireLock === 'function' ? opts.acquireLock : acquireServiceLock
    try {
      lockResult = await acquire({ appHome: home })
    } catch (error) {
      throw new DaemonError('lock_failed', `failed to acquire service lock: ${sanitizeErrorMessage(error, getSecrets())}`)
    }
    if (!lockResult || lockResult.acquired !== true) {
      const owner = isPlainObject(lockResult?.owner)
        ? {
          pid: Number.isInteger(lockResult.owner.pid) ? lockResult.owner.pid : null,
          startedAt: Number.isFinite(Number(lockResult.owner.startedAt)) ? Number(lockResult.owner.startedAt) : null,
        }
        : null
      throw new DaemonError(
        'lock_already_owned',
        `another daemon is already running${owner?.pid ? ` (pid ${owner.pid})` : ''}`,
        { lockOwner: owner },
      )
    }
    lockHeld = true

    // 2. 本地 bearer 令牌（只留在内存里，交给 HTTP 鉴权，绝不输出）。
    //    支持通过 BILI_LOCAL_TOKEN 显式指定（.env / docker compose 环境变量）；未设置时读写 app home 的 secrets/local-token。
    let token
    const envLocalToken = typeof env.BILI_LOCAL_TOKEN === 'string' ? env.BILI_LOCAL_TOKEN.trim() : ''
    if (envLocalToken) {
      if (!/^[A-Za-z0-9._~+/=-]{16,}$/.test(envLocalToken)) {
        throw new DaemonError('invalid_local_token', 'BILI_LOCAL_TOKEN must be at least 16 chars using letters, digits or ._~+/=-')
      }
      token = envLocalToken
    } else {
      try {
        token = loadOrCreateLocalToken({ appHome: home })
      } catch (error) {
        throw new DaemonError(
          'invalid_token_storage',
          `local token storage is invalid: ${sanitizeErrorMessage(error, getSecrets())}`,
        )
      }
    }
    if (typeof token === 'string' && token.trim()) secretValues.add(token.trim())

    // 3. 铺运行脚本到 appHome；值班章程（记忆/人设 Markdown）铺到 memoryDir。
    cleanupLegacyRuntimeFiles(home)
    ensureCharter(PACKAGE_ROOT, home, (message) => safeLogger.info(message), memoryDir)
    const charterFile = path.join(personaDirOf(memoryDir), 'duty.md')
    const hasCharter = existsSync(charterFile)

    // 4. 共享存储与服务。
    const clock = typeof opts.clock === 'function' ? opts.clock : (opts.clock ?? Date.now)
    const stateStore = opts.stateStore ?? createStateStore({ appHome: home, memoryDir, clock })
    const memoryStore = opts.memoryStore ?? createMemoryStore({ appHome: home, memoryDir })
    // 自动记忆更新：启动时把历史遗留的候选记忆自动提升为 active，并归档矛盾旧记忆。
    if (typeof memoryStore.promoteCandidates === 'function') {
      try {
        const promoted = memoryStore.promoteCandidates({ reason: 'startup_auto_promote' })
        if (promoted.promoted > 0 || promoted.archived.length > 0) {
          safeLogger.info(`memory auto-promoted ${promoted.promoted} pending candidate(s), archived ${promoted.archived.length} conflicting item(s)`)
        }
      } catch { /* 自动提升失败不影响启动 */ }
    }
    const memoryConsolidator = opts.memoryConsolidator ?? createMemoryConsolidator({ memoryStore, appHome: home, memoryDir, clock })
    const taskStore = opts.taskStore ?? createTaskStore({ appHome: home, memoryDir, clock })
    const conversationStore = opts.conversationStore ?? createConversationStore({ appHome: home, memoryDir, clock })

    // 5. Bilibili Core（懒启动 Python MCP 子进程，不继承 API key）。
    const childEnv = {}
    for (const [key, value] of Object.entries(env)) {
      if (typeof value === 'string' && !SECRET_ENV_KEY_RE.test(key)) childEnv[key] = value
    }
    Object.assign(childEnv, {
      BILI_DUTY_HOME: home,
      BILI_MEMORY_DIR: memoryDir,
      BILI_RUNTIME_DIR: PACKAGE_PY_LIB_DIR,
      BILI_MCP_TOOLS: BILI_CORE_TOOLS.join(','),
      PYTHONUTF8: '1',
      PYTHONIOENCODING: 'utf-8',
      BILI_DUTY_ASR_MODEL: typeof initialConfig.asrModel === 'string' && initialConfig.asrModel.trim()
        ? initialConfig.asrModel.trim()
        : 'small',
    })
    const coreOptions = {
      appHome: home,
      pythonCommand: typeof initialConfig.pythonPath === 'string' && initialConfig.pythonPath.trim()
        ? initialConfig.pythonPath.trim()
        : 'python',
      serverScript: PACKAGE_MCP_SERVER,
      cwd: home,
      env: childEnv,
      log: (message) => safeLogger.debug(message),
    }
    if (opts.bilibiliCore !== undefined && opts.bilibiliCore !== null) {
      core = opts.bilibiliCore
    } else if (typeof opts.bilibiliCoreFactory === 'function') {
      core = await opts.bilibiliCoreFactory(coreOptions)
    } else {
      core = createBilibiliCore(coreOptions)
    }
    if (!core || typeof core.call !== 'function') {
      throw new DaemonError('bilibili_core_invalid', 'bilibili core must expose call()')
    }

    const historyService = opts.historyService ?? createHistoryService({ appHome: home, stateStore, bilibiliCore: core })
    const bilibiliActions = opts.bilibiliActions ?? createBilibiliActions({
      configStore,
      bilibiliCore: core,
      stateStore,
      clock,
    })
    const updater = opts.updater ?? createUpdater({
      currentVersion: typeof pkg.version === 'string' ? pkg.version : '0.0.0',
      ...(typeof opts.fetchImpl === 'function' ? { fetchImpl: opts.fetchImpl } : {}),
    })

    // 6. Provider / Agent Core / Duty Agent。
    const provider = await resolveProvider({
      options: opts,
      configStore,
      env,
      fetchImpl: opts.fetchImpl,
    })
    const memoryReflector = opts.memoryReflector ?? createMemoryReflector({
      memoryStore,
      provider,
      configStore,
      clock,
    })
    const timeoutMinutes = Math.max(1, Math.min(120, Math.trunc(Number(initialConfig.runTimeoutMinutes) || 20)))
    const agentLimits = {
      timeoutMs: timeoutMinutes * 60_000,
      maxTurns: initialConfig.agentMaxTurns,
      maxToolCalls: initialConfig.agentMaxToolCalls,
    }
    realAgentCore = opts.agentCore ?? createAgentCore({
      provider,
      taskStore,
      toolRegistry: [],
      limits: agentLimits,
      onEvent: (event) => {
        safeLogger.debug(`agent event ${event?.type || 'unknown'} task=${event?.taskId || ''} stage=${event?.stage || ''}`)
      },
    })
    if (!realAgentCore || typeof realAgentCore.run !== 'function') {
      throw new DaemonError('agent_core_invalid', 'agent core must expose run()')
    }

    if (opts.dutyAgent !== undefined && opts.dutyAgent !== null) {
      dutyAgent = opts.dutyAgent
    } else {
      let agentCoreForDuty = realAgentCore
      if (!opts.agentCore) {
        // Agent Core 的注册表在构造期固定；值班工具随配置开关变化，
        // 因此每次 run 时按当前配置重新生成，并作为本轮独立注册表交给 Agent Core。
        const facade = {
          run: (runOptions = {}) => {
            const current = (() => {
              try {
                const raw = typeof configStore.get === 'function' ? configStore.get() : configStore.loadConfig()
                return isPlainObject(raw) ? raw : normalizeConfig({})
              } catch {
                return normalizeConfig({})
              }
            })()
            const tools = runOptions && runOptions.tools !== undefined
              ? runOptions.tools
              : (dutyAgent && typeof dutyAgent.toolsForRun === 'function' ? dutyAgent.toolsForRun(current) : [])
            return realAgentCore.run({ ...runOptions, tools })
          },
          cancel: (taskId) => (typeof realAgentCore.cancel === 'function' ? realAgentCore.cancel(taskId) : false),
        }
        agentCoreForDuty = facade
      }
      dutyAgent = createDutyAgent({
        agentCore: agentCoreForDuty,
        bilibiliCore: core,
        bilibiliActions,
        stateStore,
        configStore,
        taskStore,
        conversationStore,
        appHome: home,
        clock,
        imageSupport: () => {
          try {
            const caps = typeof provider.capabilities === 'function' ? provider.capabilities() : null
            return caps?.images === true
          } catch {
            return false
          }
        },
        memoryStore,
        ...(hasCharter ? { charterPath: charterFile } : {}),
      })
    }

    // 7. 自动化服务（锁由 daemon 持有；这里给的适配器声称已持锁但 release 为空，
    //    确保真正的锁在逆序关闭的最后一步才释放）。
    const automationLock = {
      acquired: true,
      owner: isPlainObject(lockResult.owner) ? lockResult.owner : null,
      release: () => {},
    }
    if (opts.automationService !== undefined && opts.automationService !== null) {
      automationService = opts.automationService
    } else {
      const automationDeps = {
        appHome: home,
        configStore,
        stateStore,
        taskStore,
        dutyAgent,
        dmService: opts.dmService ?? null,
        providerReady: () => providerStatusFromConfig({ config: configStore.get(), env }).configured,
        clock,
        timers: opts.timers ?? null,
        lock: automationLock,
        memoryStore,
        memoryConsolidator,
        memoryReflector,
      }
      automationService = typeof opts.automationServiceFactory === 'function'
        ? await opts.automationServiceFactory(automationDeps)
        : createAutomationService(automationDeps)
    }

    // 8. 诊断与 MCP 工具定义。
    const diagnostics = opts.diagnostics ?? createDaemonDiagnostics({
      appHome: home,
      env,
      configStore,
      stateStore,
      taskStore,
      automationService,
      bilibiliActions,
    })
    const cancelTask = (taskId) => cancelActiveTask(taskId)
    const safeRunConfigSnapshot = (cfg) => {
      const keys = [
        'perDay', 'manualMax', 'reportLevel', 'dmMode', 'autoComment', 'transcribe',
        'searchSort', 'searchPages', 'fetchPerRound', 'commentPerRound', 'commentLength',
        'replyToComments', 'replyPerRound',
      ]
      const out = {}
      if (!isPlainObject(cfg)) return out
      for (const key of keys) {
        const value = cfg[key]
        if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') out[key] = value
      }
      return out
    }
    // 手动轮统一经由 Automation Service 的活动工作与跨进程 run lock，
    // 与自动轮互斥，且 stop() 会中止、等待并把任务落为终态。
    const startManualDuty = async () => {
      if (automationService && typeof automationService.startManualRound === 'function') {
        return await automationService.startManualRound()
      }
      if (automationService && typeof automationService.runManual === 'function') {
        return await automationService.runManual()
      }
      if (!taskStore || typeof taskStore.create !== 'function' || typeof taskStore.get !== 'function') {
        return { action: 'skipped', reason: 'task_create_failed' }
      }
      if (!dutyAgent || typeof dutyAgent.runDuty !== 'function') {
        return { action: 'skipped', reason: 'service_unavailable' }
      }
      let created
      try {
        const raw = (() => { try { return configStore.get() } catch { return {} } })()
        created = taskStore.create({
          kind: 'duty_round',
          trigger: 'manual',
          configSnapshot: safeRunConfigSnapshot(raw),
        })
      } catch {
        return { action: 'skipped', reason: 'task_create_failed' }
      }
      let runOut
      try {
        runOut = dutyAgent.runDuty({ taskId: created.task_id, trigger: 'manual' })
      } catch (error) {
        return { action: 'skipped', reason: 'run_start_failed', error: sanitizeErrorMessage(error, getSecrets()) }
      }
      Promise.resolve(runOut).catch(async (error) => {
        try {
          const current = taskStore.get(created.task_id)
          if (!current) return
          if (current.state === 'queued') taskStore.transition(created.task_id, 'running', { stage: 'running' })
          const latest = taskStore.get(created.task_id)
          if (latest && (latest.state === 'queued' || latest.state === 'running')) {
            taskStore.transition(created.task_id, 'failed', {
              stage: 'failed',
              error: { code: 'run_start_failed', message: sanitizeErrorMessage(error, getSecrets()) },
            })
          }
        } catch { /* 状态补记失败不覆盖原错误 */ }
      })
      return { action: 'ran', reason: 'ran', taskId: created.task_id, trigger: 'manual' }
    }
    const loginOption = opts.login !== undefined ? opts.login : opts.loginService
    const defaultLoginOption = {
      start: loginStart,
      poll: loginPoll,
      saveCredential: (credential) => saveCredential(home, credential),
      renderQr: async (url) => {
        try {
          let pythonPath = 'python'
          try {
            const cfgNow = configStore.get()
            if (cfgNow && typeof cfgNow.pythonPath === 'string' && cfgNow.pythonPath.trim()) pythonPath = cfgNow.pythonPath.trim()
          } catch { /* fallback python */ }
          const png = await renderQrPng(pythonPath, home, url)
          if (!png) return null
          const buffer = readFileSync(png)
          if (!buffer || !buffer.length) return null
          return `data:image/png;base64,${buffer.toString('base64')}`
        } catch {
          return null
        }
      },
    }
    const exposedGroupsRaw = typeof env.BILI_MCP_EXPOSED_GROUPS === 'string' ? env.BILI_MCP_EXPOSED_GROUPS : ''
    const exposedGroups = exposedGroupsRaw.split(',').map((x) => x.trim()).filter(Boolean)
    const routerOnly = isTruthyFlag(env.BILI_MCP_ROUTER_ONLY)
    const toolDefinitions = createToolDefinitions({
      ...(routerOnly ? { routerOnly: true } : {}),
      ...(exposedGroups.length ? { exposedGroups } : {}),
      bilibiliCore: core,
      bilibiliActions,
      historyService,
      configStore,
      taskStore,
      conversationStore,
      dutyAgent,
      diagnostics,
      updater,
      appHome: home,
      memoryDir,
      provider,
      cancelTask,
      agentCore: realAgentCore,
      startManualDuty,
      ...(loginOption !== undefined ? { login: loginOption } : { login: defaultLoginOption }),
    })

    // 9. MCP HTTP 端点（仅回环 + bearer 鉴权）。
    const mcpServer = createMcpServer({
      toolDefinitions,
      serverInfo: {
        name: 'awesome-bilibili-bot',
        version: typeof pkg.version === 'string' && pkg.version ? pkg.version : '0.0.0',
      },
    })
    try {
      const baseHttpServerFactory = typeof opts.httpServerFactory === 'function' ? opts.httpServerFactory : http.createServer
      const webUiHandler = opts.webui === false
        ? null
        : createWebUiHandler({
            token,
            toolDefinitions: toolDefinitions.allTools || toolDefinitions,
            appHome: home,
            memoryDir,
            taskStore,
            memoryStore,
            stateStore,
            logger: safeLogger,
            ...(typeof env.BILI_WEBUI_USERNAME === 'string' && env.BILI_WEBUI_USERNAME.trim()
              ? { username: env.BILI_WEBUI_USERNAME.trim() }
              : {}),
            ...(typeof env.BILI_WEBUI_PASSWORD === 'string' && env.BILI_WEBUI_PASSWORD
              ? { password: env.BILI_WEBUI_PASSWORD }
              : {}),
          })
      const trackingHttpServerFactory = (handler) => {
        const routedHandler = webUiHandler
          ? (req, res) => {
              let handled = false
              try {
                handled = webUiHandler(req, res)
              } catch {
                handled = false
              }
              if (handled) return
              return handler(req, res)
            }
          : handler
        const server = baseHttpServerFactory(routedHandler)
        createdHttpServers.push(server)
        return server
      }
      httpStarted = await startMcpHttpServer({
        server: mcpServer,
        token,
        host: bind.host,
        port: bind.port,
        path: bind.path,
        logger: safeLogger,
        httpServerFactory: trackingHttpServerFactory,
        allowNonLoopback: bind.allowNonLoopback,
      })
      createdHttpServers = []
    } catch (error) {
      if (error?.code === 'EADDRINUSE') {
        throw new DaemonError(
          'EADDRINUSE',
          `cannot bind ${bind.host}:${bind.port}: address already in use`,
          { host: bind.host, port: bind.port },
        )
      }
      throw new DaemonError(
        'http_server_failed',
        `failed to start MCP HTTP endpoint: ${sanitizeErrorMessage(error, getSecrets())}`,
      )
    }

    // 10. 启动自动化服务（调度器 + 私信监听 + 延迟任务恢复）。
    if (automationService && typeof automationService.start === 'function') {
      automationStartCalled = true
      await automationService.start()
      const autoState = typeof automationService.getStatus === 'function'
        ? (() => { try { return automationService.getStatus() } catch { return null } })()
        : null
      if (autoState && autoState.state === 'lock_not_acquired') {
        throw new DaemonError('lock_already_owned', 'another daemon already owns the service lock')
      }
    }

    const providerInfo = () => {
      let cfg
      try {
        const raw = typeof configStore.get === 'function' ? configStore.get() : configStore.loadConfig()
        cfg = isPlainObject(raw) ? raw : {}
      } catch {
        cfg = {}
      }
      return providerStatusFromConfig({ config: cfg, env })
    }
    const currentProvider = providerInfo()
    const webUiUrl = `http://${httpStarted.host.includes(':') && !httpStarted.host.startsWith('[') ? `[${httpStarted.host}]` : httpStarted.host}:${httpStarted.port}/ui`
    const setupHints = [
      `MCP stdio bridge: awesome-bilibili-bot mcp-stdio (BILI_DAEMON_URL=${httpStarted.endpoint})`,
      `WebUI: ${webUiUrl} (username/password login; configure via BILI_WEBUI_USERNAME / BILI_WEBUI_PASSWORD)`,
      'local token: stored under app home secrets/local-token (never printed)',
      currentProvider.configured
        ? `provider: configured (${currentProvider.model} @ ${currentProvider.baseUrl}, images=${currentProvider.supportsImages ? 'on' : 'off'})`
        : `provider: unconfigured (${currentProvider.reasons.join(', ') || 'missing configuration'}); set BILI_AGENT_API_KEY and configure providerBaseUrl/providerModel`,
    ]
    if (bind.allowNonLoopback) {
      setupHints.push(
        `MCP HTTP endpoint (non-loopback bind): ${httpStarted.endpoint} — remote MCP clients must send "Authorization: Bearer <token>" (token in app home secrets/local-token); do not expose to the public internet without TLS/reverse proxy`,
      )
    }

    safeLogger.info(`daemon listening on ${httpStarted.endpoint}`)
    if (bind.allowNonLoopback) {
      safeLogger.warn(
        `non-loopback MCP HTTP bind enabled on ${httpStarted.host}:${httpStarted.port} (BILI_DAEMON_ALLOW_REMOTE=1); bearer token required, keep it private`,
      )
    }
    if (rawLogger) {
      for (const hint of setupHints) safeLogger.info(hint)
    }

    const stop = (reason) => {
      if (stopPromise) return stopPromise
      const safeReason = typeof reason === 'string' && reason.trim() ? reason.trim().slice(0, 80) : 'daemon_stopped'
      stopPromise = shutdown(safeReason)
      return stopPromise
    }

    const result = {
      ok: true,
      appHome: home,
      endpoint: httpStarted.endpoint,
      url: httpStarted.url,
      host: httpStarted.host,
      port: httpStarted.port,
      path: httpStarted.path,
      webUiUrl,
      setupHints,
      hints: setupHints,
      providerStatus: providerInfo,
      stop,
    }
    Object.defineProperties(result, {
      configStore: { value: configStore, enumerable: false },
      stateStore: { value: stateStore, enumerable: false },
      memoryStore: { value: memoryStore, enumerable: false },
      memoryConsolidator: { value: memoryConsolidator, enumerable: false },
      memoryReflector: { value: memoryReflector, enumerable: false },
      taskStore: { value: taskStore, enumerable: false },
      conversationStore: { value: conversationStore, enumerable: false },
      historyService: { value: historyService, enumerable: false },
      bilibiliActions: { value: bilibiliActions, enumerable: false },
      bilibiliCore: { value: core, enumerable: false },
      updater: { value: updater, enumerable: false },
      provider: { value: provider, enumerable: false },
      agentCore: { value: realAgentCore, enumerable: false },
      dutyAgent: { value: dutyAgent, enumerable: false },
      automationService: { value: automationService, enumerable: false },
      automation: { value: automationService, enumerable: false },
      diagnostics: { value: diagnostics, enumerable: false },
      mcpServer: { value: mcpServer, enumerable: false },
      httpServer: { value: httpStarted?.httpServer, enumerable: false },
    })
    return result
  } catch (error) {
    const cleanupErrors = await cleanupOnStartupFailure()
    if (cleanupErrors.length > 0) {
      safeLogger.warn(`startup cleanup issues: ${cleanupErrors.map((entry) => `${entry.component}: ${entry.message}`).join('; ')}`)
    }
    const wrapped = error instanceof DaemonError
      ? error
      : new DaemonError('startup_failed', sanitizeErrorMessage(error, getSecrets()))
    safeLogger.error(`daemon startup failed: ${wrapped.message}`)
    throw wrapped
  }
}

export default startDaemon
