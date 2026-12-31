#!/usr/bin/env node
/**
 * bin/awesome-bilibili-bot.mjs —— 独立版 CLI 入口
 * ============================================================================
 * 命令：
 *   awesome-bilibili-bot daemon                 常驻服务（调度器 + HTTP MCP）
 *   awesome-bilibili-bot mcp-stdio              stdio MCP 客户端桥接到运行中的 daemon（不启动调度）
 *   awesome-bilibili-bot migrate --preview      只读预览旧 DSH 家目录迁移
 *   awesome-bilibili-bot migrate --confirm      确认迁移（先备份冲突目标，再原子复制）
 *   awesome-bilibili-bot diagnose               脱敏诊断信息
 *   awesome-bilibili-bot provider check         报告 Provider 配置（绝不输出密钥）
 *
 * 约定：
 *   · 参数解析是显式的纯函数（parseCliArgs）；非法命令 / 选项返回非零退出码与明确错误；
 *   · 绝不使用 shell 字符串构造或外部命令执行；
 *   · 输出与错误全部脱敏：不打印本地 bearer 令牌、BILI_AGENT_API_KEY、B 站凭证或私信正文。
 * ============================================================================
 */
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveAppHome } from '../lib/app-home.mjs'
import { loadConfig } from '../lib/config-store.mjs'
import { previewMigration, executeMigration } from '../lib/data-migration.mjs'
import { loadProviderConfig } from '../lib/provider-config.mjs'
import { createDaemonConfigStore, createDaemonDiagnostics, redactSecretsText, startDaemon } from '../server/daemon.mjs'
import { main as stdioBridgeMain } from '../server/stdio-bridge.mjs'

export const USAGE = `awesome-bilibili-bot — 独立版刷B站服务与 MCP 入口

用法:
  awesome-bilibili-bot daemon                    启动常驻服务（调度器 + 回环 HTTP MCP）
  awesome-bilibili-bot mcp-stdio                 把 stdio MCP 桥接到运行中的 daemon（不启动调度）
  awesome-bilibili-bot migrate --preview         预览从旧 DSH 家目录到 app home 的迁移（只读）
  awesome-bilibili-bot migrate --confirm         确认并执行迁移（冲突目标先备份）
  awesome-bilibili-bot diagnose                  输出脱敏诊断信息
  awesome-bilibili-bot provider check            检查 Provider 配置（只报字段，不打印密钥）
  awesome-bilibili-bot --help                    显示本帮助

环境变量:
  BILI_DUTY_HOME       app home 目录（默认就是项目目录本身；npm 包在 node_modules 时退回平台数据目录）
  BILI_DAEMON_HOST     daemon 绑定地址（仅回环，默认 127.0.0.1）
  BILI_DAEMON_PORT     daemon 端口（默认 38473；0 = 临时端口）
  BILI_DAEMON_URL      客户端桥接的目标端点（默认 http://127.0.0.1:38473/mcp）
  BILI_AGENT_API_KEY   内置 Agent Provider 的 API key（绝不写入 config.json 或日志）
  BILI_PROVIDER_BASE_URL / BILI_PROVIDER_MODEL / BILI_PROVIDER_SUPPORTS_IMAGES
                       Provider 的 base URL / 模型 / 图片能力（覆盖 config.json）
                       以上四项可写在项目根 .env（chmod 600，已 gitignore），daemon/diagnose/provider check 自动加载
  DSH_HOME             旧 DSH 家目录（migrate 默认读取 $DSH_HOME/bili-duty）

选项（migrate）:
  --source <dir>       指定旧数据来源目录（默认 $DSH_HOME/bili-duty）
  --include-logs       同时迁移白名单内的运行日志（默认不迁）
  --help, -h           显示帮助
`

