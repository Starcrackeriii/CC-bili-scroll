/**
 * lib/bilibili-actions.mjs —— 有副作用的 B 站动作（收藏 / 评论 / 评论复核）
 * ============================================================================
 * 语义提取自旧 index.js：
 *   · favToday()   —— 收藏今天报告里挑中的 BV（folder 必须由配置显式指定）
 *   · bili_reply   —— 公开评论闸门（默认关闭、dm-only 硬禁止、force 需显式用户身份）
 *   · runVerify()  —— 评论发出后复核（看不到 ≠ 没发出；绝不假报成功）
 *
 * 安全边界：
 *   · 不依赖 DSH context；配置每次执行时从 configStore 读（调用时实时闸门）。
 *   · 不接收任何文件路径；报告 / seen 路径都从 stateStore.appHome 固定推导。
 *   · 去重 / 限额账本写入 stateStore（内存兜底，便于无状态替身测试）。
 *   · 返回 JSON 兼容值；错误信息统一脱敏，不把凭证类字符串带出去。
 * ============================================================================
 */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { dayKey, pickIdsFromReport } from './state.mjs'
import { parseSeen } from './verify.mjs'

const BVID_RE = /^BV[0-9A-Za-z]{10}$/
const MAX_REPLY_TEXT_CHARS = 2000
const MAX_VERIFY_RECORDS = 6
const VERIFY_FRESH_MS = 7 * 864e5
const MAX_LEDGER_ENTRIES = 200
const MAX_VERIFY_STATE_ENTRIES = 200
const MAX_FAV_IDS = 50
const FAVORITE_LEDGER_KEY = 'favoritesLedger'
const COMMENT_LEDGER_KEY = 'commentLedger'
const VERIFY_LEDGER_KEY = 'commentVerify'
const ROUND_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/
const REPLY_KEYS = new Set(['bvid', 'text', 'rpid', 'force', 'principal', 'roundId', 'taskId'])
const EXPLICIT_USER_ROLES = new Set([
  'user', 'owner', 'human', 'manual', 'operator', 'admin',
  'local-user', 'local_user', 'explicit-user', 'explicit_user',
  'direct-user', 'direct_user', 'account-owner', 'account_owner',
])

const BEARER_RE = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi
const TOKEN_SHAPE_RE = /\b(?:sk|rk|pk)[-_][A-Za-z0-9._-]{4,}\b/gi
const SECRET_PAIR_RE = /\b(api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|auth[_-]?token|token|tokens|secret|passw(?:or)?d|credential|authorization|cookie|sessdata|bili[_-]?jct|dedeuserid)\b\s*["']?\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi
const URL_CRED_RE = /(https?:\/\/[^/\s:@]+:)[^@\s/]+@/gi

const isPlainObject = (value) => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function redactText(text) {
  return String(text)
    .replace(BEARER_RE, '$1 [REDACTED]')
    .replace(TOKEN_SHAPE_RE, '[REDACTED]')
    .replace(SECRET_PAIR_RE, '$1=[REDACTED]')
    .replace(URL_CRED_RE, '$1[REDACTED]@')
}

function sanitizeError(error, fallback = 'unknown error') {
  let raw
  if (typeof error === 'string') raw = error
  else if (error instanceof Error) raw = error.message || error.name
  else if (isPlainObject(error) && typeof error.message === 'string') raw = error.message
  else if (error === undefined || error === null) raw = fallback
  else raw = String(error)
  const cleaned = redactText(raw)
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  const text = cleaned || fallback
  return text.length <= 300 ? text : text.slice(0, 299) + '…'
}

function hashText(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 32)
}

function limitOf(value, fallback, max) {
  if (value === undefined || value === null || value === '') return fallback
  const num = Number(value)
  if (!Number.isFinite(num)) return fallback
  return Math.max(0, Math.min(Math.trunc(num), max))
}

