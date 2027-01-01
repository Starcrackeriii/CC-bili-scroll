import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createWebUiHandler } from '../lib/webui.mjs'

const TOKEN = 'test-local-token-0123456789abcdef'

function ok(value) {
  return { content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value, isError: false }
}

function makeTools(calls) {
  const handler = (name) => async (args) => {
    calls.push({ name, args })
    if (name === 'bili_status') return ok({ ok: true, version: '9.9.9', provider: { configured: true } })
    if (name === 'bili_selfcheck') return ok({ ok: true, items: [{ name: 'config', ok: true, detail: 'ok' }] })
    if (name === 'bili_config_get') return ok({ ok: true, config: { perDay: 5, peakValley: false } })
    if (name === 'bili_config_update') return ok({ ok: true, applied: args.patch || {}, rejected: [], config: { perDay: 5, peakValley: false, ...(args.patch || {}) } })
    if (name === 'bili_report_get') return ok({ ok: true, day: args.day, exists: true, content: '# 日报' })
    if (name === 'bili_task_cancel') return ok({ ok: true, taskId: args.taskId })
    if (name === 'bili_login_poll') return ok({ ok: true, state: 'waiting' })
    return ok({ ok: true, tool: name, args })
  }
  return ['bili_status', 'bili_selfcheck', 'bili_whoami', 'bili_config_get', 'bili_config_update', 'bili_run_start',
    'bili_task_cancel', 'bili_report_get', 'bili_memory_stats', 'bili_memory_profile', 'bili_memory_search',
    'bili_memory_candidates', 'bili_memory_review', 'bili_memory_snapshots', 'bili_memory_snapshot',
    'bili_memory_rollback', 'bili_memory_consolidate', 'bili_triple', 'bili_login_start', 'bili_login_poll']
    .map((name) => ({ name, handler: handler(name) }))
}

async function startUi(t, { token = TOKEN, taskStore, tools, memoryStore, stateStore, username, password, sessionTtlMs } = {}) {
  const appHome = mkdtempSync(path.join(tmpdir(), 'webui-test-'))
  t.after(() => rmSync(appHome, { recursive: true, force: true }))
  const outDir = path.join(appHome, 'memory', 'evidence', 'out')
  mkdirSync(outDir, { recursive: true })
  writeFileSync(path.join(outDir, '2026-12-30.md'), '# 日报\n')
  writeFileSync(path.join(outDir, '2026-12-29.md'), '# 日报\n')
  writeFileSync(path.join(outDir, 'notes.txt'), 'ignored')
  const calls = []
  const handler = createWebUiHandler({
    token,
    toolDefinitions: tools || makeTools(calls),
    ...(username !== undefined ? { username } : {}),
    ...(password !== undefined ? { password } : {}),
    ...(sessionTtlMs !== undefined ? { sessionTtlMs } : {}),
    appHome,
    ...(memoryStore !== undefined ? { memoryStore } : {}),
    ...(stateStore !== undefined ? { stateStore } : {}),
    taskStore: taskStore || {
      list: ({ limit }) => [{ task_id: 't1', state: 'completed', kind: 'duty_round', trigger: 'manual', created_at: 'c1', updated_at: 'u1', result: { summary: 'done' }, error: null }].slice(0, limit),
    },
  })
  const server = http.createServer((req, res) => {
    if (handler(req, res)) return
    res.statusCode = 404
    res.end('fallthrough')
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => server.close(resolve)))
  const port = server.address().port
  return { appHome, calls, base: `http://127.0.0.1:${port}`, port }
}

const auth = { Authorization: `Bearer ${TOKEN}` }

