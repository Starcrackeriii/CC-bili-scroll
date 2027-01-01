// node --test test/daemon.integration.test.mjs
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { saveConfig } from '../lib/config-store.mjs'
import { loadOrCreateLocalToken } from '../lib/local-auth.mjs'
import { acquireServiceLock } from '../lib/service-lock.mjs'
import { dayKey } from '../lib/state.mjs'
import { REQUIRED_TOOL_NAMES } from '../lib/mcp-tool-definitions.mjs'
import { startDaemon, createDaemonConfigStore } from '../server/daemon.mjs'
import { main as cliMain, parseCliArgs } from '../bin/awesome-bilibili-bot.mjs'

const BV1 = 'BV1aaaaaaaaa'
const BV2 = 'BV1bbbbbbbbb'
const FIXED_CLOCK = () => new Date(2026, 10, 7, 12, 0, 0)
const FIXED_DAY = dayKey(FIXED_CLOCK())

function tempHome(t, prefix = 'bili-daemon-') {
  const dir = mkdtempSync(path.join(tmpdir(), prefix))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function writeAppConfig(appHome, patch) {
  mkdirSync(appHome, { recursive: true })
  saveConfig(appHome, patch)
}

function makeLogger() {
  const logs = []
  const push = (level) => (...args) => {
    const text = args.map((arg) => {
      if (arg instanceof Error) return arg.message || arg.name
      if (typeof arg === 'string') return arg
      try { return JSON.stringify(arg) } catch { return String(arg) }
    }).join(' ')
    logs.push(`${level}: ${text}`)
  }
  return {
    logs,
    logger: { info: push('info'), warn: push('warn'), error: push('error'), debug: push('debug'), log: push('log') },
  }
}

function makeFakeCore({ responses = {}, events = [] } = {}) {
  const calls = { call: [], raw: [] }
  let stopCount = 0
  const resolveResponse = (name, args) => {
    const entry = responses[name]
    if (entry === undefined) return { ok: true, tool: name, args }
    return typeof entry === 'function' ? entry(args) : structuredClone(entry)
  }
  const core = {
    async start() { events.push('core.start') },
    stop() {
      stopCount++
      events.push('core.stop')
    },
    async call(name, args = {}, options = {}) {
      calls.call.push({ name, args, options })
      return resolveResponse(name, args)
    },
    async callRaw(name, args = {}, options = {}) {
      calls.raw.push({ name, args, options })
      const value = resolveResponse(name, args)
      if (value && value.__raw) return value.__raw
      return { json: value, images: [] }
    },
  }
  return { core, calls, get stopCount() { return stopCount } }
}

function scriptedProvider(script, events = []) {
  const calls = []
  let index = 0
  return {
    calls,
    async complete(input) {
      const snapshot = {
        messages: structuredClone(input.messages ?? []),
        tools: structuredClone(input.tools ?? []),
        signal: input.signal,
      }
      calls.push(snapshot)
      events.push('provider.complete')
      const step = typeof script === 'function'
        ? await script(input, index, snapshot)
        : script[index++]
      if (step instanceof Error) throw step
      if (typeof step === 'function') return step(input, snapshot)
      if (step === undefined) throw new Error('provider script exhausted')
      return step
    },
  }
}

function usage(inputTokens = 1, outputTokens = 1) {
  return { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens }
}

async function connectMcp(t, endpoint, token) {
  const transport = new StreamableHTTPClientTransport(new URL(endpoint), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  })
  const client = new Client({ name: 'daemon-integration-test', version: '0.0.0' })
  await client.connect(transport)
  t.after(async () => {
    try { await client.close() } catch { /* ignore */ }
  })
  return client
}

