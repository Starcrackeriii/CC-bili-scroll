// node --test test/task-store.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createTaskStore, TaskStoreError, TASK_STATES, TASK_STORE_LIMITS } from '../lib/task-store.mjs'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const T0 = Date.UTC(2026, 10, 7, 12, 0, 0)

function tempRoot(t) {
  const dir = mkdtempSync(join(tmpdir(), 'bili-task-store-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function tempHome(t) {
  const root = tempRoot(t)
  const home = join(root, 'app')
  mkdirSync(home, { recursive: true })
  return { root, home }
}

function makeClock(start = T0) {
  let t = start
  const clock = () => new Date(t)
  clock.advance = (ms = 1000) => { t += ms }
  clock.now = () => new Date(t)
  return clock
}

function makeIds() {
  let n = 0
  return () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`
}

function setup(t, options = {}) {
  const { root, home } = tempHome(t)
  const clock = options.clock ?? makeClock()
  const idFactory = options.idFactory ?? makeIds()
  const store = createTaskStore({ appHome: home, clock, idFactory })
  return { root, home, store, clock, idFactory }
}

const baseCreate = { kind: 'duty_round', trigger: 'manual', configSnapshot: { keywords: ['rust'], perDay: 5 } }

// ───────────────────────── create / get / list basics ─────────────────────────

test('create 写入 tasks/<id>.json，返回 queued 记录；get 读回同一记录', (t) => {
  const { home, store, clock } = setup(t)
  assert.equal(store.readFile, undefined)
  assert.equal(store.writeFile, undefined)
  assert.equal(store.readFileSync, undefined)
  assert.equal(store.writeFileSync, undefined)

  const task = store.create(baseCreate)
  assert.match(task.task_id, UUID_RE)
  assert.equal(task.state, 'queued')
  assert.equal(task.kind, 'duty_round')
  assert.equal(task.trigger, 'manual')
  assert.equal(task.created_at, clock.now().toISOString())
  assert.equal(task.updated_at, task.created_at)
  assert.equal(task.started_at, null)
  assert.equal(task.finished_at, null)
  assert.equal(task.stage, 'queued')
  assert.deepEqual(task.config_snapshot, { keywords: ['rust'], perDay: 5 })
  assert.deepEqual(task.result, { summary: null, report_ref: null, usage: null })
  assert.equal(task.error, null)
  assert.equal(JSON.stringify(task).includes('Private message'), false)

  const file = join(home, 'tasks', `${task.task_id}.json`)
  assert.equal(existsSync(file), true)
  assert.deepEqual(readdirSync(join(home, 'tasks')), [`${task.task_id}.json`])
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), task)
  assert.deepEqual(store.get(task.task_id), task)
  assert.equal(store.get('00000000-0000-4000-8000-000000000999'), null)
  assert.equal(Object.keys(store).sort().join(','), 'create,get,list,transition')

  if (process.platform !== 'win32') {
    assert.equal(statSync(file).mode & 0o777, 0o600)
  }
})

test('默认 idFactory 生成唯一且合法的 UUID 任务 ID', (t) => {
  const { home } = tempHome(t)
  const store = createTaskStore({ appHome: home })
  const tasks = [1, 2, 3].map((i) => store.create({ ...baseCreate, trigger: `manual` }))
  const ids = tasks.map((task) => task.task_id)
  assert.equal(new Set(ids).size, 3)
  for (const id of ids) assert.match(id, UUID_RE)
  assert.deepEqual(readdirSync(join(home, 'tasks')).sort(), ids.map((id) => `${id}.json`).sort())
})

test('create 校验 kind / trigger / configSnapshot，并拒绝调用方指定路径字段', (t) => {
  const { home, store } = setup(t)
  for (const args of [
    null,
    'x',
    [],
    { kind: '', trigger: 'manual' },
    { kind: 'duty_round', trigger: '' },
    { kind: '../evil', trigger: 'manual' },
    { kind: 'duty round', trigger: 'manual' },
    { kind: 'a'.repeat(65), trigger: 'manual' },
    { kind: 'duty_round', trigger: 'manual', configSnapshot: 'x' },
    { kind: 'duty_round', trigger: 'manual', configSnapshot: [] },
  ]) {
    assert.throws(() => store.create(args), TypeError, JSON.stringify(args))
  }
  for (const key of ['task_id', 'taskId', 'id', 'path', 'file']) {
    assert.throws(() => store.create({ ...baseCreate, [key]: '../../evil' }), TypeError, key)
  }
  assert.deepEqual(readdirSync(join(home, 'tasks')), [])
})

test('createTaskStore 拒绝无效 appHome / clock / idFactory', (t) => {
  const { home } = tempHome(t)
  for (const appHome of ['', '   ', null, undefined, 123]) {
    assert.throws(() => createTaskStore({ appHome }), TypeError, String(appHome))
  }
  assert.throws(() => createTaskStore({ appHome: home, idFactory: null }), TypeError)
  assert.throws(() => createTaskStore({ appHome: home, idFactory: 'x' }), TypeError)
  const store = createTaskStore({ appHome: home, clock: () => new Date(Number.NaN) })
  assert.throws(() => store.create(baseCreate), /clock/)
})

test('idFactory 返回值必须匹配严格 UUID v4 形态；重复 ID 拒绝覆盖', (t) => {
  for (const bad of ['../evil', 'task-1', '', '00000000-0000-4000-8000-00000000000g', '00000000-0000-3000-8000-000000000001', 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA', null, 42]) {
    const { home } = tempHome(t)
    const store = createTaskStore({ appHome: home, idFactory: () => bad })
    assert.throws(() => store.create(baseCreate), TypeError, String(bad))
    assert.deepEqual(readdirSync(join(home, 'tasks')), [])
  }

  const { home } = tempHome(t)
  const id = '00000000-0000-4000-8000-000000000001'
  const store = createTaskStore({ appHome: home, idFactory: () => id })
  const first = store.create(baseCreate)
  assert.equal(first.task_id, id)
  assert.throws(() => store.create({ kind: 'dm_reply', trigger: 'dm', configSnapshot: {} }), (err) => {
    assert.ok(err instanceof TaskStoreError)
    assert.equal(err.code, 'task_exists')
    return true
  })
  assert.equal(store.get(id).kind, 'duty_round')
})

// ───────────────────────── ID validation / path safety ─────────────────────────

test('get / transition / list 在拼路径前拒绝非法任务 ID 与游标', (t) => {
  const { root, home, store } = setup(t)
  const task = store.create(baseCreate)
  const badIds = [
    '../tasks/x',
    '../../evil',
    `${task.task_id}/../../evil`,
    'task-1',
    '00000000-0000-4000-8000-00000000000g',
    '00000000-0000-3000-8000-000000000001',
    'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA',
    `${task.task_id}\0`,
    '',
    null,
    123,
  ]
  for (const id of badIds) {
    assert.throws(() => store.get(id), TypeError, String(id))
    assert.throws(() => store.transition(id, 'running'), TypeError, String(id))
  }
  for (const before of ['../evil', 'task-1', '../00000000-0000-4000-8000-000000000001', '/etc/passwd', 'not a cursor']) {
    assert.throws(() => store.list({ before }), TypeError, before)
  }
  assert.equal(existsSync(join(root, 'evil.json')), false)
  assert.equal(existsSync(join(home, 'evil.json')), false)
})

test('拒绝通过符号链接目录逃出 appHome（同步抛错）', { skip: process.platform === 'win32' }, (t) => {
  const { root, home } = tempHome(t)
  const outside = join(root, 'outside')
  mkdirSync(outside, { recursive: true })
  symlinkSync(outside, join(home, 'tasks'), 'dir')
  assert.throws(() => {
    const store = createTaskStore({ appHome: home, idFactory: () => '00000000-0000-4000-8000-000000000001' })
    store.create(baseCreate)
  }, /escapes appHome/)
  assert.deepEqual(readdirSync(outside), [])
})

// ───────────────────────── transitions ─────────────────────────

test('合法状态迁移：queued -> running -> completed，时间戳与结果字段正确', (t) => {
  const { home, store, clock } = setup(t)
  const created = store.create(baseCreate)
  clock.advance(1000)

  const running = store.transition(created.task_id, 'running', { stage: 'searching' })
  assert.equal(running.state, 'running')
  assert.equal(running.stage, 'searching')
  assert.equal(running.started_at, clock.now().toISOString())
  assert.equal(running.finished_at, null)
  assert.equal(running.updated_at, running.started_at)
  assert.equal(running.created_at, created.created_at)

  clock.advance(2000)
  const completed = store.transition(created.task_id, 'completed', {
    summary: '挑出 2 条',
    reportRef: 'out/2026-11-07.md',
    usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
  })
  assert.equal(completed.state, 'completed')
  assert.equal(completed.stage, 'completed')
  assert.equal(completed.started_at, running.started_at)
  assert.equal(completed.finished_at, clock.now().toISOString())
  assert.equal(completed.updated_at, completed.finished_at)
  assert.deepEqual(completed.result, {
    summary: '挑出 2 条',
    report_ref: 'out/2026-11-07.md',
    usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
  })
  assert.equal(completed.error, null)

  const onDisk = JSON.parse(readFileSync(join(home, 'tasks', `${created.task_id}.json`), 'utf8'))
  assert.deepEqual(onDisk, completed)
  assert.deepEqual(readdirSync(join(home, 'tasks')), [`${created.task_id}.json`])
})

test('queued -> cancelled 不设 started_at；running -> failed/cancelled 保留 started_at', (t) => {
  const { store, clock } = setup(t)
  const a = store.create(baseCreate)
  clock.advance()
  const cancelled = store.transition(a.task_id, 'cancelled')
  assert.equal(cancelled.state, 'cancelled')
  assert.equal(cancelled.started_at, null)
  assert.equal(cancelled.finished_at, clock.now().toISOString())
  assert.equal(cancelled.stage, 'cancelled')

  const b = store.create(baseCreate)
  clock.advance()
  const bRunning = store.transition(b.task_id, 'running')
  assert.equal(bRunning.started_at, clock.now().toISOString())
  assert.equal(bRunning.stage, 'running')
  clock.advance()
  const failed = store.transition(b.task_id, 'failed', { error: { code: 'provider_error', message: '上游失败' } })
  assert.equal(failed.state, 'failed')
  assert.equal(failed.started_at, bRunning.started_at)
  assert.equal(failed.finished_at, clock.now().toISOString())
  assert.deepEqual(failed.error, { code: 'provider_error', message: '上游失败' })

  const c = store.create(baseCreate)
  clock.advance()
  const cRunning = store.transition(c.task_id, 'running')
  clock.advance()
  const cCancelled = store.transition(c.task_id, 'cancelled')
  assert.equal(cCancelled.state, 'cancelled')
  assert.equal(cCancelled.started_at, cRunning.started_at)
  assert.equal(cCancelled.finished_at, clock.now().toISOString())
})

test('拒绝非法状态迁移与终态再迁移，磁盘记录保持不变', (t) => {
  const { home, store } = setup(t)
  const fileOf = (id) => join(home, 'tasks', `${id}.json`)

  const queued = store.create(baseCreate)
  const beforeQ = readFileSync(fileOf(queued.task_id), 'utf8')
  for (const next of ['completed', 'failed', 'queued']) {
    assert.throws(() => store.transition(queued.task_id, next), (err) => {
      assert.ok(err instanceof TaskStoreError)
      assert.equal(err.code, 'invalid_transition')
      return true
    }, next)
  }
  assert.equal(readFileSync(fileOf(queued.task_id), 'utf8'), beforeQ)

  const running = store.transition(queued.task_id, 'running')
  const beforeR = readFileSync(fileOf(queued.task_id), 'utf8')
  for (const next of ['queued', 'running']) {
    assert.throws(() => store.transition(queued.task_id, next), (err) => {
      assert.ok(err instanceof TaskStoreError)
      assert.equal(err.code, 'invalid_transition')
      return true
    }, next)
  }
  assert.equal(readFileSync(fileOf(queued.task_id), 'utf8'), beforeR)

  const terminal = store.transition(queued.task_id, 'completed')
  const beforeT = readFileSync(fileOf(queued.task_id), 'utf8')
  for (const next of TASK_STATES) {
    assert.throws(() => store.transition(queued.task_id, next), (err) => {
      assert.ok(err instanceof TaskStoreError)
      assert.equal(err.code, 'invalid_transition')
      return true
    }, next)
  }
  assert.equal(readFileSync(fileOf(queued.task_id), 'utf8'), beforeT)
  assert.equal(store.get(queued.task_id).state, 'completed')
  assert.equal(running.state, 'running')
  assert.equal(terminal.state, 'completed')

  const other = store.create(baseCreate)
  for (const next of ['bogus', '', null, 5]) {
    assert.throws(() => store.transition(other.task_id, next), TypeError, String(next))
  }
  assert.throws(() => store.transition('00000000-0000-4000-8000-000000000999', 'running'), (err) => {
    assert.ok(err instanceof TaskStoreError)
    assert.equal(err.code, 'not_found')
    return true
  })
})

test('patch 拒绝保留字段与非法值，允许合法 result / error 形态', (t) => {
  const { store } = setup(t)
  const task = store.create(baseCreate)
  assert.throws(() => store.transition(task.task_id, 'running', null), TypeError)
  assert.throws(() => store.transition(task.task_id, 'running', 'x'), TypeError)
  for (const key of ['task_id', 'taskId', 'id', 'state', 'kind', 'trigger', 'created_at', 'updated_at', 'started_at', 'finished_at', 'config_snapshot']) {
    assert.throws(() => store.transition(task.task_id, 'running', { [key]: 'x' }), TypeError, key)
  }
  for (const patch of [
    { stage: '' },
    { stage: 'Bad Stage' },
    { stage: 'a'.repeat(TASK_STORE_LIMITS.maxStageChars + 1) },
    { stage: 5 },
    { summary: 5 },
    { reportRef: '../out/2026-11-07.md' },
    { reportRef: '/etc/passwd' },
    { reportRef: 'C:\\secret\\report.md' },
    { reportRef: 'out\\2026-11-07.md' },
    { reportRef: '~/.ssh/id_rsa' },
    { reportRef: 5 },
    { usage: 'x' },
    { usage: [] },
    { error: 5 },
    { result: 'x' },
    { result: [] },
  ]) {
    assert.throws(() => store.transition(task.task_id, 'running', patch), TypeError, JSON.stringify(patch))
  }
  assert.equal(store.get(task.task_id).state, 'queued')

  const running = store.transition(task.task_id, 'running', { stage: 'TOOL_CALL' })
  assert.equal(running.stage, 'tool_call')
  const failed = store.transition(task.task_id, 'failed', {
    error: new Error('boom'),
    result: { summary: '部分完成', report_ref: { day: '2026-11-07' } },
  })
  assert.equal(failed.result.summary, '部分完成')
  assert.deepEqual(failed.result.report_ref, { day: '2026-11-07' })
  assert.deepEqual(failed.error, { code: 'error', message: 'boom' })

  const t2 = store.create(baseCreate)
  const r2 = store.transition(t2.task_id, 'running')
  const f2 = store.transition(t2.task_id, 'failed', { error: 'plain failure', errorCode: 'ignored' })
  assert.equal(r2.state, 'running')
  assert.deepEqual(f2.error, { code: 'error', message: 'plain failure' })
})

// ───────────────────────── corrupt JSON ─────────────────────────

test('损坏或结构非法的任务文件：get/transition 抛 corrupt_task，list 跳过，游标指针报错', (t) => {
  const { home, store } = setup(t)
  const good = store.create(baseCreate)
  const corruptId = '00000000-0000-4000-8000-000000000777'
  const wrongShapeId = '00000000-0000-4000-8000-000000000778'
  const wrongStateId = '00000000-0000-4000-8000-000000000779'
  const wrongIdId = '00000000-0000-4000-8000-000000000780'
  const tasksDir = join(home, 'tasks')
  writeFileSync(join(tasksDir, `${corruptId}.json`), '{broken', 'utf8')
  writeFileSync(join(tasksDir, `${wrongShapeId}.json`), '[1,2,3]', 'utf8')
  writeFileSync(join(tasksDir, `${wrongStateId}.json`), JSON.stringify({
    task_id: wrongStateId, state: 'mystery', kind: 'duty_round', trigger: 'manual', created_at: new Date(T0).toISOString(),
  }), 'utf8')
  writeFileSync(join(tasksDir, `${wrongIdId}.json`), JSON.stringify({
    task_id: '00000000-0000-4000-8000-000000000781', state: 'queued', kind: 'duty_round', trigger: 'manual', created_at: new Date(T0).toISOString(),
  }), 'utf8')
  writeFileSync(join(tasksDir, 'not-a-task.json'), '{broken', 'utf8')
  writeFileSync(join(tasksDir, `${corruptId}.json.tmp`), '{broken', 'utf8')

  for (const id of [corruptId, wrongShapeId, wrongStateId, wrongIdId]) {
    assert.throws(() => store.get(id), (err) => {
      assert.ok(err instanceof TaskStoreError)
      assert.equal(err.code, 'corrupt_task')
      return true
    }, id)
    assert.throws(() => store.transition(id, 'running'), (err) => {
      assert.ok(err instanceof TaskStoreError)
      assert.equal(err.code, 'corrupt_task')
      return true
    }, id)
  }
  assert.equal(readFileSync(join(tasksDir, `${corruptId}.json`), 'utf8'), '{broken')

  const listed = store.list()
  assert.deepEqual(listed.map((task) => task.task_id), [good.task_id])

  assert.throws(() => store.list({ before: corruptId }), (err) => {
    assert.ok(err instanceof TaskStoreError)
    assert.equal(err.code, 'corrupt_task')
    return true
  })
  assert.throws(() => store.list({ before: '00000000-0000-4000-8000-000000000999' }), (err) => {
    assert.ok(err instanceof TaskStoreError)
    assert.equal(err.code, 'not_found')
    return true
  })
})

// ───────────────────────── secrets / private message bodies ─────────────────────────

test('create 快照与 transition patch 不含密钥或私信正文（写入文件也检查原文）', (t) => {
  const { home, store } = setup(t)
  const snapshot = {
    keywords: ['rust'],
    perDay: 5,
    personaPrompt: '请保持简洁',
    text: 'Private text field 16',
    apiKey: 'sk-snapshot-secret-1',
    providerApiKey: 'sk-snapshot-secret-2',
    token: 'snapshot-token-3',
    refresh_token: 'snapshot-refresh-4',
    password: 'snapshot-password-5',
    credentials: { secret: 'snapshot-secret-6' },
    sessdata: 'bili-sessdata-7',
    biliJct: 'bili-jct-8',
    dedeUserID: 'bili-uid-9',
    cookie: 'bili-cookie-10',
    authorization: 'Bearer snapshot-bearer-11',
    messages: [{ body: 'Private message body 12' }],
    dmMessages: 'Private message history 13',
    transcript: 'Private transcript 14',
    conversation: [{ text: 'Private conversation 15' }],
    nested: { safe: 'ok', body: 'Private nested body 17', api_key: 'nested-secret-18' },
  }
  Object.defineProperty(snapshot, '__proto__', {
    value: { polluted: true },
    enumerable: true,
    configurable: true,
    writable: true,
  })
  assert.equal(Object.keys(snapshot).includes('__proto__'), true)
  const task = store.create({ kind: 'duty_round', trigger: 'manual', configSnapshot: snapshot })

  assert.deepEqual(task.config_snapshot, {
    keywords: ['rust'],
    perDay: 5,
    personaPrompt: '请保持简洁',
    nested: { safe: 'ok' },
  })
  assert.equal({}.polluted, undefined)

  const rawAfterCreate = readFileSync(join(home, 'tasks', `${task.task_id}.json`), 'utf8')
  for (const needle of [
    'sk-snapshot-secret-1', 'sk-snapshot-secret-2', 'snapshot-token-3', 'snapshot-refresh-4',
    'snapshot-password-5', 'snapshot-secret-6', 'bili-sessdata-7', 'bili-jct-8', 'bili-uid-9',
    'bili-cookie-10', 'snapshot-bearer-11', 'Private message body 12', 'Private message history 13',
    'Private transcript 14', 'Private conversation 15', 'Private text field 16', 'Private nested body 17',
    'nested-secret-18', 'polluted',
  ]) {
    assert.equal(rawAfterCreate.includes(needle), false, needle)
  }

  store.transition(task.task_id, 'running', { stage: 'searching' })
  const finished = store.transition(task.task_id, 'completed', {
    stage: 'writing_report',
    apiKey: 'sk-patch-secret-19',
    summary: '完成，使用 Bearer sk-live-token-20 和 api_key=sk-live-21',
    result: {
      reportRef: 'out/2026-11-07.md',
      usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15, token: 'usage-secret-22', messages: ['Private usage 23'] },
    },
    error: {
      code: 'provider_error',
      message: 'Authorization: Bearer sk-error-24 failed; SESSDATA=bili-err-25 token=err-token-26 password=err-pass-27 https://user:err-pass-28@example.com/x',
      stack: 'Error: secret stack 29',
      details: { apiKey: 'sk-error-detail-30' },
    },
  })
  assert.equal(finished.result.summary.includes('sk-live-token-20'), false)
  assert.equal(finished.result.summary.includes('sk-live-21'), false)
  assert.match(finished.result.summary, /\[REDACTED\]/)
  assert.deepEqual(finished.result.usage, { inputTokens: 10, outputTokens: 5, totalTokens: 15 })
  assert.deepEqual(Object.keys(finished.error).sort(), ['code', 'message'])
  assert.equal(finished.error.code, 'provider_error')
  for (const secret of ['sk-error-24', 'bili-err-25', 'err-token-26', 'err-pass-27', 'err-pass-28']) {
    assert.equal(finished.error.message.includes(secret), false, secret)
  }
  assert.match(finished.error.message, /REDACTED/)

  const rawAfterFinish = readFileSync(join(home, 'tasks', `${task.task_id}.json`), 'utf8')
  for (const needle of ['sk-patch-secret-19', 'sk-live-token-20', 'sk-live-21', 'usage-secret-22', 'Private usage 23', 'sk-error-24', 'bili-err-25', 'err-token-26', 'err-pass-27', 'err-pass-28', 'secret stack 29', 'sk-error-detail-30']) {
    assert.equal(rawAfterFinish.includes(needle), false, needle)
  }
})

// ───────────────────────── bounded result metadata ─────────────────────────

test('结果摘要、错误、报告引用与快照字段都有上限', (t) => {
  const { store } = setup(t)
  const deep = { l1: { l2: { l3: { l4: { l5: 'DeepSnapshotSentinel' } } } } }
  const many = Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`k${i}`, i]))
  const task = store.create({
    kind: 'duty_round',
    trigger: 'manual',
    configSnapshot: {
      long: 'x'.repeat(5000),
      deep,
      many,
      list: Array.from({ length: 100 }, (_, i) => i),
    },
  })
  assert.equal(task.config_snapshot.long.length, TASK_STORE_LIMITS.maxSnapshotStringChars)
  assert.equal(task.config_snapshot.list.length, TASK_STORE_LIMITS.maxSnapshotArray)
  assert.equal(Object.keys(task.config_snapshot.many).length, TASK_STORE_LIMITS.maxSnapshotKeys)
  assert.equal(JSON.stringify(task.config_snapshot).includes('DeepSnapshotSentinel'), false)

  const longSummary = `summary-${'s'.repeat(5000)}`
  const longMessage = `message-${'m'.repeat(5000)}`
  const longRef = `out/${'r'.repeat(500)}.md`
  store.transition(task.task_id, 'running')
  const done = store.transition(task.task_id, 'completed', {
    summary: longSummary,
    reportRef: longRef,
    usage: {
      inputTokens: 1,
      big: 'u'.repeat(1000),
      nested: { deep: { a: { b: { c: { DeepUsageSentinel: 'DeepUsageSentinel' } } } }, items: Array.from({ length: 100 }, (_, i) => i) },
    },
    error: { code: 'e'.repeat(200), message: longMessage },
  })
  assert.ok(done.result.summary.length <= TASK_STORE_LIMITS.maxSummaryChars)
  assert.ok(done.result.summary.startsWith('summary-'))
  assert.ok(done.result.report_ref.length <= TASK_STORE_LIMITS.maxReportRefChars)
  assert.ok(done.error.message.length <= TASK_STORE_LIMITS.maxErrorMessageChars)
  assert.ok(done.error.message.startsWith('message-'))
  assert.ok(done.error.code.length <= TASK_STORE_LIMITS.maxErrorCodeChars)
  assert.equal(done.result.usage.big.length, TASK_STORE_LIMITS.maxMetadataStringChars)
  assert.equal(done.result.usage.nested.items.length, TASK_STORE_LIMITS.maxMetadataArray)
  assert.equal(JSON.stringify(done.result.usage).includes('DeepUsageSentinel'), false)
  const serialized = JSON.stringify(done)
  assert.ok(serialized.length < 10000)
})

// ───────────────────────── list ordering / pagination ─────────────────────────

test('list 按创建时间倒序返回，支持 limit 与 task-id / 时间游标分页', (t) => {
  const { store, clock } = setup(t)
  const tasks = []
  for (let i = 0; i < 5; i++) {
    tasks.push(store.create({ ...baseCreate, trigger: 'manual' }))
    clock.advance(1000)
  }
  const ids = tasks.map((task) => task.task_id)

  assert.deepEqual(store.list().map((task) => task.task_id), [...ids].reverse())
  assert.deepEqual(store.list({ limit: 2 }).map((task) => task.task_id), [ids[4], ids[3]])
  assert.deepEqual(store.list({ limit: 2, before: ids[3] }).map((task) => task.task_id), [ids[2], ids[1]])
  assert.deepEqual(store.list({ limit: 2, before: ids[1] }).map((task) => task.task_id), [ids[0]])
  assert.deepEqual(store.list({ limit: 2, before: ids[0] }), [])
  assert.deepEqual(store.list({ limit: 0 }), [])

  // 时间游标：严格早于该时间
  assert.deepEqual(store.list({ before: tasks[3].created_at }).map((task) => task.task_id), [ids[2], ids[1], ids[0]])
  assert.deepEqual(store.list({ limit: 2, before: tasks[3].created_at }).map((task) => task.task_id), [ids[2], ids[1]])
})

test('list 的 limit / before 参数校验与最大值上限', (t) => {
  const { home } = tempHome(t)
  const clock = () => new Date(T0)
  const store = createTaskStore({ appHome: home, clock, idFactory: makeIds() })
  for (let i = 0; i < TASK_STORE_LIMITS.maxListLimit + 5; i++) {
    store.create({ ...baseCreate, configSnapshot: {} })
  }
  assert.equal(store.list().length, TASK_STORE_LIMITS.defaultListLimit)
  assert.equal(store.list({ limit: 1000 }).length, TASK_STORE_LIMITS.maxListLimit)
  assert.equal(store.list({ limit: TASK_STORE_LIMITS.maxListLimit + 50 }).length, TASK_STORE_LIMITS.maxListLimit)

  for (const limit of [-1, 1.5, '2', Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(() => store.list({ limit }), TypeError, String(limit))
  }
  for (const args of [null, [], 'x']) {
    assert.throws(() => store.list(args), TypeError, String(args))
  }
  for (const before of [42, true, [], {}]) {
    assert.throws(() => store.list({ before }), TypeError, String(before))
  }
  assert.equal(store.list({ limit: null }).length, TASK_STORE_LIMITS.defaultListLimit)
  assert.equal(store.list({ before: null }).length, TASK_STORE_LIMITS.defaultListLimit)
  assert.equal(store.list({ before: '' }).length, TASK_STORE_LIMITS.defaultListLimit)

  // 相同时间戳时用 task_id 倒序作为稳定次序
  const page1 = store.list({ limit: 3 })
  const page2 = store.list({ limit: 3, before: page1[2].task_id })
  assert.equal(new Set([...page1, ...page2].map((task) => task.task_id)).size, 6)
  assert.deepEqual(page2.map((task) => task.task_id), [
    `00000000-0000-4000-8000-${String(TASK_STORE_LIMITS.maxListLimit + 2).padStart(12, '0')}`,
    `00000000-0000-4000-8000-${String(TASK_STORE_LIMITS.maxListLimit + 1).padStart(12, '0')}`,
    `00000000-0000-4000-8000-${String(TASK_STORE_LIMITS.maxListLimit).padStart(12, '0')}`,
  ])
})

// ───────────────────────── atomic persistence ─────────────────────────

test('写入失败时原记录保持不变、不遗留临时文件', { skip: process.platform === 'win32' || (typeof process.getuid === 'function' && process.getuid() === 0) }, (t) => {
  const { home, store, clock } = setup(t)
  const task = store.create(baseCreate)
  store.transition(task.task_id, 'running')
  const before = readFileSync(join(home, 'tasks', `${task.task_id}.json`), 'utf8')
  const tasksDir = join(home, 'tasks')

  chmodSync(tasksDir, 0o555)
  t.after(() => {
    try { chmodSync(tasksDir, 0o755) } catch { /* 已清理 */ }
  })
  clock.advance()
  assert.throws(() => store.transition(task.task_id, 'completed', { summary: '不应落盘' }))
  chmodSync(tasksDir, 0o755)

  assert.equal(readFileSync(join(tasksDir, `${task.task_id}.json`), 'utf8'), before)
  assert.deepEqual(readdirSync(tasksDir), [`${task.task_id}.json`])
  assert.equal(store.get(task.task_id).state, 'running')
})

test('多个 store 实例共享同一 appHome：递增创建与分页一致', (t) => {
  const { home, clock } = setup(t)
  const idFactory = makeIds()
  const a = createTaskStore({ appHome: home, clock, idFactory })
  const b = createTaskStore({ appHome: home, clock, idFactory })
  const t1 = a.create(baseCreate)
  const t2 = b.create(baseCreate)
  clock.advance()
  const t3 = a.create(baseCreate)
  assert.equal(a.get(t2.task_id).kind, 'duty_round')
  assert.equal(b.get(t3.task_id).kind, 'duty_round')
  assert.equal(b.list().length, 3)
  assert.equal(t1.task_id === t2.task_id || t2.task_id === t3.task_id || t1.task_id === t3.task_id, false)
})

test('clock 可注入 Date 函数、时间戳数字与 ISO 字符串，非法时钟报错', (t) => {
  const { home } = tempHome(t)
  const idFactory = makeIds()
  const numeric = createTaskStore({ appHome: home, clock: () => T0, idFactory })
  const task = numeric.create(baseCreate)
  assert.equal(task.created_at, new Date(T0).toISOString())

  const isoStore = createTaskStore({ appHome: home, clock: '2026-11-07T13:00:00.000Z', idFactory })
  const isoTask = isoStore.create(baseCreate)
  assert.equal(isoTask.created_at, '2026-11-07T13:00:00.000Z')

  const badStore = createTaskStore({ appHome: home, clock: () => 'not-a-date', idFactory })
  assert.throws(() => badStore.create(baseCreate), /clock/)
})
