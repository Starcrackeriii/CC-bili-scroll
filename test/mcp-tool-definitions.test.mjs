import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createBilibiliActions } from '../lib/bilibili-actions.mjs'
import { createConversationStore, ownerSessionKey } from '../lib/conversation-store.mjs'
import { clampConfigPatch, DEFAULT_CONFIG, normalizeConfig } from '../lib/config-store.mjs'
import { createHistoryService } from '../lib/history-service.mjs'
import { createToolDefinitions, REQUIRED_TOOL_NAMES } from '../lib/mcp-tool-definitions.mjs'
import { createStateStore } from '../lib/state-store.mjs'
import { createMemoryStore } from '../lib/memory-store.mjs'
import { createTaskStore } from '../lib/task-store.mjs'

const BV_A = 'BV1' + 'a'.repeat(9)
const BV_B = 'BV1' + 'b'.repeat(9)
const TODAY = '2026-11-07'
const CLOCK = new Date(2026, 10, 7, 12, 0, 0)
const TASK_ID_1 = '00000000-0000-4000-8000-000000000001'
const TASK_ID_2 = '00000000-0000-4000-8000-000000000002'
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

const ALL_TOOL_NAMES = [
  ...REQUIRED_TOOL_NAMES,
  'bili_transcribe_start',
  'bili_transcribe_result',
  'bili_download_pack_start',
  'bili_download_pack_result',
  'bili_memory_search',
  'bili_memory_get',
  'bili_memory_profile',
  'bili_memory_stats',
  'bili_memory_candidates',
  'bili_memory_remember',
  'bili_memory_feedback',
  'bili_memory_review',
  'bili_memory_forget',
  'bili_memory_consolidate',
  'bili_memory_snapshot',
  'bili_memory_snapshots',
  'bili_memory_rollback',
  'bili_memory_export',
  'bili_memory_reflect',
  'bili_query_up',
  'bili_follow_up',
  'bili_triple',
  'bili_tool_router',
]

const OPEN_CONFIG = {
  autoComment: true,
  mentionName: '主人',
  dmMode: 'both',
  dmUid: 42,
  replyToComments: true,
  transcribe: true,
  asrInstalled: true,
  favFolderId: 5,
  commentPerRound: 10,
  replyPerRound: 10,
  perDay: 5,
}

