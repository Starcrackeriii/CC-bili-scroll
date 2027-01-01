import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createAutomationService } from '../lib/automation-service.mjs'
import { createDutyAgent } from '../lib/duty-agent.mjs'
import { createStateStore } from '../lib/state-store.mjs'
import { createTaskStore } from '../lib/task-store.mjs'
import { dayKey, WINDOWS, inWindow } from '../lib/state.mjs'

const MONDAY_NOON = '2026-11-09T04:00:00.000Z' // 北京时间周一 12:00
const MONDAY_OFFPEAK = '2026-11-09T03:00:00.000Z' // 北京时间周一 11:00
const SATURDAY_MORNING = '2026-11-07T01:30:00.000Z' // 北京时间周六 09:30（工作日是高峰）

function baseConfig(overrides = {}) {
  return {
    peakValley: true,
    noon: true,
    night: true,
    perDay: 5,
    manualMax: 3,
    manualCooldownMin: 3,
    reportLevel: 'full',
    dmWatch: false,
    dmWatchMinutes: 1,
    dmReplyPerDay: 0,
    dmMode: 'only',
    dmOwnerUid: 0,
    dmUid: 0,
    autoComment: false,
    transcribe: false,
    runTimeoutMinutes: 20,
    ...overrides,
  }
}

function makeFakeTimers() {
  let nextId = 1
  const intervals = new Map()
  const timeouts = new Map()
  const api = {
    setInterval(fn, ms) {
      const handle = { id: nextId++, fn, ms, cleared: false, unrefed: false, unref() { this.unrefed = true } }
      intervals.set(handle.id, handle)
      return handle
    },
    clearInterval(handle) {
      const id = handle && typeof handle === 'object' ? handle.id : handle
      const found = intervals.get(id)
      if (found) found.cleared = true
      intervals.delete(id)
    },
    setTimeout(fn, ms) {
      const handle = { id: nextId++, fn, ms, cleared: false, unrefed: false, unref() { this.unrefed = true } }
      timeouts.set(handle.id, handle)
      return handle
    },
    clearTimeout(handle) {
      const id = handle && typeof handle === 'object' ? handle.id : handle
      const found = timeouts.get(id)
      if (found) found.cleared = true
      timeouts.delete(id)
    },
  }
  return { api, intervals, timeouts }
}

function makeWorld(options = {}) {
  const appHome = mkdtempSync(join(tmpdir(), 'automation-service-test-'))
  const time = {
    ms: Date.parse(options.now || MONDAY_NOON),
    set(iso) { this.ms = Date.parse(iso) },
    advance(ms) { this.ms += ms },
    iso() { return new Date(this.ms).toISOString() },
    day() { return dayKey(new Date(this.ms)) },
  }
  const clock = () => new Date(time.ms)
  let idCounter = 0
  const taskStore = createTaskStore({
    appHome,
    clock,
    idFactory: () => `00000000-0000-4000-8000-${String(++idCounter).padStart(12, '0')}`,
  })
  const stateStore = createStateStore({ appHome, clock })
  const configState = {
    current: baseConfig(options.cfg),
    reads: 0,
    throwing: false,
  }
  const configStore = {
    get() {
      configState.reads++
      if (configState.throwing) throw new Error('config read failed: secret-config-value')
      return { ...configState.current }
    },
    refresh() {},
  }
  const dutyCalls = []
  const dmCalls = []
  const dutyAgent = {
    async runDuty(input) {
      dutyCalls.push(input)
      if (options.dutyImpl) return options.dutyImpl(input, world)
      if (configState.current.reportLevel !== 'off') {
        stateStore.appendReport({ day: time.day(), text: '（本轮值班已完成）' })
      }
      return { state: 'completed', summary: '值班轮已完成', error: null, taskId: input.taskId }
    },
    async runDmReply(input) {
      dmCalls.push(input)
      if (options.replyImpl) return options.replyImpl(input, world)
      return { state: 'completed', summary: '私信回复已完成', error: null, taskId: input.taskId, replySent: true }
    },
  }
  const dmState = {
    cred: { sessdata: 'SESSDATA_SECRET', bili_jct: 'JCT_SECRET', buvid3: 'BUVID3', dedeuserid: 1001 },
    credentialAvailable: true,
    myUidValue: 1001,
    sessions: [],
    messages: {},
    listCalls: [],
    fetchCalls: [],
    listImpl: null,
    fetchImpl: null,
  }
  const fakeDmService = {
    loadCredential: () => (dmState.credentialAvailable ? dmState.cred : null),
    myUid: (cred) => Number(cred?.dedeuserid) || Number(dmState.myUidValue) || 0,
    listSessions: async (cred, signal) => {
      dmState.listCalls.push(cred)
      if (dmState.listImpl) return dmState.listImpl(cred, signal)
      return dmState.sessions.map((s) => ({ ...s }))
    },
    fetchMsgs: async (cred, uid, size, signal) => {
      dmState.fetchCalls.push({ uid, size })
      if (dmState.fetchImpl) return dmState.fetchImpl(uid, size, signal)
      return (dmState.messages[uid] ?? []).map((m) => ({ ...m }))
    },
  }
  const lockState = { acquired: options.lockAvailable !== false, acquireCalls: 0, releases: 0, badReleases: 0, owner: { pid: 4242, startedAt: 1 } }
  const lockHandle = {
    acquire: () => {
      lockState.acquireCalls++
      if (!lockState.acquired) {
        return { acquired: false, release: () => { lockState.badReleases++; return false }, owner: { pid: 9999, startedAt: 1 } }
      }
      return {
        acquired: true,
        release: () => { lockState.releases++; return true },
        owner: { ...lockState.owner },
      }
    },
  }
  const dmService = options.dmService === null ? undefined : (options.dmService ?? fakeDmService)
  const serviceOptions = options.serviceOptions ?? {}

  function buildService(extra = {}) {
    const timers = makeFakeTimers()
    const service = createAutomationService({
      appHome,
      configStore,
      stateStore,
      taskStore,
      dutyAgent,
      ...(dmService === undefined ? {} : { dmService }),
      clock,
      timers: timers.api,
      lock: lockHandle,
      ...serviceOptions,
      ...extra,
    })
    return { service, timers }
  }

  const built = buildService()
  const world = {
    appHome,
    time,
    clock,
    stateStore,
    taskStore,
    configStore,
    configState,
    dutyAgent,
    dutyCalls,
    dmCalls,
    dmState,
    fakeDmService,
    lockState,
    service: built.service,
    timers: built.timers,
    buildService,
    setConfig(patch) { configState.current = { ...configState.current, ...patch } },
    taskList() { return taskStore.list({ limit: 100 }) },
    writeLegacy(name, value) { writeFileSync(join(appHome, name), JSON.stringify(value, null, 2), 'utf8') },
    readLegacy(name) { return readFileSync(join(appHome, name), 'utf8') },
    cleanup() { rmSync(appHome, { recursive: true, force: true }) },
  }
  return world
}

async function waitFor(predicate, { attempts = 200, delayMs = 0 } = {}) {
  for (let i = 0; i < attempts; i++) {
    if (predicate()) return true
    await new Promise((resolve) => setTimeout(resolve, delayMs))
  }
  return false
}

async function withWorld(options, fn) {
  const world = makeWorld(options)
  try {
    return await fn(world)
  } finally {
    try { await world.service.stop({ reason: 'test cleanup' }) } catch { /* already stopped */ }
    world.cleanup()
  }
}

// ───────────────────────── 窗口 / 配额 / 调度 ─────────────────────────

test('outside Beijing peak window does nothing and records a truthful reason', async () => {
  await withWorld({ now: MONDAY_OFFPEAK }, async (world) => {
    const out = await world.service.tick()
    assert.equal(out.action, 'skipped')
    assert.equal(out.reason, 'outside_window')
    assert.equal(world.dutyCalls.length, 0)
    const status = world.service.getStatus()
    assert.equal(status.lastTick.reason, 'outside_window')
  })
})

test('window start and end boundaries follow the Beijing peak-valley rule', async () => {
  const cases = [
    ['2026-11-09T03:59:00.000Z', 'outside_window'], // 周一 11:59 北京
    ['2026-11-09T04:00:00.000Z', 'ran'], // 周一 12:00 北京（午后谷时开始）
    ['2026-11-09T05:59:00.000Z', 'ran'], // 周一 13:59 北京
    ['2026-11-09T06:00:00.000Z', 'outside_window'], // 周一 14:00 北京（高峰开始）
    ['2026-11-09T09:59:00.000Z', 'outside_window'], // 周一 17:59 北京
    ['2026-11-09T10:00:00.000Z', 'ran'], // 周一 18:00 北京（夜间谷时开始）
    ['2026-11-09T00:59:00.000Z', 'ran'], // 周一 08:59 北京（跨零点窗口末尾）
    ['2026-11-09T01:00:00.000Z', 'outside_window'], // 周一 09:00 北京（高峰开始）
  ]
  for (const [iso, expected] of cases) {
    await withWorld({ now: iso }, async (world) => {
      const out = await world.service.tick()
      assert.equal(out.action, expected === 'ran' ? 'ran' : 'skipped', `${iso} -> ${out.reason}`)
      if (expected !== 'ran') assert.equal(out.reason, expected, iso)
      await world.service.waitForIdle()
      assert.equal(world.dutyCalls.length, expected === 'ran' ? 1 : 0, iso)
    })
  }
})