function validateBvid(value) {
  if (typeof value !== 'string') return null
  const bvid = value.trim()
  return BVID_RE.test(bvid) ? bvid : null
}

function validateRpid(value) {
  if (value === undefined || value === null || value === '') return 0
  if (typeof value === 'boolean') return null
  const num = typeof value === 'number' ? value : (typeof value === 'string' ? Number(value.trim()) : NaN)
  if (!Number.isFinite(num) || !Number.isInteger(num) || num < 0 || num > Number.MAX_SAFE_INTEGER) return null
  return num
}

function isExplicitUserPrincipal(principal) {
  if (typeof principal === 'string') {
    const text = principal.trim().toLowerCase()
    if (EXPLICIT_USER_ROLES.has(text)) return true
    const scoped = /^(user|owner|human|manual|operator|admin)[:_-](.+)$/.exec(text)
    if (scoped) return !/(agent|model|bot|auto|system|scheduler)/.test(scoped[2])
    return false
  }
  if (!isPlainObject(principal)) return false
  if (principal.explicit === false || principal.isExplicit === false) return false
  if (principal.fromModel === true || principal.automated === true || principal.agent === true || principal.model === true) {
    return false
  }
  const roles = [principal.type, principal.kind, principal.role, principal.source, principal.principal]
    .filter((v) => typeof v === 'string' && v.trim() !== '')
    .map((v) => v.trim().toLowerCase())
  if (roles.length > 0) return roles.every((role) => EXPLICIT_USER_ROLES.has(role))
  return principal.explicit === true || principal.isExplicit === true
}

function findComment(list, rpid) {
  if (!Array.isArray(list)) return null
  for (const item of list) {
    if (!isPlainObject(item)) continue
    const id = Number(item.rpid)
    if (Number.isSafeInteger(id) && id === rpid) return item
    for (const key of ['replies', 'top_replies']) {
      if (Array.isArray(item[key])) {
        const hit = findComment(item[key], rpid)
        if (hit) return hit
      }
    }
  }
  return null
}

function replyReceipt(result) {
  if (!isPlainObject(result)) return null
  if (result.success === false || result.ok === false) return null
  const hasSuccess = result.success === true || result.ok === true
  const hasRpid = result.rpid !== undefined || result.rpid_str !== undefined
  if (!hasSuccess && !hasRpid) return null
  if (typeof result.error === 'string' && result.error && !hasSuccess) return null
  const receipt = {}
  for (const key of ['rpid', 'rpid_str', 'root', 'parent', 'message']) {
    const val = result[key]
    if (typeof val === 'string' || typeof val === 'number') receipt[key] = val
  }
  return receipt
}

/**
 * @param {object} deps
 * @param {{ get?: Function, loadConfig?: Function, load?: Function }} deps.configStore
 * @param {{ call: Function }} deps.bilibiliCore
 * @param {object} [deps.stateStore]
 * @param {Function|Date|number} [deps.clock]
 */
