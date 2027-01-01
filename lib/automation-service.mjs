/**
 * lib/automation-service.mjs —— 独立版常驻自动化服务（调度 / 私信 / 延迟任务）
 * ============================================================================
 * 一个进程里只有一个生命周期所有者：
 *   · 单实例锁：`start()` 先拿服务锁（注入的 `lock`，默认 `acquireServiceLock`），
 *     拿不到就明确报告 `lock_not_acquired`，不启动任何定时器。
 *   · 谷时调度：每跳重新读配置；Provider 未配置（`providerReady` 返回 false）时直接跳过
 *     且不消费窗口；按北京时间（`WINDOWS` / `inWindow`，周末全天谷时）与本地日期
 *     （`dayKey`）的每日配额（`computeDailyQuota`）判断，每个窗口每天最多跑一轮自动值班；
 *     窗口账本在跑完后按结果落盘：`reportLevel=off` 时按任务 `completed`，其余档位必须真的
 *     产出/改动了当天报告才记为已用；失败/取消/没产出报告计入 `windowTries` 并在下一跳重试，
 *     同一窗口累计 `AUTOMATION_MAX_WINDOW_TRIES` 次失败后关闭。
 *     夜间窗口按「18:00 窗口起点所在的本地日」记账（见 `scheduleWindowKey`）：跨本地零点
 *     仍算同一个窗口，这是有意偏离旧版 index.js「跨零点跑两轮」的行为。
 *   · 手动轮：`tick({ trigger: 'manual' })` 只受 `manualCooldownMin` 冷却约束，额外于自动
 *     额度；挑中的条数记账到 `manualExtra`，不占自动额度。`startManualRound()` 供 MCP
 *     `bili_run_start` 显式触发：与自动轮共用活动工作与 run lock（一轮同时只允许一个），
 *     不走冷却，停止时同样被中止、等待并把任务落为终态。
 *   · 私信监听：只回配置核验过的账号持有者本人（`dmOwnerUid` → `dmUid` → 登录账号 UID）；
 *     陌生人的未读只记信号、不读正文、不回。去重/配额/忙碌锁在发之前原子落盘，重启后
 *     不会重复发送；回滚：若 `runDmReply` 没有真正发出（skipped/failed），撤销这次
 *     预留的 seen 与配额 +1。每次私信轮询都登记在活动工作里，`stop()` 会中止并等待。
 *     旧 DSH 的 `dm-seen.json` / `dm-quota.json` / `dm-others.json` /
 *     `dm-lock.json` / `run-lock.json` / `state.json` 只读合并，不丢判重。
 *   · 延迟任务：评论复核（`comment_verify`）与 ASR（`asr`）以任务记录持久化
 *     （`tasks/<id>.json`，到期时间在 `config_snapshot.automationJob.dueAt`，任务存储
 *     没有独立元数据字段），不使用游离的内存定时器。处理器可返回 `{ skipped: true,
 *     reason }`（落到 `cancelled`，不伪造完成）。启动时恢复：运行中的旧任务标记为
 *     `failed/interrupted`，到期排队的延迟任务恢复执行，其余未到期任务保持排队；被
 *     中断的延迟任务不会自动重跑。
 *   · `stop()`：清定时器、阻止新工作、用 `AbortController` 协作中止在跑工作、
 *     把仍非终态的活动任务落为 `cancelled`（绝不伪造 `completed`）、释放锁；幂等。
 *   · 任何定时器回调都捕获并记录错误（`getStatus().lastError`），绝不让异常逃逸。
 *
 * 不依赖 DSH / context；不打印也不返回私信正文或凭证；`getStatus()` 只返回脱敏摘要。
 * ============================================================================
 */
import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { WINDOWS, inWindow, dayKey, computeDailyQuota, parseDailyQuota, countReportPicks } from './state.mjs'
import { normalizeConfig } from './config-store.mjs'
import { normalizeTokenUsage } from './token-usage.mjs'
import { acquireServiceLock } from './service-lock.mjs'
import {
  loadCred as defaultLoadCred,
  listSessions as defaultListSessions,
  fetchMsgs as defaultFetchMsgs,
  myUid as defaultMyUid,
} from './dm.mjs'

export const AUTOMATION_SCHEDULE_INTERVAL_MS = 60_000
export const AUTOMATION_VERIFY_DELAY_MS = 90_000
export const AUTOMATION_RUN_LOCK_TTL_MS = 10 * 60_000
export const AUTOMATION_MAX_WINDOW_TRIES = 3
export const DELAYED_JOB_KINDS = Object.freeze(['comment_verify', 'asr'])

const DM_LOCK_TTL_MS = 3 * 60_000
const DM_SESSION_MSG_LIMIT = 8
const MAX_DM_SEEN_ENTRIES = 300
const JOB_META_KEY = 'automationJob'
const DELAYED_TRIGGER = 'delayed'
const BVID_RE = /^BV[0-9A-Za-z]{10}$/
const JOB_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/
const TRIGGER_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/
const TERMINAL_STATES = new Set(['completed', 'failed', 'cancelled'])
const DELAYED_SET = new Set(DELAYED_JOB_KINDS)
const SCHEDULE_WINDOW_ORDER = ['noon', 'night']

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key)

function toMs(value) {
  if (value instanceof Date) return value.getTime()
  if (typeof value === 'number') return Number.isFinite(value) ? value : NaN
  if (typeof value === 'string' && value.trim() !== '') return Date.parse(value)
  return NaN
}

function positiveUid(value) {
  const num = Math.floor(Number(value) || 0)
  return Number.isSafeInteger(num) && num > 0 ? num : 0
}

function safeErrorCode(error, fallback = 'error') {
  if (typeof error?.code === 'string' && error.code) return error.code.slice(0, 64)
  if (typeof error === 'string' && error) return fallback
  return fallback
}