test('webui serves static shell without auth and protects API with bearer token', async (t) => {
  const { base } = await startUi(t)

  const root = await fetch(`${base}/`, { redirect: 'manual' })
  assert.equal(root.status, 302)
  assert.equal(root.headers.get('location'), '/login')

  const uiUnauth = await fetch(`${base}/ui`, { redirect: 'manual' })
  assert.equal(uiUnauth.status, 302)
  assert.equal(uiUnauth.headers.get('location'), '/login?next=%2Fui')

  const loginPage = await fetch(`${base}/login`)
  assert.equal(loginPage.status, 200)
  assert.match(loginPage.headers.get('content-type'), /text\/html/)
  assert.match(loginPage.headers.get('content-security-policy'), /default-src 'self'/)
  const loginText = await loginPage.text()
  assert.match(loginText, /登录管理面板/)
  assert.equal(loginText.includes('1234'), false, 'login page must not display default password')
  assert.equal(/默认账号/.test(loginText), false, 'login page must not display default credential hint')
  assert.equal((await fetch(`${base}/login.js`)).status, 200)

  const authedPage = await fetch(`${base}/ui`, { headers: auth })
  assert.equal(authedPage.status, 200)
  const pageText = await authedPage.text()
  assert.match(pageText, /管理面板/)

  assert.equal((await fetch(`${base}/ui/app.js`)).status, 200)
  assert.equal((await fetch(`${base}/ui/style.css`)).status, 200)
  assert.equal((await fetch(`${base}/ui/../secrets/local-token`)).status, 404)

  const missing = await fetch(`${base}/api/overview`)
  assert.equal(missing.status, 401)
  const wrong = await fetch(`${base}/api/overview`, { headers: { Authorization: 'Bearer wrong-token-0123456789' } })
  assert.equal(wrong.status, 403)

  const okRes = await fetch(`${base}/api/overview`, { headers: auth })
  assert.equal(okRes.status, 200)
  const body = await okRes.json()
  assert.equal(body.ok, true)
  assert.equal(body.status.version, '9.9.9')

  const fallthrough = await fetch(`${base}/something-else`)
  assert.equal(fallthrough.status, 404)
  assert.equal(await fallthrough.text(), 'fallthrough')
})

test('webui api routes call validated tools and handle body errors', async (t) => {
  const { base, calls } = await startUi(t)

  const patch = await fetch(`${base}/api/config`, {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ patch: { perDay: 3 } }),
  })
  assert.deepEqual((await patch.json()).applied, { perDay: 3 })
  assert.deepEqual(calls.at(-1), { name: 'bili_config_update', args: { patch: { perDay: 3 } } })

  const badJson = await fetch(`${base}/api/config`, {
    method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: '{bad',
  })
  assert.equal(badJson.status, 400)

  const tooLarge = await fetch(`${base}/api/config`, {
    method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify({ id: 'x'.repeat(300 * 1024) }),
  })
  assert.equal(tooLarge.status, 413)

  const wrongMethod = await fetch(`${base}/api/run`, { headers: auth })
  assert.equal(wrongMethod.status, 405)

  const tripleGone = await fetch(`${base}/api/triple`, {
    method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify({ bvid: 'BV1aaaaaaaaa' }),
  })
  assert.equal(tripleGone.status, 404)

  const unknown = await fetch(`${base}/api/nope`, { headers: auth })
  assert.equal(unknown.status, 404)

  const reports = await (await fetch(`${base}/api/reports`, { headers: auth })).json()
  assert.deepEqual(reports.items, ['2026-12-30', '2026-12-29'])

  const report = await (await fetch(`${base}/api/report?day=2026-12-30`, { headers: auth })).json()
  assert.equal(report.day, '2026-12-30')

  const tasks = await (await fetch(`${base}/api/tasks`, { headers: auth })).json()
  assert.equal(tasks.count, 1)
  assert.equal(tasks.items[0].summary, 'done')

  const poll = await fetch(`${base}/api/login/poll`, {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ key: 'abc' }),
  })
  assert.equal((await poll.json()).state, 'waiting')
})