function makeFixture(t, { config = {}, overrides = {}, coreResults = {}, coreRawResults = {}, seedTask = true } = {}) {
  const appHome = mkdtempSync(join(tmpdir(), 'mcp-tools-test-'))
  t.after(() => rmSync(appHome, { recursive: true, force: true }))

  const calls = { core: [], coreRaw: [], configSave: [], dutyRun: [], dutyClear: [], diagnostics: [], login: [] }
  let cfg = { ...DEFAULT_CONFIG, ...OPEN_CONFIG, ...config }

  const configStore = {
    get: () => ({ ...cfg }),
    save: (patch) => {
      calls.configSave.push(patch)
      cfg = { ...normalizeConfig({ ...cfg, ...clampConfigPatch(patch) }), asrInstalled: cfg.asrInstalled }
      return { ...cfg }
    },
  }

  const defaultCore = (name, args) => {
    switch (name) {
      case 'bili_check_credential':
        return { logged_in: true, uid: '100', username: 'tester' }
      case 'bili_search':
        return { ok: true, results: [] }
      case 'bili_subtitle':
        return { ok: true, bvid: args.bvid, subtitles: [] }
      case 'bili_comments':
        return { ok: true, bvid: args.bvid, comments: [] }
      case 'bili_video_info':
        return { ok: true, bvid: args.bvid, title: 'Test video' }
      case 'bili_danmaku':
        return { ok: true, bvid: args.bvid, danmaku: [] }
      case 'bili_reply':
        return { success: true, rpid: 987654321, message: '评论发送成功' }
      case 'bili_favorite_add':
        return { ok: true }
      case 'bili_favorite_lists':
        return { ok: true, lists: [{ id: 11, title: 'My fav', media_count: 2 }] }
      case 'bili_triple':
        return { ok: true, bvid: args.bvid, result: { like: true, coin: true, fav: true } }
      case 'bili_send_message':
        return { success: true, message: 'sent' }
      case 'bili_send_image':
        return { success: true, message: 'cover sent' }
      case 'bili_transcribe_start':
        return { ok: true, job_id: 'tj123456-abcd' }
      case 'bili_transcribe_result':
        return { ok: true, state: 'done', text: 'transcript' }
      case 'bili_download_pack_start':
        return { ok: true, job_id: 'pk123456-abcd', bvid: args.bvid }
      case 'bili_download_pack_result':
        return { ok: true, state: 'done', package_dir: '/tmp/video-BV1aaaaaaaaa-package' }
      default:
        return { ok: true, name, args }
    }
  }

  const bilibiliCore = {
    async call(name, args, options) {
      calls.core.push({ kind: 'call', name, args, options })
      const custom = coreResults[name]
      if (custom instanceof Error) throw custom
      if (typeof custom === 'function') return custom(args)
      if (custom !== undefined) return custom
      return defaultCore(name, args)
    },
    async callRaw(name, args, options) {
      calls.coreRaw.push({ kind: 'callRaw', name, args, options })
      const custom = coreRawResults[name]
      if (custom instanceof Error) throw custom
      if (typeof custom === 'function') return custom(args)
      if (custom !== undefined) return custom
      return {
        json: { ok: true, name, bvid: args?.bvid, title: 'Test cover' },
        images: [{ data: 'aGVsbG8=', mimeType: 'image/png' }],
      }
    },
  }

  const stateStore = createStateStore({ appHome, clock: () => new Date(CLOCK.getTime()) })
  const clock = () => new Date(CLOCK.getTime())
  const bilibiliActions = createBilibiliActions({ configStore, bilibiliCore, stateStore, clock })
  const historyService = createHistoryService({ appHome, stateStore, bilibiliCore })
  const conversationStore = createConversationStore({ appHome, clock })
  const idFactory = (() => {
    let n = 0
    return () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`
  })()
  const taskStore = createTaskStore({ appHome, idFactory })
  let seedTaskId = null
  if (seedTask) {
    seedTaskId = taskStore.create({ kind: 'duty_round', trigger: 'manual', configSnapshot: {} }).task_id
  }

  const dutyAgent = {
    async runDuty(args = {}) {
      calls.dutyRun.push(args)
      return { taskId: args.taskId, state: 'completed', summary: null, error: null }
    },
    clearDmContext(input) {
      calls.dutyClear.push(input)
      return false
    },
  }

  const diagnostics = {
    status() {
      calls.diagnostics.push({ method: 'status' })
      return { ok: true, version: '2.5.0', running: false }
    },
    check() {
      calls.diagnostics.push({ method: 'check' })
      return { ok: true, items: [{ name: 'python', ok: true, detail: 'ready' }] }
    },
    diagnose() {
      calls.diagnostics.push({ method: 'diagnose' })
      return { ok: true, text: 'diagnose ok' }
    },
    selfcheck() {
      calls.diagnostics.push({ method: 'selfcheck' })
      return { ok: true, items: [] }
    },
    setup() {
      calls.diagnostics.push({ method: 'setup' })
      return { ok: true, started: true }
    },
  }

  const updater = {
    async check() {
      return { ok: true, current: '2.5.0', latest: '2.6.0', hasNew: true, source: 'github' }
    },
  }

  const login = {
    async start() {
      calls.login.push({ method: 'start' })
      return { key: 'key123', url: 'https://example.test/qr' }
    },
    async poll(key) {
      calls.login.push({ method: 'poll', key })
      return { state: 'waiting', code: 86101, message: '' }
    },
    saveCredential(credential) {
      calls.login.push({ method: 'save', credential })
      return true
    },
    async renderQr(url) {
      calls.login.push({ method: 'renderQr', url })
      return 'data:image/png;base64,AAAA'
    },
  }

  const services = {
    bilibiliCore,
    bilibiliActions,
    historyService,
    configStore,
    taskStore,
    conversationStore,
    dutyAgent,
    diagnostics,
    updater,
    login,
    appHome,
    ...overrides,
  }

  const memoryStore = createMemoryStore({ appHome, memoryDir: typeof overrides?.memoryDir === 'string' ? overrides.memoryDir : undefined })
  const memorySeed = memoryStore.remember({ type: 'semantic', content: 'seed memory for tool tests', tags: ['test'] })
  const candidateSeed = memoryStore.remember({ type: 'procedural', content: 'seed candidate skill', tags: ['test'], candidate: true })
  const snapshotSeed = memoryStore.createSnapshot()

  const defs = createToolDefinitions(services)
  const tools = Object.fromEntries(defs.map((def) => [def.name, def]))
  return {
    appHome,
    memoryStore,
    memoryId: memorySeed.item.id,
    candidateId: candidateSeed.item.id,
    snapshotName: snapshotSeed.snapshot,
    cfg: () => ({ ...cfg }),
    setConfig(patch) { Object.assign(cfg, patch) },
    services,
    defs,
    tools,
    calls,
    bilibiliCore,
    stateStore,
    taskStore,
    conversationStore,
    seedTaskId,
    async call(name, args, context) {
      const def = tools[name]
      assert.ok(def, `unknown tool: ${name}`)
      return def.handler(args, context)
    },
  }
}

function validArgs(f) {
  return {
    bili_whoami: {},
    bili_login_start: {},
    bili_login_poll: { key: 'key123' },
    bili_search: { keyword: 'rust' },
    bili_subtitle: { bvid: BV_A },
    bili_comments: { bvid: BV_A },
    bili_video_info: { bvid: BV_A },
    bili_danmaku: { bvid: BV_A },
    bili_cover: { bvid: BV_A },
    bili_frames: { bvid: BV_A },
    bili_transcribe_start: { bvid: BV_A },
    bili_transcribe_result: { job_id: 'tj123456-abcd' },
    bili_download_pack_start: { bvid: BV_A },
    bili_download_pack_result: { job_id: 'pk123456-abcd' },
    bili_memory_search: { query: 'seed' },
    bili_memory_get: { id: f.memoryId },
    bili_memory_profile: {},
    bili_memory_stats: {},
    bili_memory_candidates: {},
    bili_memory_remember: { type: 'user', content: '主人喜欢简洁的日报' },
    bili_memory_feedback: { id: f.memoryId, signal: 'useful' },
    bili_memory_review: { id: f.candidateId, decision: 'approve' },
    bili_memory_forget: { id: f.memoryId },
    bili_memory_consolidate: { dry_run: true },
    bili_memory_snapshot: {},
    bili_memory_snapshots: {},
    bili_memory_rollback: { snapshot: f.snapshotName },
    bili_memory_export: {},
    bili_memory_reflect: { dry_run: true },
    bili_query_up: { uid: 12345 },
    bili_follow_up: { uid: 12345 },
    bili_triple: { bvid: BV_A },
    bili_tool_router: { action: 'list_groups' },
    bili_reply: { bvid: BV_A, text: '值得一看' },
    bili_send_message: { text: '你好' },
    bili_send_image: { bvid: BV_A },
    bili_fav_today: {},
    bili_fav_folders: {},
    bili_status: {},
    bili_config_get: {},
    bili_config_update: { patch: { perDay: 6 } },
    bili_run_start: {},
    bili_task_status: { taskId: f.seedTaskId },
    bili_task_cancel: { taskId: f.seedTaskId },
    bili_report_get: {},
    bili_watched_list: {},
    bili_dm_context_clear: {},
    bili_setup: {},
    bili_check: {},
    bili_diagnose: {},
    bili_selfcheck: {},
    bili_verify: {},
    bili_update_check: {},
  }
}

// ───────────────────────── inventory & shape ─────────────────────────

test('inventory: required first-release tool names are present and unique', (t) => {
  const f = makeFixture(t)
  const names = f.defs.map((d) => d.name)
  assert.equal(new Set(names).size, names.length, 'tool names must be unique')
  for (const required of REQUIRED_TOOL_NAMES) {
    assert.ok(names.includes(required), `missing required tool: ${required}`)
  }
  for (const optional of ['bili_transcribe_start', 'bili_transcribe_result']) {
    assert.ok(names.includes(optional), `missing tool: ${optional}`)
  }
  assert.deepEqual([...names].sort(), [...ALL_TOOL_NAMES].sort())
})

test('every definition has name, description, inputSchema, handler and closed object schema', (t) => {
  const f = makeFixture(t)
  for (const def of f.defs) {
    assert.equal(typeof def.name, 'string')
    assert.match(def.name, /^bili_[a-z0-9_]+$/)
    assert.equal(typeof def.description, 'string')
    assert.ok(def.description.trim().length > 0, `${def.name} description`)
    assert.equal(def.inputSchema.type, 'object')
    assert.equal(typeof def.inputSchema.properties, 'object')
    assert.equal(def.inputSchema.additionalProperties, false)
    assert.equal(typeof def.handler, 'function')
  }
})

test('every handler/schema pair accepts valid minimal arguments and returns MCP content blocks', async (t) => {
  const f = makeFixture(t)
  f.stateStore.appendReport({ day: TODAY, text: `### ${BV_A}\n**档位**：值得看\n` })
  const args = validArgs(f)
  for (const name of ALL_TOOL_NAMES) {
    const result = await f.call(name, args[name])
    assert.equal(typeof result, 'object', name)
    assert.ok(Array.isArray(result.content), `${name} content array`)
    assert.ok(result.content.length >= 1, `${name} content non-empty`)
    assert.equal(result.content[0].type, 'text', `${name} first block text`)
    assert.equal(typeof result.content[0].text, 'string')
    assert.equal(result.isError, false, `${name} should succeed: ${result.content[0].text}`)
    assert.equal(result.structuredContent.ok, true, `${name} structured ok`)
  }
})

test('unknown/extra input is rejected consistently for every tool without calling services', async (t) => {
  const f = makeFixture(t)
  f.stateStore.appendReport({ day: TODAY, text: `### ${BV_A}\n**档位**：值得看\n` })
  const args = validArgs(f)
  const before = f.calls.core.length + f.calls.coreRaw.length + f.calls.configSave.length
  for (const name of ALL_TOOL_NAMES) {
    const result = await f.call(name, { ...args[name], unexpected_extra: true })
    assert.equal(result.isError, true, name)
    assert.equal(result.structuredContent.ok, false, name)
    assert.equal(result.structuredContent.error.code, 'invalid_input', name)
    assert.match(result.structuredContent.error.message, /unexpected field/, name)
    assert.equal(result.structuredContent.field, 'unexpected_extra', name)
  }
  assert.equal(f.calls.core.length + f.calls.coreRaw.length + f.calls.configSave.length, before)
})

test('non-object arguments are rejected', async (t) => {
  const f = makeFixture(t)
  for (const name of ['bili_whoami', 'bili_search', 'bili_status', 'bili_config_update']) {
    for (const bad of ['string', 42, true, []]) {
      const result = await f.call(name, bad)
      assert.equal(result.isError, true, `${name} ${JSON.stringify(bad)}`)
      assert.equal(result.structuredContent.error.code, 'invalid_input', `${name} ${JSON.stringify(bad)}`)
    }
  }
})

test('missing services return structured service_unavailable errors instead of throwing', async () => {
  const defs = createToolDefinitions({ login: null })
  const tools = Object.fromEntries(defs.map((d) => [d.name, d]))
  const args = {
    bili_whoami: {},
    bili_login_start: {},
    bili_login_poll: { key: 'key123' },
    bili_search: { keyword: 'rust' },
    bili_subtitle: { bvid: BV_A },
    bili_comments: { bvid: BV_A },
    bili_video_info: { bvid: BV_A },
    bili_danmaku: { bvid: BV_A },
    bili_cover: { bvid: BV_A },
    bili_frames: { bvid: BV_A },
    bili_transcribe_start: { bvid: BV_A },
    bili_transcribe_result: { job_id: 'tj123456-abcd' },
    bili_download_pack_start: { bvid: BV_A },
    bili_download_pack_result: { job_id: 'pk123456-abcd' },
    bili_memory_search: {},
    bili_memory_get: { id: 'mem_seed000001' },
    bili_memory_profile: {},
    bili_memory_stats: {},
    bili_memory_candidates: {},
    bili_memory_remember: { type: 'semantic', content: 'x' },
    bili_memory_feedback: { id: 'mem_seed000001', signal: 'useful' },
    bili_memory_review: { id: 'mem_seed000001', decision: 'approve' },
    bili_memory_forget: { id: 'mem_seed000001' },
    bili_memory_consolidate: {},
    bili_memory_snapshot: {},
    bili_memory_snapshots: {},
    bili_memory_rollback: { snapshot: 'test.json' },
    bili_memory_export: {},
    bili_memory_reflect: {},
    bili_query_up: { uid: 12345 },
    bili_follow_up: { uid: 12345 },
    bili_triple: { bvid: BV_A },
    bili_tool_router: {},
    bili_reply: { bvid: BV_A, text: 'hi' },
    bili_send_message: { text: 'hi' },
    bili_send_image: { bvid: BV_A },
    bili_fav_today: {},
    bili_fav_folders: {},
    bili_status: {},
    bili_config_get: {},
    bili_config_update: { patch: { perDay: 6 } },
    bili_run_start: {},
    bili_task_status: { taskId: TASK_ID_1 },
    bili_task_cancel: { taskId: TASK_ID_1 },
    bili_report_get: {},
    bili_watched_list: {},
    bili_dm_context_clear: {},
    bili_setup: {},
    bili_check: {},
    bili_diagnose: {},
    bili_selfcheck: {},
    bili_verify: {},
    bili_update_check: {},
  }
  for (const name of ALL_TOOL_NAMES) {
    const result = await tools[name].handler(args[name])
    assert.ok(Array.isArray(result.content), name)
    assert.equal(typeof result.isError, 'boolean', name)
    if (name === 'bili_status' || name === 'bili_tool_router') {
      assert.equal(result.isError, false, name)
      assert.equal(result.structuredContent.ok, true, name)
    } else {
      assert.equal(result.isError, true, `${name} should fail closed`)
      assert.equal(result.structuredContent.ok, false, name)
      assert.equal(result.structuredContent.error.code, 'service_unavailable', `${name}: ${result.content[0].text}`)
    }
  }
})

// ───────────────────────── read tools & validation ─────────────────────────

test('bili_search: defaults, clamps num/page, and validates order/keyword', async (t) => {
  const f = makeFixture(t)
  let res = await f.call('bili_search', { keyword: '  rust  ' })
  assert.equal(res.isError, false)
  assert.deepEqual(f.calls.core.at(-1).args, { keyword: 'rust', num: 10, order: 'totalrank', page: 1 })

  res = await f.call('bili_search', { keyword: 'rust', num: 0, page: 0, order: 'click' })
  assert.equal(res.isError, false)
  assert.deepEqual(f.calls.core.at(-1).args, { keyword: 'rust', num: 1, order: 'click', page: 1 })

  res = await f.call('bili_search', { keyword: 'rust', num: 999, page: 999 })
  assert.equal(res.isError, false)
  assert.deepEqual(f.calls.core.at(-1).args, { keyword: 'rust', num: 50, order: 'totalrank', page: 50 })

  res = await f.call('bili_search', { keyword: 'rust', num: 3.9 })
  assert.equal(res.isError, false)
  assert.equal(f.calls.core.at(-1).args.num, 3)

  const count = f.calls.core.length
  for (const bad of [
    { keyword: 'rust', order: 'hot' },
    { keyword: '' },
    { keyword: '   ' },
    { keyword: 'x'.repeat(201) },
    { keyword: 123 },
    { keyword: 'rust', num: '10' },
    { keyword: 'rust', num: true },
    { keyword: 'rust', num: Number.NaN },
    { keyword: 'rust', page: '2' },
    { keyword: 'rust', page: Infinity },
    {},
  ]) {
    const badRes = await f.call('bili_search', bad)
    assert.equal(badRes.isError, true, JSON.stringify(bad))
    assert.equal(badRes.structuredContent.error.code, 'invalid_input', JSON.stringify(bad))
  }
  assert.equal(f.calls.core.length, count)
})

test('BVID tools reject invalid BVIDs before calling services', async (t) => {
  const f = makeFixture(t)
  const tools = ['bili_subtitle', 'bili_comments', 'bili_video_info', 'bili_danmaku', 'bili_cover', 'bili_frames', 'bili_transcribe_start', 'bili_download_pack_start']
  const badBvids = ['', 'BV123', 'bv1aaaaaaaaa', 'BV1aaaaaaaaaa', '../BV1aaaaaaaaa', 123, null]
  for (const name of tools) {
    for (const bvid of badBvids) {
      const res = await f.call(name, { bvid })
      assert.equal(res.isError, true, `${name} bvid=${String(bvid)}`)
      assert.equal(res.structuredContent.error.code, 'invalid_input', `${name} bvid=${String(bvid)}`)
    }
  }
  for (const bvid of badBvids) {
    const res = await f.call('bili_reply', { bvid, text: 'hi' })
    assert.equal(res.isError, true, `reply bvid=${String(bvid)}`)
    assert.equal(res.structuredContent.error.code, 'invalid_input')
  }
  assert.equal(f.calls.core.length, 0)
  assert.equal(f.calls.coreRaw.length, 0)
})

test('bili_subtitle / bili_video_info forward only the validated BVID', async (t) => {
  const f = makeFixture(t)
  for (const name of ['bili_subtitle', 'bili_video_info']) {
    const res = await f.call(name, { bvid: `  ${BV_A}  ` })
    assert.equal(res.isError, false)
    const last = f.calls.core.at(-1)
    assert.equal(last.name, name)
    assert.deepEqual(last.args, { bvid: BV_A })
  }
})

test('bili_comments and bili_danmaku clamp num within server bounds', async (t) => {
  const f = makeFixture(t)
  await f.call('bili_comments', { bvid: BV_A })
  assert.deepEqual(f.calls.core.at(-1).args, { bvid: BV_A, num: 30 })
  await f.call('bili_comments', { bvid: BV_A, num: 0 })
  assert.equal(f.calls.core.at(-1).args.num, 1)
  await f.call('bili_comments', { bvid: BV_A, num: 999 })
  assert.equal(f.calls.core.at(-1).args.num, 100)
  await f.call('bili_danmaku', { bvid: BV_A })
  assert.deepEqual(f.calls.core.at(-1).args, { bvid: BV_A, num: 100 })
  await f.call('bili_danmaku', { bvid: BV_A, num: -5 })
  assert.equal(f.calls.core.at(-1).args.num, 1)
  await f.call('bili_danmaku', { bvid: BV_A, num: 999 })
  assert.equal(f.calls.core.at(-1).args.num, 500)

  const count = f.calls.core.length
  for (const num of ['x', true, Number.NaN]) {
    assert.equal((await f.call('bili_comments', { bvid: BV_A, num })).structuredContent.error.code, 'invalid_input')
    assert.equal((await f.call('bili_danmaku', { bvid: BV_A, num })).structuredContent.error.code, 'invalid_input')
  }
  assert.equal(f.calls.core.length, count)
})

test('bili_frames clamps frames 1-6, validates at, and returns image blocks without base64 metadata', async (t) => {
  const f = makeFixture(t)
  await f.call('bili_frames', { bvid: BV_A })
  assert.deepEqual(f.calls.coreRaw.at(-1).args, { bvid: BV_A, num: 3 })
  await f.call('bili_frames', { bvid: BV_A, num: 0 })
  assert.equal(f.calls.coreRaw.at(-1).args.num, 1)
  await f.call('bili_frames', { bvid: BV_A, num: 99, at: [1, 2.5] })
  assert.deepEqual(f.calls.coreRaw.at(-1).args, { bvid: BV_A, num: 6, at: [1, 2.5] })

  const ok = await f.call('bili_frames', { bvid: BV_A })
  assert.equal(ok.isError, false)
  assert.equal(ok.content.length, 2)
  assert.equal(ok.content[1].type, 'image')
  assert.equal(ok.content[1].data, 'aGVsbG8=')
  assert.equal(ok.structuredContent.images_available, true)
  assert.equal(ok.structuredContent.image_count, 1)
  assert.equal(JSON.stringify(ok.structuredContent).includes('aGVsbG8='), false)

  const count = f.calls.coreRaw.length
  for (const at of ['x', [-1], [Number.NaN], [Infinity], [1, 2, 3, 4, 5, 6, 7], [1, '2']]) {
    const bad = await f.call('bili_frames', { bvid: BV_A, at })
    assert.equal(bad.isError, true, JSON.stringify(at))
    assert.equal(bad.structuredContent.error.code, 'invalid_input')
  }
  assert.equal(f.calls.coreRaw.length, count)
})

test('bili_frames degrades honestly when no images are returned and maps upstream failure', async (t) => {
  const noImages = makeFixture(t, { coreRawResults: { bili_frames: () => ({ json: { ok: true, bvid: BV_A }, images: [] }) } })
  const degraded = await noImages.call('bili_frames', { bvid: BV_A })
  assert.equal(degraded.isError, false)
  assert.equal(degraded.content.length, 1)
  assert.equal(degraded.structuredContent.images_available, false)
  assert.equal(degraded.structuredContent.image_count, 0)
  assert.equal(typeof degraded.structuredContent.hint, 'string')

  const failed = makeFixture(t, {
    coreRawResults: { bili_frames: () => ({ json: { ok: false, error: 'no storyboard' }, images: [] }) },
  })
  const bad = await failed.call('bili_frames', { bvid: BV_A })
  assert.equal(bad.isError, true)
  assert.equal(bad.structuredContent.error.code, 'frames_failed')
})

test('bili_cover returns image block from history service and degrades without leaking base64 into structured content', async (t) => {
  const f = makeFixture(t)
  const res = await f.call('bili_cover', { bvid: BV_A })
  assert.equal(res.isError, false)
  assert.equal(f.calls.coreRaw.at(-1).name, 'bili_cover')
  assert.equal(res.content.length, 2)
  assert.equal(res.content[1].type, 'image')
  assert.equal(res.structuredContent.images_available, true)
  assert.equal(JSON.stringify(res.structuredContent).includes('aGVsbG8='), false)

  const empty = makeFixture(t, {
    coreRawResults: { bili_cover: { json: { ok: true, bvid: BV_A, title: 'no image' }, images: [] } },
  })
  const degraded = await empty.call('bili_cover', { bvid: BV_A })
  assert.equal(degraded.isError, false)
  assert.equal(degraded.structuredContent.images_available, false)
  assert.equal(typeof degraded.structuredContent.hint, 'string')
})

// ───────────────────────── write gates ─────────────────────────

test('bili_reply schema exposes only bvid/text/rpid and never model-controlled override fields', (t) => {
  const f = makeFixture(t)
  const props = f.tools.bili_reply.inputSchema.properties
  assert.deepEqual(Object.keys(props).sort(), ['bvid', 'rpid', 'text'])
  for (const forbidden of ['force', 'principal', 'roundId', 'taskId', 'recipient', 'receiver_uid', 'uid']) {
    assert.equal(props[forbidden], undefined, forbidden)
  }
})

test('bili_reply default config blocks public comments and never calls Bilibili', async (t) => {
  const f = makeFixture(t, { config: { autoComment: false, mentionName: '', dmMode: 'both' } })
  const res = await f.call('bili_reply', { bvid: BV_A, text: '值得一看' })
  assert.equal(res.isError, true)
  assert.equal(res.structuredContent.ok, false)
  assert.equal(res.structuredContent.blocked, true)
  assert.equal(res.structuredContent.sent, false)
  assert.equal(res.structuredContent.error.code, 'config_disabled')
  assert.equal(f.calls.core.some((c) => c.name === 'bili_reply'), false)
})

test('bili_reply dm-only mode hard-blocks public comments even when autoComment would be open', async (t) => {
  for (const config of [
    { dmMode: 'only', autoComment: false, mentionName: '' },
    { dmMode: 'only', autoComment: true, mentionName: '主人' },
  ]) {
    const f = makeFixture(t, { config })
    const res = await f.call('bili_reply', { bvid: BV_A, text: 'hi' })
    assert.equal(res.isError, true)
    assert.equal(res.structuredContent.error.code, 'dm_only')
    assert.equal(res.structuredContent.blocked, true)
    assert.equal(f.calls.core.some((c) => c.name === 'bili_reply'), false)
  }
})

test('bili_reply rejects model-supplied force/principal/roundId/recipient fields', async (t) => {
  const f = makeFixture(t, { config: { autoComment: false, mentionName: '', dmMode: 'both' } })
  for (const extra of [
    { force: true },
    { principal: 'owner' },
    { roundId: TASK_ID_1 },
    { taskId: TASK_ID_1 },
    { receiver_uid: 1 },
    { recipient: 1 },
  ]) {
    const res = await f.call('bili_reply', { bvid: BV_A, text: 'hi', ...extra })
    assert.equal(res.isError, true, JSON.stringify(extra))
    assert.equal(res.structuredContent.error.code, 'invalid_input')
    assert.equal(f.calls.core.length, 0)
  }
})

test('bili_reply uses trusted server context for force/principal and round scope only', async (t) => {
  const closed = makeFixture(t, {
    config: { autoComment: false, mentionName: '', dmMode: 'both', commentPerRound: 1, replyPerRound: 1 },
  })
  const noPrincipal = await closed.call('bili_reply', { bvid: BV_A, text: 'hi' }, { force: true })
  assert.equal(noPrincipal.isError, true)
  assert.equal(noPrincipal.structuredContent.error.code, 'force_requires_principal')

  const modelPrincipal = await closed.call('bili_reply', { bvid: BV_A, text: 'hi' }, { force: true, principal: 'model' })
  assert.equal(modelPrincipal.isError, true)
  assert.equal(modelPrincipal.structuredContent.error.code, 'force_requires_principal')

  const allowed = await closed.call('bili_reply', { bvid: BV_A, text: 'hi' }, { force: true, principal: 'owner' })
  assert.equal(allowed.isError, false)
  assert.equal(allowed.structuredContent.sent, true)
  assert.equal(closed.calls.core.at(-1).name, 'bili_reply')

  // explicit task context scopes per-round limits; model cannot pass taskId itself
  const scoped = makeFixture(t, { config: { commentPerRound: 1, replyPerRound: 1 } })
  const first = await scoped.call('bili_reply', { bvid: BV_A, text: 'one' }, { taskId: TASK_ID_1 })
  assert.equal(first.isError, false)
  const second = await scoped.call('bili_reply', { bvid: BV_A, text: 'two' }, { taskId: TASK_ID_1 })
  assert.equal(second.isError, true)
  assert.equal(second.structuredContent.error.code, 'limit_reached')
  const otherRound = await scoped.call('bili_reply', { bvid: BV_A, text: 'two' }, { taskId: TASK_ID_2 })
  assert.equal(otherRound.isError, false)
})

test('bili_reply validates text length and emptiness before calling actions', async (t) => {
  const f = makeFixture(t)
  for (const text of ['', '   ', 'x'.repeat(2001), 42, null]) {
    const res = await f.call('bili_reply', { bvid: BV_A, text })
    assert.equal(res.isError, true, String(text).slice(0, 20))
    assert.equal(res.structuredContent.error.code, 'invalid_input')
  }
  assert.equal(f.calls.core.length, 0)
})

test('bili_send_image targets the configured recipient, accepts only bvid, and enforces dm gates', async (t) => {
  const f = makeFixture(t)
  const props = f.tools.bili_send_image.inputSchema.properties
  assert.deepEqual(Object.keys(props), ['bvid'])
  const res = await f.call('bili_send_image', { bvid: BV_A })
  assert.equal(res.isError, false)
  for (const extra of ['receiver_uid', 'uid', 'url', 'path']) {
    const bad = await f.call('bili_send_image', { bvid: BV_A, [extra]: 999 })
    assert.equal(bad.isError, true, extra)
    assert.equal(bad.structuredContent.error.code, 'invalid_input')
  }
  const last = f.calls.core.at(-1)
  assert.equal(last.name, 'bili_send_image')
  assert.deepEqual(last.args, { receiver_uid: 42, bvid: BV_A })
  assert.equal(res.structuredContent.sent, true)
  assert.equal(res.structuredContent.image, true)

  const off = makeFixture(t, { config: { dmMode: 'off' } })
  const offRes = await off.call('bili_send_image', { bvid: BV_A })
  assert.equal(offRes.isError, true)
  assert.equal(offRes.structuredContent.error.code, 'dm_disabled')

  const unset = makeFixture(t, { config: { dmUid: 0, dmOwnerUid: 0 } })
  const unsetRes = await unset.call('bili_send_image', { bvid: BV_A })
  assert.equal(unsetRes.isError, true)
  assert.equal(unsetRes.structuredContent.error.code, 'dm_recipient_unconfigured')

  const failed = makeFixture(t, { coreResults: { bili_send_image: { success: false, error: '没有回执' } } })
  const failedRes = await failed.call('bili_send_image', { bvid: BV_A })
  assert.equal(failedRes.isError, true)
  assert.equal(failedRes.structuredContent.error.code, 'send_failed')
})

test('bili_send_message always targets configured recipient and exposes no UID fields', async (t) => {
  const f = makeFixture(t)
  const props = f.tools.bili_send_message.inputSchema.properties
  assert.deepEqual(Object.keys(props), ['text'])
  for (const forbidden of ['receiver_uid', 'uid', 'receiverUid', 'ownerUid', 'target', 'to']) {
    assert.equal(props[forbidden], undefined, forbidden)
  }

  const res = await f.call('bili_send_message', { text: '  hello  ' })
  assert.equal(res.isError, false)
  const last = f.calls.core.at(-1)
  assert.equal(last.name, 'bili_send_message')
  assert.deepEqual(last.args, { receiver_uid: 42, text: 'hello' })
  assert.equal(res.structuredContent.sent, true)

  for (const extra of [{ receiver_uid: 999 }, { uid: 999 }, { receiverUid: 999 }, { ownerUid: 999 }]) {
    const bad = await f.call('bili_send_message', { text: 'hello', ...extra })
    assert.equal(bad.isError, true, JSON.stringify(extra))
    assert.equal(bad.structuredContent.error.code, 'invalid_input')
  }
})

test('bili_send_message enforces server-side dm gates, owner fallback, and length limits', async (t) => {
  const off = makeFixture(t, { config: { dmMode: 'off', dmUid: 42 } })
  const offRes = await off.call('bili_send_message', { text: 'hi' })
  assert.equal(offRes.isError, true)
  assert.equal(offRes.structuredContent.error.code, 'dm_disabled')
  assert.equal(off.calls.core.length, 0)

  const unset = makeFixture(t, { config: { dmMode: 'both', dmUid: 0, dmOwnerUid: 0 } })
  const unsetRes = await unset.call('bili_send_message', { text: 'hi' })
  assert.equal(unsetRes.isError, true)
  assert.equal(unsetRes.structuredContent.error.code, 'dm_recipient_unconfigured')
  assert.equal(unset.calls.core.length, 0)

  const owner = makeFixture(t, { config: { dmMode: 'only', dmUid: 0, dmOwnerUid: 99 } })
  const ownerRes = await owner.call('bili_send_message', { text: 'hi' })
  assert.equal(ownerRes.isError, false)
  assert.deepEqual(owner.calls.core.at(-1).args, { receiver_uid: 99, text: 'hi' })

  const limit = makeFixture(t)
  const ok = await limit.call('bili_send_message', { text: 'x'.repeat(2000) })
  assert.equal(ok.isError, false)
  for (const text of ['', '   ', 'x'.repeat(2001), 42]) {
    const bad = await limit.call('bili_send_message', { text })
    assert.equal(bad.isError, true)
    assert.equal(bad.structuredContent.error.code, 'invalid_input')
  }

  const failed = makeFixture(t, {
    coreResults: { bili_send_message: { success: false, error: '没有投递回执 msg_key' } },
  })
  const failedRes = await failed.call('bili_send_message', { text: 'hi' })
  assert.equal(failedRes.isError, true)
  assert.equal(failedRes.structuredContent.error.code, 'send_failed')
  assert.match(failedRes.structuredContent.error.message, /msg_key/)
})

test('bili_fav_folders maps core favorite lists into folders', async (t) => {
  const f = makeFixture(t)
  const res = await f.call('bili_fav_folders', {})
  assert.equal(res.isError, false)
  assert.deepEqual(res.structuredContent.folders, [{ id: 11, title: 'My fav', count: 2 }])
  assert.equal(f.calls.core.at(-1).name, 'bili_favorite_lists')

  const failed = makeFixture(t, { coreResults: { bili_favorite_lists: { ok: false, error: 'not logged in' } } })
  const bad = await failed.call('bili_fav_folders', {})
  assert.equal(bad.isError, true)
  assert.equal(bad.structuredContent.error.code, 'fav_folders_failed')
})

test('bili_fav_today requires a configured favorite folder and then favorites today report picks', async (t) => {
  const noFolder = makeFixture(t, { config: { favFolderId: 0 } })
  noFolder.stateStore.appendReport({ day: TODAY, text: `### ${BV_A}\n**档位**：值得看\n` })
  const blocked = await noFolder.call('bili_fav_today', {})
  assert.equal(blocked.isError, true)
  assert.match(blocked.structuredContent.error.message, /收藏夹/)
  assert.equal(noFolder.calls.core.some((c) => c.name === 'bili_favorite_add'), false)

  const f = makeFixture(t)
  f.stateStore.appendReport({ day: TODAY, text: `### ${BV_A}\n**档位**：值得看\n` })
  const ok = await f.call('bili_fav_today', {})
  assert.equal(ok.isError, false)
  assert.equal(ok.structuredContent.added, 1)
  assert.equal(ok.structuredContent.total, 1)
  const add = f.calls.core.find((c) => c.name === 'bili_favorite_add')
  assert.deepEqual(add.args, { bvid: BV_A, media_id: 5 })
})

// ───────────────────────── config ─────────────────────────

test('bili_config_get returns normalized documented config and never secrets', async (t) => {
  const f = makeFixture(t)
  f.setConfig({ apiKey: 'sk-should-not-leak', BILI_AGENT_API_KEY: 'sk-other-secret', tokens: ['t'] })
  const res = await f.call('bili_config_get', {})
  assert.equal(res.isError, false)
  const config = res.structuredContent.config
  assert.deepEqual(Object.keys(config).sort(), Object.keys(DEFAULT_CONFIG).sort())
  assert.equal(config.apiKey, undefined)
  assert.equal(config.BILI_AGENT_API_KEY, undefined)
  assert.equal(config.tokens, undefined)
  const serialized = JSON.stringify(res)
  assert.equal(serialized.includes('sk-should-not-leak'), false)
  assert.equal(serialized.includes('sk-other-secret'), false)
})

test('config store adapter supports loadConfig/saveConfig in addition to get/save', async () => {
  let raw = { ...DEFAULT_CONFIG, perDay: 3, apiKey: 'sk-hidden' }
  const saved = []
  const configStore = {
    loadConfig: () => ({ ...raw }),
    saveConfig: (patch) => {
      saved.push(patch)
      raw = normalizeConfig({ ...raw, ...clampConfigPatch(patch) })
      return { ...raw }
    },
  }
  const defs = createToolDefinitions({ configStore })
  const tools = Object.fromEntries(defs.map((d) => [d.name, d]))
  const got = await tools.bili_config_get.handler({})
  assert.equal(got.isError, false)
  assert.equal(got.structuredContent.config.perDay, 3)
  assert.equal(JSON.stringify(got).includes('sk-hidden'), false)

  const updated = await tools.bili_config_update.handler({ patch: { perDay: 4 } })
  assert.equal(updated.isError, false)
  assert.deepEqual(saved, [{ perDay: 4 }])
  assert.equal(updated.structuredContent.applied.perDay, 4)
})

test('bili_config_update applies documented keys, clamps via config store, and reports per-key results', async (t) => {
  const f = makeFixture(t)
  const res = await f.call('bili_config_update', { patch: { perDay: 7, keywords: ['rust'], dmMode: 'both' } })
  assert.equal(res.isError, false)
  assert.deepEqual(res.structuredContent.applied, { perDay: 7, keywords: ['rust'], dmMode: 'both' })
  assert.deepEqual(res.structuredContent.rejected, [])
  assert.deepEqual(f.calls.configSave.at(-1), { perDay: 7, keywords: ['rust'], dmMode: 'both' })
  assert.equal(res.structuredContent.config.perDay, 7)

  const clamped = await f.call('bili_config_update', { patch: { perDay: 999 } })
  assert.equal(clamped.isError, false)
  assert.equal(clamped.structuredContent.applied.perDay, 50)
  assert.deepEqual(f.calls.configSave.at(-1), { perDay: 50 })

  const mixed = await f.call('bili_config_update', { patch: { perDay: 8, bogusKey: 1 } })
  assert.equal(mixed.isError, false)
  assert.deepEqual(mixed.structuredContent.applied, { perDay: 8 })
  assert.deepEqual(mixed.structuredContent.rejected, [{ key: 'bogusKey', reason: 'unknown_field' }])
  assert.deepEqual(f.calls.configSave.at(-1), { perDay: 8 })
})

test('bili_config_update rejects invalid values and enum values without silently falling back', async (t) => {
  const f = makeFixture(t)
  const before = f.calls.configSave.length
  const unknown = await f.call('bili_config_update', { patch: { nope: 1, perDay: 'lots' } })
  assert.equal(unknown.isError, true)
  assert.equal(unknown.structuredContent.error.code, 'no_valid_fields')
  assert.deepEqual(unknown.structuredContent.applied, {})
  assert.deepEqual(unknown.structuredContent.rejected, [
    { key: 'nope', reason: 'unknown_field' },
    { key: 'perDay', reason: 'invalid_value' },
  ])
  assert.equal(f.calls.configSave.length, before)

  const enumBad = await f.call('bili_config_update', { patch: { dmMode: 'weird' } })
  assert.equal(enumBad.isError, true)
  assert.deepEqual(enumBad.structuredContent.rejected, [{ key: 'dmMode', reason: 'invalid_value' }])
  assert.equal(f.calls.configSave.length, before)

  const badPatch = await f.call('bili_config_update', { patch: 'nope' })
  assert.equal(badPatch.isError, true)
  assert.equal(badPatch.structuredContent.error.code, 'invalid_input')
  const missingPatch = await f.call('bili_config_update', {})
  assert.equal(missingPatch.isError, true)
  assert.equal(missingPatch.structuredContent.error.code, 'invalid_input')
})

test('bili_config_update rejects oversize strings/arrays and schema declares bounds', async (t) => {
  const f = makeFixture(t)
  const props = f.tools.bili_config_update.inputSchema.properties.patch.properties
  for (const key of [
    'personaPrompt', 'personaSource', 'providerBaseUrl', 'modelProvider', 'modelName',
    'providerModel', 'mentionName', 'workspace', 'pythonPath', 'dshBin',
    'headlessProfile', 'asrModel', 'commentLength',
  ]) {
    assert.ok(Number.isInteger(props[key]?.maxLength) && props[key].maxLength > 0, `${key} maxLength`)
  }
  for (const key of ['keywords', 'excludeWords']) {
    assert.equal(props[key]?.maxItems, 100, `${key} maxItems`)
    assert.equal(props[key]?.items?.maxLength, 200, `${key} item maxLength`)
  }

  const before = f.calls.configSave.length
  const cases = [
    { keywords: Array.from({ length: 101 }, (_, i) => `k${i}`) },
    { keywords: ['x'.repeat(201)] },
    { excludeWords: Array.from({ length: 101 }, () => 'x') },
    { excludeWords: ['y'.repeat(201)] },
    { mentionName: 'x'.repeat(101) },
    { workspace: 'x'.repeat(1025) },
    { pythonPath: 'x'.repeat(1025) },
    { dshBin: 'x'.repeat(1025) },
    { headlessProfile: 'x'.repeat(121) },
    { asrModel: 'x'.repeat(121) },
    { commentLength: 'x'.repeat(65) },
    { personaPrompt: 'x'.repeat(60001) },
  ]
  for (const patch of cases) {
    const res = await f.call('bili_config_update', { patch })
    assert.equal(res.isError, true, JSON.stringify(Object.keys(patch)))
    assert.equal(res.structuredContent.error.code, 'no_valid_fields', JSON.stringify(Object.keys(patch)))
    assert.equal(res.structuredContent.rejected[0].reason, 'invalid_value', JSON.stringify(Object.keys(patch)))
  }
  assert.equal(f.calls.configSave.length, before)

  const boundary = await f.call('bili_config_update', {
    patch: {
      keywords: ['x'.repeat(200)],
      mentionName: 'm'.repeat(100),
      workspace: 'w'.repeat(1024),
    },
  })
  assert.equal(boundary.isError, false)
  assert.equal(boundary.structuredContent.applied.keywords[0].length, 200)
  assert.equal(boundary.structuredContent.applied.mentionName.length, 100)
  assert.equal(boundary.structuredContent.applied.workspace.length, 1024)
})

test('bili_config_update always rejects secret keys and never echoes secret values', async (t) => {
  const f = makeFixture(t)
  const before = f.calls.configSave.length
  const cases = [
    { apiKey: 'sk-super-secret' },
    { BILI_AGENT_API_KEY: 'sk-agent-secret' },
    { tokens: ['tok-secret'] },
    { accessToken: 'tok-access' },
    { password: 'pw-secret' },
    { perDay: 9, apiKey: 'sk-mixed-secret' },
  ]
  for (const patch of cases) {
    const res = await f.call('bili_config_update', { patch })
    assert.equal(res.isError, true, JSON.stringify(patch))
    assert.equal(res.structuredContent.error.code, 'secret_field_rejected', JSON.stringify(patch))
    assert.deepEqual(res.structuredContent.applied, {}, JSON.stringify(patch))
    const rejectedKeys = res.structuredContent.rejected.map((item) => item.key).sort()
    const secretKeys = Object.keys(patch).filter((key) => key !== 'perDay').sort()
    assert.deepEqual(rejectedKeys, secretKeys)
    assert.ok(res.structuredContent.rejected.every((item) => item.reason === 'secret_field'))
    for (const value of Object.values(patch)) {
      assert.equal(JSON.stringify(res).includes(String(value)), false)
    }
  }
  assert.equal(f.calls.configSave.length, before)
  assert.equal(f.cfg().perDay, 5)
})

test('bili_config_update re-reads full config and ignores save() return shape', async (t) => {
  // save() returns only a status object; get() still returns the full saved config
  let cfg = { ...DEFAULT_CONFIG, ...OPEN_CONFIG, perDay: 5 }
  const statusStore = {
    get: () => ({ ...cfg }),
    save: (patch) => {
      cfg = { ...cfg, ...patch }
      return { ok: true }
    },
  }
  const f = makeFixture(t, { overrides: { configStore: statusStore } })
  const res = await f.call('bili_config_update', { patch: { perDay: 9 } })
  assert.equal(res.isError, false)
  assert.deepEqual(Object.keys(res.structuredContent.config).sort(), Object.keys(DEFAULT_CONFIG).sort())
  assert.equal(res.structuredContent.config.perDay, 9)
  assert.equal(res.structuredContent.config.dmMode, 'both')
  assert.equal(res.structuredContent.config.mentionName, '主人')
  assert.equal(res.structuredContent.config.autoComment, true)

  // save() returns only the applied patch; get() returns the full saved config
  let cfg2 = { ...DEFAULT_CONFIG, ...OPEN_CONFIG, perDay: 5 }
  const partialStore = {
    get: () => ({ ...cfg2 }),
    save: (patch) => {
      cfg2 = { ...cfg2, ...patch }
      return { perDay: 11 }
    },
  }
  const f2 = makeFixture(t, { overrides: { configStore: partialStore } })
  const res2 = await f2.call('bili_config_update', { patch: { perDay: 11 } })
  assert.equal(res2.isError, false)
  assert.deepEqual(Object.keys(res2.structuredContent.config).sort(), Object.keys(DEFAULT_CONFIG).sort())
  assert.equal(res2.structuredContent.config.perDay, 11)
  assert.equal(res2.structuredContent.config.dmMode, 'both')
  assert.equal(res2.structuredContent.config.mentionName, '主人')
  assert.equal(res2.structuredContent.config.autoComment, true)

  // re-read unavailable after save: use previous config + applied cleaned patch
  let readCount = 0
  let cfg3 = { ...DEFAULT_CONFIG, ...OPEN_CONFIG, perDay: 5 }
  const failingReread = {
    get: () => {
      readCount++
      if (readCount > 1) throw new Error('reread failed')
      return { ...cfg3 }
    },
    save: (patch) => {
      cfg3 = { ...cfg3, ...patch }
      return { ok: true }
    },
  }
  const f3 = makeFixture(t, { overrides: { configStore: failingReread } })
  const res3 = await f3.call('bili_config_update', { patch: { perDay: 13 } })
  assert.equal(res3.isError, false)
  assert.deepEqual(Object.keys(res3.structuredContent.config).sort(), Object.keys(DEFAULT_CONFIG).sort())
  assert.equal(res3.structuredContent.config.perDay, 13)
  assert.equal(res3.structuredContent.config.dmMode, 'both')
  assert.equal(res3.structuredContent.config.mentionName, '主人')
  assert.equal(res3.structuredContent.config.autoComment, true)
})

test('bili_config_update treats empty patch as a no-op and maps save failures', async (t) => {
  const f = makeFixture(t)
  const empty = await f.call('bili_config_update', { patch: {} })
  assert.equal(empty.isError, false)
  assert.deepEqual(empty.structuredContent.applied, {})
  assert.deepEqual(empty.structuredContent.rejected, [])
  assert.equal(f.calls.configSave.length, 0)

  const failing = makeFixture(t, {
    overrides: {
      configStore: {
        get: () => ({ ...DEFAULT_CONFIG, ...OPEN_CONFIG }),
        save: () => { throw new Error('disk full Bearer top-secret-token') },
      },
    },
  })
  const res = await failing.call('bili_config_update', { patch: { perDay: 6 } })
  assert.equal(res.isError, true)
  assert.equal(res.structuredContent.error.code, 'config_save_failed')
  assert.equal(JSON.stringify(res).includes('top-secret-token'), false)
})

// ───────────────────────── task tools ─────────────────────────

test('bili_run_start persists a task before returning and runs duty in the background', async (t) => {
  let started = null
  let resolveRun
  const pending = new Promise((resolve) => { resolveRun = resolve })
  const f = makeFixture(t, {
    config: { apiKey: 'sk-task-secret' },
    seedTask: false,
    overrides: {
      dutyAgent: {
        runDuty(args) {
          started = args
          return pending
        },
      },
    },
  })
  const res = await f.call('bili_run_start', {})
  assert.equal(res.isError, false)
  assert.equal(res.structuredContent.ok, true)
  assert.match(res.structuredContent.taskId, UUID_RE)
  assert.equal(res.structuredContent.state, 'queued')

  const task = f.taskStore.get(res.structuredContent.taskId)
  assert.equal(task.kind, 'duty_round')
  assert.equal(task.trigger, 'manual')
  assert.equal(started.taskId, res.structuredContent.taskId)
  assert.equal(started.trigger, 'manual')
  assert.equal(JSON.stringify(task).includes('sk-task-secret'), false)

  resolveRun({ taskId: res.structuredContent.taskId, state: 'completed' })
  await new Promise((resolve) => setImmediate(resolve))
})

test('bili_run_start persists only an allowlisted safe config snapshot', async (t) => {
  let resolveRun
  const pending = new Promise((resolve) => { resolveRun = resolve })
  const f = makeFixture(t, {
    config: {
      personaPrompt: 'PRIVATE PERSONA TEXT',
      workspace: '/home/alice/private-workspace',
      dshBin: '/home/alice/dsh',
      dmUid: 424242,
      dmOwnerUid: 777,
      keywords: ['private keyword'],
      excludeWords: ['private exclude'],
      mentionName: '主人',
      modelProvider: 'secret-provider',
      providerBaseUrl: 'https://user:pass@example.test/v1',
      providerModel: 'secret-model',
      perDay: 7,
      dmMode: 'only',
      autoComment: false,
      reportLevel: 'brief',
    },
    seedTask: false,
    overrides: { dutyAgent: { runDuty() { return pending } } },
  })
  const res = await f.call('bili_run_start', {})
  assert.equal(res.isError, false)
  const task = f.taskStore.get(res.structuredContent.taskId)
  const raw = JSON.stringify(task)
  for (const leaked of [
    'PRIVATE PERSONA TEXT', '/home/alice/private-workspace', '/home/alice/dsh',
    '424242', '777', 'private keyword', 'private exclude', 'secret-provider',
    'user:pass', 'secret-model',
  ]) {
    assert.equal(raw.includes(leaked), false, `leaked ${leaked}`)
  }
  assert.deepEqual(task.config_snapshot, {
    perDay: 7,
    manualMax: DEFAULT_CONFIG.manualMax,
    reportLevel: 'brief',
    dmMode: 'only',
    autoComment: false,
    transcribe: true,
    searchSort: DEFAULT_CONFIG.searchSort,
    searchPages: DEFAULT_CONFIG.searchPages,
    fetchPerRound: DEFAULT_CONFIG.fetchPerRound,
    minPlay: DEFAULT_CONFIG.minPlay,
    watchFollowings: DEFAULT_CONFIG.watchFollowings,
    commentPerRound: 10,
    commentLength: DEFAULT_CONFIG.commentLength,
    replyToComments: true,
    replyPerRound: 10,
  })
  resolveRun({ taskId: res.structuredContent.taskId, state: 'completed' })
  await new Promise((resolve) => setImmediate(resolve))
})

test('bili_run_start marks the persisted task failed if the duty runner throws or rejects', async (t) => {
  const syncFail = makeFixture(t, {
    seedTask: false,
    overrides: {
      dutyAgent: {
        runDuty() { throw new Error('runner exploded Bearer secret-run-token') },
      },
    },
  })
  const syncRes = await syncFail.call('bili_run_start', {})
  assert.equal(syncRes.isError, true)
  assert.equal(syncRes.structuredContent.error.code, 'run_start_failed')
  assert.equal(JSON.stringify(syncRes).includes('secret-run-token'), false)
  const syncTask = syncFail.taskStore.get(syncRes.structuredContent.taskId)
  assert.equal(syncTask.state, 'failed')

  const asyncFail = makeFixture(t, {
    seedTask: false,
    overrides: {
      dutyAgent: {
        runDuty() { return Promise.reject(new Error('async runner failed')) },
      },
    },
  })
  const asyncRes = await asyncFail.call('bili_run_start', {})
  assert.equal(asyncRes.isError, false)
  await new Promise((resolve) => setImmediate(resolve))
  const asyncTask = asyncFail.taskStore.get(asyncRes.structuredContent.taskId)
  assert.equal(asyncTask.state, 'failed')
})

test('bili_run_start routes through startManualDuty hook and maps run_busy', async (t) => {
  const taskId = '00000000-0000-4000-8000-000000000123'
  const activeTaskId = '00000000-0000-4000-8000-000000000456'
  let starts = 0
  const okFixture = makeFixture(t, {
    seedTask: false,
    overrides: {
      startManualDuty: async () => {
        starts++
        return { action: 'ran', reason: 'ran', taskId, trigger: 'manual' }
      },
    },
  })
  const ok = await okFixture.call('bili_run_start', {})
  assert.equal(ok.isError, false)
  assert.equal(ok.structuredContent.taskId, taskId)
  assert.equal(ok.structuredContent.state, 'queued')
  assert.equal(ok.structuredContent.kind, 'duty_round')
  assert.equal(starts, 1)
  assert.equal(okFixture.calls.dutyRun.length, 0)

  const busyFixture = makeFixture(t, {
    seedTask: false,
    overrides: {
      startManualDuty: async () => ({ action: 'skipped', reason: 'run_busy', taskId: activeTaskId }),
    },
  })
  const busy = await busyFixture.call('bili_run_start', {})
  assert.equal(busy.isError, true)
  assert.equal(busy.structuredContent.error.code, 'run_busy')
  assert.equal(busy.structuredContent.activeTaskId, activeTaskId)

  const stoppedFixture = makeFixture(t, {
    seedTask: false,
    overrides: { startManualDuty: async () => ({ action: 'skipped', reason: 'stopped' }) },
  })
  const stopped = await stoppedFixture.call('bili_run_start', {})
  assert.equal(stopped.isError, true)
  assert.equal(stopped.structuredContent.error.code, 'service_stopped')
})

test('bili_task_status validates generated task IDs and reports unknown IDs as not_found', async (t) => {
  const f = makeFixture(t)
  const ok = await f.call('bili_task_status', { taskId: f.seedTaskId })
  assert.equal(ok.isError, false)
  assert.equal(ok.structuredContent.taskId, f.seedTaskId)
  assert.equal(ok.structuredContent.state, 'queued')
  assert.equal(ok.structuredContent.kind, 'duty_round')
  assert.equal(ok.structuredContent.trigger, 'manual')
  assert.equal(ok.structuredContent.config_snapshot, undefined)

  const unknownId = '00000000-0000-4000-8000-000000000999'
  const unknown = await f.call('bili_task_status', { taskId: unknownId })
  assert.equal(unknown.isError, true)
  assert.equal(unknown.structuredContent.error.code, 'not_found')
  assert.equal(unknown.structuredContent.taskId, unknownId)

  for (const taskId of ['not-a-task', 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA', '../tasks/x', 123, '', null]) {
    const bad = await f.call('bili_task_status', { taskId })
    assert.equal(bad.isError, true, String(taskId))
    assert.equal(bad.structuredContent.error.code, 'invalid_input', String(taskId))
  }
})

test('bili_task_cancel validates IDs, cancels queued tasks, and is idempotent for cancelled tasks', async (t) => {
  const f = makeFixture(t)
  const unknown = await f.call('bili_task_cancel', { taskId: '00000000-0000-4000-8000-000000000999' })
  assert.equal(unknown.isError, true)
  assert.equal(unknown.structuredContent.error.code, 'not_found')

  for (const taskId of ['bad', '../x', 42]) {
    const bad = await f.call('bili_task_cancel', { taskId })
    assert.equal(bad.isError, true, String(taskId))
    assert.equal(bad.structuredContent.error.code, 'invalid_input')
  }

  const cancelled = await f.call('bili_task_cancel', { taskId: f.seedTaskId })
  assert.equal(cancelled.isError, false)
  assert.equal(cancelled.structuredContent.state, 'cancelled')
  assert.equal(cancelled.structuredContent.cancelled, true)
  assert.equal(f.taskStore.get(f.seedTaskId).state, 'cancelled')

  const again = await f.call('bili_task_cancel', { taskId: f.seedTaskId })
  assert.equal(again.isError, false)
  assert.equal(again.structuredContent.state, 'cancelled')
  assert.equal(again.structuredContent.already, true)
})

test('bili_task_cancel refuses terminal tasks and requires cooperative cancellation for running tasks', async (t) => {
  const f = makeFixture(t, { seedTask: false })
  const created = f.taskStore.create({ kind: 'duty_round', trigger: 'manual', configSnapshot: {} })
  f.taskStore.transition(created.task_id, 'running')
  f.taskStore.transition(created.task_id, 'completed', { stage: 'completed' })
  const done = await f.call('bili_task_cancel', { taskId: created.task_id })
  assert.equal(done.isError, true)
  assert.equal(done.structuredContent.error.code, 'not_cancellable')
  assert.equal(done.structuredContent.state, 'completed')

  const runningFixture = makeFixture(t, { seedTask: false })
  const active = runningFixture.taskStore.create({ kind: 'duty_round', trigger: 'manual', configSnapshot: {} })
  runningFixture.taskStore.transition(active.task_id, 'running')
  const noHook = await runningFixture.call('bili_task_cancel', { taskId: active.task_id })
  assert.equal(noHook.isError, true)
  assert.equal(noHook.structuredContent.error.code, 'cancel_unavailable')
  assert.equal(runningFixture.taskStore.get(active.task_id).state, 'running')

  const hookCalls = []
  const hooked = makeFixture(t, {
    seedTask: false,
    overrides: {
      cancelTask: async (taskId) => {
        hookCalls.push(taskId)
        hooked.taskStore.transition(taskId, 'cancelled', { stage: 'cancelled', error: { code: 'cancelled', message: 'Task cancelled' } })
        return true
      },
    },
  })
  const active2 = hooked.taskStore.create({ kind: 'duty_round', trigger: 'manual', configSnapshot: {} })
  hooked.taskStore.transition(active2.task_id, 'running')
  const cancelled = await hooked.call('bili_task_cancel', { taskId: active2.task_id })
  assert.equal(cancelled.isError, false)
  assert.equal(cancelled.structuredContent.state, 'cancelled')
  assert.equal(cancelled.structuredContent.cancelRequested, true)
  assert.deepEqual(hookCalls, [active2.task_id])
  assert.equal(hooked.taskStore.get(active2.task_id).state, 'cancelled')

  const declaredOnly = makeFixture(t, {
    seedTask: false,
    overrides: { cancelTask: async () => true },
  })
  const active3 = declaredOnly.taskStore.create({ kind: 'duty_round', trigger: 'manual', configSnapshot: {} })
  declaredOnly.taskStore.transition(active3.task_id, 'running')
  const declared = await declaredOnly.call('bili_task_cancel', { taskId: active3.task_id })
  assert.equal(declared.isError, false)
  assert.equal(declared.structuredContent.cancelRequested, true)
  assert.equal(declared.structuredContent.state, 'running')
  assert.equal(declared.structuredContent.cancelled, false)

  const failing = makeFixture(t, {
    seedTask: false,
    overrides: { cancelTask: async () => { throw new Error('cancel failed Bearer secret-cancel') } },
  })
  const active4 = failing.taskStore.create({ kind: 'duty_round', trigger: 'manual', configSnapshot: {} })
  failing.taskStore.transition(active4.task_id, 'running')
  const failed = await failing.call('bili_task_cancel', { taskId: active4.task_id })
  assert.equal(failed.isError, true)
  assert.equal(failed.structuredContent.error.code, 'cancel_failed')
  assert.equal(JSON.stringify(failed).includes('secret-cancel'), false)
})

test('bili_task_cancel also accepts a diagnostics.cancelTask hook', async (t) => {
  const calls = []
  const f = makeFixture(t, {
    seedTask: false,
    overrides: {
      diagnostics: {
        cancelTask: async (taskId) => { calls.push(taskId); return true },
      },
    },
  })
  const task = f.taskStore.create({ kind: 'duty_round', trigger: 'manual', configSnapshot: {} })
  f.taskStore.transition(task.task_id, 'running')
  const res = await f.call('bili_task_cancel', { taskId: task.task_id })
  assert.equal(res.isError, false)
  assert.deepEqual(calls, [task.task_id])
})

// ───────────────────────── report & watched history ─────────────────────────

test('bili_report_get validates dates before calling history service', async (t) => {
  const historyCalls = []
  const historyService = {
    getReport(args) {
      historyCalls.push(args)
      return { ok: true, day: args.day ?? TODAY, exists: false, content: '', text: '', metadata: { picks: [] } }
    },
    listWatched() { return { ok: true, total: 0, offset: 0, limit: 30, rows: [] } },
    getCover() { return { ok: true, images_available: false } },
  }
  const f = makeFixture(t, { overrides: { historyService } })
  const got = await f.call('bili_report_get', { day: TODAY })
  assert.equal(got.isError, false)
  assert.deepEqual(historyCalls.at(-1), { day: TODAY })

  const def = await f.call('bili_report_get', {})
  assert.equal(def.isError, false)
  assert.deepEqual(historyCalls.at(-1), {})

  const count = historyCalls.length
  for (const day of ['../x', '2026-02-30', '2026-13-01', '20261107', 'today', 123, '2026-1-01']) {
    const bad = await f.call('bili_report_get', { day })
    assert.equal(bad.isError, true, String(day))
    assert.equal(bad.structuredContent.error.code, 'invalid_input', String(day))
  }
  assert.equal(historyCalls.length, count)
})

test('bili_watched_list clamps pagination and validates state/tier enums', async (t) => {
  const historyCalls = []
  const historyService = {
    getReport() { return { ok: true } },
    listWatched(args) {
      historyCalls.push(args)
      return { ok: true, total: 0, offset: args.offset, limit: args.limit, rows: [] }
    },
    getCover() { return { ok: true } },
  }
  const f = makeFixture(t, { overrides: { historyService } })

  let res = await f.call('bili_watched_list', {})
  assert.equal(res.isError, false)
  assert.deepEqual(historyCalls.at(-1), { limit: 30, offset: 0 })

  res = await f.call('bili_watched_list', { limit: 1000, offset: -10 })
  assert.equal(res.isError, false)
  assert.deepEqual(historyCalls.at(-1), { limit: 200, offset: 0 })

  res = await f.call('bili_watched_list', { limit: 0, offset: 5000000 })
  assert.equal(res.isError, false)
  assert.deepEqual(historyCalls.at(-1), { limit: 1, offset: 1000000 })

  res = await f.call('bili_watched_list', { state: 'picked', tier: '值得看', limit: 10, offset: 5 })
  assert.equal(res.isError, false)
  assert.deepEqual(historyCalls.at(-1), { limit: 10, offset: 5, state: 'picked', tier: '值得看' })

  for (const state of ['all', 'skipped', 'commented']) {
    res = await f.call('bili_watched_list', { state })
    assert.equal(res.isError, false, state)
    assert.equal(historyCalls.at(-1).state, state)
  }
  for (const tier of ['可以看', '不值当']) {
    res = await f.call('bili_watched_list', { tier })
    assert.equal(res.isError, false, tier)
    assert.equal(historyCalls.at(-1).tier, tier)
  }

  const count = historyCalls.length
  for (const bad of [
    { state: 'bogus' },
    { state: 1 },
    { tier: '随便' },
    { tier: 1 },
    { limit: '10' },
    { limit: true },
    { offset: '5' },
    { limit: Number.NaN },
  ]) {
    const badRes = await f.call('bili_watched_list', bad)
    assert.equal(badRes.isError, true, JSON.stringify(bad))
    assert.equal(badRes.structuredContent.error.code, 'invalid_input', JSON.stringify(bad))
  }
  assert.equal(historyCalls.length, count)
})

// ───────────────────────── DM context clear ─────────────────────────

test('bili_dm_context_clear clears only the selected owner conversation and validates owner UID', async (t) => {
  const f = makeFixture(t, { config: { dmUid: 42, dmOwnerUid: 0 } })
  const key42 = ownerSessionKey(42)
  const key77 = ownerSessionKey(77)
  f.conversationStore.appendTurn(key42, 'hi', 'there')
  f.conversationStore.appendTurn(key77, 'yo', 'sup')

  const res = await f.call('bili_dm_context_clear', { ownerUid: 42 })
  assert.equal(res.isError, false)
  assert.equal(res.structuredContent.cleared, true)
  assert.equal(res.structuredContent.ownerUid, 42)
  assert.deepEqual(f.conversationStore.get(key42).messages, [])
  assert.equal(f.conversationStore.get(key77).messages.length, 2)

  const defaultRes = await f.call('bili_dm_context_clear', {})
  assert.equal(defaultRes.isError, false)
  assert.equal(defaultRes.structuredContent.cleared, false)
  assert.equal(defaultRes.structuredContent.ownerUid, 42)

  const count = f.calls.dutyClear.length
  for (const ownerUid of ['abc', 0, -1, 1.5, '0123', true, Number.MAX_SAFE_INTEGER + 1]) {
    const bad = await f.call('bili_dm_context_clear', { ownerUid })
    assert.equal(bad.isError, true, String(ownerUid))
    assert.equal(bad.structuredContent.error.code, 'invalid_input', String(ownerUid))
  }
  const pathArg = await f.call('bili_dm_context_clear', { path: '/tmp/x' })
  assert.equal(pathArg.isError, true)
  assert.equal(pathArg.structuredContent.error.code, 'invalid_input')
  assert.equal(f.calls.dutyClear.length, count)
})

test('bili_dm_context_clear defaults to dmOwnerUid over dmUid, fails closed when unconfigured, and falls back to dutyAgent', async (t) => {
  const f = makeFixture(t, { config: { dmUid: 42, dmOwnerUid: 77 } })
  const key77 = ownerSessionKey(77)
  f.conversationStore.appendTurn(key77, 'hi', 'there')
  const res = await f.call('bili_dm_context_clear', {})
  assert.equal(res.isError, false)
  assert.equal(res.structuredContent.ownerUid, 77)
  assert.equal(res.structuredContent.cleared, true)

  const unconfigured = makeFixture(t, { config: { dmUid: 0, dmOwnerUid: 0 } })
  const bad = await unconfigured.call('bili_dm_context_clear', {})
  assert.equal(bad.isError, true)
  assert.equal(bad.structuredContent.error.code, 'owner_unconfigured')

  const fallback = makeFixture(t, {
    config: { dmUid: 42 },
    overrides: {
      conversationStore: null,
      dutyAgent: {
        runDuty: async () => ({}),
        clearDmContext(input) {
          fallback.calls.dutyClear.push(input)
          return true
        },
      },
    },
  })
  const viaDuty = await fallback.call('bili_dm_context_clear', { ownerUid: 42 })
  assert.equal(viaDuty.isError, false)
  assert.equal(viaDuty.structuredContent.cleared, true)
  assert.deepEqual(fallback.calls.dutyClear, [{ ownerUid: 42 }])

  const missing = makeFixture(t, {
    overrides: {
      conversationStore: null,
      dutyAgent: { runDuty: async () => ({}) },
    },
  })
  const none = await missing.call('bili_dm_context_clear', { ownerUid: 42 })
  assert.equal(none.isError, true)
  assert.equal(none.structuredContent.error.code, 'service_unavailable')
})

// ───────────────────────── transcribe ─────────────────────────

test('transcribe tools enforce transcribe + asrInstalled gates and job ID validation', async (t) => {
  const disabled = makeFixture(t, { config: { transcribe: false, asrInstalled: true } })
  const off = await disabled.call('bili_transcribe_start', { bvid: BV_A })
  assert.equal(off.isError, true)
  assert.equal(off.structuredContent.error.code, 'transcribe_disabled')
  const offResult = await disabled.call('bili_transcribe_result', { job_id: 'tj123456-abcd' })
  assert.equal(offResult.isError, true)
  assert.equal(offResult.structuredContent.error.code, 'transcribe_disabled')
  assert.equal(disabled.calls.core.length, 0)

  const notInstalled = makeFixture(t, { config: { transcribe: true, asrInstalled: false } })
  const noAsr = await notInstalled.call('bili_transcribe_start', { bvid: BV_A })
  assert.equal(noAsr.isError, true)
  assert.equal(noAsr.structuredContent.error.code, 'transcribe_disabled')

  const f = makeFixture(t)
  const started = await f.call('bili_transcribe_start', { bvid: BV_A })
  assert.equal(started.isError, false)
  assert.equal(started.structuredContent.job_id, 'tj123456-abcd')
  assert.deepEqual(f.calls.core.at(-1).args, { bvid: BV_A })

  const result = await f.call('bili_transcribe_result', { job_id: 'tj123456-abcd' })
  assert.equal(result.isError, false)
  assert.equal(result.structuredContent.state, 'done')
  assert.deepEqual(f.calls.core.at(-1).args, { job_id: 'tj123456-abcd' })

  for (const jobId of ['', 'bad id!', '../x', 'x'.repeat(129), 123, null]) {
    const bad = await f.call('bili_transcribe_result', { job_id: jobId })
    assert.equal(bad.isError, true, String(jobId))
    assert.equal(bad.structuredContent.error.code, 'invalid_input')
  }
})

// ───────────────────────── download video-pack ─────────────────────────

test('download_pack tools validate args and forward only validated fields', async (t) => {
  const f = makeFixture(t)
  const started = await f.call('bili_download_pack_start', { bvid: ` ${BV_A} ` })
  assert.equal(started.isError, false)
  assert.equal(started.structuredContent.job_id, 'pk123456-abcd')
  assert.deepEqual(f.calls.core.at(-1).args, { bvid: BV_A })

  const withOptions = await f.call('bili_download_pack_start', {
    bvid: BV_A, out_dir: '  /workspace/aaa  ', lang: 'ja', overwrite: true,
  })
  assert.equal(withOptions.isError, false)
  assert.deepEqual(f.calls.core.at(-1).args, {
    bvid: BV_A, out_dir: '/workspace/aaa', lang: 'ja', overwrite: true,
  })

  const result = await f.call('bili_download_pack_result', { job_id: 'pk123456-abcd' })
  assert.equal(result.isError, false)
  assert.equal(result.structuredContent.state, 'done')
  assert.deepEqual(f.calls.core.at(-1).args, { job_id: 'pk123456-abcd' })

  const count = f.calls.core.length
  for (const bad of [
    { bvid: BV_A, out_dir: '' },
    { bvid: BV_A, out_dir: '   ' },
    { bvid: BV_A, out_dir: 'x'.repeat(1025) },
    { bvid: BV_A, out_dir: '/tmp/a\nb' },
    { bvid: BV_A, lang: 'english' },
    { bvid: BV_A, lang: 'ZH' },
    { bvid: BV_A, overwrite: 'yes' },
  ]) {
    const badRes = await f.call('bili_download_pack_start', bad)
    assert.equal(badRes.isError, true, JSON.stringify(bad))
    assert.equal(badRes.structuredContent.error.code, 'invalid_input', JSON.stringify(bad))
  }
  for (const jobId of ['', 'bad id!', '../x', 'x'.repeat(129), 123, null]) {
    const bad = await f.call('bili_download_pack_result', { job_id: jobId })
    assert.equal(bad.isError, true, String(jobId))
    assert.equal(bad.structuredContent.error.code, 'invalid_input')
  }
  assert.equal(f.calls.core.length, count)
})

// ───────────────────────── account / login ─────────────────────────

test('bili_whoami reports logged-in state, logged-out state, and redacts thrown errors', async (t) => {
  const f = makeFixture(t)
  const inRes = await f.call('bili_whoami', {})
  assert.equal(inRes.isError, false)
  assert.equal(inRes.structuredContent.loggedIn, true)
  assert.equal(inRes.structuredContent.uid, '100')
  assert.equal(inRes.structuredContent.username, 'tester')

  const out = makeFixture(t, {
    coreResults: { bili_check_credential: { logged_in: false, message: '凭证已过期' } },
  })
  const outRes = await out.call('bili_whoami', {})
  assert.equal(outRes.isError, false)
  assert.equal(outRes.structuredContent.loggedIn, false)
  assert.match(outRes.structuredContent.message, /过期/)

  const broken = makeFixture(t, {
    coreResults: { bili_check_credential: new Error('network down Bearer sk-whoami-secret') },
  })
  const errRes = await broken.call('bili_whoami', {})
  assert.equal(errRes.isError, true)
  assert.equal(JSON.stringify(errRes).includes('sk-whoami-secret'), false)
  assert.equal(JSON.stringify(errRes).includes('network down'), true)
})

test('bili_login_start returns key/url, optional QR, and sanitizes failures', async (t) => {
  const f = makeFixture(t)
  const res = await f.call('bili_login_start', {})
  assert.equal(res.isError, false)
  assert.equal(res.structuredContent.key, 'key123')
  assert.equal(res.structuredContent.url, 'https://example.test/qr')
  assert.equal(res.structuredContent.qr, 'data:image/png;base64,AAAA')

  const failing = makeFixture(t, {
    overrides: {
      login: {
        async start() { throw new Error('passport down Bearer sk-login-secret') },
      },
    },
  })
  const bad = await failing.call('bili_login_start', {})
  assert.equal(bad.isError, true)
  assert.equal(bad.structuredContent.error.code, 'login_start_failed')
  assert.equal(JSON.stringify(bad).includes('sk-login-secret'), false)
})

test('bili_login_poll returns states, validates key, saves credential server-side, and never returns credentials', async (t) => {
  const f = makeFixture(t)
  for (const state of ['waiting', 'scanned', 'expired']) {
    const res = await f.call('bili_login_poll', { key: 'key123' })
    assert.equal(res.isError, false, state)
  }
  const unknown = makeFixture(t, {
    overrides: {
      login: { async poll() { return { state: 'unknown', code: 1, message: 'odd' } } },
    },
  })
  const unknownRes = await unknown.call('bili_login_poll', { key: 'key123' })
  assert.equal(unknownRes.isError, true)
  assert.equal(unknownRes.structuredContent.error.code, 'login_poll_failed')

  const ok = makeFixture(t, {
    overrides: {
      login: {
        async poll() {
          return {
            state: 'ok',
            code: 0,
            credential: { sessdata: 'SECRET-SESSDATA', bili_jct: 'SECRET-JCT', buvid3: 'b', dedeuserid: '42' },
          }
        },
        saveCredential(credential) {
          ok.calls.login.push({ method: 'save', credential })
          return true
        },
        renderQr: null,
      },
    },
  })
  const okRes = await ok.call('bili_login_poll', { key: 'key123' })
  assert.equal(okRes.isError, false)
  assert.equal(okRes.structuredContent.state, 'ok')
  assert.equal(okRes.structuredContent.saved, true)
  assert.equal(JSON.stringify(okRes).includes('SECRET-SESSDATA'), false)
  assert.equal(JSON.stringify(okRes).includes('SECRET-JCT'), false)
  assert.equal(JSON.stringify(okRes).includes('credential'), false)
  assert.equal(ok.calls.login.find((c) => c.method === 'save').credential.sessdata, 'SECRET-SESSDATA')

  const count = f.calls.login.length
  for (const key of ['', '   ', 'bad key', '../key', 'k'.repeat(300), 42, null]) {
    const bad = await f.call('bili_login_poll', { key })
    assert.equal(bad.isError, true, String(key))
    assert.equal(bad.structuredContent.error.code, 'invalid_input', String(key))
  }
  assert.equal(f.calls.login.length, count)
})

test('bili_login_poll saves via appHome when no saver is injected and fails closed without leaking credentials', async (t) => {
  const credential = { sessdata: 'SECRET-FILE-SESSDATA', bili_jct: 'SECRET-FILE-JCT', buvid3: 'b', dedeuserid: '9' }
  const f = makeFixture(t, {
    overrides: {
      login: {
        async poll() { return { state: 'ok', code: 0, credential } },
      },
    },
  })
  const res = await f.call('bili_login_poll', { key: 'key123' })
  assert.equal(res.isError, false)
  assert.equal(res.structuredContent.saved, true)
  assert.equal(JSON.stringify(res).includes('SECRET-FILE-SESSDATA'), false)
  const savedFile = join(f.appHome, 'bili_credential.json')
  assert.equal(existsSync(savedFile), true)
  assert.equal(JSON.parse(readFileSync(savedFile, 'utf8')).sessdata, 'SECRET-FILE-SESSDATA')

  const defs = createToolDefinitions({
    login: { async poll() { return { state: 'ok', code: 0, credential } } },
  })
  const tool = defs.find((d) => d.name === 'bili_login_poll')
  const noSaver = await tool.handler({ key: 'key123' })
  assert.equal(noSaver.isError, true)
  assert.equal(noSaver.structuredContent.error.code, 'login_store_unconfigured')
  assert.equal(JSON.stringify(noSaver).includes('SECRET-FILE-SESSDATA'), false)

  const failingSaver = makeFixture(t, {
    overrides: {
      login: {
        async poll() { return { state: 'ok', code: 0, credential } },
        saveCredential() { throw new Error('disk denied Bearer secret-save-token') },
      },
    },
  })
  const saveFailed = await failingSaver.call('bili_login_poll', { key: 'key123' })
  assert.equal(saveFailed.isError, true)
  assert.equal(saveFailed.structuredContent.error.code, 'login_save_failed')
  assert.equal(JSON.stringify(saveFailed).includes('SECRET-FILE-SESSDATA'), false)
  assert.equal(JSON.stringify(saveFailed).includes('secret-save-token'), false)
})

// ───────────────────────── diagnostics / management ─────────────────────────

test('bili_status redacts secrets and PII from diagnostics output', async (t) => {
  const diagnostics = {
    status: () => ({
      ok: true,
      version: '2.5.0',
      config: {
        apiKey: 'sk-status-secret',
        token: 'tok-status-secret',
        dmUid: 424242,
        personaPrompt: 'very private persona text',
        workspace: '/home/alice/private-workspace',
      },
      note: 'Authorization: Bearer abc.def.ghi',
    }),
  }
  const f = makeFixture(t, { overrides: { diagnostics } })
  const res = await f.call('bili_status', {})
  assert.equal(res.isError, false)
  assert.equal(res.structuredContent.ok, true)
  const text = JSON.stringify(res)
  for (const leaked of ['sk-status-secret', 'tok-status-secret', '424242', 'very private persona text', '/home/alice/private-workspace', 'abc.def.ghi']) {
    assert.equal(text.includes(leaked), false, `leaked ${leaked}`)
  }
  assert.ok(text.includes('[REDACTED]'))
})

test('bili_status falls back to local config/tasks when diagnostics.status is missing and strips secrets', async (t) => {
  const f = makeFixture(t, {
    config: { apiKey: 'sk-fallback-secret', personaPrompt: 'private fallback persona' },
    seedTask: true,
    overrides: { diagnostics: null },
  })
  const res = await f.call('bili_status', {})
  assert.equal(res.isError, false)
  assert.equal(res.structuredContent.ok, true)
  assert.ok(Array.isArray(res.structuredContent.tasks))
  assert.equal(res.structuredContent.tasks.length <= 5, true)
  const text = JSON.stringify(res)
  assert.equal(text.includes('sk-fallback-secret'), false)
  assert.equal(text.includes('private fallback persona'), false)
})

test('bili_check / bili_selfcheck / bili_setup call diagnostics, redact output, and preserve check results', async (t) => {
  const diagnostics = {
    check: () => ({ ok: false, items: [{ name: 'login', ok: false, detail: 'Bearer check-secret' }] }),
    selfcheck: () => ({ ok: true, items: [{ name: 'config', ok: true, detail: 'sk-selfcheck-secret' }] }),
    setup: (...args) => ({ ok: true, started: true, log: '/home/alice/install.log', argsCount: args.length }),
  }
  const f = makeFixture(t, { overrides: { diagnostics } })
  const check = await f.call('bili_check', {})
  assert.equal(check.isError, false)
  assert.equal(check.structuredContent.ok, false)
  assert.equal(JSON.stringify(check).includes('check-secret'), false)
  assert.ok(JSON.stringify(check).includes('[REDACTED]'))

  const selfcheck = await f.call('bili_selfcheck', {})
  assert.equal(selfcheck.isError, false)
  assert.equal(JSON.stringify(selfcheck).includes('sk-selfcheck-secret'), false)

  const setup = await f.call('bili_setup', {})
  assert.equal(setup.isError, false)
  assert.equal(setup.structuredContent.started, true)
  assert.equal(setup.structuredContent.argsCount, 0)
  assert.equal(JSON.stringify(setup).includes('/home/alice/install.log'), false)

  const failing = makeFixture(t, {
    overrides: { diagnostics: { setup: () => ({ ok: false, error: 'cannot install Bearer setup-secret' }) } },
  })
  const bad = await failing.call('bili_setup', {})
  assert.equal(bad.isError, true)
  assert.equal(bad.structuredContent.error.code, 'setup_failed')
  assert.equal(JSON.stringify(bad).includes('setup-secret'), false)
})

test('bili_diagnose masks sensitive config/PII keys and secret-shaped text', async (t) => {
  const diagnostics = {
    diagnose: () => ({
      ok: true,
      text: 'apiKey=sk-diag-secret\nAuthorization: Bearer abc.diag.token',
      config: {
        personaPrompt: 'private diag persona',
        dmUid: 777,
        apiKey: 'sk-config-secret',
        version: '2.5.0',
      },
    }),
  }
  const f = makeFixture(t, { overrides: { diagnostics } })
  const res = await f.call('bili_diagnose', {})
  assert.equal(res.isError, false)
  const text = JSON.stringify(res)
  for (const leaked of ['sk-diag-secret', 'abc.diag.token', 'private diag persona', '777', 'sk-config-secret']) {
    assert.equal(text.includes(leaked), false, `leaked ${leaked}`)
  }
  assert.equal(res.structuredContent.config.dmUid, '[REDACTED]')
  assert.equal(res.structuredContent.config.personaPrompt, '[REDACTED]')
  assert.equal(res.structuredContent.config.version, '2.5.0')

  const stringDiag = makeFixture(t, {
    overrides: { diagnostics: { diagnose: () => 'hello token=secret123' } },
  })
  const strRes = await stringDiag.call('bili_diagnose', {})
  assert.equal(strRes.isError, false)
  assert.equal(strRes.structuredContent.ok, true)
  assert.equal(JSON.stringify(strRes).includes('secret123'), false)
})

test('bili_verify uses verifyComments with server trigger and never accepts caller trigger', async (t) => {
  const calls = []
  const bilibiliActions = {
    async verifyComments(args) {
      calls.push(args)
      return { ok: false, checked: [], skipped: 0, verified: 0, unknown: 1, text: 'unknown', error: 'visibility unknown' }
    },
  }
  const f = makeFixture(t, { overrides: { bilibiliActions } })
  const res = await f.call('bili_verify', {})
  assert.equal(res.isError, false)
  assert.equal(res.structuredContent.ok, false)
  assert.deepEqual(calls, [{ trigger: 'manual' }])

  const extra = await f.call('bili_verify', { trigger: 'auto' })
  assert.equal(extra.isError, true)
  assert.equal(extra.structuredContent.error.code, 'invalid_input')

  const diagCalls = []
  const viaDiag = makeFixture(t, {
    overrides: {
      bilibiliActions: null,
      diagnostics: { verify: async (args) => { diagCalls.push(args); return { ok: true, checked: [] } } },
    },
  })
  const diagRes = await viaDiag.call('bili_verify', {})
  assert.equal(diagRes.isError, false)
  assert.deepEqual(diagCalls, [{}])
})

test('bili_update_check delegates to the injected updater and maps failures', async (t) => {
  const f = makeFixture(t)
  const res = await f.call('bili_update_check', {})
  assert.equal(res.isError, false)
  assert.equal(res.structuredContent.latest, '2.6.0')
  assert.equal(res.structuredContent.hasNew, true)
  assert.equal(res.structuredContent.source, 'github')

  const failing = makeFixture(t, {
    overrides: {
      updater: {
        async check() {
          return { ok: false, current: '2.5.0', latest: '', hasNew: false, source: 'github', error: { code: 'network', message: 'offline' } }
        },
      },
    },
  })
  const bad = await failing.call('bili_update_check', {})
  assert.equal(bad.isError, true)
  assert.equal(bad.structuredContent.error.code, 'network')
  assert.equal(bad.structuredContent.hasNew, false)

  const extra = await f.call('bili_update_check', { url: 'https://evil.example' })
  assert.equal(extra.isError, true)
  assert.equal(extra.structuredContent.error.code, 'invalid_input')
})

test('management tools report service_unavailable when diagnostics methods are missing', async (t) => {
  const f = makeFixture(t, { overrides: { diagnostics: {} } })
  for (const name of ['bili_check', 'bili_diagnose', 'bili_selfcheck', 'bili_setup']) {
    const res = await f.call(name, {})
    assert.equal(res.isError, true, name)
    assert.equal(res.structuredContent.error.code, 'service_unavailable', name)
  }
})


// ───────────────────────── tool router (grouping / orchestration) ─────────────────────────

test('bili_tool_router: groups cover every registered tool exactly once', async (t) => {
  const f = makeFixture(t)
  const res = await f.call('bili_tool_router', { action: 'list_groups' })
  assert.equal(res.isError, false)
  const groups = res.structuredContent.groups
  assert.ok(Array.isArray(groups) && groups.length >= 8)
  const names = groups.flatMap((g) => g.tools)
  assert.equal(new Set(names).size, names.length, 'no tool in two groups')
  assert.equal(names.includes('bili_tool_router'), false)
  const expected = f.defs.map((d) => d.name).filter((n) => n !== 'bili_tool_router').sort()
  assert.deepEqual([...names].sort(), expected)
  const memory = groups.find((g) => g.group === 'memory')
  assert.equal(memory.count, 15)
  assert.ok(memory.tools.includes('bili_memory_search'))
})

test('bili_tool_router: list_tools / describe return grouped catalog and schema', async (t) => {
  const f = makeFixture(t)
  const listed = await f.call('bili_tool_router', { action: 'list_tools', group: 'memory' })
  assert.equal(listed.isError, false)
  assert.equal(listed.structuredContent.group, 'memory')
  assert.equal(listed.structuredContent.count, 15)
  assert.ok(listed.structuredContent.tools.every((x) => x.group === 'memory' && x.name.startsWith('bili_memory_')))

  const described = await f.call('bili_tool_router', { action: 'describe', tool: 'bili_memory_search' })
  assert.equal(described.isError, false)
  assert.equal(described.structuredContent.tool.name, 'bili_memory_search')
  assert.equal(described.structuredContent.tool.group, 'memory')
  assert.equal(described.structuredContent.tool.inputSchema.type, 'object')
  assert.ok(described.structuredContent.tool.inputSchema.properties.query)
})

test('bili_tool_router: call dispatches to the real handler with identical validation', async (t) => {
  const f = makeFixture(t)
  const stats = await f.call('bili_tool_router', { action: 'call', group: 'memory', tool: 'bili_memory_stats', args: {} })
  assert.equal(stats.isError, false)
  assert.equal(stats.structuredContent.ok, true)
  assert.equal(stats.structuredContent.counts.semantic.active, 1)

  // 省略 action 且只给 tool → 默认 call
  const search = await f.call('bili_tool_router', { tool: 'bili_memory_search', args: { query: 'seed' } })
  assert.equal(search.isError, false)
  assert.ok(search.structuredContent.count >= 1)

  // 目标工具自己的参数校验与错误格式完全保留
  const bad = await f.call('bili_tool_router', { action: 'call', tool: 'bili_memory_get', args: { id: 'not-valid' } })
  assert.equal(bad.isError, true)
  assert.equal(bad.structuredContent.error.code, 'invalid_input')

  // 分组约束 / 未知工具 / 禁止递归调用 router
  const wrongGroup = await f.call('bili_tool_router', { action: 'call', group: 'content', tool: 'bili_memory_stats', args: {} })
  assert.equal(wrongGroup.isError, true)
  assert.equal(wrongGroup.structuredContent.error.code, 'invalid_input')
  for (const tool of ['nope', 'bili_tool_router']) {
    const res = await f.call('bili_tool_router', { action: 'call', tool, args: {} })
    assert.equal(res.isError, true, tool)
    assert.equal(res.structuredContent.error.code, 'invalid_input', tool)
  }
  const badDescribe = await f.call('bili_tool_router', { action: 'describe' })
  assert.equal(badDescribe.isError, true)
  assert.equal(badDescribe.structuredContent.error.code, 'invalid_input')
})


test('bili_tool_router: exposure filter supports routerOnly and exposedGroups', async (t) => {
  const ro = makeFixture(t, { overrides: { routerOnly: true } })
  assert.deepEqual(ro.defs.map((d) => d.name), ['bili_tool_router'])
  // 被隐藏的工具仍可经 router 网关调用（参数校验照样生效）
  const stats = await ro.call('bili_tool_router', { action: 'call', group: 'memory', tool: 'bili_memory_stats', args: {} })
  assert.equal(stats.isError, false)
  assert.equal(stats.structuredContent.ok, true)
  await assert.rejects(() => ro.call('bili_memory_stats', {}), /unknown tool/)

  const grouped = makeFixture(t, { overrides: { exposedGroups: ['memory', 'content'] } })
  const names = grouped.defs.map((d) => d.name)
  assert.ok(names.includes('bili_tool_router'))
  assert.ok(names.includes('bili_memory_search'))
  assert.ok(names.includes('bili_search'))
  assert.equal(names.includes('bili_status'), false)
  assert.equal(names.includes('bili_reply'), false)
  assert.equal(names.filter((n) => n.startsWith('bili_memory_')).length, 15)
})