/** 显式解析 CLI 参数；返回 { ok: true, ... } 或 { ok: false, exitCode, error }。 */
export function parseCliArgs(argv) {
  const args = Array.isArray(argv) ? argv.map((arg) => String(arg)) : []
  const fail = (message, exitCode = 2) => ({ ok: false, exitCode, error: message })
  if (args.length === 0) return fail('missing command')
  const first = args[0]
  if (first === '--help' || first === '-h' || first === 'help') {
    if (args.length > 1) return fail(`unexpected argument: ${args[1].slice(0, 60)}`)
    return { ok: true, command: 'help', help: true }
  }

  if (first === 'daemon' || first === 'mcp-stdio' || first === 'diagnose') {
    if (args.length === 2 && (args[1] === '--help' || args[1] === '-h')) {
      return { ok: true, command: 'help', help: true }
    }
    if (args.length > 1) return fail(`unexpected argument: ${args[1].slice(0, 60)}`)
    return { ok: true, command: first }
  }

  if (first === 'provider') {
    if (args.length === 2 && (args[1] === '--help' || args[1] === '-h')) {
      return { ok: true, command: 'help', help: true }
    }
    if (args.length < 2) return fail('provider requires a subcommand (expected: provider check)')
    if (args[1] !== 'check') return fail(`unknown provider subcommand: ${args[1].slice(0, 60)}`)
    if (args.length === 3 && (args[2] === '--help' || args[2] === '-h')) {
      return { ok: true, command: 'help', help: true }
    }
    if (args.length > 2) return fail(`unexpected argument: ${args[2].slice(0, 60)}`)
    return { ok: true, command: 'provider-check' }
  }

  if (first === 'migrate') {
    let mode = null
    let source = null
    let includeLogs = false
    for (let i = 1; i < args.length; i++) {
      const arg = args[i]
      if (arg === '--help' || arg === '-h') return { ok: true, command: 'help', help: true }
      if (arg === '--preview' || arg === '--confirm') {
        if (mode !== null) return fail('migrate accepts exactly one of --preview or --confirm')
        mode = arg === '--preview' ? 'preview' : 'confirm'
        continue
      }
      if (arg === '--include-logs') {
        includeLogs = true
        continue
      }
      if (arg === '--source' || arg.startsWith('--source=')) {
        if (source !== null) return fail('--source may only be provided once')
        let value
        if (arg === '--source') {
          value = args[i + 1]
          if (value === undefined || value.startsWith('--')) return fail('--source requires a directory path')
          i++
        } else {
          value = arg.slice('--source='.length)
        }
        if (typeof value !== 'string' || value.trim() === '') return fail('--source requires a directory path')
        source = value.trim()
        continue
      }
      if (arg.startsWith('-')) return fail(`unknown option for migrate: ${arg.slice(0, 60)}`)
      return fail(`unexpected argument: ${arg.slice(0, 60)}`)
    }
    if (mode === null) return fail('migrate requires --preview or --confirm')
    return { ok: true, command: 'migrate', mode, source, includeLogs }
  }

  return fail(`unknown command: ${first.slice(0, 60)}`)
}

export const parseArgs = parseCliArgs
export const parseCli = parseCliArgs

function errorMessage(error) {
  if (error instanceof Error) return error.message || error.name || 'error'
  if (typeof error === 'string') return error
  if (error === undefined || error === null) return 'error'
  return String(error)
}

function resolveReadOnlyAppHome(env) {
  try {
    return resolveAppHome({ env, create: false })
  } catch {
    return ''
  }
}

function readTokenForRedaction(appHome) {
  if (!appHome) return ''
  try {
    const file = path.join(appHome, 'secrets', 'local-token')
    if (!existsSync(file)) return ''
    return readFileSync(file, 'utf8').trim()
  } catch {
    return ''
  }
}

function makeRedactor({ env = {}, appHome = '' } = {}) {
  const secrets = []
  if (typeof env.BILI_AGENT_API_KEY === 'string' && env.BILI_AGENT_API_KEY.trim()) {
    secrets.push(env.BILI_AGENT_API_KEY.trim())
  }
  const token = readTokenForRedaction(appHome)
  if (token) secrets.push(token)
  return (text) => redactSecretsText(String(text), secrets)
}

function writeLine(stream, text) {
  try { stream?.write?.(`${text}\n`) } catch { /* ignore */ }
}

function writeBlock(stream, lines) {
  try { stream?.write?.(`${lines.join('\n')}\n`) } catch { /* ignore */ }
}

function formatPreview(preview) {
  const files = Array.isArray(preview?.files) ? preview.files : []
  const conflicts = Array.isArray(preview?.conflicts) ? preview.conflicts : []
  const warnings = Array.isArray(preview?.warnings) ? preview.warnings : []
  const lines = ['migrate preview', `files: ${files.length}`]
  for (const entry of files) {
    lines.push(`  ${entry.action} ${entry.path} (${Number(entry.size) || 0} bytes)`)
  }
  lines.push(`conflicts: ${conflicts.length}`)
  for (const conflict of conflicts) {
    lines.push(`  conflict ${conflict.path || ''} (${conflict.type || 'different'})`)
  }
  if (warnings.length > 0) {
    lines.push(`warnings: ${warnings.length}`)
    for (const warning of warnings) lines.push(`  - ${warning}`)
  }
  return lines
}

