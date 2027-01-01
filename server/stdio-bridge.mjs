#!/usr/bin/env node
/**
 * server/stdio-bridge.mjs —— 给 stdio MCP 客户端的可执行入口
 * ============================================================================
 * 解析配置后调用 lib/mcp-stdio-bridge.mjs 把 stdio 桥接到已运行的常驻 daemon。
 * 本入口不启动 daemon、调度器或 Automation Service。
 *
 * 配置（环境变量）：
 *   BILI_DAEMON_URL    常驻 daemon 的 MCP 端点；默认 http://127.0.0.1:38473/mcp
 *   BILI_DAEMON_TOKEN  可选；显式本地令牌。未设置时从 app home 的
 *                      secrets/local-token 读取（必要时生成，与 daemon 共用）。
 *   BILI_DUTY_HOME     app home 覆盖（见 lib/app-home.mjs）。
 *
 * 退出码：正常结束 0；配置/连接/传输错误 1（错误写到 stderr，绝不输出令牌）。
 * ============================================================================
 */
import { realpathSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveAppHome } from '../lib/app-home.mjs'
import { loadOrCreateLocalToken } from '../lib/local-auth.mjs'
import { DEFAULT_DAEMON_ENDPOINT } from '../lib/mcp-server.mjs'
import { runStdioBridge } from '../lib/mcp-stdio-bridge.mjs'

const MAX_ERROR_CHARS = 400
const BEARER_RE = /\b(Bearer|Basic)\s+[^\s"',;]+/gi

function redactErrorMessage(error, token) {
  let message
  if (error instanceof Error) message = error.message || error.name
  else if (typeof error === 'string') message = error
  else if (error === undefined || error === null) message = 'bridge failed'
  else message = String(error)
  if (typeof token === 'string' && token) message = message.split(token).join('[REDACTED]')
  message = message
    .replace(BEARER_RE, '$1 [REDACTED]')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!message) message = 'bridge failed'
  return message.length <= MAX_ERROR_CHARS ? message : message.slice(0, MAX_ERROR_CHARS - 1) + '…'
}

/** 从环境变量解析 endpoint 与本地令牌（令牌只留在内存，不打印）。 */
export function resolveStdioBridgeConfig({ env = process.env } = {}) {
  const source = env || {}
  const rawEndpoint = typeof source.BILI_DAEMON_URL === 'string' ? source.BILI_DAEMON_URL.trim() : ''
  const endpoint = rawEndpoint || DEFAULT_DAEMON_ENDPOINT

  const envToken = (typeof source.BILI_DAEMON_TOKEN === 'string' ? source.BILI_DAEMON_TOKEN.trim() : '')
    || (typeof source.BILI_LOCAL_TOKEN === 'string' ? source.BILI_LOCAL_TOKEN.trim() : '')
  if (envToken) return { endpoint, token: envToken }

  const appHome = resolveAppHome({ env: source })
  const token = loadOrCreateLocalToken({ appHome })
  return { endpoint, token }
}

/** 运行桥接；返回进程退出码（0 正常，1 失败）。错误只写 stderr 且已脱敏。 */
export async function main({ env = process.env, stderr = process.stderr, runBridge = runStdioBridge } = {}) {
  let token
  try {
    const config = resolveStdioBridgeConfig({ env })
    token = config.token
    await runBridge({ endpoint: config.endpoint, token: config.token })
    return 0
  } catch (error) {
    const message = redactErrorMessage(error, token)
    try { stderr?.write?.(`awesome-bilibili-bot stdio bridge: ${message}\n`) } catch { /* ignore */ }
    return 1
  }
}

// Node resolves the main module's import.meta.url to its realpath, while process.argv[1]
// preserves symlink paths (pnpm node_modules links, PATH wrappers). Canonicalize both
// sides before comparing so the wrapper still runs when invoked through a symlink.
function canonicalPath(value) {
  try {
    return realpathSync.native(value)
  } catch {
    try {
      return realpathSync(value)
    } catch {
      return path.resolve(value)
    }
  }
}

function isMainModule() {
  const entry = process.argv[1]
  if (!entry) return false
  try {
    return canonicalPath(entry) === canonicalPath(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}

if (isMainModule()) {
  main()
    .then((code) => {
      if (code !== 0) process.exitCode = code
    })
    .catch((error) => {
      try { process.stderr.write(`awesome-bilibili-bot stdio bridge: ${redactErrorMessage(error)}\n`) } catch { /* ignore */ }
      process.exitCode = 1
    })
}