async function waitFor(predicate, { timeoutMs = 3000, intervalMs = 10 } = {}) {
  const startedAt = Date.now()
  for (;;) {
    const value = await predicate()
    if (value) return value
    if (Date.now() - startedAt > timeoutMs) throw new Error('waitFor timed out')
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
}

function captureStream() {
  const chunks = []
  return {
    chunks,
    text() { return chunks.join('') },
    write(chunk) { chunks.push(String(chunk)); return true },
  }
}

function cliEnv(extra = {}) {
  return { ...extra }
}

test('daemon starts on an ephemeral loopback port and MCP tool calls reach composed services', async (t) => {
  const appHome = tempHome(t)
  writeAppConfig(appHome, {
    providerBaseUrl: 'https://api.example.test/v1',
    providerModel: 'test-model',
  })
  const { core, calls } = makeFakeCore({
    responses: {
      bili_check_credential: { logged_in: true, uid: 42, username: 'alice' },
      bili_search: { keyword: 'rust', count: 1, videos: [{ bvid: BV1, title: 'Rust video' }] },
      bili_comments: { comments: [{ rpid: 1, message: 'hi' }] },
      bili_favorite_lists: { lists: [{ id: 7, title: 'default', media_count: 2 }] },
      bili_frames: { __raw: { json: { ok: true, bvid: BV1 }, images: [{ data: 'aGVsbG8=', mimeType: 'image/png' }] } },
      bili_transcribe_start: { job_id: 'job-1' },
      bili_reply: { ok: true, rpid: 99, rpid_str: '99' },
    },
  })
  const { logs, logger } = makeLogger()
  const started = await startDaemon({
    appHome,
    env: { BILI_DAEMON_PORT: '0' },
    logger,
    bilibiliCore: core,
    clock: FIXED_CLOCK,
  })
  t.after(() => started.stop('test'))

  assert.equal(started.ok, true)
  assert.match(started.endpoint, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/)
  assert.ok(started.port > 0)
  assert.equal(started.host, '127.0.0.1')
  assert.equal(started.path, '/mcp')
  assert.ok(Array.isArray(started.setupHints))
  assert.ok(started.setupHints.some((line) => line.includes(started.endpoint)))
  assert.ok(started.setupHints.some((line) => line.includes('mcp-stdio')))
  assert.equal(started.setupHints.some((line) => /sk-/i.test(line)), false)

  // Runtime scripts run directly from the package; appHome only contains user data/docs.
  assert.equal(existsSync(path.join(appHome, 'mcp_server.py')), false)
  assert.equal(existsSync(path.join(appHome, 'asr.py')), false)
  assert.equal(existsSync(path.join(appHome, 'favops.py')), false)
  assert.equal(existsSync(path.join(appHome, 'memory', 'persona', 'duty.md')), true)
  assert.equal(existsSync(path.join(appHome, 'memory', 'semantic')), true)

  const token = loadOrCreateLocalToken({ appHome })
  assert.equal(JSON.stringify(started).includes(token), false)
  assert.equal(logs.join('\n').includes(token), false)

  const client = await connectMcp(t, started.endpoint, token)
  const listed = await client.listTools()
  const names = listed.tools.map((tool) => tool.name)
  for (const required of REQUIRED_TOOL_NAMES) {
    assert.ok(names.includes(required), `missing required tool ${required}`)
  }
  assert.ok(names.includes('bili_transcribe_start'))
  assert.ok(names.includes('bili_transcribe_result'))
  assert.equal(names.includes('bili_favorite_add'), false)

  const status = await client.callTool({ name: 'bili_status', arguments: {} })
  assert.equal(status.isError, false)
  assert.equal(status.structuredContent.ok, true)
  assert.equal(status.structuredContent.version.length > 0, true)
  assert.equal(status.structuredContent.provider.configured, false)
  assert.equal(status.structuredContent.provider.status, 'unconfigured')
  assert.deepEqual(status.structuredContent.provider.reasons.includes('missing_api_key'), true)

  const configBefore = await client.callTool({ name: 'bili_config_get', arguments: {} })
  assert.equal(configBefore.isError, false)
  assert.equal(configBefore.structuredContent.config.perDay, 5)

  const updated = await client.callTool({ name: 'bili_config_update', arguments: { patch: { perDay: 9 } } })
  assert.equal(updated.isError, false)
  assert.equal(updated.structuredContent.applied.perDay, 9)
  assert.equal(updated.structuredContent.config.perDay, 9)
  assert.equal(JSON.parse(readFileSync(path.join(appHome, 'config.json'), 'utf8')).perDay, 9)

  const secretPatch = await client.callTool({
    name: 'bili_config_update',
    arguments: { patch: { apiKey: 'sk-should-not-be-stored' } },
  })
  assert.equal(secretPatch.isError, true)
  assert.ok(['invalid_input', 'secret_field_rejected'].includes(secretPatch.structuredContent.error.code))
  assert.equal(JSON.stringify(secretPatch).includes('sk-should-not-be-stored'), false)
  assert.equal(readFileSync(path.join(appHome, 'config.json'), 'utf8').includes('sk-should-not-be-stored'), false)

  const whoami = await client.callTool({ name: 'bili_whoami', arguments: {} })
  assert.equal(whoami.isError, false)
  assert.equal(whoami.structuredContent.loggedIn, true)
  assert.equal(whoami.structuredContent.username, 'alice')
  assert.ok(calls.call.some((entry) => entry.name === 'bili_check_credential'))

  const search = await client.callTool({ name: 'bili_search', arguments: { keyword: 'rust', num: 3 } })
  assert.equal(search.isError, false)
  assert.equal(search.structuredContent.videos[0].bvid, BV1)
  const searchCall = calls.call.find((entry) => entry.name === 'bili_search')
  assert.deepEqual(searchCall.args, { keyword: 'rust', num: 3, order: 'totalrank', page: 1 })

  const folders = await client.callTool({ name: 'bili_fav_folders', arguments: {} })
  assert.equal(folders.isError, false)
  assert.deepEqual(folders.structuredContent.folders, [{ id: 7, title: 'default', count: 2 }])

  const frames = await client.callTool({ name: 'bili_frames', arguments: { bvid: BV1 } })
  assert.equal(frames.isError, false)
  assert.equal(frames.structuredContent.image_count, 1)
  assert.ok(frames.content.some((block) => block.type === 'image'))
  assert.ok(calls.raw.some((entry) => entry.name === 'bili_frames'))

  // History/report services share the same appHome state.
  started.stateStore.appendReport({ day: FIXED_DAY, text: `### ${BV1}\n值得看` })
  const report = await client.callTool({ name: 'bili_report_get', arguments: { day: FIXED_DAY } })
  assert.equal(report.isError, false)
  assert.equal(report.structuredContent.exists, true)
  assert.match(report.structuredContent.content, /BV1aaaaaaaaa/)

  started.stateStore.appendSeen({ day: FIXED_DAY, bvid: BV1, title: 'Rust video', up: 'up', status: '挑了' })
  const watched = await client.callTool({ name: 'bili_watched_list', arguments: { limit: 5 } })
  assert.equal(watched.isError, false)
  assert.equal(watched.structuredContent.rows.length, 1)
  assert.equal(watched.structuredContent.rows[0].bvid, BV1)

  // Public comments stay default-off until config opens the gate (default dmMode is "only").
  const blockedReply = await client.callTool({ name: 'bili_reply', arguments: { bvid: BV1, text: 'nice' } })
  assert.equal(blockedReply.isError, true)
  assert.equal(blockedReply.structuredContent.error.code, 'dm_only')
  assert.equal(calls.call.some((entry) => entry.name === 'bili_reply'), false)

  await client.callTool({ name: 'bili_config_update', arguments: { patch: { dmMode: 'both' } } })
  const disabledReply = await client.callTool({ name: 'bili_reply', arguments: { bvid: BV1, text: 'nice' } })
  assert.equal(disabledReply.isError, true)
  assert.equal(disabledReply.structuredContent.error.code, 'config_disabled')
  assert.equal(calls.call.some((entry) => entry.name === 'bili_reply'), false)

  const forceAttempt = await client.callTool({
    name: 'bili_reply',
    arguments: { bvid: BV1, text: 'nice', force: true, principal: 'owner' },
  })
  assert.equal(forceAttempt.isError, true)
  assert.equal(forceAttempt.structuredContent.error.code, 'invalid_input')

  await client.callTool({
    name: 'bili_config_update',
    arguments: { patch: { autoComment: true, mentionName: '@me', dmMode: 'both' } },
  })
  const reply = await client.callTool({ name: 'bili_reply', arguments: { bvid: BV1, text: 'nice' } })
  assert.equal(reply.isError, false)
  assert.equal(reply.structuredContent.sent, true)
  assert.ok(calls.call.some((entry) => entry.name === 'bili_reply' && entry.args.text === 'nice'))

  // Transcribe gate reads runtime asrInstalled from appHome/.venv-asr.
  await client.callTool({ name: 'bili_config_update', arguments: { patch: { transcribe: true } } })
  const noAsr = await client.callTool({ name: 'bili_transcribe_start', arguments: { bvid: BV1 } })
  assert.equal(noAsr.isError, true)
  assert.equal(noAsr.structuredContent.error.code, 'transcribe_disabled')
  mkdirSync(path.join(appHome, '.venv-asr'), { recursive: true })
  const withAsr = await client.callTool({ name: 'bili_transcribe_start', arguments: { bvid: BV1 } })
  assert.equal(withAsr.isError, false)
  assert.equal(withAsr.structuredContent.job_id, 'job-1')
  assert.ok(calls.call.some((entry) => entry.name === 'bili_transcribe_start'))
  assert.equal(started.configStore.get().asrInstalled, true)
})

test('asrInstalled falls back to the configured pythonPath interpreter (same-venv deployment)', { skip: process.platform === 'win32' }, (t) => {
  const appHome = tempHome(t)
  const fakePython = path.join(appHome, 'fake-python')
  writeFileSync(fakePython, [
    '#!/bin/sh',
    'if [ "$1" = "-c" ]; then',
    '  case "$2" in',
    '    *faster_whisper*) exit 0;;',
    '  esac',
    'fi',
    'exit 1',
    '',
  ].join('\n'), { mode: 0o755 })
  writeAppConfig(appHome, { pythonPath: fakePython })
  const ready = createDaemonConfigStore({ appHome })
  assert.equal(ready.get().asrInstalled, true)

  const appHome2 = tempHome(t)
  const failingPython = path.join(appHome2, 'fake-python-fail')
  writeFileSync(failingPython, '#!/bin/sh\nexit 1\n', { mode: 0o755 })
  writeAppConfig(appHome2, { pythonPath: failingPython })
  const notReady = createDaemonConfigStore({ appHome: appHome2 })
  assert.equal(notReady.get().asrInstalled, false)
})

test('unauthenticated MCP HTTP requests are rejected before tool execution', async (t) => {
  const appHome = tempHome(t)
  const { core, calls } = makeFakeCore()
  const started = await startDaemon({
    appHome,
    env: { BILI_DAEMON_PORT: 0 },
    logger: makeLogger().logger,
    bilibiliCore: core,
    clock: FIXED_CLOCK,
  })
  t.after(() => started.stop('test'))

  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })
  const missing = await fetch(started.endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body,
  })
  assert.equal(missing.status, 401)
  const wrong = await fetch(started.endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer definitely-wrong-token' },
    body,
  })
  assert.equal(wrong.status, 403)
  assert.equal(calls.call.length, 0)
})

test('login tools save credentials to appHome without returning credential contents', async (t) => {
  const appHome = tempHome(t)
  const { core } = makeFakeCore()
  const loginCalls = []
  const login = {
    async start() { return { key: 'login-key-1', url: 'https://example.test/qr' } },
    async poll(key) {
      loginCalls.push(key)
      if (key !== 'login-key-1') return { state: 'waiting', code: 86101 }
      return {
        state: 'ok',
        code: 0,
        credential: { sessdata: 'SESSDATA-SECRET-VALUE', bili_jct: 'JCT-SECRET', buvid3: 'BUV', dedeuserid: '123' },
      }
    },
  }
  const started = await startDaemon({
    appHome,
    env: { BILI_DAEMON_PORT: '0' },
    logger: makeLogger().logger,
    bilibiliCore: core,
    login,
    clock: FIXED_CLOCK,
  })
  t.after(() => started.stop('test'))
  const token = loadOrCreateLocalToken({ appHome })
  const client = await connectMcp(t, started.endpoint, token)

  const begin = await client.callTool({ name: 'bili_login_start', arguments: {} })
  assert.equal(begin.isError, false)
  assert.equal(begin.structuredContent.key, 'login-key-1')

  const waiting = await client.callTool({ name: 'bili_login_poll', arguments: { key: 'other-key' } })
  assert.equal(waiting.isError, false)
  assert.equal(waiting.structuredContent.state, 'waiting')

  const ok = await client.callTool({ name: 'bili_login_poll', arguments: { key: 'login-key-1' } })
  assert.equal(ok.isError, false)
  assert.equal(ok.structuredContent.state, 'ok')
  assert.equal(ok.structuredContent.saved, true)
  assert.equal(JSON.stringify(ok).includes('SESSDATA-SECRET-VALUE'), false)
  assert.equal(JSON.stringify(ok).includes('JCT-SECRET'), false)
  const stored = JSON.parse(readFileSync(path.join(appHome, 'bili_credential.json'), 'utf8'))
  assert.equal(stored.sessdata, 'SESSDATA-SECRET-VALUE')
  assert.equal(stored.dedeuserid, '123')
  assert.deepEqual(loginCalls, ['other-key', 'login-key-1'])
})

test('non-loopback bind requires BILI_DAEMON_ALLOW_REMOTE=1 and still enforces bearer auth', async (t) => {
  const appHome = tempHome(t)
  const { core } = makeFakeCore({
    responses: { bili_check_credential: { logged_in: true, uid: 42, username: 'alice' } },
  })
  const { logs, logger } = makeLogger()
  const started = await startDaemon({
    appHome,
    env: { BILI_DAEMON_PORT: '0', BILI_DAEMON_HOST: '0.0.0.0', BILI_DAEMON_ALLOW_REMOTE: '1' },
    logger,
    bilibiliCore: core,
    clock: FIXED_CLOCK,
  })
  t.after(() => started.stop('test'))
  assert.equal(started.ok, true)
  assert.equal(started.host, '0.0.0.0')
  assert.ok(started.port > 0)
  assert.ok(started.setupHints.some((line) => /non-loopback/i.test(line)))
  assert.ok(logs.join('\n').includes('non-loopback MCP HTTP bind enabled'))
  const token = loadOrCreateLocalToken({ appHome })
  assert.equal(JSON.stringify(started).includes(token), false)

  const endpoint = `http://127.0.0.1:${started.port}/mcp`
  const client = await connectMcp(t, endpoint, token)
  const status = await client.callTool({ name: 'bili_status', arguments: {} })
  assert.equal(status.isError, false)
  assert.equal(status.structuredContent.ok, true)

  const res = await fetch(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
  })
  assert.equal(res.status, 401)
})