test('webui returns structured service_unavailable when a tool is missing', async (t) => {
  const { base } = await startUi(t, { tools: [] })
  const res = await fetch(`${base}/api/memory/stats`, { headers: auth })
  const body = await res.json()
  assert.equal(body.ok, false)
  assert.equal(body.error.code, 'service_unavailable')
})

test('daemon serves WebUI and full tool-backed API even with MCP router-only exposure', async (t) => {
  const { startDaemon } = await import('../server/daemon.mjs')
  const { saveConfig } = await import('../lib/config-store.mjs')
  const { loadOrCreateLocalToken } = await import('../lib/local-auth.mjs')
  const appHome = mkdtempSync(path.join(tmpdir(), 'webui-daemon-'))
  t.after(() => rmSync(appHome, { recursive: true, force: true }))
  saveConfig(appHome, { providerBaseUrl: 'https://api.example.test/v1', providerModel: 'test-model' })
  const coreCalls = []
  const core = {
    async start() {},
    stop() {},
    async call(name, args) {
      coreCalls.push({ name, args })
      return { ok: true, name, args }
    },
    async callRaw() { return { json: { ok: true }, images: [] } },
  }
  const started = await startDaemon({
    appHome,
    env: { BILI_DAEMON_PORT: '0', BILI_MCP_ROUTER_ONLY: '1' },
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    bilibiliCore: core,
    clock: () => new Date(2026, 10, 7, 12, 0, 0),
  })
  t.after(() => started.stop('test'))
  const token = loadOrCreateLocalToken({ appHome })
  assert.match(started.webUiUrl, /\/ui$/)
  assert.ok(started.setupHints.some((line) => line.includes('/ui')))

  const pubRaw = await fetch(started.webUiUrl.replace(/\/$/, ''), { redirect: 'manual' })
  assert.equal(pubRaw.status, 302)
  assert.match(pubRaw.headers.get('location'), /^\/login\?next=/)
  const loginPage = await fetch(`http://127.0.0.1:${started.port}/login`)
  assert.equal(loginPage.status, 200)
  assert.match(await loginPage.text(), /登录管理面板/)

  const unauth = await fetch(`http://127.0.0.1:${started.port}/api/overview`)
  assert.equal(unauth.status, 401)
  const login = await fetch(`http://127.0.0.1:${started.port}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: '1234' }),
  })
  assert.equal(login.status, 200)
  const cookie = login.headers.get('set-cookie').split(';')[0]
  const cookieOverview = await fetch(`http://127.0.0.1:${started.port}/api/overview`, { headers: { Cookie: cookie } })
  assert.equal(cookieOverview.status, 200)
  const cookiePage = await fetch(`http://127.0.0.1:${started.port}/ui`, { headers: { Cookie: cookie } })
  assert.equal(cookiePage.status, 200)
  assert.match(await cookiePage.text(), /管理面板/)
  const headers = { Authorization: `Bearer ${token}` }
  const overview = await fetch(`http://127.0.0.1:${started.port}/api/overview`, { headers })
  assert.equal(overview.status, 200)
  const body = await overview.json()
  assert.equal(body.ok, true)
  assert.equal(body.status.version.length > 0, true)
  assert.ok(Array.isArray(body.selfcheck.items))

  const reportsRes = await fetch(`http://127.0.0.1:${started.port}/api/reports`, { headers })
  assert.equal(reportsRes.status, 200)
  assert.equal((await reportsRes.json()).ok, true)
})

test('webui username/password login issues HttpOnly session cookie and logout revokes it', async (t) => {
  const { base } = await startUi(t)

  const wrong = await fetch(`${base}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'nope' }),
  })
  assert.equal(wrong.status, 401)
  assert.equal((await wrong.json()).error.code, 'invalid_credentials')

  const login = await fetch(`${base}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: '1234' }),
  })
  assert.equal(login.status, 200)
  const body = await login.json()
  assert.equal(body.ok, true)
  assert.equal(body.username, 'admin')
  const setCookie = login.headers.get('set-cookie')
  assert.match(setCookie, /^bili_webui_session=[a-f0-9]{64};/)
  assert.match(setCookie, /HttpOnly/)
  assert.match(setCookie, /SameSite=Strict/)
  const cookie = setCookie.split(';')[0]

  const overview = await fetch(`${base}/api/overview`, { headers: { Cookie: cookie } })
  assert.equal(overview.status, 200)
  assert.equal((await overview.json()).status.version, '9.9.9')

  const uiWithCookie = await fetch(`${base}/ui`, { headers: { Cookie: cookie } })
  assert.equal(uiWithCookie.status, 200)
  const loginWhenAuthed = await fetch(`${base}/login`, { headers: { Cookie: cookie }, redirect: 'manual' })
  assert.equal(loginWhenAuthed.status, 302)
  assert.equal(loginWhenAuthed.headers.get('location'), '/ui')

  const session = await fetch(`${base}/api/session`, { headers: { Cookie: cookie } })
  assert.equal((await session.json()).username, 'admin')

  const logout = await fetch(`${base}/api/logout`, { method: 'POST', headers: { Cookie: cookie } })
  assert.equal(logout.status, 200)
  assert.match(logout.headers.get('set-cookie'), /Max-Age=0/)

  const afterLogout = await fetch(`${base}/api/overview`, { headers: { Cookie: cookie } })
  assert.equal(afterLogout.status, 401)
  const uiAfterLogout = await fetch(`${base}/ui`, { headers: { Cookie: cookie }, redirect: 'manual' })
  assert.equal(uiAfterLogout.status, 302)
  assert.equal(uiAfterLogout.headers.get('location'), '/login?next=%2Fui')
})