test('weekends are valley all day while weekdays are peak during 9-12 and 14-18', async () => {
  await withWorld({ now: SATURDAY_MORNING }, async (world) => {
    const out = await world.service.tick()
    assert.equal(out.action, 'ran')
    assert.equal(world.dutyCalls.length, 1)
    assert.equal(world.dutyCalls[0].trigger, 'auto')
    await world.service.waitForIdle()
    const task = world.taskStore.get(out.taskId)
    assert.equal(task.kind, 'duty_round')
    assert.equal(task.trigger, 'auto')
    assert.equal(task.state, 'completed')
    assert.equal(world.service.getStatus().lastRun.taskId, out.taskId)
  })
  await withWorld({ now: '2026-11-09T04:00:00.000Z' }, async (world) => {
    const out = await world.service.tick()
    assert.equal(out.action, 'ran')
    await world.service.waitForIdle()
  })
})

test('peakValley and per-window switches are honoured and refreshes apply on the next tick', async () => {
  await withWorld({ now: MONDAY_NOON, cfg: { peakValley: false } }, async (world) => {
    let out = await world.service.tick()
    assert.equal(out.action, 'skipped')
    assert.equal(out.reason, 'peak_valley_off')
    assert.equal(world.dutyCalls.length, 0)
    world.setConfig({ peakValley: true })
    out = await world.service.tick()
    assert.equal(out.action, 'ran')
    await world.service.waitForIdle()
    assert.equal(world.dutyCalls.length, 1)
  })

  await withWorld({ now: MONDAY_NOON, cfg: { noon: false } }, async (world) => {
    let out = await world.service.tick()
    assert.equal(out.action, 'skipped')
    assert.equal(out.reason, 'window_disabled')
    assert.equal(world.dutyCalls.length, 0)
    world.setConfig({ noon: true })
    out = await world.service.tick()
    assert.equal(out.action, 'ran')
    assert.equal(out.window, 'noon')
    await world.service.waitForIdle()
  })

  await withWorld({ now: '2026-11-09T10:00:00.000Z', cfg: { night: false } }, async (world) => {
    const out = await world.service.tick()
    assert.equal(out.action, 'skipped')
    assert.equal(out.reason, 'window_disabled')
    assert.equal(world.dutyCalls.length, 0)
  })
})

test('each window runs at most once per day and resets on the next day', async () => {
  await withWorld({ now: MONDAY_NOON }, async (world) => {
    let out = await world.service.tick()
    assert.equal(out.action, 'ran')
    assert.equal(out.window, 'noon')
    await world.service.waitForIdle()

    world.time.set('2026-11-09T04:30:00.000Z')
    out = await world.service.tick()
    assert.equal(out.action, 'skipped')
    assert.equal(out.reason, 'already_ran_window')
    assert.equal(world.dutyCalls.length, 1)

    world.time.set('2026-11-09T10:00:00.000Z') // 18:00 北京 -> night window
    out = await world.service.tick()
    assert.equal(out.action, 'ran')
    assert.equal(out.window, 'night')
    await world.service.waitForIdle()
    assert.equal(world.dutyCalls.length, 2)

    world.time.set('2026-11-09T10:30:00.000Z')
    out = await world.service.tick()
    assert.equal(out.reason, 'already_ran_window')
    assert.equal(world.dutyCalls.length, 2)

    world.time.set('2026-11-10T04:00:00.000Z') // 周二 12:00 北京
    out = await world.service.tick()
    assert.equal(out.action, 'ran')
    assert.equal(out.window, 'noon')
    await world.service.waitForIdle()
    assert.equal(world.dutyCalls.length, 3)
  })
})

test('failed automatic round does not consume the window; next tick retries and success marks it', async () => {
  let attempts = 0
  await withWorld({
    now: MONDAY_NOON,
    dutyImpl: async (input, world) => {
      attempts++
      if (attempts === 1) {
        return { state: 'failed', summary: null, error: { code: 'provider_http_error', message: 'boom' }, taskId: input.taskId }
      }
      world.stateStore.appendReport({ day: world.time.day(), text: '（重试成功的一轮）' })
      return { state: 'completed', summary: 'ok', error: null, taskId: input.taskId }
    },
  }, async (world) => {
    const key = `${world.time.day()}:noon`
    let out = await world.service.tick()
    assert.equal(out.action, 'ran')
    await world.service.waitForIdle()
    assert.equal(world.dutyCalls.length, 1)

    let auto = world.stateStore.readState().automation
    assert.notEqual(auto.windows?.[key], true, 'failed round must not mark the window as used')
    assert.equal(auto.windowTries?.[key], 1)

    out = await world.service.tick()
    assert.equal(out.action, 'ran')
    assert.equal(out.window, 'noon')
    await world.service.waitForIdle()
    assert.equal(world.dutyCalls.length, 2)

    auto = world.stateStore.readState().automation
    assert.equal(auto.windows?.[key], true, 'completed round marks the window as used')
    assert.equal(auto.windowTries?.[key], undefined)

    out = await world.service.tick()
    assert.equal(out.action, 'skipped')
    assert.equal(out.reason, 'already_ran_window')
    assert.equal(world.dutyCalls.length, 2)
  })
})

test('completed automatic round that produces no report does not consume the window', async () => {
  let attempts = 0
  await withWorld({
    now: MONDAY_NOON,
    dutyImpl: async (input, world) => {
      attempts++
      if (attempts >= 3) world.stateStore.appendReport({ day: world.time.day(), text: '（第三轮写出了报告）' })
      return { state: 'completed', summary: 'done', error: null, taskId: input.taskId }
    },
  }, async (world) => {
    const key = `${world.time.day()}:noon`
    let out = await world.service.tick()
    await world.service.waitForIdle()
    let auto = world.stateStore.readState().automation
    assert.notEqual(auto.windows?.[key], true)
    assert.equal(auto.windowTries?.[key], 1)

    out = await world.service.tick()
    await world.service.waitForIdle()
    auto = world.stateStore.readState().automation
    assert.notEqual(auto.windows?.[key], true)
    assert.equal(auto.windowTries?.[key], 2)

    // 第三轮才真的写出报告
    out = await world.service.tick()
    await world.service.waitForIdle()
    assert.equal(out.action, 'ran')
    auto = world.stateStore.readState().automation
    assert.equal(auto.windows?.[key], true)
    assert.equal(auto.windowTries?.[key], undefined)
  })
})

test('automatic round gives up after three failed attempts in the same window', async () => {
  await withWorld({
    now: MONDAY_NOON,
    dutyImpl: async (input) => ({
      state: 'failed', summary: null, error: { code: 'provider_http_error', message: 'boom' }, taskId: input.taskId,
    }),
  }, async (world) => {
    const key = `${world.time.day()}:noon`
    for (let i = 0; i < 3; i++) {
      const out = await world.service.tick()
      assert.equal(out.action, 'ran', `attempt ${i + 1}`)
      await world.service.waitForIdle()
    }
    assert.equal(world.dutyCalls.length, 3)
    const auto = world.stateStore.readState().automation
    assert.equal(auto.windowTries?.[key], 3)
    assert.equal(auto.windows?.[key], true, 'window is closed after MAX_WINDOW_TRIES failures')

    const out = await world.service.tick()
    assert.equal(out.action, 'skipped')
    assert.equal(out.reason, 'already_ran_window')
    assert.equal(world.dutyCalls.length, 3)
  })
})

test('auto scheduling skips without consuming the window when the provider is not configured', async () => {
  let providerReady = false
  await withWorld({
    now: MONDAY_NOON,
    serviceOptions: { providerReady: () => providerReady },
  }, async (world) => {
    let out = await world.service.tick()
    assert.equal(out.action, 'skipped')
    assert.equal(out.reason, 'provider_unconfigured')
    assert.equal(world.dutyCalls.length, 0)
    assert.equal(world.taskList().length, 0)
    assert.equal(world.stateStore.readState().automation, undefined)

    providerReady = true
    out = await world.service.tick()
    assert.equal(out.action, 'ran')
    assert.equal(out.window, 'noon')
    await world.service.waitForIdle()
    assert.equal(world.dutyCalls.length, 1)
  })
})

test('night window runs only once across local midnight and a later night window can still run', async () => {
  // 本地 2026-11-10 00:00（周二凌晨）；选本地零点前后仍在同一个北京夜间窗口内的两个时刻。
  const localMidnight = new Date(2026, 10, 10, 0, 0, 0).getTime()
  const t1 = localMidnight - 30 * 60_000
  const t2 = localMidnight + 5 * 60_000
  if (!inWindow(new Date(t1), WINDOWS.night) || !inWindow(new Date(t2), WINDOWS.night)) {
    // 少数本地时区里本地零点不在北京夜间窗口内（该时区不存在跨零点双跑问题）
    return
  }
  await withWorld({ now: new Date(t1).toISOString() }, async (world) => {
    let out = await world.service.tick()
    assert.equal(out.action, 'ran')
    assert.equal(out.window, 'night')
    await world.service.waitForIdle()
    assert.equal(world.dutyCalls.length, 1)
    const key = `${dayKey(new Date(t1))}:night`
    assert.equal(world.stateStore.readState().automation.windows[key], true)

    world.time.set(new Date(t2).toISOString()) // 跨过本地零点，但仍在同一个 18:00–09:00 北京窗口
    assert.notEqual(dayKey(new Date(t1)), dayKey(new Date(t2)))
    out = await world.service.tick()
    assert.equal(out.action, 'skipped')
    assert.equal(out.reason, 'already_ran_window')
    await world.service.waitForIdle()
    assert.equal(world.dutyCalls.length, 1)

    // 下一个夜间窗口（次日 18:00 起步的那个）仍可再跑一次
    const nextNight = t2 + 24 * 60 * 60_000
    world.time.set(new Date(nextNight).toISOString())
    out = await world.service.tick()
    assert.equal(out.action, 'ran')
    assert.equal(out.window, 'night')
    await world.service.waitForIdle()
    assert.equal(world.dutyCalls.length, 2)
  })
})