test('BILI_MEMORY_DIR stores memory markdown in a subdirectory inside app home', async (t) => {
  const appHome = tempHome(t)
  const { core } = makeFakeCore()
  const started = await startDaemon({
    appHome,
    env: { BILI_DAEMON_PORT: '0', BILI_MEMORY_DIR: 'memory' },
    logger: makeLogger().logger,
    bilibiliCore: core,
    clock: FIXED_CLOCK,
  })
  t.after(() => started.stop('test'))
  assert.equal(started.ok, true)
  assert.equal(existsSync(path.join(appHome, 'memory', 'persona', 'duty.md')), true)
  assert.equal(existsSync(path.join(appHome, 'duty.md')), false)
  assert.equal(started.stateStore.memoryDir, path.join(appHome, 'memory'))
  assert.equal(started.stateStore.evidenceDir, path.join(appHome, 'memory', 'evidence'))
  for (const sub of ['core', 'user', 'episodic', 'semantic', 'procedural', 'candidates', 'index', 'log', 'exports']) {
    assert.equal(existsSync(path.join(appHome, 'memory', sub)), true, `missing memory/${sub}`)
  }
  const report = started.stateStore.appendReport({ day: '2026-11-07', text: 'hello' })
  assert.equal(report, path.join(appHome, 'memory', 'evidence', 'out', '2026-11-07.md'))
  assert.equal(existsSync(report), true)
  const seen = started.stateStore.appendSeen({ day: '2026-11-07', bvid: BV1, title: 't', up: 'u', status: '跳过' })
  assert.equal(seen, path.join(appHome, 'memory', 'evidence', 'seen.md'))
  assert.equal(existsSync(path.join(appHome, 'seen.md')), false)
})

test('daemon migrates legacy flat memory files into memory/{persona,evidence}', async (t) => {
  const appHome = tempHome(t)
  writeFileSync(path.join(appHome, 'duty.md'), '# legacy charter\n', 'utf8')
  writeFileSync(path.join(appHome, 'seen.md'), '# legacy seen\n', 'utf8')
  writeFileSync(path.join(appHome, 'comments.md'), 'legacy comments\n', 'utf8')
  mkdirSync(path.join(appHome, 'out'), { recursive: true })
  writeFileSync(path.join(appHome, 'out', '2026-11-06.md'), 'legacy report\n', 'utf8')
  mkdirSync(path.join(appHome, 'digest'), { recursive: true })
  writeFileSync(path.join(appHome, 'digest', '2026-11.md'), 'legacy digest\n', 'utf8')
  mkdirSync(path.join(appHome, 'conversations'), { recursive: true })
  writeFileSync(path.join(appHome, 'conversations', 'owner.json'), '{"messages":[]}', 'utf8')
  mkdirSync(path.join(appHome, 'state'), { recursive: true })
  writeFileSync(path.join(appHome, 'state', 'state.json'), '{"automation":{}}', 'utf8')
  mkdirSync(path.join(appHome, 'tasks'), { recursive: true })
  writeFileSync(path.join(appHome, 'tasks', 'task-1.json'), '{"state":"completed"}', 'utf8')
  const { core } = makeFakeCore()
  const started = await startDaemon({
    appHome,
    env: { BILI_DAEMON_PORT: '0' },
    logger: makeLogger().logger,
    bilibiliCore: core,
    clock: FIXED_CLOCK,
  })
  t.after(() => started.stop('test'))
  assert.equal(started.ok, true)
  assert.equal(readFileSync(path.join(appHome, 'memory', 'persona', 'duty.md'), 'utf8'), '# legacy charter\n')
  assert.equal(readFileSync(path.join(appHome, 'memory', 'evidence', 'seen.md'), 'utf8'), '# legacy seen\n')
  assert.equal(readFileSync(path.join(appHome, 'memory', 'evidence', 'comments.md'), 'utf8'), 'legacy comments\n')
  assert.equal(readFileSync(path.join(appHome, 'memory', 'evidence', 'out', '2026-11-06.md'), 'utf8'), 'legacy report\n')
  assert.equal(readFileSync(path.join(appHome, 'memory', 'evidence', 'digest', '2026-11.md'), 'utf8'), 'legacy digest\n')
  assert.equal(readFileSync(path.join(appHome, 'memory', 'conversations', 'owner.json'), 'utf8'), '{"messages":[]}')
  assert.equal(existsSync(path.join(appHome, 'memory', 'ledger', 'state.json')), true)
  assert.equal(readFileSync(path.join(appHome, 'memory', 'tasks', 'task-1.json'), 'utf8'), '{"state":"completed"}')
  assert.equal(existsSync(path.join(appHome, 'duty.md')), false)
  assert.equal(existsSync(path.join(appHome, 'seen.md')), false)
  assert.equal(existsSync(path.join(appHome, 'out')), false)
})

test('daemon startup fails cleanly on invalid config', async (t) => {
  const appHome = tempHome(t)
  writeFileSync(path.join(appHome, 'config.json'), '{ not valid json', 'utf8')
  let coreFactoryCalls = 0
  let httpFactoryCalls = 0
  await assert.rejects(
    () => startDaemon({
      appHome,
      env: { BILI_DAEMON_PORT: '0' },
      logger: makeLogger().logger,
      bilibiliCoreFactory: () => { coreFactoryCalls++; return makeFakeCore().core },
      httpServerFactory: () => { httpFactoryCalls++; return http.createServer() },
    }),
    (error) => error.code === 'invalid_config' && /config\.json/i.test(error.message),
  )
  assert.equal(coreFactoryCalls, 0)
  assert.equal(httpFactoryCalls, 0)
  const lock = acquireServiceLock({ appHome })
  assert.equal(lock.acquired, true)
  lock.release()

  // Invalid bind environment is also rejected before opening resources.
  // Use fresh valid homes so malformed config cannot mask bind validation.
  for (const [label, env, pattern] of [
    ['port string', { BILI_DAEMON_PORT: 'not-a-port' }, /port/i],
    ['port range', { BILI_DAEMON_PORT: '70000' }, /port/i],
    ['numeric port', { BILI_DAEMON_PORT: 1.5 }, /port/i],
    ['non-loopback host', { BILI_DAEMON_PORT: '0', BILI_DAEMON_HOST: '0.0.0.0' }, /loopback/i],
    ['memory dir escape', { BILI_DAEMON_PORT: '0', BILI_MEMORY_DIR: '/tmp/outside-memory-dir' }, /BILI_MEMORY_DIR/i],
    ['empty path', { BILI_DAEMON_PORT: '0', BILI_DAEMON_PATH: 'mcp' }, /path/i],
  ]) {
    const bindHome = tempHome(t, 'bili-bind-')
    const before = coreFactoryCalls
    await assert.rejects(
      () => startDaemon({
        appHome: bindHome,
        env,
        logger: makeLogger().logger,
        bilibiliCoreFactory: () => { coreFactoryCalls++; return makeFakeCore().core },
        httpServerFactory: () => { httpFactoryCalls++; return http.createServer() },
      }),
      (error) => error.code === 'invalid_config' && pattern.test(error.message),
      label,
    )
    assert.equal(coreFactoryCalls, before, `${label}: core factory must not be called`)
    const bindLock = acquireServiceLock({ appHome: bindHome })
    assert.equal(bindLock.acquired, true, `${label}: lock must not be left held`)
    bindLock.release()
  }
  assert.equal(coreFactoryCalls, 0)
  assert.equal(httpFactoryCalls, 0)
})

test('daemon startup fails cleanly when the port is occupied', async (t) => {
  const appHome = tempHome(t)
  const blocker = net.createServer()
  await new Promise((resolve, reject) => {
    blocker.once('error', reject)
    blocker.listen(0, '127.0.0.1', resolve)
  })
  t.after(() => new Promise((resolve) => blocker.close(resolve)))
  const port = blocker.address().port

  const events = []
  const { core } = makeFakeCore({ events })
  let automationStops = 0
  const automationService = {
    async start() { events.push('automation.start') },
    async stop() { automationStops++; events.push('automation.stop') },
    getStatus() { return { ok: true, state: 'stopped' } },
  }

  await assert.rejects(
    () => startDaemon({
      appHome,
      env: { BILI_DAEMON_PORT: String(port) },
      logger: makeLogger().logger,
      bilibiliCore: core,
      automationService,
      clock: FIXED_CLOCK,
    }),
    (error) => error.code === 'EADDRINUSE' && /already in use/i.test(error.message),
  )

  assert.ok(events.includes('core.stop'), 'bilibili core must be stopped on bind failure')
  assert.equal(automationStops, 0, 'automation was never started and must not be stopped')
  const lock = acquireServiceLock({ appHome })
  assert.equal(lock.acquired, true, 'service lock must be released after bind failure')
  lock.release()
})