function formatExecution(result) {
  const copied = Array.isArray(result?.copied) ? result.copied : []
  const skipped = Array.isArray(result?.skipped) ? result.skipped : []
  const backedUp = Array.isArray(result?.backedUp) ? result.backedUp : []
  const errors = Array.isArray(result?.errors) ? result.errors : []
  const lines = [
    'migrate confirm',
    `copied: ${copied.length}`,
    ...copied.map((entry) => `  copied ${entry}`),
    `skipped identical: ${skipped.length}`,
    ...skipped.map((entry) => `  skipped ${entry}`),
    `backed up: ${backedUp.length}`,
    ...backedUp.map((entry) => `  backed up ${entry.path} -> ${entry.backupPath}`),
    `errors: ${errors.length}`,
    ...errors.map((entry) => `  error ${entry.path}: ${entry.error}`),
  ]
  return lines
}

function createCliLogger(stderr, redact) {
  const write = (level, args) => {
    const text = args.map((arg) => {
      if (arg instanceof Error) return arg.message || arg.name
      if (typeof arg === 'string') return arg
      try { return JSON.stringify(arg) } catch { return String(arg) }
    }).join(' ')
    writeLine(stderr, `${level}: ${redact(text)}`)
  }
  return {
    info: (...args) => write('info', args),
    warn: (...args) => write('warn', args),
    error: (...args) => write('error', args),
    debug: () => {},
    log: (...args) => write('info', args),
  }
}

async function runMigrate(parsed, { env, stdout, stderr, redact }) {
  const targetHome = resolveAppHome({ env, create: parsed.mode === 'confirm' })
  const rawSource = parsed.source ?? (
    typeof env.DSH_HOME === 'string' && env.DSH_HOME.trim()
      ? path.join(env.DSH_HOME.trim(), 'bili-duty')
      : path.join(homedir(), '.dsh', 'bili-duty')
  )
  const sourceHome = path.resolve(rawSource)
  let preview
  try {
    preview = previewMigration({ sourceHome, targetHome, includeLogs: parsed.includeLogs })
  } catch (error) {
    writeLine(stderr, `error: migrate preview failed: ${redact(errorMessage(error))}`)
    return 1
  }
  if (parsed.mode === 'preview') {
    const lines = formatPreview(preview).map((line) => redact(line))
    lines.unshift(`source: ${redact(sourceHome)}`, `target: ${redact(targetHome)}`)
    writeBlock(stdout, lines)
    return 0
  }
  let result
  try {
    result = executeMigration({
      sourceHome,
      targetHome,
      preview,
      confirmed: true,
      includeLogs: parsed.includeLogs,
    })
  } catch (error) {
    writeLine(stderr, `error: migrate failed: ${redact(errorMessage(error))}`)
    return 1
  }
  const lines = formatExecution(result).map((line) => redact(line))
  const warnings = Array.isArray(preview?.warnings) ? preview.warnings : []
  if (warnings.length > 0) {
    lines.push(`warnings: ${warnings.length}`)
    for (const warning of warnings) lines.push(`  - ${redact(warning)}`)
  }
  lines.unshift(`source: ${redact(sourceHome)}`, `target: ${redact(targetHome)}`)
  writeBlock(stdout, lines)
  return Array.isArray(result?.errors) && result.errors.length > 0 ? 1 : 0
}

async function runDiagnose({ env, stdout, stderr, redact }) {
  try {
    const appHome = resolveAppHome({ env, create: false })
    const configStore = createDaemonConfigStore({ appHome })
    const diagnostics = createDaemonDiagnostics({ appHome, env, configStore })
    const text = await diagnostics.diagnose()
    const output = redact(typeof text === 'string' ? text : JSON.stringify(text, null, 2))
    writeBlock(stdout, [output.replace(/\s+$/, '')])
    return 0
  } catch (error) {
    writeLine(stderr, `error: diagnose failed: ${redact(errorMessage(error))}`)
    return 1
  }
}

async function runProviderCheck({ env, stdout, stderr, redact }) {
  try {
    const appHome = resolveAppHome({ env, create: false })
    const config = loadConfig(appHome)
    const loaded = loadProviderConfig({ config, env })
    const safe = {
      configured: loaded.configured === true,
      baseUrl: loaded.baseUrl,
      model: loaded.model,
      supportsImages: loaded.supportsImages === true,
    }
    const text = redact(JSON.stringify(safe, null, 2))
    writeBlock(stdout, [text])
    return safe.configured ? 0 : 1
  } catch (error) {
    writeLine(stderr, `error: provider check failed: ${redact(errorMessage(error))}`)
    return 1
  }
}