test('daily quota stops auto rounds when report picks or persisted picks reach perDay', async () => {
  await withWorld({ now: MONDAY_NOON, cfg: { perDay: 2 } }, async (world) => {
    world.stateStore.appendReport({
      day: world.time.day(),
      text: '### BV1aaaaaaaaa\n第一条\n\n### BV1bbbbbbbbb\n第二条\n',
    })
    const out = await world.service.tick()
    assert.equal(out.action, 'skipped')
    assert.equal(out.reason, 'quota_reached')
    assert.equal(world.dutyCalls.length, 0)
  })

  await withWorld({ now: MONDAY_NOON, cfg: { perDay: 2 } }, async (world) => {
    world.stateStore.patchState({
      automation: { day: world.time.day(), picked: 2, count: 1, manualExtra: 0, windows: {} },
    })
    const out = await world.service.tick()
    assert.equal(out.action, 'skipped')
    assert.equal(out.reason, 'quota_reached')
    assert.equal(world.dutyCalls.length, 0)
  })
})

test('auto rounds split perDay into per-window targets: first floor(n/m), last floor(n/m)+remainder', async () => {
  await withWorld({ now: MONDAY_NOON, cfg: { perDay: 11 } }, async (world) => {
    const calls = []
    world.dutyAgent.runDuty = async (input) => {
      calls.push(input)
      world.dutyCalls.push(input)
      world.stateStore.appendReport({ day: world.time.day(), text: `### BV1aaaaaaaaa\nround ${calls.length}\n` })
      return { state: 'completed', summary: 'ok', error: null, taskId: input.taskId }
    }
    let out = await world.service.tick()
    assert.equal(out.action, 'ran')
    assert.equal(out.window, 'noon')
    await world.service.waitForIdle()
    assert.equal(calls[0].roundIndex, 1)
    assert.equal(calls[0].roundTotal, 2)
    assert.equal(calls[0].roundTarget, 5)

    world.time.set('2026-11-09T10:05:00.000Z')
    out = await world.service.tick()
    assert.equal(out.action, 'ran')
    assert.equal(out.window, 'night')
    await world.service.waitForIdle()
    assert.equal(calls[1].roundIndex, 2)
    assert.equal(calls[1].roundTotal, 2)
    assert.equal(calls[1].roundTarget, 6)
  })
})

test('reportLevel off allows only one automatic round per day and counts seen picks for quota', async () => {
  await withWorld({ now: MONDAY_NOON, cfg: { reportLevel: 'off', perDay: 5 } }, async (world) => {
    let out = await world.service.tick()
    assert.equal(out.action, 'ran')
    await world.service.waitForIdle()

    world.time.set('2026-11-09T10:00:00.000Z') // 夜间窗口，但今天已跑过
    out = await world.service.tick()
    assert.equal(out.action, 'skipped')
    assert.equal(out.reason, 'report_off_once_done')
    assert.equal(world.dutyCalls.length, 1)
  })

  await withWorld({ now: MONDAY_NOON, cfg: { reportLevel: 'off', perDay: 2 } }, async (world) => {
    const day = world.time.day()
    world.stateStore.appendSeen({ day, bvid: 'BV1ccccccccc', title: 'a', up: 'u', status: '挑了' })
    world.stateStore.appendSeen({ day, bvid: 'BV1ddddddddd', title: 'b', up: 'u', status: '挑了' })
    const out = await world.service.tick()
    assert.equal(out.action, 'skipped')
    assert.equal(out.reason, 'quota_reached')
    assert.equal(world.dutyCalls.length, 0)
  })
})

test('manual rounds respect manualCooldownMin, refresh config and are extra to auto quota', async () => {
  await withWorld({ now: MONDAY_OFFPEAK, cfg: { peakValley: false, perDay: 1, manualCooldownMin: 5 } }, async (world) => {
    let out = await world.service.tick({ trigger: 'manual' })
    assert.equal(out.action, 'ran')
    assert.equal(out.trigger, 'manual')
    assert.equal(world.dutyCalls[0].trigger, 'manual')
    await world.service.waitForIdle()
    assert.equal(world.taskStore.get(out.taskId).trigger, 'manual')
    assert.equal(world.stateStore.readState().automation.lastManualAt, world.time.ms)

    out = await world.service.tick({ trigger: 'manual' })
    assert.equal(out.action, 'skipped')
    assert.equal(out.reason, 'manual_cooldown')
    assert.equal(world.dutyCalls.length, 1)

    world.time.advance(4 * 60_000)
    out = await world.service.tick({ trigger: 'manual' })
    assert.equal(out.reason, 'manual_cooldown')

    world.setConfig({ manualCooldownMin: 1 })
    out = await world.service.tick({ trigger: 'manual' })
    assert.equal(out.action, 'ran')
    await world.service.waitForIdle()
    assert.equal(world.dutyCalls.length, 2)

    world.time.advance(60_000)
    out = await world.service.tick({ trigger: 'manual' })
    assert.equal(out.action, 'ran')
    await world.service.waitForIdle()
    assert.equal(world.dutyCalls.length, 3)
  })
})

test('manual round picks are accounted as manualExtra and do not consume the automatic quota', async () => {
  await withWorld({ now: MONDAY_OFFPEAK, cfg: { perDay: 2, manualCooldownMin: 0 } }, async (world) => {
    world.setConfig({ peakValley: false })
    // 手动轮里写一条挑中记录（报告是事实来源）
    world.dutyAgent.runDuty = async (input) => {
      world.dutyCalls.push(input)
      world.stateStore.appendReport({ day: world.time.day(), text: '### BV1eeeeeeeee\n手动多挑的一条\n' })
      return { state: 'completed', summary: 'done', error: null, taskId: input.taskId }
    }
    let out = await world.service.tick({ trigger: 'manual' })
    assert.equal(out.action, 'ran')
    await world.service.waitForIdle()
    let st = world.stateStore.readState().automation
    assert.equal(st.picked, 1)
    assert.equal(st.manualExtra, 1)

    world.setConfig({ peakValley: true })
    world.time.set(MONDAY_NOON)
    world.dutyAgent.runDuty = async (input) => {
      world.dutyCalls.push(input)
      return { state: 'completed', summary: 'done', error: null, taskId: input.taskId }
    }
    out = await world.service.tick()
    assert.equal(out.action, 'ran')
    assert.equal(out.window, 'noon')
    await world.service.waitForIdle()
    assert.equal(world.dutyCalls.length, 2)
    st = world.stateStore.readState().automation
    assert.equal(st.manualExtra, 1)
  })
})

test('fresh run locks block auto rounds and stale or dead locks recover', async () => {
  await withWorld({ now: MONDAY_NOON }, async (world) => {
    world.stateStore.patchState({
      automationRunLock: { pid: process.ppid, startedAt: world.time.ms, token: 'other', reason: 'auto', taskId: null },
    })
    let out = await world.service.tick()
    assert.equal(out.action, 'skipped')
    assert.equal(out.reason, 'run_busy')
    assert.equal(world.dutyCalls.length, 0)

    world.time.advance(11 * 60_000) // 超过 10 分钟 TTL，仍在北京时间 12:11 谷时窗口
    out = await world.service.tick()
    assert.equal(out.action, 'ran')
    await world.service.waitForIdle()
    assert.equal(world.dutyCalls.length, 1)
    assert.equal(world.stateStore.readState().automationRunLock, null)
  })

  await withWorld({ now: MONDAY_NOON }, async (world) => {
    world.stateStore.patchState({
      automationRunLock: { pid: 2 ** 31 - 1, startedAt: world.time.ms, token: 'dead', reason: 'auto', taskId: null },
    })
    const out = await world.service.tick()
    assert.equal(out.action, 'ran')
    await world.service.waitForIdle()
    assert.equal(world.dutyCalls.length, 1)
  })

  await withWorld({ now: MONDAY_NOON }, async (world) => {
    world.writeLegacy('run-lock.json', { pid: process.ppid, ts: world.time.ms, why: 'legacy' })
    let out = await world.service.tick()
    assert.equal(out.reason, 'run_busy')
    assert.equal(world.dutyCalls.length, 0)
    world.writeLegacy('run-lock.json', { pid: process.ppid, ts: world.time.ms - 11 * 60_000, why: 'legacy' })
    out = await world.service.tick()
    assert.equal(out.action, 'ran')
    await world.service.waitForIdle()
    assert.equal(world.dutyCalls.length, 1)
  })
})

test('active duty work prevents duplicate concurrent runs', async () => {
  await withWorld({ now: MONDAY_NOON }, async (world) => {
    let release
    world.dutyAgent.runDuty = async (input) => {
      world.dutyCalls.push(input)
      await new Promise((resolve) => { release = resolve })
      return { state: 'completed', summary: 'done', error: null, taskId: input.taskId }
    }
    const first = await world.service.tick()
    assert.equal(first.action, 'ran')
    const manual = await world.service.tick({ trigger: 'manual' })
    assert.equal(manual.action, 'skipped')
    assert.equal(manual.reason, 'run_busy')
    assert.equal(world.dutyCalls.length, 1)
    release()
    await world.service.waitForIdle()
  })
})