test('automation startup failure cleans up HTTP, core, and lock in reverse order', async (t) => {
  const appHome = tempHome(t)
  const events = []
  const { core } = makeFakeCore({ events })
  const automationService = {
    async start() {
      events.push('automation.start')
      throw new Error('automation failed to start')
    },
    async stop() { events.push('automation.stop') },
    getStatus() { return { ok: true, state: 'stopped' } },
  }
  await assert.rejects(
    () => startDaemon({
      appHome,
      env: { BILI_DAEMON_PORT: '0' },
      logger: makeLogger().logger,
      bilibiliCore: core,
      automationService,
      clock: FIXED_CLOCK,
      acquireLock: (options) => {
        const result = acquireServiceLock(options)
        return {
          ...result,
          release: () => {
            events.push('lock.release')
            return result.release()
          },
        }
      },
      httpServerFactory: (handler) => {
        const server = http.createServer(handler)
        const originalClose = server.close.bind(server)
        server.close = (callback) => {
          events.push('http.close')
          return originalClose(callback)
        }
        return server
      },
    }),
    (error) => error.code === 'startup_failed' && /automation failed/.test(error.message),
  )
  assert.deepEqual(events, [
    'automation.start',
    'automation.stop',
    'http.close',
    'core.stop',
    'lock.release',
  ])
  const lock = acquireServiceLock({ appHome })
  assert.equal(lock.acquired, true)
  lock.release()
})

test('daemon startup fails cleanly on invalid token storage', async (t) => {
  const appHome = tempHome(t)
  mkdirSync(path.join(appHome, 'secrets', 'local-token'), { recursive: true })
  let coreFactoryCalls = 0
  let httpFactoryCalls = 0
  await assert.rejects(
    () => startDaemon({
      appHome,
      env: { BILI_DAEMON_PORT: '0' },
      logger: makeLogger().logger,
      bilibiliCoreFactory: () => { coreFactoryCalls++; return makeFakeCore().core },
      httpServerFactory: () => { httpFactoryCalls++; return http.createServer() },
    }),
    (error) => error.code === 'invalid_token_storage',
  )
  assert.equal(coreFactoryCalls, 0)
  assert.equal(httpFactoryCalls, 0)
  const lock = acquireServiceLock({ appHome })
  assert.equal(lock.acquired, true, 'service lock must be released after token storage failure')
  lock.release()
})

test('daemon startup fails cleanly when the singleton lock is already owned', async (t) => {
  const appHome = tempHome(t)
  const held = acquireServiceLock({ appHome })
  t.after(() => held.release())
  let coreFactoryCalls = 0
  let httpFactoryCalls = 0
  await assert.rejects(
    () => startDaemon({
      appHome,
      env: { BILI_DAEMON_PORT: '0' },
      logger: makeLogger().logger,
      bilibiliCoreFactory: () => { coreFactoryCalls++; return makeFakeCore().core },
      httpServerFactory: () => { httpFactoryCalls++; return http.createServer() },
    }),
    (error) => error.code === 'lock_already_owned' && error.lockOwner?.pid === process.pid,
  )
  assert.equal(coreFactoryCalls, 0)
  assert.equal(httpFactoryCalls, 0)
  const again = acquireServiceLock({ appHome })
  assert.equal(again.acquired, false, 'existing live lock must not be stolen or released')
})

test('missing Provider key keeps read-only MCP tools working while Agent tasks fail explicitly', async (t) => {
  const appHome = tempHome(t)
  writeAppConfig(appHome, {
    perDay: 5,
    peakValley: true,
    noon: true,
    night: true,
    providerBaseUrl: 'https://api.example.test/v1',
    providerModel: 'test-model',
  })
  const { core, calls } = makeFakeCore({
    responses: { bili_check_credential: { logged_in: true, uid: 42, username: 'alice' } },
  })
  const { logs, logger } = makeLogger()
  const started = await startDaemon({
    appHome,
    env: { BILI_DAEMON_PORT: '0' },
    logger,
    bilibiliCore: core,
    clock: FIXED_CLOCK,
  })
  t.after(() => started.stop('test'))
  const token = loadOrCreateLocalToken({ appHome })
  const client = await connectMcp(t, started.endpoint, token)

  const status = await client.callTool({ name: 'bili_status', arguments: {} })
  assert.equal(status.isError, false)
  assert.equal(status.structuredContent.provider.configured, false)
  assert.equal(status.structuredContent.provider.status, 'unconfigured')
  assert.equal(status.structuredContent.provider.baseUrl, 'https://api.example.test/v1')
  assert.equal(status.structuredContent.provider.model, 'test-model')
  assert.deepEqual(status.structuredContent.provider.reasons, ['missing_api_key'])

  const config = await client.callTool({ name: 'bili_config_get', arguments: {} })
  assert.equal(config.isError, false)
  assert.equal(config.structuredContent.config.providerModel, 'test-model')

  const whoami = await client.callTool({ name: 'bili_whoami', arguments: {} })
  assert.equal(whoami.isError, false)
  assert.equal(whoami.structuredContent.loggedIn, true)

  // Manual run: persisted task must end failed with an explicit configuration error.
  const manual = await client.callTool({ name: 'bili_run_start', arguments: {} })
  assert.equal(manual.isError, false)
  assert.equal(manual.structuredContent.state, 'queued')
  const manualTaskId = manual.structuredContent.taskId
  const manualTask = await waitFor(() => {
    const record = started.taskStore.get(manualTaskId)
    return record && record.state !== 'queued' && record.state !== 'running' ? record : null
  })
  assert.equal(manualTask.state, 'failed')
  assert.equal(manualTask.error.code, 'provider_unconfigured')
  assert.match(manualTask.error.message, /not configured/i)
  assert.equal(manualTask.result.summary, null)
  await started.automationService.waitForIdle()

  // Scheduler: automatic duty rounds are skipped before the window ledger is touched
  // when the Provider is not configured — no wasted task, no consumed window.
  const tasksBefore = started.taskStore.list({ limit: 50 }).length
  const tick = await started.automationService.tick()
  assert.equal(tick.action, 'skipped')
  assert.equal(tick.reason, 'provider_unconfigured')
  assert.equal(started.taskStore.list({ limit: 50 }).length, tasksBefore)
  const autoLedger = started.stateStore.readState().automation || {}
  assert.notEqual(autoLedger.windows?.[`${FIXED_DAY}:noon`], true)
  assert.deepEqual(autoLedger.windowTries || {}, {})
  const autoStatus = started.automationService.getStatus()
  assert.equal(autoStatus.lastTick.reason, 'provider_unconfigured')
  assert.equal(autoStatus.lastRun.taskId, manualTaskId)
  assert.equal(logs.join('\n').toLowerCase().includes('completed'), false)
})

test('Agent Core loop limits are configurable through app config', async (t) => {
  const appHome = tempHome(t)
  writeAppConfig(appHome, {
    providerBaseUrl: 'https://api.example.test/v1',
    providerModel: 'test-model',
    agentMaxTurns: 1,
    agentMaxToolCalls: 1,
  })
  const provider = scriptedProvider([
    {
      assistantMessage: '',
      toolCalls: [{ id: 'call-1', name: 'duty_paths', arguments: {} }],
      usage: usage(),
    },
  ])
  const started = await startDaemon({
    appHome,
    env: { BILI_DAEMON_PORT: '0', BILI_AGENT_API_KEY: 'sk-limits-test-secret' },
    logger: makeLogger().logger,
    bilibiliCore: makeFakeCore().core,
    providerFactory: () => provider,
    clock: FIXED_CLOCK,
  })
  t.after(() => started.stop('test'))
  const token = loadOrCreateLocalToken({ appHome })
  const client = await connectMcp(t, started.endpoint, token)

  const run = await client.callTool({ name: 'bili_run_start', arguments: {} })
  assert.equal(run.isError, false)
  const task = await waitFor(() => {
    const record = started.taskStore.get(run.structuredContent.taskId)
    return record && record.state !== 'queued' && record.state !== 'running' ? record : null
  })
  assert.equal(task.state, 'failed')
  assert.equal(task.error.code, 'max_turns_exceeded')
  assert.match(task.error.message, /max turns \(1\)/)
  await started.automationService.waitForIdle()
})

