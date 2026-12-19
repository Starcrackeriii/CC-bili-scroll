/**
 * lib/provider-config.mjs —— Provider 配置加载与密钥处理（独立版）
 * ============================================================================
 * 契约：
 *   · loadProviderConfig({ config, env = process.env })
 *       -> { baseUrl, model, apiKey, supportsImages, configured }
 *   · baseUrl / model / 能力开关来自普通应用配置（config-store）；
 *     API key 只从环境变量 BILI_AGENT_API_KEY 读取，绝不来自 config.json。
 *   · 默认只接受 HTTPS；显式开启 allowInsecureLocalProvider 时，才允许
 *     http://localhost、http://127.0.0.1、http://[::1] 这类本机测试端点。
 *   · 无效配置不抛错，而是把对应字段清空并把 configured 置为 false，
 *     让上层可以给出「未配置」的诚实状态。
 *
 * 密钥红线：
 *   · apiKey 是返回对象上的不可枚举属性 —— 只能显式读取（provider.apiKey），
 *     Object.keys / 展开 / JSON.stringify / util.inspect 都不会带出密钥。
 *   · toJSON() 只输出安全视图（含 hasApiKey 布尔值），便于日志与状态输出。
 *   · 本模块不写日志，也不把密钥放进任何错误消息。
 * ============================================================================
 */
import { normalizeConfig } from './config-store.mjs'

/** 第一版唯一认可的 API key 环境变量名。 */
export const PROVIDER_API_KEY_ENV = 'BILI_AGENT_API_KEY'

/** HTTP 只允许这些回环主机（WHATWG URL 的 IPv6 hostname 带方括号）。 */
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]'])

/** 控制字符会让 HTTP 头被注入或直接失败，见到就当无效密钥。 */
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/

function normalizeBaseUrl(raw, allowInsecureLoopback) {
  if (typeof raw !== 'string') return ''
  const text = raw.trim()
  if (text === '') return ''
  let url
  try {
    url = new URL(text)
  } catch {
    return ''
  }
  if (url.username !== '' || url.password !== '') return ''
  if (url.hostname === '') return ''
  if (url.protocol === 'https:') {
    // 默认允许
  } else if (url.protocol === 'http:') {
    if (allowInsecureLoopback !== true || !LOOPBACK_HOSTS.has(url.hostname)) return ''
  } else {
    return ''
  }
  // 查询字符串可能藏着 ?api_key=... 之类的密钥，且 base URL 不需要 query；
  // 直接拒绝，避免密钥随 baseUrl 进入状态/诊断/配置输出。
  if (url.search !== '') return ''
  url.hash = ''
  return url.toString()
}

function readApiKey(env) {
  if (env === null || typeof env !== 'object') return ''
  const raw = env[PROVIDER_API_KEY_ENV]
  if (typeof raw !== 'string') return ''
  const key = raw.trim()
  if (key === '' || CONTROL_CHARS_RE.test(key)) return ''
  return key
}

function buildLoadedConfig({ baseUrl, model, apiKey, supportsImages, configured }) {
  const view = { baseUrl, model, supportsImages, configured }
  const hasApiKey = apiKey !== ''

  // 密钥不可枚举：显式 `loaded.apiKey` 可用，但序列化 / 展开 / 日志都看不到它。
  Object.defineProperty(view, 'apiKey', {
    value: apiKey,
    enumerable: false,
    writable: false,
    configurable: false,
  })
  Object.defineProperty(view, 'hasApiKey', {
    value: hasApiKey,
    enumerable: false,
    writable: false,
    configurable: false,
  })
  Object.defineProperty(view, 'toJSON', {
    value: () => ({ ...view, hasApiKey }),
    enumerable: false,
    writable: false,
    configurable: false,
  })
  return Object.freeze(view)
}

/**
 * 从普通应用配置 + 环境变量加载 Provider 配置。
 * @param {{ config?: object, env?: object }} [options]
 */
export function loadProviderConfig({ config, env = process.env } = {}) {
  const cfg = normalizeConfig(config)
  const supportsImages = cfg.providerSupportsImages === true
  const baseUrl = normalizeBaseUrl(cfg.providerBaseUrl, cfg.allowInsecureLocalProvider === true)
  const model = cfg.providerModel
  const apiKey = readApiKey(env)
  const configured = baseUrl !== '' && model !== '' && apiKey !== ''
  return buildLoadedConfig({ baseUrl, model, apiKey, supportsImages, configured })
}