test('stop aborts active work, persists a cancelled task, clears timers and releases the lock idempotently', async () => {
  await withWorld({ now: MONDAY_NOON, serviceOptions: { stopTimeoutMs: 500 } }, async (world) => {
    let sawSignal = null
    world.dutyAgent.runDuty = async (input) => {
      world.dutyCalls.push(input)
      sawSignal = input.signal
      await new Promise((resolve) => {
        input.signal.addEventListener('abort', () => resolve({ state: 'completed', summary: 'should not stand', error: null, taskId: input.taskId }))
      })
      return { state: 'completed', summary: 'should not stand', error: null, taskId: input.taskId }
    }
    await world.service.start()
    const out = await world.service.tick()
    assert.equal(out.action, 'ran')
    assert.ok(world.timers.intervals.size >= 1)

    const timerFn = [...world.timers.intervals.values()][0].fn
    await world.service.stop({ reason: 'shutdown' })
    assert.equal(sawSignal.aborted, true)
    const task = world.taskStore.get(out.taskId)
    assert.equal(task.state, 'cancelled')
    assert.equal(task.state === 'completed', false)
    assert.equal(task.error.code, 'stopped')
    assert.match(task.error.message, /shutdown/)
    assert.equal(world.timers.intervals.size, 0)
    assert.equal(world.lockState.releases, 1)
    const status = world.service.getStatus()
    assert.equal(status.running, false)
    assert.equal(status.state, 'stopped')
    assert.equal(status.lockAcquired, false)
    assert.equal(status.timers.scheduler, false)
    assert.equal(status.timers.dm, false)

    // 幂等；停止后不再产生新工作
    await world.service.stop({ reason: 'again' })
    assert.equal(world.lockState.releases, 1)
    await timerFn()
    const after = await world.service.tick()
    assert.equal(after.action, 'skipped')
    assert.equal(after.reason, 'stopped')
    assert.equal(world.dutyCalls.length, 1)
  })
})

test('startManualRound shares active work and the run lock with auto scheduling and drains on stop', async () => {
  await withWorld({ now: MONDAY_NOON, serviceOptions: { stopTimeoutMs: 500 } }, async (world) => {
    let sawSignal = null
    world.dutyAgent.runDuty = async (input) => {
      world.dutyCalls.push(input)
      sawSignal = input.signal
      await new Promise((resolve) => {
        input.signal.addEventListener('abort', () => resolve({ state: 'completed', summary: 'should not stand', error: null, taskId: input.taskId }))
      })
      return { state: 'completed', summary: 'should not stand', error: null, taskId: input.taskId }
    }
    await world.service.start()

    const manual = await world.service.startManualRound()
    assert.equal(manual.action, 'ran')
    assert.equal(manual.trigger, 'manual')
    assert.ok(manual.taskId)
    assert.equal(world.dutyCalls.length, 1)
    assert.equal(world.dutyCalls[0].trigger, 'manual')
    assert.ok(world.stateStore.readState().automationRunLock?.taskId === manual.taskId)

    // A second manual start and an automatic tick while the manual round is active must both be refused.
    const second = await world.service.startManualRound()
    assert.equal(second.action, 'skipped')
    assert.equal(second.reason, 'run_busy')
    assert.equal(second.activeTaskId, manual.taskId)
    const auto = await world.service.tick()
    assert.equal(auto.action, 'skipped')
    assert.equal(auto.reason, 'run_busy')
    assert.equal(world.dutyCalls.length, 1)
    assert.equal(world.taskList().filter((task) => task.kind === 'duty_round').length, 1)

    await world.service.stop({ reason: 'shutdown' })
    assert.equal(sawSignal.aborted, true)
    const task = world.taskStore.get(manual.taskId)
    assert.equal(task.state, 'cancelled')
    assert.equal(task.error.code, 'stopped')
    const after = await world.service.startManualRound()
    assert.equal(after.action, 'skipped')
    assert.equal(after.reason, 'stopped')
    assert.equal(world.dutyCalls.length, 1)
  })
})

test('start acquires the service lock, arms unref timers, and a denied lock starts nothing', async () => {
  await withWorld({ now: MONDAY_OFFPEAK, cfg: { dmWatchMinutes: 5 } }, async (world) => {
    await world.service.start()
    let status = world.service.getStatus()
    assert.equal(status.running, true)
    assert.equal(status.lockAcquired, true)
    assert.equal(world.lockState.acquireCalls, 1)
    assert.equal(world.timers.intervals.size, 2)
    const ms = [...world.timers.intervals.values()].map((h) => h.ms).sort((a, b) => a - b)
    assert.deepEqual(ms, [60_000, 5 * 60_000])
    for (const handle of world.timers.intervals.values()) assert.equal(handle.unrefed, true)
    await world.service.stop({ reason: 'done' })
    status = world.service.getStatus()
    assert.equal(status.timers.scheduler, false)
    assert.equal(status.timers.dm, false)
  })

  await withWorld({ now: MONDAY_OFFPEAK, lockAvailable: false }, async (world) => {
    await world.service.start()
    const status = world.service.getStatus()
    assert.equal(status.running, false)
    assert.equal(status.lockAcquired, false)
    assert.equal(status.state, 'lock_not_acquired')
    assert.equal(status.lockReason, 'service_lock_not_acquired')
    assert.equal(world.timers.intervals.size, 0)
    const out = await world.service.tick()
    assert.equal(out.action, 'skipped')
    assert.equal(out.reason, 'lock_not_acquired')
    assert.equal(world.dutyCalls.length, 0)
    await world.service.stop({ reason: 'cleanup' })
    assert.equal(world.lockState.releases, 0)
    assert.equal(world.lockState.badReleases, 0)
  })
})

test('timer callbacks catch errors and re-arm the DM timer when dmWatchMinutes changes', async () => {
  await withWorld({ now: MONDAY_OFFPEAK, cfg: { dmWatch: false, dmWatchMinutes: 1 } }, async (world) => {
    await world.service.start()
    const scheduler = [...world.timers.intervals.values()].find((h) => h.ms === 60_000)
    assert.ok(scheduler)
    world.configState.throwing = true
    await scheduler.fn() // 不得抛异常
    const status = world.service.getStatus()
    assert.ok(status.lastError)
    assert.equal(status.lastError.scope, 'config')
    assert.doesNotMatch(JSON.stringify(status), /secret-config-value/)

    world.configState.throwing = false
    world.setConfig({ dmWatchMinutes: 5 })
    await world.service.tick()
    const dmTimers = [...world.timers.intervals.values()].filter((h) => h.ms === 5 * 60_000)
    assert.equal(dmTimers.length, 1)
    assert.equal([...world.timers.intervals.values()].some((h) => h.ms === 60_000), true)
    assert.equal(world.timers.intervals.size, 2)
  })
})

// ───────────────────────── 私信监听 ─────────────────────────

function setDmWorld(world, { sessions, messages, cfgPatch = {} } = {}) {
  world.setConfig({ peakValley: false, dmWatch: true, dmMode: 'only', dmReplyPerDay: 5, dmOwnerUid: 1001, ...cfgPatch })
  if (sessions) world.dmState.sessions = sessions
  if (messages) world.dmState.messages = messages
}

test('DM watcher replies only to the owner, ignores strangers and persists dedupe/quota', async () => {
  await withWorld({ now: MONDAY_OFFPEAK }, async (world) => {
    setDmWorld(world, {
      sessions: [
        { uid: 1001, unread: 1, lastTs: 1 },
        { uid: 2002, unread: 2, lastTs: 2 },
      ],
      messages: {
        1001: [
          { key: 'm1', ts: 1, fromMe: false, text: 'OWNER_PRIVATE_MESSAGE' },
          { key: 'm2', ts: 2, fromMe: true, text: 'MY_REPLY' },
        ],
        2002: [{ key: 's1', ts: 2, fromMe: false, text: 'STRANGER_SECRET' }],
      },
    })
    const out = await world.service.tick()
    assert.equal(out.dm.action, 'polled')
    assert.equal(out.dm.reason, 'replied')
    assert.equal(out.dm.replied, 1)
    assert.equal(out.dm.strangerSessions, 1)
    assert.equal(world.dmCalls.length, 1)
    assert.equal(world.dmCalls[0].ownerUid, 1001)
    assert.equal(world.dmCalls[0].text, 'OWNER_PRIVATE_MESSAGE')
    assert.ok(world.dmCalls[0].signal instanceof AbortSignal)
    assert.deepEqual(world.dmState.fetchCalls.map((c) => c.uid), [1001])
    await world.service.waitForIdle()

    const st = world.stateStore.readState()
    assert.equal(st.dm.seen['1001'], 'm1')
    assert.deepEqual(st.dm.quota, { day: world.time.day(), n: 1 })
    assert.equal(st.dm.seen['2002'], undefined)

    const statusJson = JSON.stringify(world.service.getStatus())
    const tasksJson = JSON.stringify(world.taskList())
    for (const needle of ['OWNER_PRIVATE_MESSAGE', 'STRANGER_SECRET', 'SESSDATA_SECRET', 'MY_REPLY']) {
      assert.equal(statusJson.includes(needle), false, `status leaked ${needle}`)
      assert.equal(tasksJson.includes(needle), false, `tasks leaked ${needle}`)
    }
    const dmTask = world.taskList().find((t) => t.kind === 'dm_reply')
    assert.equal(dmTask.trigger, 'dm')
  })
})

test('DM owner resolves dmOwnerUid > dmUid > logged-in myUid', async () => {
  for (const scenario of [
    { cfg: { dmOwnerUid: 1001, dmUid: 2002 }, myUid: 3003, expected: 1001, sessionUid: 1001, otherUid: 2002 },
    { cfg: { dmOwnerUid: 0, dmUid: 2002 }, myUid: 3003, expected: 2002, sessionUid: 2002, otherUid: 1001 },
    { cfg: { dmOwnerUid: 0, dmUid: 0 }, myUid: 3003, expected: 3003, sessionUid: 3003, otherUid: 1001 },
  ]) {
    await withWorld({ now: MONDAY_OFFPEAK }, async (world) => {
      world.dmState.myUidValue = scenario.myUid
      world.dmState.cred = { ...world.dmState.cred, dedeuserid: scenario.myUid }
      setDmWorld(world, {
        cfgPatch: scenario.cfg,
        sessions: [
          { uid: scenario.sessionUid, unread: 1 },
          { uid: scenario.otherUid, unread: 1 },
        ],
        messages: {
          [scenario.expected]: [{ key: 'm-owner', ts: 1, fromMe: false, text: 'hi' }],
          [scenario.otherUid]: [{ key: 'm-other', ts: 1, fromMe: false, text: 'nope' }],
        },
      })
      const out = await world.service.tick()
      assert.equal(out.dm.replied, 1)
      await world.service.waitForIdle()
      assert.equal(world.dmCalls.length, 1)
      assert.equal(world.dmCalls[0].ownerUid, scenario.expected)
      assert.equal(out.dm.strangerSessions, 1)
    })
  }
})