test('duty rounds attach bili_frames images to the next model turn when Provider supports images', async (t) => {
  const appHome = tempHome(t)
  writeAppConfig(appHome, {
    providerBaseUrl: 'https://api.example.test/v1',
    providerModel: 'test-model',
    providerSupportsImages: true,
  })
  const { core } = makeFakeCore({
    responses: {
      bili_frames: { __raw: { json: { ok: true, bvid: BV1, want_sec: 1, got_sec: 1 }, images: [{ data: 'aGVsbG8=', mimeType: 'image/png' }] } },
    },
  })
  const provider = scriptedProvider([
    {
      assistantMessage: '',
      toolCalls: [{ id: 'call-img', name: 'bili_frames', arguments: { bvid: BV1, num: 1 } }],
      usage: usage(),
    },
    { assistantMessage: 'saw it', toolCalls: [], usage: usage() },
  ])
  provider.capabilities = () => ({ tools: true, images: true, parallelToolCalls: false })
  const started = await startDaemon({
    appHome,
    env: { BILI_DAEMON_PORT: '0', BILI_AGENT_API_KEY: 'sk-images-test-secret' },
    logger: makeLogger().logger,
    bilibiliCore: core,
    providerFactory: () => provider,
    clock: FIXED_CLOCK,
  })
  t.after(() => started.stop('test'))
  const token = loadOrCreateLocalToken({ appHome })
  const client = await connectMcp(t, started.endpoint, token)

  const run = await client.callTool({ name: 'bili_run_start', arguments: {} })
  assert.equal(run.isError, false)
  const task = await waitFor(() => {
    const record = started.taskStore.get(run.structuredContent.taskId)
    return record && record.state === 'completed' ? record : null
  })
  assert.equal(task.result.summary, 'saw it')
  await started.automationService.waitForIdle()

  const secondMessages = provider.calls[1].messages
  const toolMessage = secondMessages.find((m) => m.role === 'tool' && m.toolCallId === 'call-img')
  assert.ok(toolMessage)
  assert.equal(toolMessage.content.image_attached, true)
  assert.equal(toolMessage.content.image_count, 1)
  assert.equal(JSON.stringify(toolMessage.content).includes('aGVsbG8='), false)
  const imageMessage = secondMessages.find((m) => m.role === 'user' && Array.isArray(m.content))
  assert.ok(imageMessage)
  const imagePart = imageMessage.content.find((part) => part.type === 'image_url')
  assert.equal(imagePart.image_url.url, 'data:image/png;base64,aGVsbG8=')
  assert.equal(JSON.stringify(started.taskStore.list({ limit: 20 })).includes('aGVsbG8='), false)
})

test('Agent Core tasks run duty tools from a fake Provider and pick up updated config gates', async (t) => {
  const appHome = tempHome(t)
  writeAppConfig(appHome, {
    perDay: 5,
    reportLevel: 'full',
    autoComment: false,
    dmMode: 'only',
    providerBaseUrl: 'https://api.example.test/v1',
    providerModel: 'test-model',
  })
  const events = []
  const { core, calls } = makeFakeCore({
    events,
    responses: {
      bili_reply: { ok: true, rpid: 123, rpid_str: '123' },
    },
  })
  const provider = scriptedProvider([
    {
      assistantMessage: '',
      toolCalls: [{ id: 'call-0', name: 'bili_frames', arguments: { bvid: BV1, num: 3 } }],
      usage: usage(),
    },
    {
      assistantMessage: '',
      toolCalls: [{ id: 'call-1', name: 'duty_report_append', arguments: { text: `### ${BV1}\n值得看` } }],
      usage: usage(),
    },
    { assistantMessage: 'picked one', toolCalls: [], usage: usage() },
    {
      assistantMessage: '',
      toolCalls: [{ id: 'call-2', name: 'bili_reply', arguments: { bvid: BV1, text: 'nice', rpid: 0 } }],
      usage: usage(),
    },
    { assistantMessage: 'done two', toolCalls: [], usage: usage() },
  ], events)
  const started = await startDaemon({
    appHome,
    env: { BILI_DAEMON_PORT: '0', BILI_AGENT_API_KEY: 'sk-daemon-test-provider-secret' },
    logger: makeLogger().logger,
    bilibiliCore: core,
    providerFactory: () => provider,
    clock: FIXED_CLOCK,
  })
  t.after(() => started.stop('test'))
  const token = loadOrCreateLocalToken({ appHome })
  const client = await connectMcp(t, started.endpoint, token)

  const first = await client.callTool({ name: 'bili_run_start', arguments: {} })
  assert.equal(first.isError, false)
  const firstTask = await waitFor(() => {
    const record = started.taskStore.get(first.structuredContent.taskId)
    return record && record.state === 'completed' ? record : null
  })
  assert.equal(firstTask.result.summary, 'picked one')
  assert.match(readFileSync(path.join(appHome, 'memory', 'evidence', 'out', `${FIXED_DAY}.md`), 'utf8'), /BV1aaaaaaaaa/)
  await started.automationService.waitForIdle()

  assert.equal(provider.calls.length, 3)
  const firstTools = provider.calls[0].tools.map((tool) => tool.name)
  for (const name of ['bili_recommend', 'bili_search', 'duty_report_append', 'duty_seen_append', 'duty_digest_append', 'duty_paths']) {
    assert.ok(firstTools.includes(name), `missing duty tool ${name}`)
  }
  assert.equal(firstTools.includes('bili_reply'), false)
  assert.equal(firstTools.includes('bili_send_message'), false)
  assert.equal(firstTools.includes('bili_favorite_add'), false)
  assert.equal(firstTools.includes('bili_transcribe_start'), false)
  assert.equal(provider.calls[0].messages[0].role, 'system')

  // Enabling comment + DM gates through MCP config must make those tools available on the next run.
  const updated = await client.callTool({
    name: 'bili_config_update',
    arguments: { patch: { autoComment: true, mentionName: '@owner', dmMode: 'both', dmUid: 555, dmOwnerUid: 555 } },
  })
  assert.equal(updated.isError, false)

  const second = await client.callTool({ name: 'bili_run_start', arguments: {} })
  assert.equal(second.isError, false)
  const secondTask = await waitFor(() => {
    const record = started.taskStore.get(second.structuredContent.taskId)
    return record && record.state === 'completed' ? record : null
  })
  assert.equal(secondTask.result.summary, 'done two')
  await started.automationService.waitForIdle()
  const secondTools = provider.calls[3].tools.map((tool) => tool.name)
  assert.ok(secondTools.includes('bili_reply'))
  assert.ok(secondTools.includes('bili_send_message'))
  assert.ok(calls.call.some((entry) => entry.name === 'bili_reply' && entry.args.text === 'nice'))
  assert.equal(JSON.stringify(started).includes('sk-daemon-test-provider-secret'), false)
})

test('duty-round bili_reply uses the guarded bilibiliActions path with trusted roundId ledger and gates', async (t) => {
  const appHome = tempHome(t)
  writeAppConfig(appHome, {
    autoComment: true,
    mentionName: '@owner',
    dmMode: 'both',
    dmOwnerUid: 555,
    dmUid: 555,
    commentPerRound: 1,
    replyToComments: false,
    replyPerRound: 1,
    providerBaseUrl: 'https://api.example.test/v1',
    providerModel: 'test-model',
  })
  const { core, calls } = makeFakeCore({
    responses: { bili_reply: { ok: true, success: true, rpid: 321, rpid_str: '321' } },
  })
  const provider = scriptedProvider([
    {
      assistantMessage: '',
      toolCalls: [{ id: 'r1', name: 'bili_reply', arguments: { bvid: BV1, text: 'same comment', rpid: 0 } }],
      usage: usage(),
    },
    {
      assistantMessage: '',
      toolCalls: [{ id: 'r2', name: 'bili_reply', arguments: { bvid: BV1, text: 'same comment', rpid: 0 } }],
      usage: usage(),
    },
    {
      assistantMessage: '',
      toolCalls: [{ id: 'r3', name: 'bili_reply', arguments: { bvid: BV1, text: 'second different comment', rpid: 0 } }],
      usage: usage(),
    },
    {
      assistantMessage: '',
      toolCalls: [{ id: 'r4', name: 'bili_reply', arguments: { bvid: BV1, text: 'reply to someone', rpid: 55 } }],
      usage: usage(),
    },
    { assistantMessage: 'reply round done', toolCalls: [], usage: usage() },
  ])
  const started = await startDaemon({
    appHome,
    env: { BILI_DAEMON_PORT: '0', BILI_AGENT_API_KEY: 'sk-duty-reply-secret' },
    logger: makeLogger().logger,
    bilibiliCore: core,
    providerFactory: () => provider,
    clock: FIXED_CLOCK,
  })
  t.after(() => started.stop('test'))
  const token = loadOrCreateLocalToken({ appHome })
  const client = await connectMcp(t, started.endpoint, token)

  const startedRun = await client.callTool({ name: 'bili_run_start', arguments: {} })
  assert.equal(startedRun.isError, false)
  const task = await waitFor(() => {
    const record = started.taskStore.get(startedRun.structuredContent.taskId)
    return record && record.state === 'completed' ? record : null
  })
  await started.automationService.waitForIdle()
  assert.equal(task.result.summary, 'reply round done')

  // Only the first call reached the core: duplicate, per-round limit, and replyToComments gate blocked the rest.
  const replyCalls = calls.call.filter((entry) => entry.name === 'bili_reply')
  assert.equal(replyCalls.length, 1)
  assert.deepEqual(replyCalls[0].args, { bvid: BV1, text: 'same comment', rpid: 0 })
  assert.equal('principal' in replyCalls[0].args, false)
  assert.equal('force' in replyCalls[0].args, false)

  const state = started.stateStore.readState()
  assert.equal(state.commentLedger.day, FIXED_DAY)
  assert.equal(state.commentLedger.entries.length, 1)
  assert.equal(state.commentLedger.entries[0].bvid, BV1)
  assert.equal(state.commentLedger.entries[0].status, 'sent')
  assert.equal(state.commentLedger.entries[0].roundId, task.task_id)
})