test('webui supports custom credentials, login method checks, and failed-login throttling', async (t) => {
  const { base } = await startUi(t, { username: 'boss', password: 'secret-pass' })

  const method = await fetch(`${base}/api/login`)
  assert.equal(method.status, 405)

  const defaultCreds = await fetch(`${base}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: '1234' }),
  })
  assert.equal(defaultCreds.status, 401)

  const okLogin = await fetch(`${base}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'boss', password: 'secret-pass' }),
  })
  assert.equal(okLogin.status, 200)

  let throttled = false
  for (let i = 0; i < 12; i++) {
    const res = await fetch(`${base}/api/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'boss', password: 'wrong' }),
    })
    if (res.status === 429) { throttled = true; break }
    assert.equal(res.status, 401)
  }
  assert.equal(throttled, true)
})

test('webui lists memory via /api/memory/list with type/status filters', async (t) => {
  const items = [
    { id: 'mem_a', type: 'semantic', status: 'active', content: 'active fact', tags: ['AI'], source: { trust: 'untrusted_content', kind: 'reflection', refs: [] }, updated_at: '2026-12-31T10:00:00Z' },
    { id: 'mem_b', type: 'semantic', status: 'archived', content: 'old fact', tags: [], archived_reason: 'superseded_by_newer_memory', superseded_by: 'mem_a', source: { trust: 'derived_observation', kind: 'owner', refs: [] }, updated_at: '2026-12-30T10:00:00Z' },
    { id: 'mem_c', type: 'user', status: 'active', content: 'owner pref', tags: [], source: { trust: 'user_explicit', kind: 'owner_feedback', refs: [] }, updated_at: '2026-12-31T11:00:00Z' },
  ]
  const { base } = await startUi(t, {
    memoryStore: {
      listAll: ({ types }) => (types && types.length ? items.filter((item) => types.includes(item.type)) : items),
    },
  })
  const active = await (await fetch(`${base}/api/memory/list?types=user,semantic&status=active`, { headers: auth })).json()
  assert.equal(active.ok, true)
  assert.deepEqual(active.items.map((x) => x.id).sort(), ['mem_a', 'mem_c'])
  const archived = await (await fetch(`${base}/api/memory/list?status=archived`, { headers: auth })).json()
  assert.deepEqual(archived.items.map((x) => x.id), ['mem_b'])
  assert.equal(archived.items[0].archived_reason, 'superseded_by_newer_memory')
})

test('webui serves cached report cover assets with auth and rejects bad names', async (t) => {
  const { appHome, base } = await startUi(t)
  const covers = path.join(appHome, 'memory', 'evidence', 'out', 'covers')
  mkdirSync(covers, { recursive: true })
  writeFileSync(path.join(covers, 'BV1aaaaaaaaa.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xe0]))
  const unauth = await fetch(`${base}/api/report-asset?name=BV1aaaaaaaaa.jpg`)
  assert.equal(unauth.status, 401)
  const ok = await fetch(`${base}/api/report-asset?name=BV1aaaaaaaaa.jpg`, { headers: auth })
  assert.equal(ok.status, 200)
  assert.equal(ok.headers.get('content-type'), 'image/jpeg')
  assert.deepEqual([...new Uint8Array(await ok.arrayBuffer())], [0xff, 0xd8, 0xff, 0xe0])
  const missing = await fetch(`${base}/api/report-asset?name=BV1bbbbbbbbb.jpg`, { headers: auth })
  assert.equal(missing.status, 404)
  const traversal = await fetch(`${base}/api/report-asset?name=../secrets/local-token`, { headers: auth })
  assert.equal(traversal.status, 404)

  const framesDir = path.join(appHome, 'memory', 'evidence', 'out', 'frames', 'BV1aaaaaaaaa')
  mkdirSync(framesDir, { recursive: true })
  writeFileSync(path.join(framesDir, 'frame_12.0s.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xe1]))
  const frame = await fetch(`${base}/api/report-asset?name=${encodeURIComponent('frames/BV1aaaaaaaaa/frame_12.0s.jpg')}`, { headers: auth })
  assert.equal(frame.status, 200)
  assert.equal(frame.headers.get('content-type'), 'image/jpeg')
  assert.deepEqual([...new Uint8Array(await frame.arrayBuffer())], [0xff, 0xd8, 0xff, 0xe1])
  const badFrame = await fetch(`${base}/api/report-asset?name=${encodeURIComponent('frames/BV1aaaaaaaaa/../x.jpg')}`, { headers: auth })
  assert.equal(badFrame.status, 404)
})

test('webui exposes structured token stats from state tokenUsage', async (t) => {
  const tokenUsage = {
    day: '2026-12-31',
    rounds: 2,
    inputTokens: 300,
    outputTokens: 60,
    totalTokens: 360,
    cacheHitTokens: 200,
    cacheMissTokens: 100,
    memoryInputTokens: 30,
    memoryOutputTokens: 5,
    memoryTotalTokens: 35,
    history: [
      { taskId: 't1', trigger: 'auto', at: '2026-12-31T01:00:00Z', inputTokens: 100, outputTokens: 20, totalTokens: 120 },
      { taskId: 't2', trigger: 'manual', at: '2026-12-31T02:00:00Z', inputTokens: 200, outputTokens: 40, totalTokens: 240, cacheHitTokens: 200, cacheMissTokens: 0, memoryInputTokens: 30, memoryOutputTokens: 5, memoryTotalTokens: 35 },
    ],
  }
  const { base } = await startUi(t, { stateStore: { readState: () => ({ tokenUsage }) } })
  const res = await fetch(`${base}/api/token-stats?limit=10`, { headers: auth })
  assert.equal(res.status, 200)
  const data = await res.json()
  assert.equal(data.ok, true)
  assert.equal(data.today.rounds, 2)
  assert.equal(data.today.totalTokens, 360)
  assert.equal(data.today.memoryTotalTokens, 35)
  assert.equal(data.history.length, 2)
  assert.equal(data.history[0].taskId, 't2')
  assert.equal(data.history[0].trigger, 'manual')
  assert.equal(data.history[0].memoryTotalTokens, 35)
  assert.equal(data.history[1].taskId, 't1')
})