test('DM duplicate messages are suppressed across ticks and process restarts', async () => {
  const world = makeWorld({ now: MONDAY_OFFPEAK })
  try {
    const setMessage = () => setDmWorld(world, {
      sessions: [{ uid: 1001, unread: 1 }],
      messages: { 1001: [{ key: 'm1', ts: 1, fromMe: false, text: 'only once' }] },
    })
    setMessage()
    const first = await world.service.tick()
    assert.equal(first.dm.replied, 1)
    await world.service.waitForIdle()
    assert.equal(world.dmCalls.length, 1)

    const second = await world.service.tick()
    assert.equal(second.dm.replied, 0)
    assert.equal(second.dm.reason, 'no_unseen')
    await world.service.waitForIdle()
    assert.equal(world.dmCalls.length, 1)

    await world.service.stop({ reason: 'restart' })
    const rebuilt = world.buildService()
    world.service = rebuilt.service
    world.timers = rebuilt.timers
    await world.service.start()
    const third = await world.service.tick()
    assert.equal(third.dm.replied, 0)
    await world.service.waitForIdle()
    assert.equal(world.dmCalls.length, 1)
  } finally {
    await world.service.stop({ reason: 'cleanup' })
    world.cleanup()
  }
})

test('legacy dm-seen, dm-quota and dm-others files are consumed read-only and merged safely', async () => {
  await withWorld({ now: MONDAY_OFFPEAK }, async (world) => {
    world.writeLegacy('dm-seen.json', { '1001': 'm1' })
    world.writeLegacy('dm-quota.json', { day: world.time.day(), n: 1 })
    world.writeLegacy('dm-others.json', { sig: '2002:1' })
    setDmWorld(world, {
      cfgPatch: { dmReplyPerDay: 1 },
      sessions: [
        { uid: 1001, unread: 1 },
        { uid: 2002, unread: 1 },
      ],
      messages: { 1001: [{ key: 'm1', ts: 1, fromMe: false, text: 'already seen by legacy' }] },
    })
    let out = await world.service.tick()
    assert.equal(out.dm.replied, 0)
    assert.equal(out.dm.reason, 'no_unseen')
    assert.equal(world.dmCalls.length, 0)

    // 新消息 m2，但旧的 dm-quota 今天已经用掉 1/1 额度 ⇒ 不回，也不标已见
    world.dmState.messages = { 1001: [{ key: 'm2', ts: 2, fromMe: false, text: 'new message' }] }
    out = await world.service.tick()
    assert.equal(out.dm.replied, 0)
    assert.equal(out.dm.reason, 'quota_reached')
    assert.equal(world.dmCalls.length, 0)
    let st = world.stateStore.readState()
    assert.notEqual(st.dm.seen['1001'], 'm2')
    assert.equal(st.dm.othersSig, '2002:1')

    world.setConfig({ dmReplyPerDay: 2 })
    out = await world.service.tick()
    assert.equal(out.dm.replied, 1)
    await world.service.waitForIdle()
    assert.equal(world.dmCalls.length, 1)
    assert.equal(world.dmCalls[0].text, 'new message')
    st = world.stateStore.readState()
    assert.equal(st.dm.seen['1001'], 'm2')
    assert.deepEqual(st.dm.quota, { day: world.time.day(), n: 2 })

    // 旧文件保持原样（只读消费）
    assert.deepEqual(JSON.parse(world.readLegacy('dm-seen.json')), { '1001': 'm1' })
    assert.deepEqual(JSON.parse(world.readLegacy('dm-quota.json')), { day: world.time.day(), n: 1 })
    assert.deepEqual(JSON.parse(world.readLegacy('dm-others.json')), { sig: '2002:1' })
  })
})

test('DM daily quota resets on the next local day and skipped messages are not marked seen', async () => {
  await withWorld({ now: MONDAY_OFFPEAK }, async (world) => {
    setDmWorld(world, {
      cfgPatch: { dmReplyPerDay: 1 },
      sessions: [{ uid: 1001, unread: 1 }],
      messages: { 1001: [{ key: 'm1', ts: 1, fromMe: false, text: 'first' }] },
    })
    let out = await world.service.tick()
    assert.equal(out.dm.replied, 1)
    await world.service.waitForIdle()

    world.dmState.messages = { 1001: [{ key: 'm2', ts: 2, fromMe: false, text: 'second' }] }
    out = await world.service.tick()
    assert.equal(out.dm.replied, 0)
    assert.equal(out.dm.reason, 'quota_reached')
    assert.equal(world.dmCalls.length, 1)
    assert.equal(world.stateStore.readState().dm.seen['1001'], 'm1')

    world.time.advance(24 * 60 * 60_000)
    out = await world.service.tick()
    assert.equal(out.dm.replied, 1)
    await world.service.waitForIdle()
    assert.equal(world.dmCalls.length, 2)
    assert.equal(world.dmCalls[1].text, 'second')
    assert.deepEqual(world.stateStore.readState().dm.quota, { day: world.time.day(), n: 1 })
  })

  await withWorld({ now: MONDAY_OFFPEAK }, async (world) => {
    setDmWorld(world, {
      cfgPatch: { dmReplyPerDay: 0 },
      sessions: [{ uid: 1001, unread: 1 }],
      messages: { 1001: [{ key: 'u1', ts: 1, fromMe: false, text: 'one' }] },
    })
    let out = await world.service.tick()
    assert.equal(out.dm.replied, 1)
    await world.service.waitForIdle()
    world.dmState.messages = { 1001: [{ key: 'u2', ts: 2, fromMe: false, text: 'two' }] }
    out = await world.service.tick()
    assert.equal(out.dm.replied, 1)
    await world.service.waitForIdle()
    assert.equal(world.dmCalls.length, 2)
  })
})

test('DM busy lock skips polling and stale locks recover', async () => {
  await withWorld({ now: MONDAY_OFFPEAK }, async (world) => {
    setDmWorld(world, {
      sessions: [{ uid: 1001, unread: 1 }],
      messages: { 1001: [{ key: 'm1', ts: 1, fromMe: false, text: 'hello' }] },
    })
    world.writeLegacy('dm-lock.json', { pid: process.ppid, ts: world.time.ms })
    let out = await world.service.tick()
    assert.equal(out.dm.action, 'skipped')
    assert.equal(out.dm.reason, 'dm_busy')
    assert.equal(world.dmState.listCalls.length, 0)
    assert.equal(world.dmCalls.length, 0)

    world.writeLegacy('dm-lock.json', { pid: process.ppid, ts: world.time.ms - 4 * 60_000 })
    out = await world.service.tick()
    assert.equal(out.dm.replied, 1)
    await world.service.waitForIdle()
    assert.equal(world.dmCalls.length, 1)
  })

  await withWorld({ now: MONDAY_OFFPEAK }, async (world) => {
    setDmWorld(world, {
      sessions: [{ uid: 1001, unread: 1 }],
      messages: { 1001: [{ key: 'm1', ts: 1, fromMe: false, text: 'hello' }] },
    })
    world.stateStore.patchState({ dm: { lock: { pid: process.ppid, ts: world.time.ms, token: 'other' } } })
    const out = await world.service.tick()
    assert.equal(out.dm.reason, 'dm_busy')
    assert.equal(world.dmCalls.length, 0)
  })
})

test('DM watcher skips cleanly when disabled, mode off, no credential or no configured owner', async () => {
  await withWorld({ now: MONDAY_OFFPEAK }, async (world) => {
    setDmWorld(world, { cfgPatch: { dmWatch: false }, sessions: [], messages: {} })
    let out = await world.service.tick()
    assert.equal(out.dm.reason, 'dm_watch_off')
    assert.equal(world.dmState.listCalls.length, 0)

    world.setConfig({ dmWatch: true, dmMode: 'off' })
    out = await world.service.tick()
    assert.equal(out.dm.reason, 'dm_mode_off')
    assert.equal(world.dmState.listCalls.length, 0)

    world.dmState.credentialAvailable = false
    world.setConfig({ dmMode: 'only' })
    out = await world.service.tick()
    assert.equal(out.dm.reason, 'no_credential')
    assert.equal(world.dmState.listCalls.length, 0)

    world.dmState.credentialAvailable = true
    world.dmState.cred = { ...world.dmState.cred, dedeuserid: 0 }
    world.dmState.myUidValue = 0
    world.setConfig({ dmOwnerUid: 0, dmUid: 0 })
    out = await world.service.tick()
    assert.equal(out.dm.reason, 'owner_unconfigured')
    assert.equal(world.dmState.listCalls.length, 0)
  })
})

test('default DM adapter without a credential file skips cleanly', async () => {
  await withWorld({ now: MONDAY_OFFPEAK, dmService: null }, async (world) => {
    world.setConfig({ dmWatch: true, dmMode: 'only', dmOwnerUid: 1001 })
    const out = await world.service.tick()
    assert.equal(out.dm.action, 'skipped')
    assert.equal(out.dm.reason, 'no_credential')
  })
})