test('manual and automatic duty rounds are mutually exclusive while a manual round is running', async (t) => {
  const appHome = tempHome(t)
  writeAppConfig(appHome, {
    perDay: 5,
    peakValley: true,
    noon: true,
    night: true,
    providerBaseUrl: 'https://api.example.test/v1',
    providerModel: 'test-model',
  })
  const { core } = makeFakeCore()
  let releaseFirst
  const gate = new Promise((resolve) => { releaseFirst = resolve })
  let enteredFirst
  const entered = new Promise((resolve) => { enteredFirst = resolve })
  let providerCalls = 0
  const provider = {
    async complete(input) {
      providerCalls++
      if (providerCalls === 1) {
        enteredFirst()
        return await new Promise((resolve, reject) => {
          const onAbort = () => {
            const error = new Error('aborted')
            error.name = 'AbortError'
            reject(error)
          }
          if (input.signal?.aborted) return onAbort()
          input.signal?.addEventListener('abort', onAbort, { once: true })
          gate.then(() => {
            input.signal?.removeEventListener('abort', onAbort)
            resolve({ assistantMessage: 'first done', toolCalls: [], usage: usage() })
          })
        })
      }
      return { assistantMessage: 'later done', toolCalls: [], usage: usage() }
    },
  }
  const started = await startDaemon({
    appHome,
    env: { BILI_DAEMON_PORT: '0', BILI_AGENT_API_KEY: 'sk-overlap-secret' },
    logger: makeLogger().logger,
    bilibiliCore: core,
    providerFactory: () => provider,
    clock: FIXED_CLOCK,
  })
  t.after(() => started.stop('test'))
  const token = loadOrCreateLocalToken({ appHome })
  const client = await connectMcp(t, started.endpoint, token)

  const first = await client.callTool({ name: 'bili_run_start', arguments: {} })
  assert.equal(first.isError, false)
  const firstTaskId = first.structuredContent.taskId
  await entered

  const second = await client.callTool({ name: 'bili_run_start', arguments: {} })
  assert.equal(second.isError, true)
  assert.equal(second.structuredContent.error.code, 'run_busy')
  assert.equal(second.structuredContent.activeTaskId, firstTaskId)

  const auto = await started.automationService.tick()
  assert.equal(auto.action, 'skipped')
  assert.equal(auto.reason, 'run_busy')
  const dutyTasks = started.taskStore.list({ limit: 20 }).filter((record) => record.kind === 'duty_round')
  assert.equal(dutyTasks.length, 1)

  releaseFirst()
  const completed = await waitFor(() => {
    const record = started.taskStore.get(firstTaskId)
    return record && record.state === 'completed' ? record : null
  })
  assert.equal(completed.result.summary, 'first done')
  await started.automationService.waitForIdle()
})

test('daemon stop drains and cancels an in-flight manual duty round', async (t) => {
  const appHome = tempHome(t)
  writeAppConfig(appHome, {
    providerBaseUrl: 'https://api.example.test/v1',
    providerModel: 'test-model',
  })
  const { core } = makeFakeCore()
  let entered
  const enteredPromise = new Promise((resolve) => { entered = resolve })
  let providerSignal = null
  const provider = {
    complete(input) {
      providerSignal = input.signal
      entered()
      return new Promise((resolve, reject) => {
        const onAbort = () => {
          const error = new Error('aborted')
          error.name = 'AbortError'
          reject(error)
        }
        if (input.signal?.aborted) return onAbort()
        input.signal?.addEventListener('abort', onAbort, { once: true })
      })
    },
  }
  const started = await startDaemon({
    appHome,
    env: { BILI_DAEMON_PORT: '0', BILI_AGENT_API_KEY: 'sk-drain-secret' },
    logger: makeLogger().logger,
    bilibiliCore: core,
    providerFactory: () => provider,
    clock: FIXED_CLOCK,
  })
  t.after(() => started.stop('test'))
  const token = loadOrCreateLocalToken({ appHome })
  const client = await connectMcp(t, started.endpoint, token)

  const run = await client.callTool({ name: 'bili_run_start', arguments: {} })
  assert.equal(run.isError, false)
  const taskId = run.structuredContent.taskId
  await enteredPromise
  assert.ok(providerSignal)

  const stopResult = await started.stop('shutdown-test')
  assert.equal(stopResult.ok, true)
  assert.equal(providerSignal.aborted, true)
  const task = started.taskStore.get(taskId)
  assert.ok(task)
  assert.equal(task.state, 'cancelled')
  assert.ok(task.error)
  assert.ok(['cancelled', 'stopped'].includes(task.error.code))
  const again = await started.stop('again')
  assert.equal(again, stopResult)
  const lock = acquireServiceLock({ appHome })
  assert.equal(lock.acquired, true)
  lock.release()
})

test('bili_task_cancel cooperatively cancels a running Agent Core task', async (t) => {
  const appHome = tempHome(t)
  writeAppConfig(appHome, {
    providerBaseUrl: 'https://api.example.test/v1',
    providerModel: 'test-model',
  })
  const { core } = makeFakeCore()
  let providerEntered
  const entered = new Promise((resolve) => { providerEntered = resolve })
  const provider = {
    async complete(input) {
      providerEntered()
      return new Promise((resolve, reject) => {
        const onAbort = () => {
          const error = new Error('aborted by signal')
          error.name = 'AbortError'
          reject(error)
        }
        if (input.signal?.aborted) return onAbort()
        input.signal?.addEventListener('abort', onAbort, { once: true })
      })
    },
  }
  const started = await startDaemon({
    appHome,
    env: { BILI_DAEMON_PORT: '0', BILI_AGENT_API_KEY: 'sk-cancel-test-secret' },
    logger: makeLogger().logger,
    bilibiliCore: core,
    providerFactory: () => provider,
    clock: FIXED_CLOCK,
  })
  t.after(() => started.stop('test'))
  const token = loadOrCreateLocalToken({ appHome })
  const client = await connectMcp(t, started.endpoint, token)

  const startedRun = await client.callTool({ name: 'bili_run_start', arguments: {} })
  assert.equal(startedRun.isError, false)
  await entered

  const cancelled = await client.callTool({
    name: 'bili_task_cancel',
    arguments: { taskId: startedRun.structuredContent.taskId },
  })
  assert.equal(cancelled.isError, false)
  assert.equal(cancelled.structuredContent.cancelRequested, true)

  const finalTask = await waitFor(() => {
    const record = started.taskStore.get(startedRun.structuredContent.taskId)
    return record && record.state === 'cancelled' ? record : null
  })
  assert.equal(finalTask.error.code, 'cancelled')
})

test('daemon stops in reverse order, is idempotent, and releases the service lock', async (t) => {
  const appHome = tempHome(t)
  const events = []
  const { core } = makeFakeCore({ events })
  const automationService = {
    started: false,
    stops: 0,
    async start() { this.started = true; events.push('automation.start') },
    async stop() { this.stops++; events.push('automation.stop') },
    getStatus() { return { ok: true, state: this.started ? 'running' : 'stopped' } },
  }
  const started = await startDaemon({
    appHome,
    env: { BILI_DAEMON_PORT: '0' },
    logger: makeLogger().logger,
    bilibiliCore: core,
    automationService,
    clock: FIXED_CLOCK,
    acquireLock: (options) => {
      const result = acquireServiceLock(options)
      return {
        ...result,
        release: () => {
          events.push('lock.release')
          return result.release()
        },
      }
    },
    httpServerFactory: (handler) => {
      const server = http.createServer(handler)
      const originalClose = server.close.bind(server)
      server.close = (callback) => {
        events.push('http.close')
        return originalClose(callback)
      }
      return server
    },
  })
  assert.equal(automationService.started, true)
  assert.deepEqual(events, ['automation.start'])

  const first = started.stop('test-stop')
  const second = started.stop('test-stop')
  assert.equal(first, second)
  await first
  await started.stop('again')

  assert.deepEqual(events, [
    'automation.start',
    'automation.stop',
    'http.close',
    'core.stop',
    'lock.release',
  ])
  assert.equal(automationService.stops, 1)
  const probe = acquireServiceLock({ appHome })
  assert.equal(probe.acquired, true)
  probe.release()
})