export function createBilibiliActions({ configStore, bilibiliCore, stateStore, clock = Date.now } = {}) {
  if (!configStore || (typeof configStore.get !== 'function' && typeof configStore.loadConfig !== 'function' && typeof configStore.load !== 'function')) {
    throw new TypeError('configStore must expose get or loadConfig')
  }
  if (!bilibiliCore || typeof bilibiliCore.call !== 'function') {
    throw new TypeError('bilibiliCore must expose a call function')
  }

  const memoryLedgers = new Map()
  let favBusy = false
  let verifyBusy = false

  function nowDate() {
    const raw = typeof clock === 'function' ? clock() : clock
    const date = raw instanceof Date ? new Date(raw.getTime()) : new Date(raw)
    if (!Number.isFinite(date.getTime())) throw new Error('clock returned an invalid date')
    return date
  }

  function readConfig() {
    try {
      let raw
      if (typeof configStore.get === 'function') raw = configStore.get()
      else if (typeof configStore.loadConfig === 'function') raw = configStore.loadConfig()
      else raw = configStore.load()
      return isPlainObject(raw) ? raw : {}
    } catch {
      return {}
    }
  }

  function readStateSafe() {
    try {
      if (stateStore && typeof stateStore.readState === 'function') {
        const state = stateStore.readState()
        return isPlainObject(state) ? state : {}
      }
    } catch {
      // 读不到就按空状态处理
    }
    return {}
  }

  function readLedger(key) {
    if (memoryLedgers.has(key)) return memoryLedgers.get(key)
    const value = readStateSafe()[key]
    return value === undefined ? undefined : value
  }

  function writeLedger(key, value) {
    memoryLedgers.set(key, value)
    if (stateStore && typeof stateStore.patchState === 'function') {
      try { stateStore.patchState({ [key]: value }) } catch { /* 内存账本仍生效 */ }
    }
  }

  function readReportForDay(day) {
    if (typeof stateStore?.readReport === 'function') {
      try {
        const got = stateStore.readReport({ day })
        if (typeof got === 'string') return got
      } catch {
        return ''
      }
    }
    const home = typeof stateStore?.appHome === 'string' ? stateStore.appHome : ''
    if (!home) return ''
    const memoryHome = typeof stateStore?.evidenceDir === 'string' && stateStore.evidenceDir !== ''
      ? stateStore.evidenceDir
      : path.join(home, 'memory', 'evidence')
    try {
      return readFileSync(path.join(memoryHome, 'out', `${day}.md`), 'utf8')
    } catch {
      return ''
    }
  }

  // ───────────────────────── reply ─────────────────────────

  function replyBlocked(reason, message, extra = {}) {
    return {
      ok: false,
      blocked: true,
      sent: false,
      reason,
      error: message,
      hint: message,
      ...extra,
    }
  }

  function normalizeCommentLedger(raw, today) {
    if (!isPlainObject(raw) || raw.day !== today || !Array.isArray(raw.entries)) {
      return { day: today, entries: [] }
    }
    const entries = []
    for (const item of raw.entries) {
      if (!isPlainObject(item)) continue
      const bvid = typeof item.bvid === 'string' && BVID_RE.test(item.bvid) ? item.bvid : null
      const kind = item.kind === 'reply' ? 'reply' : (item.kind === 'comment' ? 'comment' : null)
      const hash = typeof item.hash === 'string' ? item.hash : null
      const rpid = Number(item.rpid)
      if (!bvid || !kind || !hash || !Number.isSafeInteger(rpid) || rpid < 0) continue
      const roundId = typeof item.roundId === 'string' && ROUND_ID_RE.test(item.roundId) ? item.roundId : null
      entries.push({
        bvid,
        rpid,
        kind,
        hash,
        roundId,
        at: typeof item.at === 'string' ? item.at : '',
        status: item.status === 'sent' ? 'sent' : 'pending',
      })
    }
    return { day: today, entries: entries.slice(-MAX_LEDGER_ENTRIES) }
  }

  function normalizeRoundId(args) {
    const raw = args.roundId !== undefined && args.roundId !== null && args.roundId !== ''
      ? args.roundId
      : (args.taskId !== undefined && args.taskId !== null && args.taskId !== '' ? args.taskId : null)
    if (raw === null) return { ok: true, roundId: null }
    if (typeof raw !== 'string') return { ok: false }
    const roundId = raw.trim()
    if (!ROUND_ID_RE.test(roundId)) return { ok: false }
    return { ok: true, roundId }
  }

  /**
   * 公开评论/回复。
   * 可选 roundId（或 taskId）是服务端可信的轮次标识：传入时 commentPerRound /
   * replyPerRound 按该轮次计数；省略时退回按天计数（兼容单轮调用方的旧行为）。
   * 该字段不得由模型通过 MCP tool schema 填写——只能由宿主从任务上下文注入。
   * 去重始终按天全局生效，跨轮也不会重复发同一句。
   */
  async function reply(rawArgs = {}) {
    if (!isPlainObject(rawArgs)) return replyBlocked('invalid_input', 'reply expects an object')

    for (const key of Object.keys(rawArgs)) {
      if (!REPLY_KEYS.has(key)) {
        return replyBlocked('invalid_input', `unexpected field: ${String(key).slice(0, 40)}`)
      }
    }

    const bvid = validateBvid(rawArgs.bvid)
    if (!bvid) return replyBlocked('invalid_input', 'invalid bvid')

    if (typeof rawArgs.text !== 'string') return replyBlocked('invalid_input', 'text must be a string')
    const text = rawArgs.text.trim()
    if (!text) return replyBlocked('invalid_input', 'text must not be empty')
    if (text.length > MAX_REPLY_TEXT_CHARS) {
      return replyBlocked('invalid_input', `text is too long (max ${MAX_REPLY_TEXT_CHARS})`)
    }

    const rpid = validateRpid(rawArgs.rpid)
    if (rpid === null) return replyBlocked('invalid_input', 'invalid rpid')

    const round = normalizeRoundId(rawArgs)
    if (!round.ok) return replyBlocked('invalid_input', 'invalid roundId')
    const roundId = round.roundId

    if (rawArgs.force !== undefined && typeof rawArgs.force !== 'boolean') {
      return replyBlocked('invalid_input', 'force must be a boolean')
    }
    const force = rawArgs.force === true
    const principal = rawArgs.principal

    const cfg = readConfig()
    const dmMode = typeof cfg.dmMode === 'string' ? cfg.dmMode.trim() : ''
    const mentionName = typeof cfg.mentionName === 'string' ? cfg.mentionName.trim() : ''
    const gateOpen = cfg.autoComment === true && mentionName !== '' && dmMode !== 'only'

    if (!gateOpen && !force) {
      if (dmMode === 'only') {
        return replyBlocked(
          'dm_only',
          '现在是「只私信」模式（dmMode=only）—— 规定不发公开评论，改成私信；确实要发时需由用户当次明确发起（force + 显式 user principal）。',
        )
      }
      return replyBlocked(
        'config_disabled',
        '要发评论得同时满足两条：设置里开着「自动评论并 @ 你」、并且填了「要 @ 谁」；或者由用户当次明确发起（force + 显式 user principal）。',
      )
    }

    if (force && !isExplicitUserPrincipal(principal)) {
      return replyBlocked(
        'force_requires_principal',
        'force=true 需要显式的用户发起身份（principal）；模型 / 自动化不能自行绕过评论闸门。',
      )
    }

    const isReply = rpid > 0
    if (isReply && cfg.replyToComments !== true && !force) {
      return replyBlocked(
        'replies_disabled',
        '回复评论功能没开（设置里「回复评论」关着）—— 只允许发新评论；确实要回复时需由用户当次明确发起（force + 显式 user principal）。',
      )
    }

    const today = dayKey(nowDate())
    const ledger = normalizeCommentLedger(readLedger(COMMENT_LEDGER_KEY), today)
    const kind = isReply ? 'reply' : 'comment'
    const hash = hashText(text)

    // 去重按当天全局（跨轮也不重复发同一句）；限额按 roundId 作用域（未传时退回按天）。
    if (ledger.entries.some((e) => e.bvid === bvid && e.rpid === rpid && e.hash === hash)) {
      return replyBlocked('duplicate', '这条评论/回复已经发过或正在发送，重复请求已拦截', {
        duplicate: true,
        deduped: true,
      })
    }

    const limit = kind === 'reply'
      ? limitOf(cfg.replyPerRound, 1, 10)
      : limitOf(cfg.commentPerRound, 1, 20)
    const used = ledger.entries.filter((e) => e.kind === kind && e.roundId === roundId).length
    if (used >= limit) {
      return replyBlocked('limit_reached', `本轮/今日${kind === 'reply' ? '回复' : '评论'}额度已用完（${used}/${limit}）`)
    }

    const entry = {
      bvid,
      rpid,
      kind,
      hash,
      roundId,
      at: nowDate().toISOString(),
      status: 'pending',
    }
    ledger.entries.push(entry)
    writeLedger(COMMENT_LEDGER_KEY, {
      day: today,
      entries: ledger.entries.slice(-MAX_LEDGER_ENTRIES),
    })

    const dropPending = () => {
      const current = normalizeCommentLedger(readLedger(COMMENT_LEDGER_KEY), today)
      current.entries = current.entries.filter((e) => !(
        e.bvid === bvid && e.rpid === rpid && e.hash === hash && e.roundId === roundId && e.status === 'pending'
      ))
      writeLedger(COMMENT_LEDGER_KEY, current)
    }

    const mentionNameForApi = mentionName
    const mentionUidRaw = Number(cfg.dmOwnerUid) > 0 ? Number(cfg.dmOwnerUid) : Number(cfg.dmUid)
    const mentionUid = Number.isSafeInteger(mentionUidRaw) && mentionUidRaw > 0 ? mentionUidRaw : 0
    const replyArgs = { bvid, text, rpid }
    let result
    try {
      // B站 需要 at_name_to_mid 才会真正触发 @ 通知（纯文本 @ 只显示、不提醒）
      if (mentionNameForApi && mentionUid > 0 && text.includes(`@${mentionNameForApi}`)) {
        replyArgs.at_name_to_mid = JSON.stringify({ [mentionNameForApi]: mentionUid })
      }
      result = await bilibiliCore.call('bili_reply', replyArgs)
    } catch (error) {
      dropPending()
      return { ok: false, sent: false, error: sanitizeError(error, '评论发送失败') }
    }

    const receipt = replyReceipt(result)
    if (!receipt) {
      dropPending()
      const errorText = isPlainObject(result) && typeof result.error === 'string'
        ? result.error
        : 'B站评论工具没有返回成功回执'
      const out = { ok: false, sent: false, error: sanitizeError(errorText, '评论发送失败') }
      if (isPlainObject(result) && (result.blocked === true || result.blocked_by)) {
        out.blocked = true
        out.reason = typeof result.blocked_by === 'string' ? result.blocked_by : 'blocked'
      }
      return out
    }

    const current = normalizeCommentLedger(readLedger(COMMENT_LEDGER_KEY), today)
    for (const e of current.entries) {
      if (e.bvid === bvid && e.rpid === rpid && e.hash === hash && e.roundId === roundId) e.status = 'sent'
    }
    writeLedger(COMMENT_LEDGER_KEY, current)

    return {
      ok: true,
      sent: true,
      bvid,
      rpid: receipt.rpid ?? rpid,
      ...receipt,
    }
  }

  // ───────────────────────── favoriteToday ─────────────────────────

  function normalizeFavoriteLedger(raw, day, folderId) {
    if (!isPlainObject(raw) || raw.day !== day || raw.folderId !== folderId || !Array.isArray(raw.bvids)) {
      return { day, folderId, bvids: [] }
    }
    const bvids = raw.bvids
      .filter((x) => typeof x === 'string' && BVID_RE.test(x))
      .slice(-MAX_LEDGER_ENTRIES)
    return { day, folderId, bvids }
  }

  async function favoriteToday(args = {}) {
    if (!isPlainObject(args)) return { ok: false, error: 'favoriteToday expects an object' }
    if (favBusy) return { ok: false, error: '上一次收藏还没跑完，等它完事' }
    favBusy = true
    try {
      const cfg = readConfig()
      const rawFolder = Number(cfg.favFolderId)
      const folderId = Number.isFinite(rawFolder) ? Math.floor(rawFolder) : 0
      if (!Number.isSafeInteger(folderId) || folderId <= 0) {
        return { ok: false, error: '还没选收藏夹（设置里「自动收藏到」选一个）' }
      }

      const day = dayKey(nowDate())
      const reportText = readReportForDay(day)
      const ids = [...new Set(pickIdsFromReport(reportText))].slice(0, MAX_FAV_IDS)
      if (!ids.length) {
        return { ok: false, error: '今天的报告里没有挑中的视频（行首 ### BV号 那些）' }
      }

      const ledger = normalizeFavoriteLedger(readLedger(FAVORITE_LEDGER_KEY), day, folderId)
      const already = new Set(ledger.bvids)
      const failures = []
      let added = 0

      for (const bvid of ids) {
        if (already.has(bvid)) continue
        let ok = false
        let failureText = ''
        try {
          const result = await bilibiliCore.call('bili_favorite_add', { bvid, media_id: folderId })
          if (!isPlainObject(result)) {
            failureText = '收藏工具没有返回可用结果'
          } else if (result.ok === false || (result.ok === undefined && result.error)) {
            failureText = sanitizeError(result.error || '收藏失败')
          } else if (result.ok === true || result.success === true) {
            ok = true
          } else {
            failureText = sanitizeError(result.error || '收藏工具没有返回成功回执')
          }
        } catch (error) {
          failureText = sanitizeError(error, '收藏失败')
        }
        if (ok) {
          added++
          ledger.bvids.push(bvid)
          already.add(bvid)
        } else {
          failures.push(`${bvid}: ${failureText || '未知原因'}`)
        }
      }

      if (added > 0) {
        writeLedger(FAVORITE_LEDGER_KEY, {
          day,
          folderId,
          bvids: ledger.bvids.slice(-MAX_LEDGER_ENTRIES),
        })
      }
      return { ok: true, added, total: ids.length, failures }
    } finally {
      favBusy = false
    }
  }

  // ───────────────────────── verifyComments ─────────────────────────

  function collectCommentRecords() {
    const records = []
    const seen = new Set()
    const push = (bvRaw, rpidRaw, rootRaw = 0) => {
      if (typeof bvRaw !== 'string' || !BVID_RE.test(bvRaw)) return
      const rpid = Number(rpidRaw)
      if (!Number.isSafeInteger(rpid) || rpid <= 0) return
      const rootNum = Number(rootRaw)
      const root = Number.isSafeInteger(rootNum) && rootNum > 0 ? rootNum : 0
      const key = `${bvRaw}:${rpid}`
      if (seen.has(key)) return
      seen.add(key)
      records.push({ bv: bvRaw, rpid, root })
    }

    const home = typeof stateStore?.appHome === 'string' ? stateStore.appHome : ''
    const memoryHome = typeof stateStore?.evidenceDir === 'string' && stateStore.evidenceDir !== ''
      ? stateStore.evidenceDir
      : (home ? path.join(home, 'memory', 'evidence') : '')
    if (home) {
      try {
        const text = readFileSync(path.join(memoryHome, 'seen.md'), 'utf8')
        for (const row of parseSeen(text)) push(row.bv, row.rpid, row.root)
      } catch {
        // 还没有判重表
      }
    }
    if (typeof stateStore?.readSeen === 'function') {
      try {
        const rows = stateStore.readSeen({})
        if (Array.isArray(rows)) {
          for (const row of rows) {
            if (!isPlainObject(row)) continue
            push(row.bvid ?? row.bv, row.rpid, row.root)
          }
        }
      } catch {
        // 读不到就只用 parseSeen 的结果
      }
    }
    return records
  }

  function normalizeVerifyState(raw) {
    const out = {}
    if (!isPlainObject(raw)) return out
    for (const [key, value] of Object.entries(raw)) {
      if (!/^\d+$/.test(key) || !isPlainObject(value)) continue
      const visible = value.visible === true || value.visible === false ? value.visible : null
      out[key] = {
        visible,
        at: Number.isFinite(Number(value.at)) ? Number(value.at) : 0,
        how: typeof value.how === 'string' ? value.how.slice(0, 120) : '',
        bv: typeof value.bv === 'string' && BVID_RE.test(value.bv) ? value.bv : '',
        likes: Number.isFinite(Number(value.likes)) ? Number(value.likes) : null,
      }
    }
    return out
  }

  function readLegacyVerifyState() {
    const home = typeof stateStore?.appHome === 'string' ? stateStore.appHome : ''
    if (!home) return {}
    const ledgerHome = typeof stateStore?.ledgerDir === 'string' && stateStore.ledgerDir !== ''
      ? stateStore.ledgerDir
      : path.join(home, 'memory', 'ledger')
    try {
      const raw = JSON.parse(readFileSync(path.join(ledgerHome, 'verify-state.json'), 'utf8'))
      return normalizeVerifyState(raw)
    } catch {
      return {}
    }
  }

  function pruneVerifyState(state) {
    const entries = Object.entries(state)
      .filter(([key, value]) => /^\d+$/.test(key) && isPlainObject(value) && Number.isFinite(Number(value.at)))
      .sort((a, b) => Number(b[1].at) - Number(a[1].at))
      .slice(0, MAX_VERIFY_STATE_ENTRIES)
    const out = {}
    for (const [key, value] of entries) out[key] = value
    return out
  }

  async function fetchComments(bvid, root = 0) {
    const args = root > 0
      ? { bvid, num: 20, order: 'time', root }
      : { bvid, num: 100, order: 'time' }
    let data
    try {
      data = await bilibiliCore.call('bili_comments', args)
    } catch (error) {
      return { error: sanitizeError(error, '评论接口调用失败') }
    }
    if (typeof data === 'string') {
      try { data = JSON.parse(data) } catch { return { error: '评论接口返回无法解析' } }
    }
    if (!isPlainObject(data)) return { error: '评论接口没有返回可用结果' }
    if (data.ok === false) return { error: sanitizeError(data.error || data.message || '评论接口报错') }
    if (typeof data.error === 'string' && data.error) return { error: sanitizeError(data.error) }
    let list = null
    if (Array.isArray(data.comments)) list = data.comments
    else if (Array.isArray(data.replies)) list = data.replies
    else if (Array.isArray(data.data?.replies)) list = data.data.replies
    if (!list) return { error: '评论接口结果缺少评论列表' }
    return { list }
  }

  async function verifyComments(args = {}) {
    if (!isPlainObject(args)) return { ok: false, error: 'verifyComments expects an object' }
    const { trigger = 'manual' } = args
    if (verifyBusy) return { ok: false, error: '上一次复核还没跑完，等它完事' }
    verifyBusy = true
    const effectiveTrigger = typeof trigger === 'string' && trigger.trim() ? trigger.trim().slice(0, 40) : 'manual'
    try {
      const records = collectCommentRecords()
      if (!records.length) {
        return {
          ok: true,
          trigger: effectiveTrigger,
          checked: [],
          skipped: 0,
          verified: 0,
          unknown: 0,
          text: '⚠️ 判重表里还没有评论记录，没什么可复核的',
        }
      }

      const nowMs = nowDate().getTime()
      // 已迁移的旧 verify-state.json 只读合并：老数据里 7 天内确认可见的照样跳过复核。
      const state = {
        ...readLegacyVerifyState(),
        ...normalizeVerifyState(readLedger(VERIFY_LEDGER_KEY)),
      }
      const fresh = []
      let skipped = 0
      for (const record of records.slice().reverse()) {
        const prev = state[String(record.rpid)]
        if (prev && prev.visible === true && nowMs - (Number(prev.at) || 0) < VERIFY_FRESH_MS) {
          skipped++
          continue
        }
        fresh.push(record)
        if (fresh.length >= MAX_VERIFY_RECORDS) break
      }

      if (!fresh.length) {
        return {
          ok: true,
          trigger: effectiveTrigger,
          checked: [],
          skipped,
          verified: 0,
          unknown: 0,
          text: `都复核过了（跳过的旧记录 ${skipped} 条）`,
        }
      }

      const bvidCache = new Map()
      const checked = []
      let verified = 0
      let unknown = 0
      let apiErrors = 0
      let firstApiError = ''

      for (const record of fresh) {
        const cacheKey = `${record.bv}:${record.root}`
        let fetched = bvidCache.get(cacheKey)
        if (!fetched) {
          fetched = await fetchComments(record.bv, record.root)
          bvidCache.set(cacheKey, fetched)
        }
        let result
        if (fetched.error) {
          apiErrors++
          if (!firstApiError) firstApiError = fetched.error
          result = {
            rpid: record.rpid,
            bv: record.bv,
            visible: null,
            how: record.root
              ? `评论列表（bili_comments）· 楼中楼 root=${record.root}`
              : '评论列表（bili_comments）',
            note: `评论接口不可用（无法确认可见性，**不等于没发出去**）`,
            status: 'unknown',
          }
        } else {
          const hit = findComment(fetched.list, record.rpid)
          const how = record.root
            ? `评论列表（bili_comments）· 楼中楼 root=${record.root}`
            : '评论列表（bili_comments）'
          if (hit) {
            const invisible = hit.invisible === true || hit.invisible === 1 || hit.invisible === 'true'
            if (invisible) {
              result = {
                rpid: record.rpid,
                bv: record.bv,
                visible: false,
                how,
                note: '（接口标了 invisible —— 不公开可见）',
                status: 'not_visible',
              }
            } else {
              const likes = Number(hit.like ?? hit.likes)
              result = {
                rpid: record.rpid,
                bv: record.bv,
                visible: true,
                ...(Number.isFinite(likes) ? { likes } : {}),
                how,
                note: '',
                status: 'visible',
              }
            }
          } else {
            result = {
              rpid: record.rpid,
              bv: record.bv,
              visible: null,
              how,
              note: record.root
                ? '列表里没查到（楼中楼可能没被列出；**不等于没发出去**）'
                : '列表里没查到 —— 可能还在审核，也可能只是没翻到（**不等于没发出去**）',
              status: 'unknown',
            }
          }
        }

        checked.push(result)
        if (result.visible === true) verified++
        else if (result.visible === null) unknown++

        state[String(record.rpid)] = {
          visible: result.visible,
          at: nowMs,
          how: result.how,
          bv: record.bv,
          likes: result.likes ?? null,
        }
      }
      writeLedger(VERIFY_LEDGER_KEY, pruneVerifyState(state))

      const lines = ['', `## 评论复核（触发：${effectiveTrigger}）`, '']
      for (const c of checked) {
        const label = c.visible === true
          ? `公开可见（赞 ${c.likes ?? 0}）`
          : (c.visible === false ? '不公开可见' : '没查到')
        lines.push(`- \`${c.bv}\` rpid **${c.rpid}** —— ${label} · 依据：${c.how}${c.note ? ' · ' + c.note : ''}`)
      }
      if (skipped) lines.push(`- （另外 ${skipped} 条最近已复核过，没重复查）`)

      const ok = apiErrors === 0 && unknown === 0
      const out = {
        ok,
        trigger: effectiveTrigger,
        checked,
        skipped,
        verified,
        unknown,
        text: lines.join('\n'),
      }
      if (!ok) {
        out.error = apiErrors > 0
          ? firstApiError || '评论复核 API 失败'
          : '部分评论的可见性未知（没查到，不等于没发出去）'
      }
      return out
    } finally {
      verifyBusy = false
    }
  }

  return Object.freeze({
    favoriteToday,
    verifyComments,
    reply,
  })
}