test('stop aborts an active DM reply, cancels its task and restart never resends it', async () => {
  const world = makeWorld({
    now: MONDAY_OFFPEAK,
    serviceOptions: { stopTimeoutMs: 500 },
  })
  try {
    let replySignal = null
    world.dutyAgent.runDmReply = async (input) => {
      world.dmCalls.push(input)
      replySignal = input.signal
      await new Promise((resolve) => {
        input.signal.addEventListener('abort', () => resolve({ state: 'completed', summary: 'late', taskId: input.taskId }))
      })
      return { state: 'completed', summary: 'late', taskId: input.taskId }
    }
    setDmWorld(world, {
      sessions: [{ uid: 1001, unread: 1 }],
      messages: { 1001: [{ key: 'm1', ts: 1, fromMe: false, text: 'PRIVATE_REPLY_TEXT' }] },
    })
    const out = await world.service.tick()
    assert.equal(out.dm.replied, 1)
    assert.ok(await waitFor(() => world.dmCalls.length === 1))
    const dmTask = world.taskList().find((t) => t.kind === 'dm_reply')
    assert.ok(dmTask)

    await world.service.stop({ reason: 'shutdown' })
    assert.equal(replySignal.aborted, true)
    const task = world.taskStore.get(dmTask.task_id)
    assert.equal(task.state, 'cancelled')
    assert.equal(task.error.code, 'stopped')
    assert.equal(JSON.stringify(task).includes('PRIVATE_REPLY_TEXT'), false)

    await world.service.start()
    const again = await world.service.tick()
    assert.equal(again.dm.replied, 0)
    await world.service.waitForIdle()
    assert.equal(world.dmCalls.length, 1)
  } finally {
    await world.service.stop({ reason: 'cleanup' })
    world.cleanup()
  }
})

test('stop during an in-flight DM fetch awaits the poll and never persists seen/quota or replies', async () => {
  await withWorld({ now: MONDAY_OFFPEAK, serviceOptions: { stopTimeoutMs: 500 } }, async (world) => {
    let fetchStarted = false
    let fetchFinished = false
    let fetchSignal = null
    world.dmState.fetchImpl = async (uid, size, signal) => {
      fetchSignal = signal || null
      fetchStarted = true
      await new Promise((resolve) => setTimeout(resolve, 25))
      fetchFinished = true
      return [{ key: 'm1', ts: 1, fromMe: false, text: 'SLOW_PRIVATE_TEXT' }]
    }
    setDmWorld(world, { sessions: [{ uid: 1001, unread: 1 }], messages: {} })
    const tickPromise = world.service.tick()
    assert.equal(await waitFor(() => fetchStarted), true)
    await world.service.stop({ reason: 'shutdown' })
    assert.equal(fetchFinished, true, 'stop must wait for the in-flight poll/fetch to finish')
    assert.ok(fetchSignal)
    assert.equal(fetchSignal.aborted, true)
    await tickPromise
    assert.equal(world.dmCalls.length, 0)
    const state = world.stateStore.readState()
    assert.equal(state.dm?.seen?.['1001'], undefined)
    assert.equal(state.dm?.quota?.n ?? 0, 0)
    assert.equal(world.taskList().filter((t) => t.kind === 'dm_reply').length, 0)
    assert.equal(JSON.stringify(state).includes('SLOW_PRIVATE_TEXT'), false)
    assert.equal(JSON.stringify(world.service.getStatus()).includes('SLOW_PRIVATE_TEXT'), false)
  })
})

test('stop during listSessions skips fetching messages and leaves DM state untouched', async () => {
  await withWorld({ now: MONDAY_OFFPEAK, serviceOptions: { stopTimeoutMs: 500 } }, async (world) => {
    let listStarted = false
    let listFinished = false
    world.dmState.listImpl = async () => {
      listStarted = true
      await new Promise((resolve) => setTimeout(resolve, 25))
      listFinished = true
      return [{ uid: 1001, unread: 1 }]
    }
    setDmWorld(world, { sessions: [], messages: { 1001: [{ key: 'm1', ts: 1, fromMe: false, text: 'LIST_SECRET' }] } })
    const tickPromise = world.service.tick()
    assert.equal(await waitFor(() => listStarted), true)
    await world.service.stop({ reason: 'shutdown' })
    assert.equal(listFinished, true)
    await tickPromise
    assert.equal(world.dmState.fetchCalls.length, 0)
    assert.equal(world.dmCalls.length, 0)
    const state = world.stateStore.readState()
    assert.equal(state.dm?.seen?.['1001'], undefined)
    assert.equal(state.dm?.quota?.n ?? 0, 0)
  })
})

test('stop awaits and aborts a DM poll started by the DM timer', async () => {
  await withWorld({
    now: MONDAY_OFFPEAK,
    cfg: { peakValley: false, dmWatch: true, dmWatchMinutes: 5, dmMode: 'only', dmOwnerUid: 1001 },
    serviceOptions: { stopTimeoutMs: 500 },
  }, async (world) => {
    let fetchStarted = false
    let fetchFinished = false
    world.dmState.fetchImpl = async () => {
      fetchStarted = true
      await new Promise((resolve) => setTimeout(resolve, 25))
      fetchFinished = true
      return [{ key: 't1', ts: 1, fromMe: false, text: 'TIMER_SECRET' }]
    }
    world.dmState.sessions = [{ uid: 1001, unread: 1 }]
    await world.service.start()
    const dmTimer = [...world.timers.intervals.values()].find((handle) => handle.ms === 5 * 60_000)
    assert.ok(dmTimer)
    const timerPromise = dmTimer.fn()
    assert.equal(await waitFor(() => fetchStarted), true)
    await world.service.stop({ reason: 'shutdown' })
    assert.equal(fetchFinished, true)
    await timerPromise
    assert.equal(world.dmCalls.length, 0)
    const state = world.stateStore.readState()
    assert.equal(state.dm?.seen?.['1001'], undefined)
    assert.equal(state.dm?.quota?.n ?? 0, 0)
    assert.equal(JSON.stringify(state).includes('TIMER_SECRET'), false)
  })
})

test('skipped DM reply rolls back the seen marker and quota reservation', async () => {
  await withWorld({ now: MONDAY_OFFPEAK }, async (world) => {
    world.dutyAgent.runDmReply = async (input) => {
      world.dmCalls.push(input)
      return { state: 'skipped', reason: 'owner_unconfigured', replySent: false }
    }
    setDmWorld(world, {
      cfgPatch: { dmOwnerUid: 0, dmUid: 0, dmReplyPerDay: 5 },
      sessions: [{ uid: 1001, unread: 1 }],
      messages: { 1001: [{ key: 'm1', ts: 1, fromMe: false, text: 'OWNER_TEXT' }] },
    })
    let out = await world.service.tick()
    assert.equal(out.dm.replied, 1)
    await world.service.waitForIdle()
    let state = world.stateStore.readState()
    assert.equal(state.dm?.seen?.['1001'], undefined)
    assert.equal(state.dm?.quota?.n ?? 0, 0)
    const task = world.taskList().find((t) => t.kind === 'dm_reply')
    assert.equal(task.state, 'cancelled')
    assert.equal(task.error.code, 'owner_unconfigured')
    assert.equal(world.service.getStatus().lastDmTask.sent, false)

    // 没有真正发出 ⇒ 不是「永久已见」：下一跳仍会再尝试
    out = await world.service.tick()
    assert.equal(out.dm.replied, 1)
    await world.service.waitForIdle()
    assert.equal(world.dmCalls.length, 2)
    state = world.stateStore.readState()
    assert.equal(state.dm?.seen?.['1001'], undefined)
    assert.equal(state.dm?.quota?.n ?? 0, 0)

    // failed（例如 missing_send）同样回滚，不消耗额度、不标已见
    world.dutyAgent.runDmReply = async (input) => {
      world.dmCalls.push(input)
      return { state: 'failed', error: { code: 'missing_send', message: 'not sent' }, replySent: false }
    }
    out = await world.service.tick()
    assert.equal(out.dm.replied, 1)
    await world.service.waitForIdle()
    state = world.stateStore.readState()
    assert.equal(state.dm?.seen?.['1001'], undefined)
    assert.equal(state.dm?.quota?.n ?? 0, 0)
    const failedTask = world.taskList().find((t) => t.kind === 'dm_reply')
    assert.equal(failedTask.state, 'failed')
    assert.equal(failedTask.error.code, 'missing_send')
  })
})

test('skipped DM reply restores the previous seen key and keeps earlier sent quota intact', async () => {
  await withWorld({ now: MONDAY_OFFPEAK }, async (world) => {
    setDmWorld(world, {
      cfgPatch: { dmOwnerUid: 1001, dmUid: 0, dmReplyPerDay: 5 },
      sessions: [{ uid: 1001, unread: 1 }],
      messages: { 1001: [{ key: 'm1', ts: 1, fromMe: false, text: 'first' }] },
    })
    let out = await world.service.tick()
    assert.equal(out.dm.replied, 1)
    await world.service.waitForIdle()
    let state = world.stateStore.readState()
    assert.equal(state.dm.seen['1001'], 'm1')
    assert.equal(state.dm.quota.n, 1)

    world.dmState.messages = { 1001: [{ key: 'm2', ts: 2, fromMe: false, text: 'second' }] }
    world.dutyAgent.runDmReply = async (input) => {
      world.dmCalls.push(input)
      return { state: 'skipped', reason: 'dm_disabled', replySent: false }
    }
    out = await world.service.tick()
    assert.equal(out.dm.replied, 1)
    await world.service.waitForIdle()
    state = world.stateStore.readState()
    assert.equal(state.dm.seen['1001'], 'm1')
    assert.equal(state.dm.quota.n, 1)
  })
})