test('service status, diagnostics and logs never leak tokens, API keys, credentials, or private text', async (t) => {
  const appHome = tempHome(t)
  const apiKey = 'sk-diagnostics-secret-key-123456789'
  const fakeToken = 'tok' + 'a'.repeat(60)
  const sessdata = 'SESSDATA-VERY-PRIVATE-COOKIE'
  const persona = 'PRIVATE-PERSONA-INSTRUCTIONS-XYZ'
  const dmPrivate = 'PRIVATE-DM-TEXT-XYZ'
  writeAppConfig(appHome, {
    personaPrompt: persona,
    mentionName: '@private-mention',
    dmUid: 123456,
    dmOwnerUid: 123456,
    keywords: ['private-keyword'],
    providerBaseUrl: 'https://api.example.test/v1',
    providerModel: 'test-model',
  })
  mkdirSync(path.join(appHome, 'secrets'), { recursive: true })
  writeFileSync(path.join(appHome, 'secrets', 'local-token'), fakeToken + '\n', { mode: 0o600 })
  writeFileSync(path.join(appHome, 'bili_credential.json'), JSON.stringify({
    sessdata,
    bili_jct: 'JCT-PRIVATE',
    buvid3: 'BUV-PRIVATE',
    dedeuserid: '123456',
  }), 'utf8')
  writeFileSync(path.join(appHome, 'duty.log'), [
    'normal startup line',
    `收到新消息：${dmPrivate}`,
    `token leaked? Bearer ${fakeToken}`,
    `api key ${apiKey}`,
  ].join('\n'), 'utf8')

  const { core } = makeFakeCore()
  const { logs, logger } = makeLogger()
  const started = await startDaemon({
    appHome,
    env: { BILI_DAEMON_PORT: '0', BILI_AGENT_API_KEY: apiKey },
    logger,
    bilibiliCore: core,
    clock: FIXED_CLOCK,
  })
  t.after(() => started.stop('test'))

  const token = loadOrCreateLocalToken({ appHome })
  assert.equal(token, fakeToken)
  assert.equal(JSON.stringify(started).includes(token), false)
  assert.equal(JSON.stringify(started).includes(apiKey), false)
  assert.equal(JSON.stringify(started).includes(sessdata), false)
  assert.equal(JSON.stringify(started).includes(persona), false)

  const client = await connectMcp(t, started.endpoint, token)
  const status = await client.callTool({ name: 'bili_status', arguments: {} })
  assert.equal(status.isError, false)
  assert.equal(status.structuredContent.provider.configured, true)
  assert.equal(status.structuredContent.provider.status, 'configured')
  assert.equal(status.structuredContent.provider.keyConfigured, true)

  const diagnose = await client.callTool({ name: 'bili_diagnose', arguments: {} })
  assert.equal(diagnose.isError, false)
  const check = await client.callTool({ name: 'bili_check', arguments: {} })
  assert.equal(check.isError, false)
  const selfcheck = await client.callTool({ name: 'bili_selfcheck', arguments: {} })
  assert.equal(selfcheck.isError, false)

  const serialized = JSON.stringify({ status, diagnose, check, selfcheck, logs: logs.join('\n') })
  for (const secret of [token, apiKey, sessdata, 'JCT-PRIVATE', 'BUV-PRIVATE', persona, '@private-mention', 'private-keyword', dmPrivate]) {
    assert.equal(serialized.includes(secret), false, `leaked secret/PII: ${secret}`)
  }
  assert.equal(diagnose.structuredContent.text.includes('normal startup line'), true)
  assert.equal(diagnose.structuredContent.text.includes('私信内容已略去'), true)
})

test('bili_setup reports runtime availability honestly without shell execution', async (t) => {
  const appHome = tempHome(t)
  writeAppConfig(appHome, { pythonPath: 'definitely-not-a-real-python-binary-xyz' })
  const { core } = makeFakeCore()
  const started = await startDaemon({
    appHome,
    env: { BILI_DAEMON_PORT: '0' },
    logger: makeLogger().logger,
    bilibiliCore: core,
    clock: FIXED_CLOCK,
  })
  t.after(() => started.stop('test'))
  const token = loadOrCreateLocalToken({ appHome })
  const client = await connectMcp(t, started.endpoint, token)

  const setup = await client.callTool({ name: 'bili_setup', arguments: {} })
  assert.equal(setup.isError, true)
  assert.equal(setup.structuredContent.error.code, 'setup_failed')
  const setupDetails = setup.structuredContent.details
  assert.equal(setupDetails.probeOnly, true)
  assert.equal(setupDetails.mode, 'probe')
  assert.equal(setupDetails.started, false)
  assert.equal(setupDetails.installed, false)
  assert.match(setupDetails.message, /probe only/i)
  assert.match(setup.structuredContent.error.message, /no installation was started/i)
  assert.equal(JSON.stringify(setup).includes('shell'), false)
})

// ───────────────────────── CLI ─────────────────────────

test('CLI parser accepts documented commands and rejects invalid invocations explicitly', () => {
  assert.deepEqual(parseCliArgs(['daemon']), { ok: true, command: 'daemon' })
  assert.deepEqual(parseCliArgs(['mcp-stdio']), { ok: true, command: 'mcp-stdio' })
  assert.deepEqual(parseCliArgs(['diagnose']), { ok: true, command: 'diagnose' })
  assert.deepEqual(parseCliArgs(['provider', 'check']), { ok: true, command: 'provider-check' })
  assert.deepEqual(parseCliArgs(['migrate', '--preview', '--source', '/tmp/legacy']), {
    ok: true,
    command: 'migrate',
    mode: 'preview',
    source: '/tmp/legacy',
    includeLogs: false,
  })
  assert.deepEqual(parseCliArgs(['migrate', '--confirm', '--include-logs']), {
    ok: true,
    command: 'migrate',
    mode: 'confirm',
    source: null,
    includeLogs: true,
  })
  assert.equal(parseCliArgs(['--help']).help, true)

  assert.equal(parseCliArgs([]).ok, false)
  assert.equal(parseCliArgs(['unknown-command']).ok, false)
  assert.match(parseCliArgs(['unknown-command']).error, /unknown command/i)
  assert.equal(parseCliArgs(['daemon', '--extra']).ok, false)
  assert.equal(parseCliArgs(['mcp-stdio', '--port', '1']).ok, false)
  assert.equal(parseCliArgs(['migrate']).ok, false)
  assert.match(parseCliArgs(['migrate']).error, /preview|confirm/i)
  assert.equal(parseCliArgs(['migrate', '--preview', '--confirm']).ok, false)
  assert.equal(parseCliArgs(['migrate', '--preview', '--source']).ok, false)
  assert.equal(parseCliArgs(['migrate', '--preview', '--bogus']).ok, false)
  assert.equal(parseCliArgs(['provider']).ok, false)
  assert.equal(parseCliArgs(['provider', 'set']).ok, false)
})

test('CLI help and invalid commands return explicit exit codes when spawned', () => {
  const binPath = fileURLToPath(new URL('../bin/awesome-bilibili-bot.mjs', import.meta.url))
  const source = readFileSync(binPath, 'utf8')
  assert.equal(source.split('\n')[0], '#!/usr/bin/env node')
  if (process.platform !== 'win32') {
    assert.ok((statSync(binPath).mode & 0o111) !== 0, 'bin file must be executable')
  }

  const help = spawnSync(process.execPath, [binPath, '--help'], { encoding: 'utf8' })
  assert.equal(help.status, 0)
  assert.match(help.stdout, /daemon/)
  assert.match(help.stdout, /mcp-stdio/)
  assert.match(help.stdout, /migrate --preview/)
  assert.match(help.stdout, /provider check/)

  const bad = spawnSync(process.execPath, [binPath, 'frobnicate'], { encoding: 'utf8' })
  assert.notEqual(bad.status, 0)
  assert.equal(bad.stdout, '')
  assert.match(bad.stderr, /unknown command/i)

  const badMigrate = spawnSync(process.execPath, [binPath, 'migrate', '--confirm', '--nope'], { encoding: 'utf8' })
  assert.notEqual(badMigrate.status, 0)
  assert.match(badMigrate.stderr, /unknown option/i)
})

test('CLI migrate preview is read-only and confirm copies whitelisted files without printing secrets', async (t) => {
  const root = tempHome(t, 'bili-cli-migrate-')
  const source = path.join(root, 'legacy')
  const target = path.join(root, 'target')
  const secretValue = 'SESSDATA-MIGRATION-SECRET'
  mkdirSync(path.join(source, 'out'), { recursive: true })
  writeFileSync(path.join(source, 'config.json'), JSON.stringify({ perDay: 7 }), 'utf8')
  writeFileSync(path.join(source, 'bili_credential.json'), JSON.stringify({ sessdata: secretValue }), 'utf8')
  writeFileSync(path.join(source, 'duty.md'), '# charter\n', 'utf8')
  writeFileSync(path.join(source, 'out', '2026-11-07.md'), '### BV1aaaaaaaaa\n', 'utf8')

  const previewOut = captureStream()
  const previewErr = captureStream()
  const previewCode = await cliMain(['migrate', '--preview', '--source', source], {
    env: cliEnv({ BILI_DUTY_HOME: target }),
    stdout: previewOut,
    stderr: previewErr,
    signals: false,
  })
  assert.equal(previewCode, 0, previewErr.text())
  assert.equal(existsSync(target), false, 'preview must not create the target directory')
  assert.match(previewOut.text(), /config\.json/)
  assert.match(previewOut.text(), /bili_credential\.json/)
  assert.match(previewOut.text(), /out\/2026-11-07\.md/)
  assert.equal(previewOut.text().includes(secretValue), false)
  assert.equal(previewErr.text().includes(secretValue), false)

  const confirmOut = captureStream()
  const confirmErr = captureStream()
  const confirmCode = await cliMain(['migrate', '--confirm', '--source', source], {
    env: cliEnv({ BILI_DUTY_HOME: target }),
    stdout: confirmOut,
    stderr: confirmErr,
    signals: false,
  })
  assert.equal(confirmCode, 0, confirmErr.text())
  assert.equal(existsSync(path.join(target, 'config.json')), true)
  assert.equal(JSON.parse(readFileSync(path.join(target, 'bili_credential.json'), 'utf8')).sessdata, secretValue)
  assert.equal(existsSync(path.join(target, 'out', '2026-11-07.md')), true)
  assert.match(confirmOut.text(), /bili_credential\.json/)
  assert.equal(confirmOut.text().includes(secretValue), false)
  assert.equal(confirmErr.text().includes(secretValue), false)

  // Default legacy source comes from DSH_HOME/bili-duty.
  const dshHome = path.join(root, 'dsh-home')
  mkdirSync(path.join(dshHome, 'bili-duty'), { recursive: true })
  writeFileSync(path.join(dshHome, 'bili-duty', 'seen.md'), '# seen\n', 'utf8')
  const defaultOut = captureStream()
  const defaultErr = captureStream()
  const defaultCode = await cliMain(['migrate', '--preview'], {
    env: cliEnv({ DSH_HOME: dshHome, BILI_DUTY_HOME: path.join(root, 'target2') }),
    stdout: defaultOut,
    stderr: defaultErr,
    signals: false,
  })
  assert.equal(defaultCode, 0, defaultErr.text())
  assert.match(defaultOut.text(), /seen\.md/)

  // Missing mode and conflicting modes are explicit errors (nonzero).
  const missingModeErr = captureStream()
  const missingModeCode = await cliMain(['migrate'], {
    env: cliEnv({}),
    stdout: captureStream(),
    stderr: missingModeErr,
    signals: false,
  })
  assert.notEqual(missingModeCode, 0)
  assert.match(missingModeErr.text(), /preview|confirm/i)
})