function redactMessage(error) {
  let text = ''
  if (typeof error === 'string') text = error
  else if (error && typeof error.message === 'string') text = error.message
  else if (error !== undefined && error !== null) text = String(error)
  return text
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 [REDACTED]')
    .replace(/\b(?:sk|rk|pk)[-_][A-Za-z0-9._-]{4,}\b/gi, '[REDACTED]')
    .replace(/\b(api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|auth[_-]?token|token|secret|passw(?:or)?d|credential|authorization|cookie|sessdata)\b\s*["']?\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, '$1=[REDACTED]')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200)
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

function truncateLabel(value, fallback) {
  const text = typeof value === 'string' ? value.trim() : ''
  return TRIGGER_RE.test(text) ? text : fallback
}

function cloneJson(value) {
  if (value === null || value === undefined) return value
  try { return JSON.parse(JSON.stringify(value)) } catch { return null }
}

const TASK_SNAPSHOT_KEYS = [
  'perDay', 'manualMax', 'manualCooldownMin', 'reportLevel', 'peakValley', 'noon', 'night',
  'dmMode', 'autoComment', 'transcribe', 'searchSort', 'searchPages', 'fetchPerRound',
  'minPlay', 'watchFollowings', 'commentPerRound', 'commentLength', 'replyToComments', 'replyPerRound',
]

function taskConfigSnapshot(cfg) {
  const out = {}
  for (const key of TASK_SNAPSHOT_KEYS) {
    const value = cfg?.[key]
    if (typeof value === 'string') out[key] = value.slice(0, 200)
    else if (typeof value === 'number' && Number.isFinite(value)) out[key] = value
    else if (typeof value === 'boolean') out[key] = value
  }
  return out
}

function isPickedStatus(status) {
  const text = String(status ?? '')
  if (/跳过|跳了|没挑/.test(text)) return false
  return /挑|收|选|值得看|可以看/.test(text)
}

const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1000

function beijingMinutesOf(date) {
  const shifted = new Date(date.getTime() + BEIJING_OFFSET_MS)
  return shifted.getUTCHours() * 60 + shifted.getUTCMinutes()
}

/**
 * 夜间的窗口键必须按「这个 18:00–09:00 窗口是从哪一天开始的」算，
 * 不能直接用当前本地日：夜里跨过本地零点后，本地日变了、窗口还没结束，
 * 以前用本地日就会在同一个夜间窗口里跑两轮（周三 23:30 跑 D:night，周四 00:05 又跑 D+1:night）。
 * 规则：北京时间 18:00–23:59 归当天 18:00；00:00–08:59 归前一天 18:00；周末白天按当天 18:00。
 * 再把那个 18:00 锚点换成「本机日历日」——跨零点前后就落在同一个 key 上。
 * （这是有意偏离旧版 index.js 的「跨零点跑两轮」行为，Plan 要求每个窗口只跑一次。）
 */
/**
 * 把每日目标 perDay 拆分到当天启用的自动窗口：
 *   启用窗口数 m；前 m-1 个窗口目标 = floor(perDay / m)，最后一个窗口目标 = floor(perDay / m) + perDay % m。
 */
function autoRoundPlans(cfg) {
  const enabled = SCHEDULE_WINDOW_ORDER.filter((w) => !isPlainObject(cfg) || cfg[w] !== false)
  const total = parseDailyQuota(cfg?.perDay ?? 5)
  const m = enabled.length
  if (m <= 0 || total <= 0) return []
  const base = Math.floor(total / m)
  const rest = total % m
  return enabled.map((window, i) => ({
    window,
    index: i + 1,
    total: m,
    target: base + (i === m - 1 ? rest : 0),
  }))
}

function scheduleWindowKey(window, date) {
  if (window !== 'night') return `${dayKey(date)}:${window}`
  const minutes = beijingMinutesOf(date)
  let anchorMs
  if (minutes >= 18 * 60) anchorMs = date.getTime() - (minutes - 18 * 60) * 60_000
  else if (minutes < 9 * 60) anchorMs = date.getTime() - (minutes + 24 * 60 - 18 * 60) * 60_000
  else anchorMs = date.getTime() + (18 * 60 - minutes) * 60_000
  return `${dayKey(new Date(anchorMs))}:night`
}

function previousLocalDayKey(today) {
  const date = new Date(`${today}T00:00:00`)
  if (!Number.isFinite(date.getTime())) return null
  date.setDate(date.getDate() - 1)
  return dayKey(date)
}

function trimSeenMap(map) {
  const keys = Object.keys(map)
  if (keys.length <= MAX_DM_SEEN_ENTRIES) return map
  const out = {}
  for (const key of keys.slice(keys.length - MAX_DM_SEEN_ENTRIES)) out[key] = map[key]
  return out
}

function normalizeDmMode(value) {
  return value === 'off' || value === 'only' || value === 'both' ? value : 'off'
}

/**
 * @param {object} deps
 * @param {string} deps.appHome 应用家目录
 * @param {{ get?: Function, refresh?: Function, loadConfig?: Function }} deps.configStore 配置存储
 * @param {object} deps.stateStore 状态存储（readState / patchState / readReport / readSeen）
 * @param {object} deps.taskStore 任务存储（create / get / list / transition）
 * @param {object} deps.dutyAgent 值班执行器（runDuty / runDmReply）
 * @param {object} [deps.dmService] 私信适配器（loadCredential / myUid / listSessions / fetchMsgs）
 * @param {Function|Date|number} [deps.clock] 可注入时钟，返回 Date / 毫秒 / ISO 字符串
 * @param {object} [deps.timers] 可注入定时器 { setInterval, clearInterval, setTimeout, clearTimeout }
 * @param {Function|{ acquire: Function }} [deps.lock] 服务锁（默认 acquireServiceLock）
 * @param {Function} [deps.verifyComments] 评论复核延迟任务处理器
 * @param {Function} [deps.transcribeJob] ASR 延迟任务处理器
 * @param {object} [deps.jobHandlers] 按 kind 指定的延迟任务处理器表
 * @param {Function} [deps.providerReady] Provider 是否已配置（返回 true 才允许自动轮；未提供时不检查）
 * @param {object} [deps.memoryStore] 记忆存储（可选；memoryEnabled=true 时记录情景事件）
 * @param {object} [deps.memoryConsolidator] 记忆整合器（可选；memoryEnabled=true 时轮后轻量整合）
 * @param {object} [deps.memoryReflector] 记忆反思提取器（可选；memoryEnabled=true 时轮后提取候选）
 */
export function createAutomationService({
  appHome,
  configStore,
  stateStore,
  taskStore,
  dutyAgent,
  dmService = null,
  clock = Date.now,
  timers = null,
  lock = null,
  scheduleIntervalMs = AUTOMATION_SCHEDULE_INTERVAL_MS,
  verifyDelayMs = AUTOMATION_VERIFY_DELAY_MS,
  runLockTtlMs = AUTOMATION_RUN_LOCK_TTL_MS,
  stopTimeoutMs = 5000,
  jobHandlers = null,
  verifyComments = null,
  transcribeJob = null,
  providerReady = null,
  memoryStore = null,
  memoryConsolidator = null,
  memoryReflector = null,
} = {}) {
  const homeCandidate = appHome !== undefined ? appHome : stateStore?.appHome
  if (typeof homeCandidate !== 'string' || homeCandidate.trim() === '') {
    throw new TypeError('appHome must be a non-empty string')
  }
  if (homeCandidate.includes('\0')) throw new TypeError('appHome contains an invalid character')
  const home = path.resolve(homeCandidate)

  if (!configStore || (typeof configStore.get !== 'function' && typeof configStore.loadConfig !== 'function')) {
    throw new TypeError('configStore must expose get or loadConfig')
  }
  if (!stateStore || typeof stateStore.readState !== 'function' || typeof stateStore.patchState !== 'function') {
    throw new TypeError('stateStore must expose readState and patchState')
  }
  if (!taskStore || typeof taskStore.create !== 'function' || typeof taskStore.get !== 'function'
    || typeof taskStore.list !== 'function' || typeof taskStore.transition !== 'function') {
    throw new TypeError('taskStore must expose create, get, list and transition')
  }
  if (!dutyAgent || typeof dutyAgent.runDuty !== 'function') {
    throw new TypeError('dutyAgent must expose runDuty')
  }
  if (providerReady !== null && typeof providerReady !== 'function') {
    throw new TypeError('providerReady must be a function')
  }
  for (const [name, value, min] of [
    ['scheduleIntervalMs', scheduleIntervalMs, 1],
    ['verifyDelayMs', verifyDelayMs, 0],
    ['runLockTtlMs', runLockTtlMs, 1],
    ['stopTimeoutMs', stopTimeoutMs, 0],
  ]) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < min) {
      throw new TypeError(`${name} must be a finite number >= ${min}`)
    }
  }

  const timerApi = {
    setInterval: typeof timers?.setInterval === 'function' ? timers.setInterval.bind(timers) : (fn, ms) => globalThis.setInterval(fn, ms),
    clearInterval: typeof timers?.clearInterval === 'function' ? timers.clearInterval.bind(timers) : (handle) => globalThis.clearInterval(handle),
    setTimeout: typeof timers?.setTimeout === 'function' ? timers.setTimeout.bind(timers) : (fn, ms) => globalThis.setTimeout(fn, ms),
    clearTimeout: typeof timers?.clearTimeout === 'function' ? timers.clearTimeout.bind(timers) : (handle) => globalThis.clearTimeout(handle),
  }

  function nowMs() {
    let raw
    try {
      raw = typeof clock === 'function' ? clock() : clock
    } catch {
      throw new Error('clock threw while reading the current time')
    }
    const ms = toMs(raw)
    if (!Number.isFinite(ms)) throw new Error('clock returned an invalid date')
    return ms
  }

  function safeNowMs() {
    try { return nowMs() } catch { return Date.now() }
  }

  function isoNow() {
    try { return new Date(nowMs()).toISOString() } catch { return new Date().toISOString() }
  }

  // ───────────────────────── 生命周期与状态 ─────────────────────────

  let lifecycle = 'idle' // idle | running | stopping | stopped | lock_not_acquired
  let lockHeld = null
  let lockOwner = null
  let lockBlocked = false
  let stopRequested = false
  let stopReason = ''
  let stopPromise = null
  let startPromise = null
  let startedAtMs = 0
  let stoppedAtMs = 0
  let schedulerTimer = null
  let dmTimer = null
  let dmTimerMs = 0
  let dmNextAt = 0
  let dmBusy = false
  let currentDmLockToken = null
  let pollSeq = 0
  /** taskId -> { uidKey, key, prevSeenKey, quotaDay, quotaNBefore } */
  const dmReservations = new Map()
  let activeRunLockToken = null
  let tickInFlight = null
  let lastConfig = null
  let lastTick = null
  let lastRun = null
  let lastDm = null
  let lastDmTask = null
  let lastJob = null
  let lastError = null

  /** key -> { kind, taskId, controller, promise } */
  const activeWork = new Map()

  function recordError(scope, error) {
    const code = safeErrorCode(error, 'error')
    const safeScopes = new Set(['config', 'dm', 'lock'])
    let message
    if (safeScopes.has(scope)) {
      message = scope === 'config' ? 'configuration read failed' : (scope === 'dm' ? 'DM watcher failed' : 'service lock failed')
    } else {
      message = redactMessage(error) || 'operation failed'
    }
    lastError = {
      at: isoNow(),
      scope: String(scope).slice(0, 32),
      code,
      message,
    }
  }

  function clearTimers() {
    if (schedulerTimer !== null) {
      try { timerApi.clearInterval(schedulerTimer) } catch { /* ignore */ }
      schedulerTimer = null
    }
    if (dmTimer !== null) {
      try { timerApi.clearInterval(dmTimer) } catch { /* ignore */ }
      dmTimer = null
      dmTimerMs = 0
    }
  }

  function dmWatchIntervalMs(cfg) {
    const raw = Number(cfg && cfg.dmWatchMinutes)
    const minutes = Number.isFinite(raw) ? raw : 1
    // 下限 15 秒（0.25 分钟），避免对 B站接口轮询过频
    return Math.max(15_000, Math.round(Math.max(0.25, minutes) * 60_000))
  }

  function armDmTimer(ms) {
    if (dmTimer !== null) {
      try { timerApi.clearInterval(dmTimer) } catch { /* ignore */ }
      dmTimer = null
    }
    dmTimerMs = ms
    dmTimer = timerApi.setInterval(() => runDmTimer(), ms)
    try { dmTimer?.unref?.() } catch { /* ignore */ }
  }

  function armTimers() {
    clearTimers()
    schedulerTimer = timerApi.setInterval(() => runSchedulerTimer(), scheduleIntervalMs)
    try { schedulerTimer?.unref?.() } catch { /* ignore */ }
    let intervalMs = 60_000
    try {
      const cfg = refreshConfig()
      lastConfig = cfg
      intervalMs = dmWatchIntervalMs(cfg)
    } catch (error) {
      recordError('config', error)
    }
    armDmTimer(intervalMs)
  }

  function syncDmTimer(cfg) {
    if (lifecycle !== 'running' || dmTimer === null) return
    const desired = dmWatchIntervalMs(cfg)
    if (desired !== dmTimerMs) armDmTimer(desired)
  }

  function activeDutyEntry() {
    for (const entry of activeWork.values()) {
      if (entry.kind === 'duty') return entry
    }
    return null
  }

  function acquireLockFn() {
    if (typeof lock === 'function') return lock
    if (lock && typeof lock.acquire === 'function') return (options) => lock.acquire(options)
    if (lock && typeof lock.acquireServiceLock === 'function') return (options) => lock.acquireServiceLock(options)
    return null
  }

  let preAcquiredUsed = false

  async function resolveLockAcquisition() {
    const fn = acquireLockFn()
    if (fn) return await fn({ appHome: home, now: () => nowMs() })
    if (lock && typeof lock === 'object' && typeof lock.acquired === 'boolean'
      && typeof lock.release === 'function' && !preAcquiredUsed) {
      preAcquiredUsed = true
      return lock
    }
    return await acquireServiceLock({ appHome: home, now: () => nowMs() })
  }

  function sanitizeOwner(owner) {
    if (!isPlainObject(owner)) return null
    return {
      pid: Number.isInteger(owner.pid) ? owner.pid : (Number.isFinite(Number(owner.pid)) ? Number(owner.pid) : null),
      startedAt: Number.isFinite(Number(owner.startedAt)) ? Number(owner.startedAt) : null,
    }
  }

  async function start() {
    if (startPromise) return startPromise
    startPromise = (async () => {
      try {
        if (lifecycle === 'running' && lockHeld) return
        if (lifecycle === 'stopping' && stopPromise) {
          try { await stopPromise } catch { /* 旧 stop 已兜底 */ }
        }
        stopRequested = false
        stopPromise = null
        stopReason = ''
        let acq
        try {
          acq = await resolveLockAcquisition()
        } catch (error) {
          recordError('lock', error)
          lockBlocked = true
          lockHeld = null
          lockOwner = null
          lifecycle = 'lock_not_acquired'
          return
        }
        if (!acq || acq.acquired !== true) {
          lockBlocked = true
          lockHeld = null
          lockOwner = sanitizeOwner(acq?.owner)
          lifecycle = 'lock_not_acquired'
          return
        }
        lockHeld = typeof acq.release === 'function' ? acq.release : () => {}
        lockOwner = sanitizeOwner(acq.owner)
        lockBlocked = false
        if (stopRequested) {
          // 抢锁期间已经收到 stop：立刻把锁放回去，不进入恢复/定时器
          const rel = lockHeld
          lockHeld = null
          lockOwner = null
          try { await rel() } catch (error) { recordError('lock', error) }
          lifecycle = 'stopped'
          stoppedAtMs = safeNowMs()
          return
        }
        lifecycle = 'running'
        startedAtMs = safeNowMs()
        stoppedAtMs = 0
        dmNextAt = 0

        await recoverOnStart()
        if (stopRequested) {
          if (lockHeld) {
            const rel = lockHeld
            lockHeld = null
            try { await rel() } catch (error) { recordError('lock', error) }
          }
          lifecycle = 'stopped'
          stoppedAtMs = safeNowMs()
          return
        }
        armTimers()
        let cfg = lastConfig
        if (!cfg) {
          try { cfg = refreshConfig(); lastConfig = cfg } catch (error) { recordError('config', error) }
        }
        // 启动时恢复已到期的延迟任务
        await processDueDelayedJobs(cfg || normalizeConfig({}))
      } catch (error) {
        recordError('lifecycle', error)
      } finally {
        startPromise = null
      }
    })()
    return startPromise
  }

  async function stop({ reason } = {}) {
    if (stopPromise) return stopPromise
    stopPromise = (async () => {
      stopRequested = true
      stopReason = typeof reason === 'string' && reason.trim() ? reason.trim().slice(0, 80) : 'stopped'
      if (lifecycle === 'running' || lifecycle === 'stopping') lifecycle = 'stopping'
      clearTimers()

      const snapshot = Array.from(activeWork.values())
      for (const entry of snapshot) {
        try { entry.controller.abort(new Error(stopReason)) } catch { /* ignore */ }
      }
      const pending = []
      if (startPromise) pending.push(startPromise)
      if (tickInFlight) pending.push(tickInFlight)
      for (const entry of snapshot) pending.push(entry.promise)
      if (pending.length) {
        let timeoutHandle = null
        try {
          await Promise.race([
            Promise.allSettled(pending),
            new Promise((resolve) => {
              timeoutHandle = globalThis.setTimeout(resolve, stopTimeoutMs)
              if (typeof timeoutHandle?.unref === 'function') timeoutHandle.unref()
            }),
          ])
        } finally {
          if (timeoutHandle !== null) {
            try { globalThis.clearTimeout(timeoutHandle) } catch { /* ignore */ }
          }
        }
      }

      // 最终状态：仍非终态的活动任务一律落为 cancelled（绝不伪造 completed）
      for (const entry of snapshot) {
        try {
          await finalizeTask(entry.taskId, {
            state: 'cancelled',
            error: { code: 'stopped', message: `service stopped: ${stopReason}` },
          }, { forceCancel: true, cancelReason: stopReason })
        } catch { /* ignore */ }
      }

      if (activeRunLockToken) {
        releaseRunLockRecord(activeRunLockToken)
        activeRunLockToken = null
      }
      if (currentDmLockToken) {
        releaseDmLock(currentDmLockToken)
        currentDmLockToken = null
      }
      dmBusy = false
      dmNextAt = 0

      if (lockHeld) {
        const rel = lockHeld
        lockHeld = null
        try { await rel() } catch (error) { recordError('lock', error) }
      }
      lockBlocked = false
      lockOwner = null
      stoppedAtMs = safeNowMs()
      lifecycle = 'stopped'
    })().catch((error) => { recordError('lifecycle', error) })
    return stopPromise
  }

  async function waitForIdle() {
    for (;;) {
      const pending = []
      if (tickInFlight) pending.push(tickInFlight)
      for (const entry of activeWork.values()) pending.push(entry.promise)
      if (!pending.length) return
      await Promise.allSettled(pending)
      if (!tickInFlight && activeWork.size === 0) return
    }
  }

  // ───────────────────────── 配置与旧文件读取 ─────────────────────────

  function refreshConfig() {
    if (typeof configStore.refresh === 'function') {
      try { configStore.refresh() } catch { /* 读取失败仍尝试 get */ }
    }
    let raw
    if (typeof configStore.get === 'function') raw = configStore.get()
    else raw = configStore.loadConfig()
    if (!isPlainObject(raw)) throw new Error('configuration is not an object')
    return normalizeConfig(raw)
  }

  function readLegacyJson(name) {
    try {
      const file = path.join(home, name)
      if (!existsSync(file)) return null
      const parsed = JSON.parse(readFileSync(file, 'utf8'))
      return isPlainObject(parsed) ? parsed : null
    } catch {
      return null
    }
  }

  function readStateSafe() {
    try {
      const state = stateStore.readState()
      return isPlainObject(state) ? state : {}
    } catch {
      return {}
    }
  }

  function patchState(patch) {
    return stateStore.patchState(patch)
  }

  function toWindowsMap(raw) {
    const out = {}
    if (!isPlainObject(raw)) return out
    for (const [key, value] of Object.entries(raw)) {
      if (typeof key === 'string' && key.length <= 64 && value === true) out[key] = true
    }
    return out
  }

  function toWindowTriesMap(raw) {
    const out = {}
    if (!isPlainObject(raw)) return out
    for (const [key, value] of Object.entries(raw)) {
      const n = Number(value)
      if (typeof key === 'string' && key.length <= 64 && Number.isInteger(n) && n > 0) out[key] = n
    }
    return out
  }

  /** 本轮有效的每日调度账本：新 stateStore 记录优先，旧 state.json 只读合并。 */
  function effectiveAutoState(state, today) {
    const ours = isPlainObject(state.automation) ? state.automation : {}
    const legacy = readLegacyJson('state.json') || {}
    const prevDay = previousLocalDayKey(today)
    const keepWindowKey = (key) => key.startsWith(`${today}:`) || (prevDay !== null && key.startsWith(`${prevDay}:`))
    const keepByKey = (raw, mapFn) => {
      const out = {}
      const mapped = mapFn(raw)
      for (const [key, value] of Object.entries(mapped)) {
        if (keepWindowKey(key)) out[key] = value
      }
      return out
    }
    const keepWindows = (raw) => keepByKey(raw, toWindowsMap)
    const keepTries = (raw) => keepByKey(raw, toWindowTriesMap)
    const num = (value) => {
      const parsed = Number(value)
      return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0
    }
    const out = {
      day: today,
      count: 0,
      picked: 0,
      manualExtra: 0,
      // 跨本地零点仍在夜间窗口：保留今天与昨天的窗口键（含旧 state.json 的只读记录）
      windows: { ...keepWindows(legacy.windows), ...keepWindows(ours.windows) },
      windowTries: { ...keepTries(legacy.windowTries), ...keepTries(ours.windowTries) },
      lastRunAt: 0,
      lastWhy: '',
      lastManualAt: Math.max(num(ours.lastManualAt), num(legacy.lastManualAt)),
    }
    const merge = (src) => {
      if (!isPlainObject(src)) return
      out.count = Math.max(out.count, num(src.count))
      out.picked = Math.max(out.picked, num(src.picked))
      out.manualExtra = Math.max(out.manualExtra, num(src.manualExtra))
      const runAt = toMs(src.lastRunAt)
      if (Number.isFinite(runAt)) out.lastRunAt = Math.max(out.lastRunAt, runAt)
      if (typeof src.lastWhy === 'string' && src.lastWhy && !out.lastWhy) out.lastWhy = src.lastWhy.slice(0, 64)
      for (const [key, value] of Object.entries(keepTries(src.windowTries))) {
        out.windowTries[key] = Math.max(out.windowTries[key] || 0, value)
      }
    }
    if (ours.day === today) merge(ours)
    if (legacy.day === today) merge(legacy)
    return out
  }

  function countPickedToday(auto, cfg, date) {
    const today = dayKey(date)
    let picked = Math.max(0, Number(auto?.picked) || 0)
    try {
      const report = typeof stateStore.readReport === 'function' ? stateStore.readReport({ day: today }) : null
      if (typeof report === 'string') picked = Math.max(picked, countReportPicks(report))
    } catch { /* 报告读不到就退回状态账本 */ }
    if (cfg.reportLevel === 'off') {
      try {
        const rows = typeof stateStore.readSeen === 'function' ? stateStore.readSeen({}) : []
        if (Array.isArray(rows)) {
          const seenPicked = rows.filter((row) => row && row.day === today && isPickedStatus(row.status)).length
          picked = Math.max(picked, seenPicked)
        }
      } catch { /* 判重表读不到就按 0 算 */ }
    }
    return picked
  }

  // ───────────────────────── 运行锁（跨宿主/跨进程） ─────────────────────────

  function readRunLockRecord() {
    const state = readStateSafe()
    const own = isPlainObject(state.automationRunLock) ? state.automationRunLock : null
    if (own) {
      return {
        pid: Number(own.pid),
        startedAt: toMs(own.startedAt),
        token: typeof own.token === 'string' ? own.token : '',
        reason: typeof own.reason === 'string' ? own.reason : '',
        taskId: typeof own.taskId === 'string' ? own.taskId : null,
        source: 'state',
      }
    }
    const legacy = readLegacyJson('run-lock.json')
    if (legacy && Number(legacy.pid) > 0) {
      const startedAt = Number(legacy.ts)
      if (Number.isFinite(startedAt) && startedAt > 0) {
        return { pid: Number(legacy.pid), startedAt, token: '', reason: String(legacy.why || ''), taskId: null, source: 'legacy' }
      }
    }
    return null
  }

  function inspectRunLock(now) {
    const record = readRunLockRecord()
    if (!record) return { busy: false, stale: false, record: null }
    if (record.taskId) {
      try {
        const task = taskStore.get(record.taskId)
        if (!task || TERMINAL_STATES.has(task.state)) return { busy: false, stale: true, record }
      } catch { /* 查不到任务按陈旧处理 */ }
    }
    const fresh = Number.isFinite(record.startedAt) && now - record.startedAt < runLockTtlMs
    if (!fresh) return { busy: false, stale: true, record }
    if (record.source === 'legacy') {
      if (record.pid === process.pid) return { busy: false, stale: true, record }
      return pidAlive(record.pid) ? { busy: true, stale: false, record } : { busy: false, stale: true, record }
    }
    if (record.pid === process.pid) {
      // 同一进程里没有活动值班却留着锁 ⇒ 上次失败的残留
      return activeDutyEntry() ? { busy: true, stale: false, record } : { busy: false, stale: true, record }
    }
    return pidAlive(record.pid) ? { busy: true, stale: false, record } : { busy: false, stale: true, record }
  }

  function clearStaleRunLockRecord(record) {
    if (!record || record.source !== 'state') return
    try { patchState({ automationRunLock: null }) } catch (error) { recordError('state', error) }
  }

  function acquireRunLockRecord({ now, reason, taskId }) {
    const token = randomBytes(12).toString('hex')
    patchState({
      automationRunLock: {
        pid: process.pid,
        startedAt: now,
        token,
        reason: String(reason || 'auto').slice(0, 40),
        taskId: taskId || null,
      },
    })
    return token
  }

  function releaseRunLockRecord(token) {
    if (!token) return
    try {
      const state = readStateSafe()
      const record = state.automationRunLock
      if (isPlainObject(record) && record.token === token) patchState({ automationRunLock: null })
    } catch (error) {
      recordError('state', error)
    }
  }

  // ───────────────────────── 任务收尾 ─────────────────────────

  function resultError(result, defaultCode, defaultMessage) {
    const error = result?.error
    let code = defaultCode
    let message = defaultMessage
    if (isPlainObject(error)) {
      if (typeof error.code === 'string' && error.code) code = error.code.slice(0, 64)
      if (typeof error.message === 'string' && error.message) message = error.message.slice(0, 500)
    } else if (typeof error === 'string' && error) {
      message = error.slice(0, 500)
    } else if (result?.state === 'skipped' && typeof result?.reason === 'string' && result.reason) {
      code = result.reason.slice(0, 64)
      message = 'task skipped'
    }
    return { code, message }
  }

  async function finalizeTask(taskId, result, { forceCancel = false, cancelReason = 'stopped' } = {}) {
    if (typeof taskId !== 'string' || taskId === '') return null
    let current
    try { current = taskStore.get(taskId) } catch { return null }
    if (!current) return null
    if (TERMINAL_STATES.has(current.state)) return current
    if (forceCancel) {
      const error = { code: 'stopped', message: `service stopped: ${cancelReason || 'stopped'}`.slice(0, 200) }
      try {
        if (current.state === 'queued') {
          return taskStore.transition(taskId, 'cancelled', { stage: 'cancelled', error })
        }
        if (current.state === 'running') {
          return taskStore.transition(taskId, 'cancelled', { stage: 'cancelled', error })
        }
      } catch (error2) {
        if (error2?.code !== 'invalid_transition') recordError('task', error2)
      }
      return null
    }
    const rawState = isPlainObject(result) && typeof result.state === 'string' ? result.state : (result?.error ? 'failed' : 'completed')
    const target = rawState === 'completed'
      ? 'completed'
      : (rawState === 'failed' ? 'failed' : (rawState === 'cancelled' || rawState === 'skipped' ? 'cancelled' : 'failed'))
    try {
      if (current.state === 'queued') {
        if (target === 'cancelled') {
          return taskStore.transition(taskId, 'cancelled', {
            stage: 'cancelled',
            error: resultError(result, 'cancelled', 'Task cancelled'),
          })
        }
        taskStore.transition(taskId, 'running', { stage: 'running' })
        current = taskStore.get(taskId)
        if (!current || TERMINAL_STATES.has(current.state)) return current
      }
      if (target === 'completed') {
        const patch = {
          stage: 'completed',
          summary: typeof result?.summary === 'string' && result.summary.trim()
            ? result.summary.slice(0, 1000)
            : '任务已完成',
        }
        if (isPlainObject(result?.usage)) patch.usage = result.usage
        return taskStore.transition(taskId, 'completed', patch)
      }
      if (target === 'cancelled') {
        return taskStore.transition(taskId, 'cancelled', {
          stage: 'cancelled',
          error: resultError(result, 'cancelled', 'Task cancelled'),
        })
      }
      return taskStore.transition(taskId, 'failed', {
        stage: 'failed',
        error: resultError(result, 'failed', 'Task failed'),
      })
    } catch (error) {
      if (error?.code !== 'invalid_transition') recordError('task', error)
      return null
    }
  }

  // ───────────────────────── 延迟任务（持久化在任务记录里） ─────────────────────────

  function listAllTasks() {
    const out = []
    let before
    for (let page = 0; page < 100; page++) {
      let list
      try {
        list = taskStore.list({ limit: 100, ...(before ? { before } : {}) })
      } catch {
        break
      }
      if (!Array.isArray(list) || list.length === 0) break
      out.push(...list)
      if (list.length < 100) break
      const last = list[list.length - 1]
      if (!last || typeof last.task_id !== 'string' || last.task_id === before) break
      before = last.task_id
    }
    return out
  }

  function jobMetaOf(record) {
    const meta = record?.config_snapshot?.[JOB_META_KEY]
    return isPlainObject(meta) ? meta : null
  }

  function dueAtOf(record) {
    const meta = jobMetaOf(record)
    if (!meta) return null
    const due = Number(meta.dueAt)
    return Number.isFinite(due) && due >= 0 ? due : null
  }

  function normalizeDueAt(value, fallback) {
    const raw = value === undefined ? fallback : value
    const ms = toMs(raw)
    if (!Number.isFinite(ms)) throw new TypeError('dueAt must be a finite date')
    return Math.trunc(ms)
  }

  function sanitizeJobPayload(kind, payload) {
    if (payload === undefined || payload === null) return {}
    if (!isPlainObject(payload)) throw new TypeError('payload must be a plain object')
    const allowed = kind === 'asr' ? new Set(['bvid', 'jobId']) : new Set(['roundTaskId'])
    const out = {}
    for (const [key, value] of Object.entries(payload)) {
      if (!allowed.has(key)) throw new TypeError(`unsupported delayed job payload field: ${String(key).slice(0, 40)}`)
      if (value === undefined || value === null) continue
      if (typeof value !== 'string') throw new TypeError(`${key} must be a string`)
      const text = value.trim()
      if (!text || text.length > 128 || /[\u0000-\u001f\u007f]/.test(text)) throw new TypeError(`invalid ${key}`)
      out[key] = text
    }
    if (kind === 'asr') {
      if (out.bvid !== undefined && !BVID_RE.test(out.bvid)) throw new TypeError('invalid bvid')
      if (out.jobId !== undefined && !JOB_ID_RE.test(out.jobId)) throw new TypeError('invalid jobId')
    }
    if (kind === 'comment_verify' && out.roundTaskId !== undefined && !JOB_ID_RE.test(out.roundTaskId)) {
      throw new TypeError('invalid roundTaskId')
    }
    return out
  }

  function findPendingDelayedTask(kind, field, value) {
    for (const record of listAllTasks()) {
      if (!record || record.kind !== kind || record.state !== 'queued') continue
      const meta = jobMetaOf(record)
      if (meta && meta[field] === value) return record
    }
    return null
  }

  function scheduleDelayedJob({ kind, dueAt, payload = {}, trigger = DELAYED_TRIGGER } = {}) {
    if (!DELAYED_SET.has(kind)) throw new TypeError('unsupported delayed job kind')
    const due = normalizeDueAt(dueAt, nowMs())
    const clean = sanitizeJobPayload(kind, payload)
    if (kind === 'comment_verify' && clean.roundTaskId) {
      const existing = findPendingDelayedTask(kind, 'roundTaskId', clean.roundTaskId)
      if (existing) return existing
    }
    return taskStore.create({
      kind,
      trigger: truncateLabel(trigger, DELAYED_TRIGGER),
      configSnapshot: { [JOB_META_KEY]: { kind, dueAt: due, ...clean } },
    })
  }

  function scheduleCommentVerify({ dueAt, roundTaskId } = {}) {
    const payload = roundTaskId === undefined || roundTaskId === null ? {} : { roundTaskId }
    return scheduleDelayedJob({
      kind: 'comment_verify',
      dueAt: dueAt === undefined ? nowMs() + verifyDelayMs : dueAt,
      payload,
    })
  }

  function scheduleAsrJob({ bvid, jobId, dueAt } = {}) {
    if (typeof bvid !== 'string' || !BVID_RE.test(bvid.trim())) throw new TypeError('invalid bvid')
    if (typeof jobId !== 'string' || !JOB_ID_RE.test(jobId.trim())) throw new TypeError('invalid jobId')
    return scheduleDelayedJob({
      kind: 'asr',
      dueAt: dueAt === undefined ? nowMs() : dueAt,
      payload: { bvid: bvid.trim(), jobId: jobId.trim() },
    })
  }

  async function defaultCommentVerifyHandler({ signal } = {}) {
    if (signal?.aborted) throw Object.assign(new Error('aborted'), { code: 'aborted' })
    let cred = null
    try { cred = defaultLoadCred(home) } catch { cred = null }
    if (!cred) return { skipped: true, reason: 'no_credential', summary: '评论复核已跳过：没有登录凭证' }
    const mod = await import('./verify.mjs')
    if (signal?.aborted) throw Object.assign(new Error('aborted'), { code: 'aborted' })
    const memoryDir = typeof stateStore?.evidenceDir === 'string' && stateStore.evidenceDir !== ''
      ? stateStore.evidenceDir
      : (home ? path.join(home, 'memory', 'evidence') : '')
    const ledgerDir = typeof stateStore?.ledgerDir === 'string' && stateStore.ledgerDir !== ''
      ? stateStore.ledgerDir
      : (home ? path.join(home, 'memory', 'ledger') : '')
    const result = await mod.verifyRecent(home, { log: () => {}, memoryDir, ledgerDir })
    if (signal?.aborted) throw Object.assign(new Error('aborted'), { code: 'aborted' })
    if (result && typeof result.text === 'string' && Array.isArray(result.checked) && result.checked.length) {
      try { mod.appendVerifyToReport(home, result.text, { memoryDir }) } catch { /* 报告追加失败不误报任务失败 */ }
    }
    const count = Array.isArray(result?.checked) ? result.checked.length : 0
    try {
      const cfgNow = refreshConfig()
      if (cfgNow && cfgNow.memoryEnabled === true && memoryStore && typeof memoryStore.recordEvent === 'function') {
        memoryStore.recordEvent({
          kind: 'comment_verify',
          summary: `评论复核完成：检查 ${count} 条`,
          tags: ['comment_verify'],
          importance: 3,
          trust: 'verified_outcome',
        })
      }
    } catch { /* ignore */ }
    return { summary: `评论复核完成：检查 ${count} 条` }
  }

  async function defaultAsrJobHandler() {
    throw Object.assign(new Error('ASR delayed job handler is not configured'), { code: 'asr_unavailable' })
  }

  function resolveJobHandler(kind) {
    if (isPlainObject(jobHandlers) && typeof jobHandlers[kind] === 'function') return jobHandlers[kind]
    if (kind === 'comment_verify') {
      if (typeof verifyComments === 'function') return verifyComments
      return defaultCommentVerifyHandler
    }
    if (kind === 'asr') {
      if (typeof transcribeJob === 'function') return transcribeJob
      return defaultAsrJobHandler
    }
    return null
  }

  function safeJobSummary(kind, out) {
    if (out && typeof out.summary === 'string' && out.summary.trim()) return out.summary.slice(0, 1000)
    return kind === 'comment_verify' ? '评论复核已完成' : '后台任务已完成'
  }

  async function runDelayedJob(record, cfg, meta) {
    let moved
    try {
      moved = taskStore.transition(record.task_id, 'running', { stage: 'running' })
    } catch {
      return { action: 'skipped', reason: 'state_changed' }
    }
    if (!moved) return { action: 'skipped', reason: 'state_changed' }
    const controller = new AbortController()
    const key = `job:${record.task_id}`
    const tracked = (async () => {
      try {
        if (stopRequested || controller.signal.aborted) {
          await finalizeTask(record.task_id, {
            state: 'cancelled',
            error: { code: 'stopped', message: `service stopped: ${stopReason || 'stopped'}` },
          }, { forceCancel: true, cancelReason: stopReason || 'stopped' })
          return { action: 'cancelled', reason: 'stopped' }
        }
        const handler = resolveJobHandler(record.kind)
        if (!handler) throw Object.assign(new Error('delayed job handler is not configured'), { code: 'handler_unavailable' })
        const out = await handler({
          task: record,
          job: meta,
          payload: meta,
          config: cfg,
          signal: controller.signal,
          appHome: home,
          stateStore,
          taskStore,
          dutyAgent,
          dmService,
        })
        if (stopRequested || controller.signal.aborted) {
          await finalizeTask(record.task_id, {
            state: 'cancelled',
            error: { code: 'stopped', message: `service stopped: ${stopReason || 'stopped'}` },
          }, { forceCancel: true, cancelReason: stopReason || 'stopped' })
          return { action: 'cancelled', reason: 'stopped' }
        }
        if (isPlainObject(out) && out.skipped === true) {
          const reasonCode = typeof out.reason === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(out.reason)
            ? out.reason
            : 'skipped'
          const message = typeof out.summary === 'string' && out.summary.trim()
            ? out.summary.slice(0, 500)
            : 'delayed job skipped'
          try {
            taskStore.transition(record.task_id, 'cancelled', {
              stage: 'cancelled',
              error: { code: reasonCode, message },
            })
          } catch (error) {
            if (error?.code !== 'invalid_transition') recordError('job', error)
          }
          return { action: 'cancelled', reason: reasonCode }
        }
        const patch = { stage: 'completed', summary: safeJobSummary(record.kind, out) }
        if (out && typeof out.reportRef === 'string' && /^out\/\d{4}-\d{2}-\d{2}\.md$/.test(out.reportRef)) {
          patch.report_ref = out.reportRef
        }
        try {
          taskStore.transition(record.task_id, 'completed', patch)
        } catch (error) {
          if (error?.code !== 'invalid_transition') recordError('job', error)
        }
        return { action: 'completed', reason: 'done' }
      } catch (error) {
        if (stopRequested || controller.signal.aborted) {
          await finalizeTask(record.task_id, {
            state: 'cancelled',
            error: { code: 'stopped', message: `service stopped: ${stopReason || 'stopped'}` },
          }, { forceCancel: true, cancelReason: stopReason || 'stopped' })
          return { action: 'cancelled', reason: 'stopped' }
        }
        const errorInfo = { code: safeErrorCode(error, 'job_failed'), message: redactMessage(error) || 'delayed job failed' }
        try {
          taskStore.transition(record.task_id, 'failed', { stage: 'failed', error: errorInfo })
        } catch (error2) {
          if (error2?.code !== 'invalid_transition') recordError('job', error2)
        }
        recordError('job', error)
        return { action: 'failed', reason: errorInfo.code }
      }
    })().catch((error) => {
      recordError('job', error)
      return { action: 'failed', reason: 'job_error' }
    })
    activeWork.set(key, { kind: record.kind, taskId: record.task_id, controller, promise: tracked })
    tracked.then(() => {
      if (activeWork.get(key)?.promise === tracked) activeWork.delete(key)
    })
    return await tracked
  }

  async function processDueDelayedJobs(cfg) {
    const now = safeNowMs()
    const tasks = listAllTasks()
    const invalid = []
    const due = []
    for (const record of tasks) {
      if (!record || !DELAYED_SET.has(record.kind) || record.state !== 'queued') continue
      const dueAt = dueAtOf(record)
      if (dueAt === null) {
        invalid.push(record)
        continue
      }
      if (dueAt <= now) due.push({ record, dueAt })
    }
    for (const record of invalid) {
      try {
        taskStore.transition(record.task_id, 'cancelled', {
          stage: 'cancelled',
          error: { code: 'invalid_job', message: 'delayed job has no valid due time' },
        })
      } catch { /* 可能已被并发处理 */ }
    }
    due.sort((a, b) => a.dueAt - b.dueAt || String(a.record.created_at).localeCompare(String(b.record.created_at)))
    let ran = 0
    let failed = 0
    for (const { record } of due) {
      if (stopRequested || lifecycle === 'stopping' || lifecycle === 'stopped') break
      const meta = jobMetaOf(record) || {}
      const outcome = await runDelayedJob(record, cfg, meta)
      if (outcome.action === 'completed') ran++
      else if (outcome.action === 'failed') failed++
      lastJob = {
        at: isoNow(),
        kind: record.kind,
        taskId: record.task_id,
        action: outcome.action,
        reason: outcome.reason || null,
      }
    }
    return { ran, failed }
  }

  // ───────────────────────── 值班调度 ─────────────────────────

  function invokeDuty({ taskId, trigger, signal, roundPlan }) {
    try {
      return Promise.resolve(dutyAgent.runDuty({
        taskId,
        trigger,
        signal,
        ...(roundPlan ? { roundTarget: roundPlan.target, roundIndex: roundPlan.index, roundTotal: roundPlan.total, window: roundPlan.window } : {}),
      }))
    } catch (error) {
      return Promise.reject(error)
    }
  }

  function mergeTokenUsage(base, extra) {
    const add = normalizeTokenUsage(extra)
    const cur = normalizeTokenUsage(base)
    if (!add) return cur
    if (!cur) return add
    const out = {
      inputTokens: cur.inputTokens + add.inputTokens,
      outputTokens: cur.outputTokens + add.outputTokens,
      totalTokens: cur.totalTokens + add.totalTokens,
    }
    if (cur.cacheHitTokens !== undefined || cur.cacheMissTokens !== undefined
      || add.cacheHitTokens !== undefined || add.cacheMissTokens !== undefined) {
      out.cacheHitTokens = (cur.cacheHitTokens || 0) + (add.cacheHitTokens || 0)
      out.cacheMissTokens = (cur.cacheMissTokens || 0) + (add.cacheMissTokens || 0)
    }
    return out
  }

  const TOKEN_HISTORY_MAX = 50

  function recordDutyTokenUsage({ taskId, trigger, usage, memoryUsage = null, day, at }) {
    const current = normalizeTokenUsage(usage)
    if (!current) return null
    const memory = normalizeTokenUsage(memoryUsage)
    const state = readStateSafe()
    const prev = isPlainObject(state.tokenUsage) && state.tokenUsage.day === day
      ? state.tokenUsage
      : null
    const prevInput = prev ? Math.max(0, Number(prev.inputTokens) || 0) : 0
    const prevOutput = prev ? Math.max(0, Number(prev.outputTokens) || 0) : 0
    const prevTotal = prev ? Math.max(0, Number(prev.totalTokens) || 0) : 0
    const prevRounds = prev ? Math.max(0, Math.floor(Number(prev.rounds) || 0)) : 0
    const prevHasCache = prev && (prev.cacheHitTokens !== undefined || prev.cacheMissTokens !== undefined)
    const hasCache = current.cacheHitTokens !== undefined || current.cacheMissTokens !== undefined
    const prevHasMemory = prev && (prev.memoryTotalTokens !== undefined || prev.memoryInputTokens !== undefined)
    const memoryTotals = {
      memoryInputTokens: (prev ? Math.max(0, Number(prev.memoryInputTokens) || 0) : 0) + (memory ? memory.inputTokens : 0),
      memoryOutputTokens: (prev ? Math.max(0, Number(prev.memoryOutputTokens) || 0) : 0) + (memory ? memory.outputTokens : 0),
      memoryTotalTokens: (prev ? Math.max(0, Number(prev.memoryTotalTokens) || 0) : 0) + (memory ? memory.totalTokens : 0),
    }
    const roundRecord = {
      taskId: typeof taskId === 'string' ? taskId : null,
      trigger: typeof trigger === 'string' ? trigger.slice(0, 32) : '',
      at,
      ...current,
      ...(memory
        ? {
            memoryInputTokens: memory.inputTokens,
            memoryOutputTokens: memory.outputTokens,
            memoryTotalTokens: memory.totalTokens,
            ...(memory.cacheHitTokens !== undefined || memory.cacheMissTokens !== undefined
              ? { memoryCacheHitTokens: memory.cacheHitTokens || 0, memoryCacheMissTokens: memory.cacheMissTokens || 0 }
              : {}),
          }
        : {}),
    }
    const prevHistory = prev && Array.isArray(prev.history) ? prev.history : []
    const history = [...prevHistory, roundRecord].slice(-TOKEN_HISTORY_MAX)
    const next = {
      day,
      rounds: prevRounds + 1,
      inputTokens: prevInput + current.inputTokens,
      outputTokens: prevOutput + current.outputTokens,
      totalTokens: prevTotal + current.totalTokens,
      ...(hasCache || prevHasCache
        ? {
            cacheHitTokens: (prev ? Math.max(0, Number(prev.cacheHitTokens) || 0) : 0) + (current.cacheHitTokens || 0),
            cacheMissTokens: (prev ? Math.max(0, Number(prev.cacheMissTokens) || 0) : 0) + (current.cacheMissTokens || 0),
          }
        : {}),
      ...(memory || prevHasMemory ? memoryTotals : {}),
      last: roundRecord,
      history,
    }
    patchState({ tokenUsage: next })
    return next
  }

  function updatePickedAfterDuty({ isManual, pickedBefore }) {
    const date = new Date(safeNowMs())
    let cfg = lastConfig
    try {
      cfg = refreshConfig()
      lastConfig = cfg
    } catch { /* 用上次配置 */ }
    const auto = effectiveAutoState(readStateSafe(), dayKey(date))
    const after = countPickedToday(auto, cfg || normalizeConfig({}), date)
    const picked = Math.max(auto.picked, after)
    let manualExtra = auto.manualExtra
    if (isManual) manualExtra += Math.max(0, after - pickedBefore)
    patchState({
      automation: {
        ...auto,
        day: dayKey(date),
        picked,
        manualExtra,
      },
    })
  }

  /**
   * 自动窗口的账本只在跑完后按结果落盘：completed 才把窗口记为已用；
   * 失败/取消记 windowTries，下一跳会重试；同一窗口累计失败
   * AUTOMATION_MAX_WINDOW_TRIES 次才认栽并关掉这个窗口（避免持续失败每 60 秒烧 token）。
   */
  function finishWindowRound(windowKey, succeeded) {
    if (!windowKey) return
    try {
      const today = dayKey(new Date(safeNowMs()))
      const auto = effectiveAutoState(readStateSafe(), today)
      const windows = { ...auto.windows }
      const windowTries = { ...auto.windowTries }
      if (succeeded) {
        delete windowTries[windowKey]
        windows[windowKey] = true
      } else {
        const tries = (Number(windowTries[windowKey]) || 0) + 1
        windowTries[windowKey] = tries
        if (tries >= AUTOMATION_MAX_WINDOW_TRIES) windows[windowKey] = true
      }
      patchState({ automation: { ...auto, day: today, windows, windowTries } })
    } catch (error) {
      recordError('state', error)
    }
  }

  function readReportTextFor(reportDay) {
    try {
      const report = typeof stateStore.readReport === 'function' ? stateStore.readReport({ day: reportDay }) : null
      return typeof report === 'string' ? report : null
    } catch {
      return null
    }
  }

  async function runDutyWork({
    taskId, trigger, isManual, window, windowKey, reportDay, reportBefore, reportLevel,
    pickedBefore, controller, rawPromise, runToken,
  }) {
    let result = null
    let rejected = null
    try {
      result = await rawPromise
    } catch (error) {
      rejected = error
      result = {
        state: 'failed',
        summary: null,
        error: { code: safeErrorCode(error, 'run_failed'), message: redactMessage(error) || 'duty round failed' },
      }
    }
    const aborted = stopRequested || controller.signal.aborted
    let reflectionUsage = null
    // 记忆捕获/整合/反思提取放在 finalizeTask 之前：反思使用 Provider 的 token 计入本轮 result.usage，
    // 这样任务记录、日报 Token 小节与 state.tokenUsage 的统计保持完整准确。
    if (!aborted) {
      try {
        const cfgNow = refreshConfig()
        if (cfgNow && cfgNow.memoryEnabled === true && memoryStore && typeof memoryStore.recordEvent === 'function') {
          const provisionalState = isPlainObject(result) && typeof result.state === 'string'
            ? result.state
            : (isPlainObject(result) && isPlainObject(result.error) ? 'failed' : 'completed')
          const summary = isPlainObject(result) && typeof result.summary === 'string' ? result.summary.trim() : ''
          const text = `值班轮（${trigger || 'auto'}）${provisionalState === 'skipped' ? 'cancelled' : provisionalState}`
            + ` · task ${taskId}`
            + (summary ? ` · ${summary.slice(0, 600)}` : '')
          memoryStore.recordEvent({
            kind: 'duty_round',
            summary: text,
            refs: [`task:${taskId}`],
            tags: ['duty_round', provisionalState === 'skipped' ? 'cancelled' : provisionalState],
            importance: 4,
            trust: 'verified_outcome',
          })
          if (memoryConsolidator && typeof memoryConsolidator.consolidate === 'function') {
            try { memoryConsolidator.consolidate({ force: false }) } catch { /* 整合失败不影响值班轮 */ }
          }
          if (cfgNow.memoryReflectEnabled !== false && memoryReflector && typeof memoryReflector.reflect === 'function') {
            try {
              const reportNow = reportLevel === 'off' ? '' : (readReportTextFor(reportDay) || '')
              const beforeText = typeof reportBefore === 'string' ? reportBefore : ''
              const deltaRaw = reportNow
                ? (beforeText && reportNow.startsWith(beforeText) ? reportNow.slice(beforeText.length) : reportNow.slice(-4000))
                : ''
              // 封面/画面帧的图片 Markdown 只属于日报展示，不送入记忆反思。
              const delta = deltaRaw
                .split(/\r?\n/)
                .filter((line) => !/^!\[[^\]]*\]\([^)]+\)(?:\s+"[^"]*")?\s*$/.test(line.trim()))
                .join('\n')
                .trim()
              const reflection = await memoryReflector.reflect({ reportText: delta, force: false })
              if (reflection && reflection.usage) {
                reflectionUsage = normalizeTokenUsage(reflection.usage)
                if (reflectionUsage && isPlainObject(result)) {
                  result.usage = mergeTokenUsage(result.usage, reflectionUsage)
                }
              }
            } catch { /* 反思提取失败不影响值班轮 */ }
          }
        }
      } catch { /* 记忆事件失败不影响值班轮 */ }
    }
    try {
      if (aborted) {
        await finalizeTask(taskId, {
          state: 'cancelled',
          error: { code: 'stopped', message: `service stopped: ${stopReason || 'stopped'}` },
        }, { forceCancel: true, cancelReason: stopReason || 'stopped' })
      } else {
        await finalizeTask(taskId, result)
      }
      let finalTaskState = null
      try { finalTaskState = taskStore.get(taskId)?.state || null } catch { /* ignore */ }
      const stateOut = aborted
        ? 'cancelled'
        : (isPlainObject(result) && typeof result.state === 'string' ? result.state : (finalTaskState || 'failed'))
      if (!aborted) {
        if (!isManual && windowKey) {
          // 与上游 #195 同口径：reportLevel=off 时没有报告可看 ⇒ 只信任务状态；
          // 其余档位必须真的产出/改动了当天报告才算这一档跑成（否则下一跳重试）。
          const produced = reportLevel === 'off'
            ? stateOut === 'completed'
            : readReportTextFor(reportDay) !== reportBefore
          try { finishWindowRound(windowKey, produced) } catch (error) { recordError('state', error) }
        }
        try { updatePickedAfterDuty({ isManual, pickedBefore }) } catch (error) { recordError('state', error) }
        const roundUsage = normalizeTokenUsage(isPlainObject(result) ? result.usage : null)
        if (roundUsage) {
          let dailyUsage = null
          try {
            dailyUsage = recordDutyTokenUsage({
              taskId,
              trigger,
              usage: roundUsage,
              memoryUsage: reflectionUsage,
              day: reportDay,
              at: isoNow(),
            })
          } catch (error) { recordError('state', error) }
          // 任务可能已被 Agent Core/值班 Agent 提前落为终态；把含记忆反思的完整 usage 写回任务记录。
          try {
            if (taskStore && typeof taskStore.updateUsage === 'function') taskStore.updateUsage(taskId, roundUsage)
          } catch (error) { recordError('task', error) }
          // Token 统计只做结构化存储（state.tokenUsage）+ 私信末尾展示，不写入日报 Markdown。
        }
        if (stateOut !== 'cancelled' && !stopRequested) {
          try { scheduleCommentVerify({ roundTaskId: taskId }) } catch (error) { recordError('jobs', error) }
        }
      }
      if (rejected) recordError('duty', rejected)
      lastRun = {
        at: isoNow(),
        taskId,
        trigger,
        window: window || null,
        state: stateOut === 'skipped' ? 'cancelled' : stateOut,
        reason: aborted ? 'stopped' : null,
        ...(isPlainObject(result) && isPlainObject(result.usage) ? { usage: normalizeTokenUsage(result.usage) } : {}),
      }
    } finally {
      releaseRunLockRecord(runToken)
      if (activeRunLockToken === runToken) activeRunLockToken = null
    }
  }

  async function startDutyTask({ trigger, window, cfg, date, now, isManual, auto, pickedBefore, roundPlan = null }) {
    if (stopRequested) return { action: 'skipped', reason: 'stopped' }
    if (activeDutyEntry()) return { action: 'skipped', reason: 'run_busy' }
    const lockInfo = inspectRunLock(now)
    if (lockInfo.busy) return { action: 'skipped', reason: 'run_busy' }
    if (lockInfo.stale) clearStaleRunLockRecord(lockInfo.record)

    const triggerLabel = isManual ? 'manual' : 'auto'
    let created
    try {
      created = taskStore.create({
        kind: 'duty_round',
        trigger: triggerLabel,
        configSnapshot: taskConfigSnapshot(cfg),
      })
    } catch (error) {
      recordError('task', error)
      return { action: 'skipped', reason: 'task_create_failed' }
    }
    const taskId = created.task_id
    let runToken
    try {
      runToken = acquireRunLockRecord({ now, reason: window || triggerLabel, taskId })
    } catch (error) {
      recordError('state', error)
      await finalizeTask(taskId, {
        state: 'cancelled',
        error: { code: 'state_write_failed', message: 'failed to persist run lock' },
      })
      return { action: 'skipped', reason: 'state_write_failed' }
    }

    const day = dayKey(date)
    const windowKey = isManual ? null : scheduleWindowKey(window, date)
    const reportDay = day
    const reportLevel = cfg.reportLevel === 'off' ? 'off' : 'full'
    const reportBefore = isManual ? null : readReportTextFor(reportDay)
    const nextAuto = isManual
      ? { ...auto, day, lastManualAt: now }
      : {
        ...auto,
        day,
        count: auto.count + 1,
        lastRunAt: date.toISOString(),
        lastWhy: window,
      }
    try {
      patchState({ automation: nextAuto })
    } catch (error) {
      recordError('state', error)
      releaseRunLockRecord(runToken)
      await finalizeTask(taskId, {
        state: 'cancelled',
        error: { code: 'state_write_failed', message: 'failed to persist schedule state' },
      })
      return { action: 'skipped', reason: 'state_write_failed' }
    }
    activeRunLockToken = runToken
    const controller = new AbortController()
    const rawPromise = invokeDuty({ taskId, trigger: triggerLabel, signal: controller.signal, roundPlan })
    const key = `duty:${taskId}`
    const workPromise = runDutyWork({
      taskId,
      trigger: triggerLabel,
      isManual,
      window,
      windowKey,
      reportDay,
      reportBefore,
      reportLevel,
      pickedBefore,
      controller,
      rawPromise,
      runToken,
    }).catch((error) => { recordError('duty', error) })
    activeWork.set(key, { kind: 'duty', taskId, controller, promise: workPromise })
    workPromise.then(() => {
      if (activeWork.get(key)?.promise === workPromise) activeWork.delete(key)
    })
    return { action: 'ran', reason: 'ran', taskId, trigger: triggerLabel, window: window || null }
  }

  async function scheduleAuto(cfg, now) {
    if (stopRequested) return { action: 'skipped', reason: 'stopped' }
    if (!cfg.peakValley) return { action: 'skipped', reason: 'peak_valley_off' }
    if (typeof providerReady === 'function') {
      let ready = false
      try { ready = providerReady() === true } catch { ready = false }
      if (!ready) return { action: 'skipped', reason: 'provider_unconfigured' }
    }
    const date = new Date(now)
    const day = dayKey(date)
    const auto = effectiveAutoState(readStateSafe(), day)
    const picked = countPickedToday(auto, cfg, date)
    const quota = computeDailyQuota({ perDay: cfg.perDay, pickedToday: picked, manualExtra: auto.manualExtra })
    if (quota.left <= 0) return { action: 'skipped', reason: 'quota_reached' }
    if (cfg.reportLevel === 'off' && auto.count >= 1) return { action: 'skipped', reason: 'report_off_once_done' }

    const openWindows = SCHEDULE_WINDOW_ORDER.filter((key) => inWindow(date, WINDOWS[key]))
    if (openWindows.length === 0) return { action: 'skipped', reason: 'outside_window' }
    const enabled = openWindows.filter((key) => cfg[key] !== false)
    if (enabled.length === 0) return { action: 'skipped', reason: 'window_disabled' }
    const window = enabled.find((key) => !auto.windows[scheduleWindowKey(key, date)])
    if (!window) return { action: 'skipped', reason: 'already_ran_window' }
    const roundPlan = autoRoundPlans(cfg).find((plan) => plan.window === window) || null
    if (roundPlan && roundPlan.target <= 0) return { action: 'skipped', reason: 'quota_reached' }

    return startDutyTask({
      trigger: 'auto',
      window,
      cfg,
      date,
      now,
      isManual: false,
      auto,
      pickedBefore: picked,
      roundPlan,
    })
  }

  async function scheduleManual(cfg, now) {
    if (stopRequested) return { action: 'skipped', reason: 'stopped' }
    if (activeDutyEntry()) return { action: 'skipped', reason: 'run_busy' }
    const date = new Date(now)
    const day = dayKey(date)
    const auto = effectiveAutoState(readStateSafe(), day)
    const last = Number(auto.lastManualAt) || 0
    const cooldownMs = Math.max(0, Number(cfg.manualCooldownMin) || 0) * 60_000
    if (last > 0 && cooldownMs > 0 && now - last < cooldownMs) {
      return { action: 'skipped', reason: 'manual_cooldown' }
    }
    const pickedBefore = countPickedToday(auto, cfg, date)
    return startDutyTask({
      trigger: 'manual',
      window: null,
      cfg,
      date,
      now,
      isManual: true,
      auto,
      pickedBefore,
    })
  }

  /**
   * 由 MCP `bili_run_start` 等显式入口触发的手动轮：与自动轮共用
   * 活动工作表与跨进程 run lock（同一时间只允许一轮值班），但不走
   * `manualCooldownMin` 冷却（显式请求立即执行）。仍受 stop() 协作取消与排空。
   * 返回 { action:'ran', reason:'ran', taskId, trigger:'manual' } 或 skipped 原因；
   * run_busy 时附带正在运行的 activeTaskId。
   */
  async function startManualRound() {
    if (stopRequested || lifecycle === 'stopped' || lifecycle === 'stopping') {
      const out = { action: 'skipped', reason: 'stopped' }
      setLastTick('manual', 'manual', out, null, null)
      return out
    }
    if (lifecycle === 'lock_not_acquired' && lockBlocked) {
      const out = { action: 'skipped', reason: 'lock_not_acquired' }
      setLastTick('manual', 'manual', out, null, null)
      return out
    }
    let cfg
    try {
      cfg = refreshConfig()
      lastConfig = cfg
    } catch (error) {
      recordError('config', error)
      const out = { action: 'skipped', reason: 'config_unavailable' }
      setLastTick('manual', 'manual', out, null, null)
      return out
    }
    const now = safeNowMs()
    const date = new Date(now)
    const day = dayKey(date)
    const auto = effectiveAutoState(readStateSafe(), day)
    const pickedBefore = countPickedToday(auto, cfg, date)
    let outcome = await startDutyTask({
      trigger: 'manual',
      window: null,
      cfg,
      date,
      now,
      isManual: true,
      auto,
      pickedBefore,
    })
    if (isPlainObject(outcome) && outcome.action === 'skipped' && outcome.reason === 'run_busy') {
      const active = activeDutyEntry()
      if (active && typeof active.taskId === 'string' && active.taskId) {
        outcome = { ...outcome, activeTaskId: active.taskId, taskId: active.taskId }
      }
    }
    setLastTick('manual', 'manual', outcome, null, null)
    return outcome
  }

  // ───────────────────────── 私信监听 ─────────────────────────

  function readLegacyDmSeen() {
    const raw = readLegacyJson('dm-seen.json')
    const out = {}
    if (!raw) return out
    for (const [uid, key] of Object.entries(raw)) {
      if (!/^\d+$/.test(uid)) continue
      if (typeof key === 'string' && key.length > 0 && key.length <= 256) out[uid] = key
    }
    return out
  }

  function readLegacyDmQuota() {
    const raw = readLegacyJson('dm-quota.json')
    if (!raw || typeof raw.day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(raw.day)) return null
    const n = Number(raw.n)
    if (!Number.isFinite(n) || n < 0) return null
    return { day: raw.day, n: Math.floor(n) }
  }

  function readLegacyDmOthers() {
    const raw = readLegacyJson('dm-others.json')
    if (!raw || typeof raw.sig !== 'string') return null
    return { sig: raw.sig.slice(0, 500) }
  }

  function effectiveDmQuota(rawQuota, legacyQuota, today) {
    let n = 0
    if (isPlainObject(rawQuota) && rawQuota.day === today) {
      const value = Number(rawQuota.n)
      if (Number.isFinite(value) && value >= 0) n = Math.max(n, Math.floor(value))
    }
    if (isPlainObject(legacyQuota) && legacyQuota.day === today) {
      n = Math.max(n, Math.max(0, Math.floor(legacyQuota.n)))
    }
    return { day: today, n }
  }

  function readDmDoc(today = dayKey(new Date(safeNowMs()))) {
    const state = readStateSafe()
    const raw = isPlainObject(state.dm) ? state.dm : {}
    const legacySeen = readLegacyDmSeen()
    const legacyQuota = readLegacyDmQuota()
    const legacyOthers = readLegacyDmOthers()
    const seen = {}
    if (isPlainObject(raw.seen)) {
      for (const [uid, key] of Object.entries(raw.seen)) {
        if (/^\d+$/.test(uid) && typeof key === 'string' && key.length > 0 && key.length <= 256) seen[uid] = key
      }
    }
    for (const [uid, key] of Object.entries(legacySeen)) {
      if (!hasOwn(seen, uid)) seen[uid] = key
    }
    const quota = effectiveDmQuota(isPlainObject(raw.quota) ? raw.quota : null, legacyQuota, today)
    const othersSig = typeof raw.othersSig === 'string'
      ? raw.othersSig.slice(0, 500)
      : (legacyOthers ? legacyOthers.sig : '')
    const lock = isPlainObject(raw.lock) ? raw.lock : null
    return { seen, quota, othersSig, lock }
  }

  function dmLockBusy(now) {
    const state = readStateSafe()
    const dmDoc = isPlainObject(state.dm) ? state.dm : {}
    const candidates = []
    if (isPlainObject(dmDoc.lock)) candidates.push(dmDoc.lock)
    const legacy = readLegacyJson('dm-lock.json')
    if (legacy) candidates.push({ pid: Number(legacy.pid), ts: Number(legacy.ts) })
    for (const record of candidates) {
      const pid = Number(record.pid)
      const ts = Number(record.ts)
      if (!Number.isFinite(pid) || pid <= 0 || !Number.isFinite(ts)) continue
      if (pid === process.pid) continue
      if (now - ts >= DM_LOCK_TTL_MS) continue
      if (pidAlive(pid)) return true
    }
    return false
  }

  function acquireDmLock(now) {
    const token = randomBytes(12).toString('hex')
    try {
      const doc = readDmDoc()
      patchState({ dm: { ...doc, lock: { pid: process.pid, ts: now, token } } })
      currentDmLockToken = token
      return token
    } catch (error) {
      recordError('state', error)
      return null
    }
  }

  function releaseDmLock(token) {
    if (!token) return
    try {
      const state = readStateSafe()
      const doc = isPlainObject(state.dm) ? state.dm : {}
      if (isPlainObject(doc.lock) && doc.lock.token === token) {
        const next = { ...doc, lock: null }
        patchState({ dm: next })
      }
    } catch (error) {
      recordError('state', error)
    }
    if (currentDmLockToken === token) currentDmLockToken = null
  }

  function resolveDmAdapter() {
    if (dmService && typeof dmService === 'object') {
      const loadFn = dmService.loadCredential || dmService.loadCred || dmService.getCredential || dmService.getCred
      const listFn = dmService.listSessions || dmService.listConversations
      const fetchFn = dmService.fetchMsgs || dmService.fetchMessages
      const uidFn = dmService.myUid || dmService.ownerUid || dmService.getOwnerUid
      return {
        loadCredential() {
          if (typeof loadFn === 'function') {
            const cred = loadFn.call(dmService)
            if (cred === null || cred === undefined || cred === false) return { available: false, cred: null }
            return { available: true, cred }
          }
          if (hasOwn(dmService, 'credential')) {
            return dmService.credential ? { available: true, cred: dmService.credential } : { available: false, cred: null }
          }
          // 注入的替身没有凭证来源方法：按测试/宿主替身可直接使用处理
          return { available: true, cred: null }
        },
        myUid(cred) {
          if (typeof uidFn === 'function') {
            try { return positiveUid(uidFn.call(dmService, cred)) } catch { return 0 }
          }
          return defaultMyUid(cred)
        },
        async listSessions(cred, signal) {
          if (typeof listFn !== 'function') {
            throw Object.assign(new Error('dmService.listSessions is unavailable'), { code: 'dm_unavailable' })
          }
          return await listFn.call(dmService, cred, signal)
        },
        async fetchMsgs(cred, uid, size, signal) {
          if (typeof fetchFn !== 'function') {
            throw Object.assign(new Error('dmService.fetchMsgs is unavailable'), { code: 'dm_unavailable' })
          }
          return await fetchFn.call(dmService, cred, uid, size, signal)
        },
      }
    }
    return {
      loadCredential() {
        const cred = defaultLoadCred(home)
        return cred ? { available: true, cred } : { available: false, cred: null }
      },
      myUid(cred) {
        return defaultMyUid(cred)
      },
      async listSessions(cred) {
        return await defaultListSessions(cred)
      },
      async fetchMsgs(cred, uid, size) {
        return await defaultFetchMsgs(cred, uid, size)
      },
    }
  }

  function invokeDmReply({ taskId, ownerUid, text, signal }) {
    try {
      return Promise.resolve(dutyAgent.runDmReply({ taskId, ownerUid, text, signal }))
    } catch (error) {
      return Promise.reject(error)
    }
  }

  function dmPollStopped(signal) {
    return stopRequested || lifecycle === 'stopping' || lifecycle === 'stopped' || Boolean(signal?.aborted)
  }

  function replyWasSent(result) {
    if (!isPlainObject(result)) return false
    // 明确报告已发出（即使任务随后被中断/记为 cancelled）⇒ 绝不回滚，避免重启后重发
    if (result.replySent === true) return true
    if (result.state !== 'completed') return false
    return result.replySent !== false
  }

  /**
   * 回滚一次没有真正发出的私信预留：只撤销仍是本次预留留下的 seen 与配额 +1，
   * 不覆盖之后新的去重/配额记录。这样 runDmReply 返回 skipped/failed（比如主人未配置）
   * 时，消息不会永久被标成已处理、额度也不会被白白吃掉。
   */
  function rollbackDmReservation(reservation) {
    if (!isPlainObject(reservation) || reservation.rolledBack) return
    reservation.rolledBack = true
    try {
      // 如果后面的消息把这条失败消息当成 prevSeenKey，跳过它，别把失败消息复原成「已见」
      for (const other of dmReservations.values()) {
        if (other !== reservation && other.uidKey === reservation.uidKey && other.prevSeenKey === reservation.key) {
          other.prevSeenKey = reservation.prevSeenKey
        }
      }
      const doc = readDmDoc(dayKey(new Date(safeNowMs())))
      let changed = false
      const seen = { ...doc.seen }
      if (reservation.key && seen[reservation.uidKey] === reservation.key) {
        if (reservation.prevSeenKey) seen[reservation.uidKey] = reservation.prevSeenKey
        else delete seen[reservation.uidKey]
        changed = true
      }
      let quota = doc.quota
      if (!reservation.refunded && quota.day === reservation.quotaDay && quota.n > 0) {
        // 没发出去的预留只退自己那一次 +1；即使乱序回滚，当前计数里仍包含这一次
        quota = { ...quota, n: quota.n - 1 }
        reservation.refunded = true
        changed = true
      }
      if (changed) patchState({ dm: { ...doc, seen, quota } })
    } catch (error) {
      recordError('state', error)
    }
  }

  function startDmReplyTask({ ownerUid, text, cfg, signal = null, reservation = null }) {
    if (dmPollStopped(signal)) return null
    let created
    try {
      created = taskStore.create({
        kind: 'dm_reply',
        trigger: 'dm',
        configSnapshot: taskConfigSnapshot(cfg),
      })
    } catch (error) {
      recordError('task', error)
      throw error
    }
    const taskId = created.task_id
    if (reservation) dmReservations.set(taskId, reservation)
    const controller = new AbortController()
    const rawPromise = invokeDmReply({ taskId, ownerUid, text, signal: controller.signal })
    const key = `dm:${taskId}`
    const workPromise = (async () => {
      let result = null
      try {
        try {
          result = await rawPromise
        } catch (error) {
          result = {
            state: 'failed',
            error: { code: safeErrorCode(error, 'dm_reply_failed'), message: 'private message reply failed' },
          }
        }
        const aborted = stopRequested || controller.signal.aborted
        if (aborted) {
          await finalizeTask(taskId, {
            state: 'cancelled',
            error: { code: 'stopped', message: `service stopped: ${stopReason || 'stopped'}` },
          }, { forceCancel: true, cancelReason: stopReason || 'stopped' })
        } else {
          await finalizeTask(taskId, result)
        }
        const sent = replyWasSent(result)
        if (!sent) rollbackDmReservation(reservation)
        let finalState = 'failed'
        try { finalState = taskStore.get(taskId)?.state || 'failed' } catch { /* ignore */ }
        lastDmTask = {
          at: isoNow(),
          taskId,
          state: finalState,
          sent,
          reason: aborted ? 'stopped' : (isPlainObject(result) && typeof result.reason === 'string' ? result.reason.slice(0, 64) : null),
        }
      } finally {
        dmReservations.delete(taskId)
      }
    })().catch((error) => { recordError('dm', error) })
    activeWork.set(key, { kind: 'dm', taskId, controller, promise: workPromise })
    workPromise.then(() => {
      if (activeWork.get(key)?.promise === workPromise) activeWork.delete(key)
    })
    return taskId
  }

  async function pollDmBody({ cfg, cred, owner, adapter, out, signal }) {
    if (dmPollStopped(signal)) {
      out.reason = 'stopped'
      return out
    }
    let sessions
    try {
      sessions = await adapter.listSessions(cred, signal)
    } catch (error) {
      if (dmPollStopped(signal)) {
        out.reason = 'stopped'
        return out
      }
      recordError('dm', error)
      out.action = 'error'
      out.reason = 'dm_error'
      return out
    }
    if (dmPollStopped(signal)) {
      out.reason = 'stopped'
      return out
    }
    if (!Array.isArray(sessions)) sessions = []
    out.sessions = sessions.length
    const seenOwnerUids = new Set()
    const ownerSessions = []
    const strangers = []
    for (const session of sessions) {
      if (!isPlainObject(session)) continue
      const uid = positiveUid(session.uid)
      if (uid <= 0) continue
      const unread = Number(session.unread) || 0
      if (unread <= 0) continue
      if (uid === owner) {
        if (!seenOwnerUids.has(uid)) {
          seenOwnerUids.add(uid)
          ownerSessions.push({ uid, unread })
        }
      } else {
        strangers.push({ uid, unread })
      }
    }
    out.strangerSessions = strangers.length
    if (strangers.length) {
      const sig = strangers.map((item) => `${item.uid}:${item.unread}`).sort().join(',')
      const doc = readDmDoc()
      if (doc.othersSig !== sig) {
        try { patchState({ dm: { ...doc, othersSig: sig } }) } catch (error) { recordError('state', error) }
      }
    }

    const legacySeen = readLegacyDmSeen()
    const legacyQuota = readLegacyDmQuota()
    for (const session of ownerSessions) {
      if (dmPollStopped(signal)) break
      let messages
      try {
        messages = await adapter.fetchMsgs(cred, session.uid, DM_SESSION_MSG_LIMIT, signal)
      } catch (error) {
        if (dmPollStopped(signal)) break
        recordError('dm', error)
        out.action = 'error'
        out.reason = 'dm_error'
        continue
      }
      // 关键：fetchMsgs 期间可能已经收到 stop —— 不能在停止后继续记账/发私信
      if (dmPollStopped(signal)) break
      if (!Array.isArray(messages)) continue
      const latest = [...messages].reverse().find((message) => (
        isPlainObject(message) && message.fromMe !== true && typeof message.key === 'string' && message.key !== ''
      ))
      if (!latest) continue
      const uidKey = String(session.uid)
      const key = String(latest.key)
      const doc = readDmDoc()
      if (doc.seen[uidKey] === key || legacySeen[uidKey] === key) {
        out.skipped++
        continue
      }
      const today = dayKey(new Date(safeNowMs()))
      const quota = effectiveDmQuota(doc.quota, legacyQuota, today)
      const limit = Math.max(0, Math.floor(Number(cfg.dmReplyPerDay) || 0))
      if (limit > 0 && quota.n >= limit) {
        out.skipped++
        out.reason = 'quota_reached'
        continue
      }
      const text = typeof latest.text === 'string' ? latest.text : ''
      if (!text.trim()) {
        out.skipped++
        if (!out.reason) out.reason = 'empty_message'
        continue
      }
      if (dmPollStopped(signal)) break
      const reservation = {
        uidKey,
        key,
        prevSeenKey: hasOwn(doc.seen, uidKey) ? doc.seen[uidKey] : null,
        quotaDay: today,
        refunded: false,
        rolledBack: false,
      }
      const nextDoc = {
        ...doc,
        seen: trimSeenMap({ ...doc.seen, [uidKey]: key }),
        quota: { day: today, n: quota.n + 1 },
      }
      try {
        patchState({ dm: nextDoc })
      } catch (error) {
        recordError('state', error)
        out.action = 'error'
        out.reason = 'state_write_failed'
        break
      }
      let taskId
      try {
        taskId = startDmReplyTask({ ownerUid: session.uid, text, cfg, signal, reservation })
      } catch {
        rollbackDmReservation(reservation)
        out.action = 'error'
        out.reason = 'task_create_failed'
        break
      }
      if (!taskId) {
        rollbackDmReservation(reservation)
        break
      }
      if (!Array.isArray(out.taskIds)) out.taskIds = []
      out.taskIds.push(taskId)
      out.replied++
    }
    if (dmPollStopped(signal)) {
      if (out.action !== 'error') out.action = 'skipped'
      out.reason = 'stopped'
    } else if (out.replied > 0) {
      out.action = 'polled'
      out.reason = 'replied'
    } else if (out.action !== 'error') {
      out.action = 'polled'
      if (!out.reason) out.reason = ownerSessions.length === 0 ? 'no_owner_unread' : 'no_unseen'
    }
    return out
  }

  async function pollDm(cfg, { signal = null } = {}) {
    const out = {
      at: isoNow(),
      action: 'skipped',
      reason: '',
      sessions: 0,
      strangerSessions: 0,
      replied: 0,
      skipped: 0,
    }
    if (dmPollStopped(signal)) {
      out.reason = 'stopped'
      lastDm = out
      return out
    }
    if (!cfg.dmWatch) {
      out.reason = 'dm_watch_off'
      lastDm = out
      return out
    }
    if (normalizeDmMode(cfg.dmMode) === 'off') {
      out.reason = 'dm_mode_off'
      lastDm = out
      return out
    }
    const now = safeNowMs()
    if (dmBusy || dmLockBusy(now)) {
      out.reason = 'dm_busy'
      lastDm = out
      return out
    }
    const adapter = resolveDmAdapter()
    let credInfo
    try {
      credInfo = adapter.loadCredential()
    } catch (error) {
      recordError('dm', error)
      out.action = 'error'
      out.reason = 'dm_error'
      lastDm = out
      return out
    }
    if (!credInfo || credInfo.available !== true) {
      out.reason = 'no_credential'
      lastDm = out
      return out
    }
    const cred = credInfo.cred
    let owner = positiveUid(cfg.dmOwnerUid) || positiveUid(cfg.dmUid)
    if (!owner) owner = positiveUid(adapter.myUid(cred))
    if (!owner) {
      out.reason = 'owner_unconfigured'
      lastDm = out
      return out
    }
    if (typeof dutyAgent.runDmReply !== 'function') {
      out.reason = 'dm_reply_unavailable'
      lastDm = out
      return out
    }

    dmBusy = true
    const lockToken = acquireDmLock(now)
    const controller = new AbortController()
    let abortListener = null
    if (signal) {
      if (signal.aborted) controller.abort()
      else if (typeof signal.addEventListener === 'function') {
        abortListener = () => { try { controller.abort() } catch { /* ignore */ } }
        signal.addEventListener('abort', abortListener, { once: true })
      }
    }
    const seq = ++pollSeq
    const key = `dm_poll:${seq}`
    const run = (async () => {
      try {
        return await pollDmBody({ cfg, cred, owner, adapter, out, signal: controller.signal })
      } catch (error) {
        recordError('dm', error)
        out.action = 'error'
        out.reason = 'dm_error'
        return out
      } finally {
        if (signal && abortListener) {
          try { signal.removeEventListener?.('abort', abortListener) } catch { /* ignore */ }
        }
        dmBusy = false
        releaseDmLock(lockToken)
        lastDm = out
      }
    })()
    activeWork.set(key, { kind: 'dm_poll', taskId: null, controller, promise: run })
    run.then(() => {
      if (activeWork.get(key)?.promise === run) activeWork.delete(key)
    })
    return await run
  }

  // ───────────────────────── tick / 恢复 / 定时器 ─────────────────────────

  function setLastTick(source, trigger, outcome, jobs, dm) {
    lastTick = {
      at: isoNow(),
      source,
      trigger,
      action: outcome?.action || 'skipped',
      reason: outcome?.reason || '',
      taskId: outcome?.taskId ?? null,
      window: outcome?.window ?? null,
      jobs: jobs ? { ran: jobs.ran, failed: jobs.failed } : { ran: 0, failed: 0 },
      dm: dm ? { action: dm.action, reason: dm.reason, replied: dm.replied } : null,
    }
  }

  async function performTick({ trigger = 'auto', source = 'tick', includeDuty = true, includeJobs = true, includeDm = true, dmForce = true } = {}) {
    const now = safeNowMs()
    let cfg
    try {
      cfg = refreshConfig()
      lastConfig = cfg
    } catch (error) {
      recordError('config', error)
      const out = { action: 'skipped', reason: 'config_unavailable' }
      setLastTick(source, trigger, out, null, null)
      return out
    }
    syncDmTimer(cfg)

    const jobs = includeJobs ? await processDueDelayedJobs(cfg) : { ran: 0, failed: 0 }
    let dutyOutcome = { action: 'skipped', reason: 'manual_only' }
    if (stopRequested) {
      dutyOutcome = { action: 'skipped', reason: 'stopped' }
    } else if (trigger === 'manual') {
      dutyOutcome = await scheduleManual(cfg, now)
    } else if (includeDuty) {
      dutyOutcome = await scheduleAuto(cfg, now)
    }

    let dmOutcome = null
    if (includeDm && !stopRequested) {
      const should = dmForce || now >= dmNextAt
      if (should) {
        const intervalMs = dmWatchIntervalMs(cfg)
        dmNextAt = now + intervalMs
        dmOutcome = await pollDm(cfg, { signal: null })
      }
    }
    const out = {
      ...dutyOutcome,
      jobs,
      ...(dmOutcome ? { dm: dmOutcome } : {}),
    }
    setLastTick(source, trigger, dutyOutcome, jobs, dmOutcome)
    return out
  }

  function tick(options = {}) {
    if (tickInFlight) return tickInFlight
    const trigger = options && (options.trigger === 'manual' || options.manual === true) ? 'manual' : 'auto'
    if (stopRequested || lifecycle === 'stopped' || lifecycle === 'stopping') {
      const out = { action: 'skipped', reason: 'stopped' }
      setLastTick('tick', trigger, out, null, null)
      return Promise.resolve(out)
    }
    if (lifecycle === 'lock_not_acquired' && lockBlocked) {
      const out = { action: 'skipped', reason: 'lock_not_acquired' }
      setLastTick('tick', trigger, out, null, null)
      return Promise.resolve(out)
    }
    tickInFlight = (async () => {
      try {
        if (trigger === 'manual') {
          return await performTick({
            trigger: 'manual',
            source: 'tick',
            includeDuty: true,
            includeJobs: false,
            includeDm: false,
          })
        }
        return await performTick({
          trigger: 'auto',
          source: 'tick',
          includeDuty: true,
          includeJobs: true,
          includeDm: true,
          dmForce: true,
        })
      } catch (error) {
        recordError('tick', error)
        const out = { action: 'error', reason: 'internal_error' }
        setLastTick('tick', trigger, out, null, null)
        return out
      } finally {
        tickInFlight = null
      }
    })()
    return tickInFlight
  }

  async function runSchedulerTimer() {
    try {
      if (lifecycle !== 'running' || stopRequested) return { action: 'skipped', reason: 'not_running' }
      return await performTick({
        trigger: 'auto',
        source: 'schedule',
        includeDuty: true,
        includeJobs: true,
        includeDm: false,
      })
    } catch (error) {
      recordError('schedule', error)
      return { action: 'error', reason: 'internal_error' }
    }
  }

  async function runDmTimer() {
    try {
      if (lifecycle !== 'running' || stopRequested) return { action: 'skipped', reason: 'not_running' }
      let cfg
      try {
        cfg = refreshConfig()
        lastConfig = cfg
      } catch (error) {
        recordError('config', error)
        return { action: 'skipped', reason: 'config_unavailable' }
      }
      syncDmTimer(cfg)
      const now = safeNowMs()
      dmNextAt = now + Math.max(1, Math.floor(Number(cfg.dmWatchMinutes) || 1)) * 60_000
      return await pollDm(cfg, { signal: null })
    } catch (error) {
      recordError('dm', error)
      return { action: 'error', reason: 'internal_error' }
    }
  }

  async function recoverOnStart() {
    let tasks = []
    try {
      tasks = listAllTasks()
    } catch (error) {
      recordError('recovery', error)
    }
    for (const record of tasks) {
      if (!isPlainObject(record) || typeof record.task_id !== 'string') continue
      if (TERMINAL_STATES.has(record.state)) continue
      const delayed = DELAYED_SET.has(record.kind)
      try {
        if (delayed) {
          if (record.state === 'running') {
            taskStore.transition(record.task_id, 'failed', {
              stage: 'failed',
              error: { code: 'interrupted', message: 'delayed job was interrupted by a previous process exit' },
            })
          } else if (record.state === 'queued' && dueAtOf(record) === null) {
            taskStore.transition(record.task_id, 'cancelled', {
              stage: 'cancelled',
              error: { code: 'invalid_job', message: 'delayed job has no valid due time' },
            })
          }
        } else if (record.state === 'running') {
          taskStore.transition(record.task_id, 'failed', {
            stage: 'failed',
            error: { code: 'interrupted', message: 'task was interrupted by a previous process exit' },
          })
        } else if (record.state === 'queued') {
          taskStore.transition(record.task_id, 'cancelled', {
            stage: 'cancelled',
            error: { code: 'interrupted', message: 'queued task was abandoned by a previous process exit' },
          })
        }
      } catch (error) {
        if (error?.code !== 'invalid_transition') recordError('recovery', error)
      }
    }
    cleanupRunLockOnStart()
  }

  function cleanupRunLockOnStart() {
    try {
      const state = readStateSafe()
      const record = isPlainObject(state.automationRunLock) ? state.automationRunLock : null
      if (!record) return
      const now = safeNowMs()
      const started = toMs(record.startedAt)
      let stale = !Number.isFinite(started) || now - started >= runLockTtlMs
        || !pidAlive(Number(record.pid)) || Number(record.pid) === process.pid
      if (!stale && typeof record.taskId === 'string') {
        try {
          const task = taskStore.get(record.taskId)
          if (!task || TERMINAL_STATES.has(task.state)) stale = true
        } catch {
          stale = true
        }
      }
      if (stale) patchState({ automationRunLock: null })
    } catch (error) {
      recordError('recovery', error)
    }
  }

  // ───────────────────────── 状态摘要 ─────────────────────────

  function safeConfigView(cfg) {
    if (!cfg) return null
    const keys = [
      'peakValley', 'noon', 'night', 'perDay', 'reportLevel', 'manualCooldownMin',
      'dmWatch', 'dmWatchMinutes', 'dmReplyPerDay', 'dmMode', 'autoComment', 'transcribe',
      'runTimeoutMinutes',
    ]
    const out = {}
    for (const key of keys) out[key] = cfg[key]
    return out
  }

  function getStatus() {
    const activeItems = Array.from(activeWork.values()).map((entry) => ({ kind: entry.kind, taskId: entry.taskId }))
    return {
      ok: true,
      state: lifecycle,
      running: lifecycle === 'running' && !stopRequested,
      stopping: lifecycle === 'stopping' || (stopRequested && lifecycle !== 'stopped' && lifecycle !== 'lock_not_acquired'),
      lockAcquired: Boolean(lockHeld),
      lockOwner: lockOwner ? { pid: lockOwner.pid, startedAt: lockOwner.startedAt } : null,
      lockReason: lifecycle === 'lock_not_acquired' ? 'service_lock_not_acquired' : null,
      startedAt: startedAtMs ? new Date(startedAtMs).toISOString() : null,
      stoppedAt: stoppedAtMs ? new Date(stoppedAtMs).toISOString() : null,
      stopReason: stopReason || null,
      timers: {
        scheduler: schedulerTimer !== null,
        schedulerIntervalMs: schedulerTimer !== null ? scheduleIntervalMs : null,
        dm: dmTimer !== null,
        dmIntervalMs: dmTimer !== null ? dmTimerMs : null,
      },
      config: safeConfigView(lastConfig),
      lastTick: cloneJson(lastTick),
      lastRun: cloneJson(lastRun),
      lastDm: cloneJson(lastDm),
      lastDmTask: cloneJson(lastDmTask),
      lastJob: cloneJson(lastJob),
      lastError: lastError ? { ...lastError } : null,
      active: { count: activeItems.length, items: activeItems },
    }
  }

  return Object.freeze({
    start,
    stop,
    tick,
    startManualRound,
    runManual: (options = {}) => tick({ ...options, trigger: 'manual' }),
    scheduleDelayedJob,
    scheduleCommentVerify,
    scheduleAsrJob,
    pollDm: async () => {
      if (stopRequested || lifecycle === 'stopped' || lifecycle === 'stopping') {
        const out = { at: isoNow(), action: 'skipped', reason: 'stopped', replied: 0 }
        lastDm = out
        return out
      }
      if (lifecycle === 'lock_not_acquired' && lockBlocked) {
        const out = { at: isoNow(), action: 'skipped', reason: 'lock_not_acquired', replied: 0 }
        lastDm = out
        return out
      }
      let cfg
      try {
        cfg = refreshConfig()
        lastConfig = cfg
      } catch (error) {
        recordError('config', error)
        return { at: isoNow(), action: 'skipped', reason: 'config_unavailable', replied: 0 }
      }
      return await pollDm(cfg, { signal: null })
    },
    waitForIdle,
    getStatus,
  })
}

export default createAutomationService