test('DM reply reported as sent is not rolled back even if its task ends cancelled', async () => {
  await withWorld({ now: MONDAY_OFFPEAK }, async (world) => {
    world.dutyAgent.runDmReply = async (input) => {
      world.dmCalls.push(input)
      return { state: 'cancelled', replySent: true, error: { code: 'cancelled', message: 'cancelled' }, taskId: input.taskId }
    }
    setDmWorld(world, {
      cfgPatch: { dmOwnerUid: 1001, dmUid: 0, dmReplyPerDay: 5 },
      sessions: [{ uid: 1001, unread: 1 }],
      messages: { 1001: [{ key: 'm1', ts: 1, fromMe: false, text: 'already sent' }] },
    })
    const out = await world.service.tick()
    assert.equal(out.dm.replied, 1)
    await world.service.waitForIdle()
    const state = world.stateStore.readState()
    assert.equal(state.dm.seen['1001'], 'm1')
    assert.equal(state.dm.quota.n, 1)
    const task = world.taskList().find((t) => t.kind === 'dm_reply')
    assert.equal(task.state, 'cancelled')
    assert.equal(world.service.getStatus().lastDmTask.sent, true)
  })
})

test('real duty agent owner_unconfigured skip does not mark the message permanently seen or consume quota', async () => {
  const world = makeWorld({ now: MONDAY_OFFPEAK })
  try {
    const agentRuns = []
    const realDuty = createDutyAgent({
      agentCore: {
        async run(input) {
          agentRuns.push(input)
          return { state: 'completed', summary: 'done', error: null, usage: null }
        },
      },
      bilibiliCore: { async call() { return {} } },
      stateStore: world.stateStore,
      configStore: world.configStore,
      taskStore: world.taskStore,
      appHome: world.appHome,
      clock: world.clock,
    })
    const rebuilt = world.buildService({ dutyAgent: realDuty })
    world.service = rebuilt.service
    world.timers = rebuilt.timers
    setDmWorld(world, {
      cfgPatch: { dmOwnerUid: 0, dmUid: 0, dmReplyPerDay: 5 },
      sessions: [{ uid: 1001, unread: 1 }],
      messages: { 1001: [{ key: 'm1', ts: 1, fromMe: false, text: 'OWNER_TEXT' }] },
    })
    const out = await world.service.tick()
    assert.equal(out.dm.replied, 1)
    await world.service.waitForIdle()
    const state = world.stateStore.readState()
    assert.equal(state.dm?.seen?.['1001'], undefined)
    assert.equal(state.dm?.quota?.n ?? 0, 0)
    assert.equal(agentRuns.length, 0)
    const task = world.taskList().find((t) => t.kind === 'dm_reply')
    assert.equal(task.state, 'cancelled')
    assert.equal(task.error.code, 'owner_unconfigured')
    assert.equal(world.service.getStatus().lastDmTask.sent, false)
  } finally {
    await world.service.stop({ reason: 'cleanup' })
    world.cleanup()
  }
})

// ───────────────────────── 延迟任务（复核 / ASR） ─────────────────────────

test('completed duty round persists a comment_verify delayed job as a task record and runs it when due', async () => {
  const jobCalls = []
  await withWorld({
    now: MONDAY_NOON,
    serviceOptions: {
      jobHandlers: {
        comment_verify: async (job) => {
          jobCalls.push(job)
          return { summary: '复核完成' }
        },
      },
    },
  }, async (world) => {
    const out = await world.service.tick()
    assert.equal(out.action, 'ran')
    await world.service.waitForIdle()

    const tasks = world.taskList()
    const verifyTask = tasks.find((t) => t.kind === 'comment_verify')
    assert.ok(verifyTask, 'comment_verify task should be persisted')
    assert.equal(verifyTask.state, 'queued')
    assert.equal(verifyTask.trigger, 'delayed')
    const meta = verifyTask.config_snapshot.automationJob
    assert.equal(meta.dueAt, world.time.ms + 90_000)
    assert.equal(meta.roundTaskId, out.taskId)
    assert.equal(jobCalls.length, 0)

    world.time.advance(89_999)
    await world.service.tick()
    assert.equal(jobCalls.length, 0)
    assert.equal(world.taskStore.get(verifyTask.task_id).state, 'queued')

    world.time.advance(1)
    await world.service.tick()
    assert.equal(jobCalls.length, 1)
    assert.equal(jobCalls[0].task.task_id, verifyTask.task_id)
    assert.equal(jobCalls[0].payload.roundTaskId, out.taskId)
    const done = world.taskStore.get(verifyTask.task_id)
    assert.equal(done.state, 'completed')
    assert.equal(done.result.summary, '复核完成')
  })
})

test('default comment verify without a credential is cancelled as skipped, not completed', async () => {
  await withWorld({ now: MONDAY_OFFPEAK, cfg: { peakValley: false } }, async (world) => {
    const job = world.service.scheduleCommentVerify({ dueAt: world.time.ms })
    const out = await world.service.tick()
    assert.equal(out.jobs.ran, 0)
    const task = world.taskStore.get(job.task_id)
    assert.equal(task.state, 'cancelled')
    assert.equal(task.error.code, 'no_credential')
    assert.equal(world.service.getStatus().lastJob.action, 'cancelled')
    assert.equal(world.service.getStatus().lastJob.reason, 'no_credential')
  })
})

test('delayed ASR jobs persist as task records, validate payload keys and execute when due', async () => {
  const jobCalls = []
  await withWorld({
    now: MONDAY_OFFPEAK,
    cfg: { peakValley: false },
    serviceOptions: {
      jobHandlers: {
        asr: async (job) => {
          jobCalls.push(job)
          return { summary: '转写完成' }
        },
        comment_verify: async () => ({ summary: 'ok' }),
      },
    },
  }, async (world) => {
    const task = world.service.scheduleAsrJob({
      bvid: 'BV1aaaaaaaaa',
      jobId: 'job-42',
      dueAt: world.time.ms + 60_000,
    })
    assert.equal(task.kind, 'asr')
    assert.equal(task.state, 'queued')
    assert.equal(task.trigger, 'delayed')
    assert.equal(task.config_snapshot.automationJob.dueAt, world.time.ms + 60_000)
    assert.equal(task.config_snapshot.automationJob.bvid, 'BV1aaaaaaaaa')
    assert.equal(task.config_snapshot.automationJob.jobId, 'job-42')

    assert.throws(() => world.service.scheduleDelayedJob({
      kind: 'asr',
      dueAt: world.time.ms,
      payload: { bvid: 'BV1aaaaaaaaa', text: 'private dm text' },
    }), TypeError)
    assert.throws(() => world.service.scheduleAsrJob({ bvid: 'not-a-bvid', jobId: 'j' }), TypeError)
    assert.throws(() => world.service.scheduleDelayedJob({ kind: 'other', dueAt: world.time.ms }), TypeError)

    world.time.advance(30_000)
    await world.service.tick()
    assert.equal(jobCalls.length, 0)
    assert.equal(world.taskStore.get(task.task_id).state, 'queued')

    world.time.advance(30_000)
    await world.service.tick()
    assert.equal(jobCalls.length, 1)
    assert.equal(jobCalls[0].payload.bvid, 'BV1aaaaaaaaa')
    assert.equal(world.taskStore.get(task.task_id).state, 'completed')
  })
})

test('delayed job failure is recorded on the task and stop cancels an active delayed job', async () => {
  await withWorld({
    now: MONDAY_OFFPEAK,
    cfg: { peakValley: false },
    serviceOptions: {
      jobHandlers: {
        asr: async () => { throw Object.assign(new Error('asr boom'), { code: 'asr_failed' }) },
        comment_verify: async () => ({ summary: 'ok' }),
      },
    },
  }, async (world) => {
    const failing = world.service.scheduleAsrJob({ bvid: 'BV1aaaaaaaaa', jobId: 'bad', dueAt: world.time.ms })
    await world.service.tick()
    const failed = world.taskStore.get(failing.task_id)
    assert.equal(failed.state, 'failed')
    assert.equal(failed.error.code, 'asr_failed')
  })

  let stopJobSignal = null
  await withWorld({
    now: MONDAY_OFFPEAK,
    cfg: { peakValley: false },
    serviceOptions: {
      stopTimeoutMs: 500,
      jobHandlers: {
        comment_verify: async (job) => {
          stopJobSignal = job.signal
          await new Promise((resolve) => job.signal.addEventListener('abort', resolve))
          return { summary: 'should not stand' }
        },
      },
    },
  }, async (world) => {
    const jobTask = world.service.scheduleDelayedJob({
      kind: 'comment_verify',
      dueAt: world.time.ms,
      payload: { roundTaskId: 'round-1' },
    })
    const tickPromise = world.service.tick()
    assert.equal(await waitFor(() => world.taskStore.get(jobTask.task_id).state === 'running'), true)
    await world.service.stop({ reason: 'shutdown' })
    await tickPromise
    assert.equal(stopJobSignal.aborted, true)
    const cancelled = world.taskStore.get(jobTask.task_id)
    assert.equal(cancelled.state, 'cancelled')
    assert.equal(cancelled.error.code, 'stopped')
  })
})