test('CLI provider check reports redacted provider state', async (t) => {
  const appHome = tempHome(t, 'bili-cli-provider-')
  writeAppConfig(appHome, {
    providerBaseUrl: 'https://api.example.test/v1',
    providerModel: 'test-model',
    providerSupportsImages: true,
  })
  const key = 'sk-cli-provider-secret-987654321'

  const missingOut = captureStream()
  const missingErr = captureStream()
  const missingCode = await cliMain(['provider', 'check'], {
    env: cliEnv({ BILI_DUTY_HOME: appHome }),
    stdout: missingOut,
    stderr: missingErr,
    signals: false,
  })
  assert.equal(missingCode, 1)
  const missing = JSON.parse(missingOut.text())
  assert.deepEqual(Object.keys(missing).sort(), ['baseUrl', 'configured', 'model', 'supportsImages'])
  assert.equal(missing.configured, false)
  assert.equal(missing.baseUrl, 'https://api.example.test/v1')
  assert.equal(missing.model, 'test-model')
  assert.equal(missing.supportsImages, true)
  assert.equal(missingOut.text().includes(key), false)

  const okOut = captureStream()
  const okErr = captureStream()
  const okCode = await cliMain(['provider', 'check'], {
    env: cliEnv({ BILI_DUTY_HOME: appHome, BILI_AGENT_API_KEY: key }),
    stdout: okOut,
    stderr: okErr,
    signals: false,
  })
  assert.equal(okCode, 0, okErr.text())
  const ok = JSON.parse(okOut.text())
  assert.equal(ok.configured, true)
  assert.equal(ok.baseUrl, 'https://api.example.test/v1')
  assert.equal(ok.model, 'test-model')
  assert.equal(okOut.text().includes(key), false)
  assert.equal(okErr.text().includes(key), false)
})

test('CLI diagnose prints redacted diagnostics', async (t) => {
  const appHome = tempHome(t, 'bili-cli-diagnose-')
  const key = 'sk-cli-diagnose-secret-123456789'
  const token = 'd' + 'e'.repeat(60)
  const persona = 'CLI-PRIVATE-PERSONA'
  const privateMessage = 'CLI-PRIVATE-DM-TEXT'
  writeAppConfig(appHome, {
    personaPrompt: persona,
    providerBaseUrl: 'https://api.example.test/v1',
    providerModel: 'test-model',
  })
  mkdirSync(path.join(appHome, 'secrets'), { recursive: true })
  writeFileSync(path.join(appHome, 'secrets', 'local-token'), token + '\n', { mode: 0o600 })
  writeFileSync(path.join(appHome, 'duty.log'), `normal line\n收到新消息：${privateMessage}\n`, 'utf8')

  const out = captureStream()
  const err = captureStream()
  const code = await cliMain(['diagnose'], {
    env: cliEnv({ BILI_DUTY_HOME: appHome, BILI_AGENT_API_KEY: key }),
    stdout: out,
    stderr: err,
    signals: false,
  })
  assert.equal(code, 0, err.text())
  const text = out.text()
  assert.match(text, /diagnostics/i)
  assert.equal(text.includes(key), false)
  assert.equal(text.includes(token), false)
  assert.equal(text.includes(persona), false)
  assert.equal(text.includes(privateMessage), false)
  assert.match(text, /normal line/)
})

test('CLI daemon and mcp-stdio delegate to the right entrypoints without leaking secrets', async (t) => {
  const key = 'sk-cli-daemon-secret-55555'
  const startedStops = []
  let daemonArgs = null
  const fakeDaemon = {
    endpoint: 'http://127.0.0.1:41234/mcp',
    setupHints: ['MCP stdio bridge: awesome-bilibili-bot mcp-stdio (BILI_DAEMON_URL=http://127.0.0.1:41234/mcp)'],
    async stop(reason) { startedStops.push(reason) },
  }
  const out = captureStream()
  const err = captureStream()
  const code = await cliMain(['daemon'], {
    env: cliEnv({ BILI_AGENT_API_KEY: key }),
    stdout: out,
    stderr: err,
    signals: false,
    startDaemon: async (options) => {
      daemonArgs = options
      return fakeDaemon
    },
  })
  assert.equal(code, 0, err.text())
  assert.ok(daemonArgs)
  assert.match(out.text(), /http:\/\/127\.0\.0\.1:41234\/mcp/)
  assert.match(out.text(), /mcp-stdio/)
  assert.equal(out.text().includes(key), false)
  assert.equal(err.text().includes(key), false)

  // Daemon startup errors are sanitized and nonzero.
  const failErr = captureStream()
  const failCode = await cliMain(['daemon'], {
    env: cliEnv({ BILI_AGENT_API_KEY: key }),
    stdout: captureStream(),
    stderr: failErr,
    signals: false,
    startDaemon: async () => { throw new Error(`startup failed with Bearer ${key}`) },
  })
  assert.notEqual(failCode, 0)
  assert.equal(failErr.text().includes(key), false)

  // mcp-stdio only bridges: it never calls startDaemon.
  let startDaemonCalled = false
  const bridgeCalls = []
  const bridgeOut = captureStream()
  const bridgeErr = captureStream()
  const bridgeCode = await cliMain(['mcp-stdio'], {
    env: cliEnv({ BILI_DAEMON_URL: 'http://127.0.0.1:41234/mcp' }),
    stdout: bridgeOut,
    stderr: bridgeErr,
    signals: false,
    startDaemon: async () => { startDaemonCalled = true; return fakeDaemon },
    stdioMain: async (options) => {
      bridgeCalls.push(options)
      return 0
    },
  })
  assert.equal(bridgeCode, 0)
  assert.equal(startDaemonCalled, false)
  assert.equal(bridgeCalls.length, 1)
})

test('spawned CLI daemon prints its endpoint, serves MCP, and exits cleanly on SIGTERM', async (t) => {
  if (process.platform === 'win32') return
  const appHome = tempHome(t, 'bili-cli-daemon-spawn-')
  const binPath = fileURLToPath(new URL('../bin/awesome-bilibili-bot.mjs', import.meta.url))
  const env = { ...process.env, BILI_DUTY_HOME: appHome, BILI_DAEMON_PORT: '0' }
  delete env.BILI_AGENT_API_KEY
  const child = spawn(process.execPath, [binPath, 'daemon'], { env, stdio: ['ignore', 'pipe', 'pipe'] })
  let stdout = ''
  let stderr = ''
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.stdout.on('data', (chunk) => { stdout += chunk })
  child.stderr.on('data', (chunk) => { stderr += chunk })
  t.after(() => {
    try { child.kill('SIGKILL') } catch { /* ignore */ }
  })

  const endpoint = await waitFor(() => {
    const match = /http:\/\/127\.0\.0\.1:(\d+)\/mcp/.exec(stdout)
    return match ? match[0] : null
  }, { timeoutMs: 8000, intervalMs: 20 })
  const token = loadOrCreateLocalToken({ appHome })
  assert.equal(stdout.includes(token), false)
  assert.equal(stderr.includes(token), false)

  const client = await connectMcp(t, endpoint, token)
  const status = await client.callTool({ name: 'bili_status', arguments: {} })
  assert.equal(status.isError, false)
  assert.equal(status.structuredContent.ok, true)

  const exitPromise = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })))
  child.kill('SIGTERM')
  const exit = await exitPromise
  assert.equal(exit.code, 0, stderr)
  // The singleton lock is released on shutdown.
  const lock = acquireServiceLock({ appHome })
  assert.equal(lock.acquired, true)
  lock.release()
})