async function runDaemon({ env, stdout, stderr, redact, deps }) {
  const logger = createCliLogger(stderr, redact)
  const start = typeof deps.startDaemon === 'function' ? deps.startDaemon : startDaemon
  let started
  try {
    started = await start({ env, logger })
  } catch (error) {
    writeLine(stderr, `error: daemon failed to start: ${redact(errorMessage(error))}`)
    writeLine(stderr, `code: ${redact(typeof error?.code === 'string' ? error.code : 'startup_failed')}`)
    return 1
  }
  if (!started || typeof started.endpoint !== 'string' || !started.endpoint) {
    writeLine(stderr, 'error: daemon did not return an endpoint')
    return 1
  }
  writeLine(stdout, `awesome-bilibili-bot daemon listening on ${redact(started.endpoint)}`)
  const hints = Array.isArray(started.setupHints) ? started.setupHints : []
  for (const hint of hints) writeLine(stdout, redact(String(hint)))

  if (deps.signals !== false && typeof started.stop === 'function') {
    let stopping = false
    const handleSignal = (signal) => {
      if (stopping) return
      stopping = true
      let pending
      try {
        pending = Promise.resolve(started.stop(`signal:${signal}`))
      } catch {
        pending = Promise.resolve()
      }
      pending.catch(() => {}).finally(() => {
        try { process.exit(0) } catch { process.exitCode = 0 }
      })
    }
    process.once('SIGINT', () => handleSignal('SIGINT'))
    process.once('SIGTERM', () => handleSignal('SIGTERM'))
  }
  return 0
}

/** 项目根 .env（Node ≥ 22 原生 process.loadEnvFile；仅 daemon/diagnose/provider-check 自动加载）。 */
const PROJECT_DOTENV = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '.env')
function loadProjectDotEnvFile() {
  try {
    if (typeof process.loadEnvFile === 'function' && existsSync(PROJECT_DOTENV)) {
      process.loadEnvFile(PROJECT_DOTENV)
    }
  } catch { /* .env 读不了/格式错误时当作没设，后续按未配置处理 */ }
}

/**
 * CLI 主入口：返回进程退出码（0 成功，非零失败）。
 * 依赖可注入，便于测试不触碰真实网络/daemon。
 */
export async function main(argv = process.argv.slice(2), deps = {}) {
  const envProvided = Boolean(deps.env && typeof deps.env === 'object')
  const parsed = parseCliArgs(argv)
  // 只有需要 Provider 的命令才加载项目根 .env，避免把密钥带进 mcp-stdio 桥接进程
  if (!envProvided && parsed.ok && ['daemon', 'diagnose', 'provider-check'].includes(parsed.command)) {
    loadProjectDotEnvFile()
  }
  const env = envProvided ? deps.env : process.env
  const stdout = deps.stdout || process.stdout
  const stderr = deps.stderr || process.stderr
  const appHomeGuess = resolveReadOnlyAppHome(env)
  const redact = makeRedactor({ env, appHome: appHomeGuess })

  if (!parsed.ok) {
    writeLine(stderr, `error: ${redact(parsed.error)}`)
    writeLine(stderr, '')
    writeLine(stderr, USAGE.trimEnd())
    return parsed.exitCode || 2
  }
  if (parsed.help) {
    writeLine(stdout, USAGE.trimEnd())
    return 0
  }

  try {
    if (parsed.command === 'daemon') {
      return await runDaemon({ env, stdout, stderr, redact, deps })
    }
    if (parsed.command === 'mcp-stdio') {
      const stdioMain = typeof deps.stdioMain === 'function' ? deps.stdioMain : stdioBridgeMain
      try {
        const code = await stdioMain({ env, stderr })
        return typeof code === 'number' ? code : 0
      } catch (error) {
        writeLine(stderr, `error: mcp-stdio failed: ${redact(errorMessage(error))}`)
        return 1
      }
    }
    if (parsed.command === 'migrate') {
      return await runMigrate(parsed, { env, stdout, stderr, redact })
    }
    if (parsed.command === 'diagnose') {
      return await runDiagnose({ env, stdout, stderr, redact })
    }
    if (parsed.command === 'provider-check') {
      return await runProviderCheck({ env, stdout, stderr, redact })
    }
    writeLine(stderr, `error: unsupported command`)
    return 2
  } catch (error) {
    writeLine(stderr, `error: ${redact(errorMessage(error))}`)
    return 1
  }
}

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
      try {
        const redact = makeRedactor({ env: process.env })
        process.stderr.write(`awesome-bilibili-bot: ${redact(errorMessage(error))}\n`)
      } catch { /* ignore */ }
      process.exitCode = 1
    })
}