test('startup recovery marks interrupted tasks and resumes due delayed jobs exactly once', async () => {
  const world = makeWorld({
    now: MONDAY_OFFPEAK,
    cfg: { peakValley: false, dmWatch: false },
  })
  const jobCalls = []
  try {
    const makeTask = (args) => world.taskStore.create(args)
    // 1) 正在跑的值班任务（被中断）
    const runningDuty = makeTask({ kind: 'duty_round', trigger: 'auto', configSnapshot: {} })
    world.taskStore.transition(runningDuty.task_id, 'running', { stage: 'running' })
    // 2) 排队但没人跑的值班任务
    const queuedDuty = makeTask({ kind: 'duty_round', trigger: 'auto', configSnapshot: {} })
    // 3) 正在跑、被中断的延迟复核任务（不得重跑）
    const runningVerify = makeTask({
      kind: 'comment_verify',
      trigger: 'delayed',
      configSnapshot: { automationJob: { dueAt: world.time.ms - 1000, roundTaskId: 'round-a' } },
    })
    world.taskStore.transition(runningVerify.task_id, 'running', { stage: 'running' })
    // 4) 已到期的排队 ASR 任务（启动时恢复执行）
    const dueAsr = makeTask({
      kind: 'asr',
      trigger: 'delayed',
      configSnapshot: { automationJob: { dueAt: world.time.ms - 500, bvid: 'BV1aaaaaaaaa', jobId: 'job-1' } },
    })
    // 5) 未到期的延迟复核任务（保持排队）
    const futureVerify = makeTask({
      kind: 'comment_verify',
      trigger: 'delayed',
      configSnapshot: { automationJob: { dueAt: world.time.ms + 60_000, roundTaskId: 'round-b' } },
    })
    // 6) 损坏的延迟任务（缺少 dueAt）
    const invalidVerify = makeTask({ kind: 'comment_verify', trigger: 'delayed', configSnapshot: {} })

    const rebuilt = world.buildService({
      jobHandlers: {
        comment_verify: async (job) => { jobCalls.push({ kind: 'comment_verify', id: job.task.task_id }); return { summary: 'ok' } },
        asr: async (job) => { jobCalls.push({ kind: 'asr', id: job.task.task_id }); return { summary: 'ok' } },
      },
    })
    world.service = rebuilt.service
    world.timers = rebuilt.timers
    await world.service.start()

    assert.equal(world.taskStore.get(runningDuty.task_id).state, 'failed')
    assert.equal(world.taskStore.get(runningDuty.task_id).error.code, 'interrupted')
    assert.equal(world.taskStore.get(queuedDuty.task_id).state, 'cancelled')
    assert.equal(world.taskStore.get(queuedDuty.task_id).error.code, 'interrupted')
    assert.equal(world.taskStore.get(runningVerify.task_id).state, 'failed')
    assert.equal(world.taskStore.get(runningVerify.task_id).error.code, 'interrupted')
    assert.equal(world.taskStore.get(dueAsr.task_id).state, 'completed')
    assert.equal(world.taskStore.get(futureVerify.task_id).state, 'queued')
    assert.equal(world.taskStore.get(invalidVerify.task_id).state, 'cancelled')
    assert.equal(world.taskStore.get(invalidVerify.task_id).error.code, 'invalid_job')
    assert.deepEqual(jobCalls, [{ kind: 'asr', id: dueAsr.task_id }])

    // 重启后窗口/到期任务不会重复执行
    await world.service.tick()
    assert.deepEqual(jobCalls, [{ kind: 'asr', id: dueAsr.task_id }])
  } finally {
    await world.service.stop({ reason: 'cleanup' })
    world.cleanup()
  }
})

test('startup recovery does not mutate tasks when the service lock is not acquired', async () => {
  await withWorld({ now: MONDAY_OFFPEAK, lockAvailable: false }, async (world) => {
    const task = world.taskStore.create({ kind: 'duty_round', trigger: 'auto', configSnapshot: {} })
    world.taskStore.transition(task.task_id, 'running', { stage: 'running' })
    await world.service.start()
    assert.equal(world.taskStore.get(task.task_id).state, 'running')
  })
})

test('legacy state.json windows and manual cooldown are consumed read-only', async () => {
  await withWorld({ now: MONDAY_NOON }, async (world) => {
    const day = world.time.day()
    world.writeLegacy('state.json', {
      day,
      windows: { [`${day}:noon`]: true },
      count: 1,
      picked: 0,
      manualExtra: 0,
      lastManualAt: world.time.ms - 60_000,
    })
    let out = await world.service.tick()
    assert.equal(out.action, 'skipped')
    assert.equal(out.reason, 'already_ran_window')
    out = await world.service.tick({ trigger: 'manual' })
    assert.equal(out.reason, 'manual_cooldown')
    assert.equal(world.dutyCalls.length, 0)
  })
})

test('duty rounds store token usage structurally (not in report markdown) and track daily totals', async () => {
  const usage = { inputTokens: 100, outputTokens: 20, totalTokens: 120 }
  await withWorld({
    now: MONDAY_NOON,
    dutyImpl: async (input, world) => {
      world.stateStore.appendReport({ day: world.time.day(), text: '### BV1aaaaaaaaa\n值得看' })
      return { state: 'completed', summary: 'ok', error: null, taskId: input.taskId, usage }
    },
  }, async (world) => {
    const out = await world.service.tick()
    assert.equal(out.action, 'ran')
    await world.service.waitForIdle()
    const day = world.time.day()
    const report = world.stateStore.readReport({ day })
    assert.equal(/Token 消耗/.test(report), false)
    let state = world.stateStore.readState()
    assert.equal(state.tokenUsage.day, day)
    assert.equal(state.tokenUsage.rounds, 1)
    assert.equal(state.tokenUsage.inputTokens, 100)
    assert.equal(state.tokenUsage.outputTokens, 20)
    assert.equal(state.tokenUsage.totalTokens, 120)
    assert.equal(state.tokenUsage.history.length, 1)
    assert.equal(state.tokenUsage.history[0].trigger, 'auto')
    assert.equal(state.tokenUsage.history[0].inputTokens, 100)
    assert.equal(state.tokenUsage.history[0].totalTokens, 120)

    world.time.set('2026-11-09T10:00:00.000Z')
    const second = await world.service.tick()
    assert.equal(second.action, 'ran')
    await world.service.waitForIdle()
    state = world.stateStore.readState()
    assert.equal(state.tokenUsage.rounds, 2)
    assert.equal(state.tokenUsage.inputTokens, 200)
    assert.equal(state.tokenUsage.outputTokens, 40)
    assert.equal(state.tokenUsage.totalTokens, 240)
    assert.equal(state.tokenUsage.history.length, 2)
    assert.equal(state.tokenUsage.history[1].totalTokens, 120)
    assert.equal(/Token 消耗/.test(world.stateStore.readReport({ day })), false)
  })
})

test('memory reflection provider tokens are merged into duty round usage/state/report/task', async () => {
  const dutyUsage = { inputTokens: 100, outputTokens: 20, totalTokens: 120 }
  const memoryUsage = { inputTokens: 30, outputTokens: 5, totalTokens: 35 }
  const events = []
  const memoryStore = {
    recordEvent(evt) { events.push(evt); return { ok: true, item: { id: 'mem_event_1', ...evt } } },
  }
  const memoryConsolidator = { consolidate() { return { ok: true, skipped: false } } }
  const memoryReflector = {
    calls: 0,
    async reflect() { this.calls++; return { ok: true, candidates: 1, usage: memoryUsage } },
  }
  await withWorld({
    now: MONDAY_NOON,
    cfg: { memoryEnabled: true, memoryReflectEnabled: true },
    serviceOptions: { memoryStore, memoryConsolidator, memoryReflector },
    dutyImpl: async (input, world) => {
      world.stateStore.appendReport({ day: world.time.day(), text: '### BV1aaaaaaaaa\n值得看' })
      return { state: 'completed', summary: 'ok', error: null, taskId: input.taskId, usage: dutyUsage }
    },
  }, async (world) => {
    const out = await world.service.tick()
    assert.equal(out.action, 'ran')
    await world.service.waitForIdle()
    assert.equal(memoryReflector.calls, 1)
    assert.equal(events.length, 1)
    assert.equal(events[0].kind, 'duty_round')

    const day = world.time.day()
    const report = world.stateStore.readReport({ day })
    assert.equal(/Token 消耗/.test(report), false)
    const state = world.stateStore.readState()
    assert.equal(state.tokenUsage.inputTokens, 130)
    assert.equal(state.tokenUsage.outputTokens, 25)
    assert.equal(state.tokenUsage.totalTokens, 155)
    assert.equal(state.tokenUsage.memoryInputTokens, 30)
    assert.equal(state.tokenUsage.memoryOutputTokens, 5)
    assert.equal(state.tokenUsage.memoryTotalTokens, 35)
    assert.equal(state.tokenUsage.history[0].totalTokens, 155)
    assert.equal(state.tokenUsage.history[0].memoryTotalTokens, 35)
    assert.equal(state.tokenUsage.history[0].memoryInputTokens, 30)
    assert.equal(state.tokenUsage.last.memoryTotalTokens, 35)
    const completedTask = world.taskList().find((t) => t.trigger === 'auto')
    assert.equal(completedTask.result.usage.inputTokens, 130)
    assert.equal(completedTask.result.usage.outputTokens, 25)
    assert.equal(completedTask.result.usage.totalTokens, 155)
  })
})

test('duty rounds accumulate prompt cache hit/miss tokens in state and report', async () => {
  const usage = {
    inputTokens: 100,
    outputTokens: 20,
    totalTokens: 120,
    cacheHitTokens: 64,
    cacheMissTokens: 36,
  }
  await withWorld({
    now: MONDAY_NOON,
    dutyImpl: async (input, world) => {
      world.stateStore.appendReport({ day: world.time.day(), text: '### BV1aaaaaaaaa\n值得看' })
      return { state: 'completed', summary: 'ok', error: null, taskId: input.taskId, usage }
    },
  }, async (world) => {
    const out = await world.service.tick()
    assert.equal(out.action, 'ran')
    await world.service.waitForIdle()
    const day = world.time.day()
    const report = world.stateStore.readReport({ day })
    assert.equal(/Token 消耗/.test(report), false)
    const state = world.stateStore.readState()
    assert.equal(state.tokenUsage.cacheHitTokens, 64)
    assert.equal(state.tokenUsage.cacheMissTokens, 36)
    assert.equal(state.tokenUsage.history[0].cacheHitTokens, 64)
    assert.equal(state.tokenUsage.history[0].cacheMissTokens, 36)
  })
})

test('module rejects missing required dependencies', () => {
  assert.throws(() => createAutomationService({ appHome: '' }), TypeError)
  assert.throws(() => createAutomationService({
    appHome: mkdtempSync(join(tmpdir(), 'automation-invalid-')),
    configStore: {},
  }), TypeError)
})
