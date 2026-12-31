/**
 * lib/history-service.mjs —— 只读的历史 / 报告 / 封面服务
 * ============================================================================
 * 语义提取自旧 index.js：
 *   · reportMeta()          —— out/*.md 里每条视频的档位与「为什么值得」
 *   · parseSeenTable()      —— seen.md 的兼容解析（带时间日期、扫描定位 BV、评论记录表）
 *   · coverFor()            —— 封面代理（改走注入的 bilibiliCore，不再直连网络）
 *   · HTTP /watched /report /cover 路由的过滤、排序与分页口径
 *
 * 安全边界：
 *   · 不接受任何文件路径参数；只接受已校验的语义值：
 *       day  = YYYY-MM-DD（必须是真实日历日期）
 *       bvid = BVID_RE（BV + 10 位字母数字）
 *   · 所有文件都从 appHome 按固定布局推导，绝不拼调用方给的片段。
 *   · 返回全部是 JSON 兼容值；读不到就如实返回 exists=false / 空结果。
 * ============================================================================
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { dayKey, pickIdsFromReport, seenDay } from './state.mjs'

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/
const BVID_RE = /^BV[0-9A-Za-z]{10}$/
const US_STATE_RE = /跳过|跳了|没挑/
const US_PICKED_RE = /挑|收|选|值得看|可以看/
const US_COMMENTED_RE = /评论/
const US_DELIVERED_RE = /评论|私信|已发|发给/
const COMMENT_RECORD_RE = /\|\s*(BV[0-9A-Za-z]{10})\s*\|\s*(\d{6,})\s*\|/
const VALID_STATES = new Set(['picked', 'skipped', 'commented'])
const DEFAULT_LIMIT = 30
const MAX_LIMIT = 200
const MAX_OFFSET = 1_000_000
const MAX_REPORT_CHARS = 200_000
const MAX_REPORT_FILES = 60

const isPlainObject = (value) => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function daysInMonth(year, month) {
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0
  return [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1]
}

function validateDay(day) {
  if (typeof day !== 'string' || !DAY_RE.test(day)) throw new TypeError('invalid day')
  const y = Number(day.slice(0, 4))
  const m = Number(day.slice(5, 7))
  const d = Number(day.slice(8, 10))
  if (y < 1 || m < 1 || m > 12 || d < 1 || d > daysInMonth(y, m)) {
    throw new TypeError('invalid day')
  }
  return day
}

function validateBvid(bvid) {
  if (typeof bvid !== 'string') throw new TypeError('invalid bvid')
  const value = bvid.trim()
  if (!BVID_RE.test(value)) throw new TypeError('invalid bvid')
  return value
}

function clampInt(value, { fallback, min, max }) {
  if (value === undefined || value === null || value === '') return fallback
  let num
  if (typeof value === 'number') num = value
  else if (typeof value === 'string') num = Number(value.trim())
  else return fallback
  if (!Number.isFinite(num)) return fallback
  const int = Math.trunc(num)
  return Math.max(min, Math.min(int, max))
}

/** 拆一行 Markdown 表格（认 `\|` 转义）；与 state-store 的规则一致。 */
function splitRow(line) {
  const s = String(line).trim()
  if (!s.startsWith('|')) return null
  const cells = []
  let cur = ''
  let endedAtPipe = false
  for (let i = 1; i < s.length; i++) {
    const ch = s[i]
    if (ch === '\\' && s[i + 1] === '|') {
      cur += '|'
      i++
      endedAtPipe = false
      continue
    }
    if (ch === '|') {
      cells.push(cur.trim())
      cur = ''
      endedAtPipe = true
      continue
    }
    cur += ch
    endedAtPipe = false
  }
  if (!endedAtPipe) cells.push(cur.trim())
  return cells
}

/**
 * 纯函数：解析一份报告原文里的 BV 档位/理由（旧 reportMeta 的一段逻辑）。
 * 返回 Map<bvid, { tier, why }>。
 */
export function parseReportMeta(text) {
  const map = new Map()
  const normalized = String(text ?? '').replace(/\r\n?/g, '\n')
  const blocks = normalized.split(/\n(?=###\s*BV)/)
  for (const block of blocks) {
    const m = /^###\s*(BV[0-9A-Za-z]+)/.exec(block)
    if (!m) continue
    const bvid = m[1]
    const tierM = block.match(/\*\*档位\*\*\s*[：:]\s*(值得看|可以看|不值当)/)
    const whyM = block.match(/\*\*为什么值得\*\*\s*[：:]\s*([\s\S]*?)(?=\n\s*\*\*|$)/)
    map.set(bvid, {
      tier: tierM ? tierM[1] : '',
      why: whyM ? whyM[1].replace(/\s+/g, ' ').trim().slice(0, 160) : '',
    })
  }
  return map
}

function seenFlags(status, bvid, day, deliveredBvs, dmDelivered) {
  const skipped = US_STATE_RE.test(status)
  const picked = !skipped && US_PICKED_RE.test(status)
  const commented = US_COMMENTED_RE.test(status)
  const delivered = US_DELIVERED_RE.test(status)
    || deliveredBvs.has(bvid)
    || (picked && dmDelivered.has(`${day}@${bvid}`))
  return { picked, commented, delivered }
}

/** 纯函数：从 seen.md 文本解析「看过的视频」行（旧 parseSeenTable 的兼容规则）。 */
export function parseSeenRows(text, {
  now = new Date(),
  dmDelivered = new Set(),
  deliveredBvs = null,
} = {}) {
  const raw = String(text ?? '')
  const delivered = deliveredBvs instanceof Set ? new Set(deliveredBvs) : new Set()
  for (const line of raw.split(/\r?\n/)) {
    const hit = COMMENT_RECORD_RE.exec(line)
    if (hit) delivered.add(hit[1])
  }
  const out = []
  const seen = new Set()
  for (const line of raw.split(/\r?\n/)) {
    const cells = splitRow(line)
    if (!cells || cells.length < 3) continue
    const bvIdx = cells.findIndex((cell) => BVID_RE.test(cell))
    if (bvIdx < 0) continue
    const bvid = cells[bvIdx]
    const dayRaw = bvIdx > 0 ? cells[bvIdx - 1] : cells[0]
    const day = seenDay(dayRaw, now)
    if (!day) continue
    const key = `${bvid}@${day}`
    if (seen.has(key)) continue
    seen.add(key)
    const title = cells[bvIdx + 1] ?? ''
    const up = cells[bvIdx + 2] ?? ''
    const status = cells[cells.length - 1] ?? ''
    out.push({
      day,
      bvid,
      title,
      up,
      status,
      ...seenFlags(status, bvid, day, delivered, dmDelivered),
      url: `https://www.bilibili.com/video/${bvid}`,
    })
  }
  return out
}

function readFixedText(home, ...segments) {
  if (!home) return null
  try {
    const file = path.join(home, ...segments)
    if (!existsSync(file)) return null
    return readFileSync(file, 'utf8')
  } catch {
    return null
  }
}

function readDmDelivered(home) {
  const set = new Set()
  const raw = readFixedText(home, 'dm-deliveries.jsonl')
  if (!raw) return set
  for (const line of raw.split(/\r?\n/)) {
    try {
      const parsed = JSON.parse(line)
      if (!isPlainObject(parsed)) continue
      if (typeof parsed.day !== 'string' || !DAY_RE.test(parsed.day)) continue
      if (!Array.isArray(parsed.bvids)) continue
      for (const bv of parsed.bvids) {
        if (typeof bv === 'string' && BVID_RE.test(bv)) set.add(`${parsed.day}@${bv}`)
      }
    } catch {
      // 跳过空行或损坏的记录
    }
  }
  return set
}

function deliveredFromRaw(rawText) {
  const set = new Set()
  if (!rawText) return set
  for (const line of rawText.split(/\r?\n/)) {
    const hit = COMMENT_RECORD_RE.exec(line)
    if (hit) set.add(hit[1])
  }
  return set
}

/**
 * @param {object} deps
 * @param {string} [deps.appHome]
 * @param {object} [deps.stateStore]
 * @param {{ call?: Function, callRaw?: Function }} [deps.bilibiliCore]
 */
export function createHistoryService({ appHome, stateStore, bilibiliCore } = {}) {
  if (appHome !== undefined && appHome !== null && typeof appHome !== 'string') {
    throw new TypeError('appHome must be a string')
  }
  const directHome = typeof appHome === 'string' && appHome.trim() !== '' ? appHome : ''
  const storeHome = typeof stateStore?.appHome === 'string' ? stateStore.appHome : ''
  const home = directHome || storeHome
  const ledgerHome = !home
    ? ''
    : (typeof stateStore?.ledgerDir === 'string' && stateStore.ledgerDir !== ''
      ? stateStore.ledgerDir
      : path.join(home, 'memory', 'ledger'))
  const memoryHome = !home
    ? ''
    : (typeof stateStore?.evidenceDir === 'string' && stateStore.evidenceDir !== ''
      ? stateStore.evidenceDir
      : path.join(home, 'memory', 'evidence'))

  function readReportText(day) {
    if (typeof stateStore?.readReport === 'function') {
      try {
        const got = stateStore.readReport({ day })
        if (typeof got === 'string') return got
        if (got === null || got === undefined) {
          // 自定义 reader 明确说没有；仍可退回固定路径（例如测试只提供 readSeen 的替身）
          if (!home) return null
        } else {
          return null
        }
      } catch {
        // 读失败按不存在处理
      }
    }
    return readFixedText(memoryHome, 'out', `${day}.md`)
  }

  function readReportMetaMap() {
    if (!home) return new Map()
    let files = []
    try {
      const dir = path.join(memoryHome, 'out')
      files = readdirSync(dir)
        .filter((f) => /^\d{4}-\d{2}-\d{2}\.md$/.test(f))
        .sort()
        .reverse()
        .slice(0, MAX_REPORT_FILES)
    } catch {
      return new Map()
    }
    const map = new Map()
    for (const file of files) {
      const day = file.slice(0, -3)
      let text = null
      try { validateDay(day) } catch { continue }
      if (typeof stateStore?.readReport === 'function') {
        try { text = stateStore.readReport({ day }) } catch { text = null }
      }
      if (typeof text !== 'string') text = readFixedText(memoryHome, 'out', file)
      if (typeof text !== 'string') continue
      for (const [bvid, meta] of parseReportMeta(text)) {
        // 与旧 index.js 的 reportMeta 一致：按新→旧遍历、map.set 覆盖 ⇒ 窗口内较早的那份优先。
        map.set(bvid, meta)
      }
    }
    return map
  }

  function readNotesSet() {
    if (!home) return new Set()
    try {
      return new Set(readdirSync(path.join(memoryHome, 'reports')).map((f) => String(f).split('-')[0]))
    } catch {
      return new Set()
    }
  }

  function loadWatchedRows() {
    const rawText = readFixedText(memoryHome, 'seen.md')
    const dmDelivered = readDmDelivered(ledgerHome)
    const deliveredBvs = deliveredFromRaw(rawText)

    let rows = null
    if (typeof stateStore?.readSeen === 'function') {
      try {
        const got = stateStore.readSeen({})
        if (Array.isArray(got)) {
          rows = []
          const seen = new Set()
          for (const item of got) {
            if (!isPlainObject(item)) continue
            const bvid = typeof item.bvid === 'string' && BVID_RE.test(item.bvid) ? item.bvid : null
            const day = typeof item.day === 'string' && DAY_RE.test(item.day) ? item.day : null
            if (!bvid || !day) continue
            const key = `${bvid}@${day}`
            if (seen.has(key)) continue
            seen.add(key)
            const status = typeof item.status === 'string' ? item.status : ''
            rows.push({
              day,
              bvid,
              title: typeof item.title === 'string' ? item.title : '',
              up: typeof item.up === 'string' ? item.up : '',
              status,
              ...seenFlags(status, bvid, day, deliveredBvs, dmDelivered),
              url: `https://www.bilibili.com/video/${bvid}`,
            })
          }
        }
      } catch {
        rows = null
      }
    }
    if (rows === null) {
      rows = rawText === null
        ? []
        : parseSeenRows(rawText, { now: new Date(), dmDelivered, deliveredBvs })
    }
    return rows
  }

  function getReport(args = {}) {
    if (!isPlainObject(args)) throw new TypeError('getReport expects an object')
    const day = args.day === undefined ? dayKey(new Date()) : validateDay(args.day)
    let content = ''
    let exists = false
    try {
      const got = readReportText(day)
      if (typeof got === 'string') {
        exists = true
        content = got.slice(0, MAX_REPORT_CHARS)
      }
    } catch {
      content = ''
      exists = false
    }
    const truncated = exists && content.length >= MAX_REPORT_CHARS
    const picks = pickIdsFromReport(content)
    return {
      ok: true,
      day,
      exists,
      content,
      text: content,
      metadata: {
        day,
        length: content.length,
        truncated,
        picks,
        pickCount: picks.length,
      },
    }
  }

  function listWatched(args = {}) {
    if (!isPlainObject(args)) throw new TypeError('listWatched expects an object')
    const limit = clampInt(args.limit, { fallback: DEFAULT_LIMIT, min: 1, max: MAX_LIMIT })
    const offset = clampInt(args.offset, { fallback: 0, min: 0, max: MAX_OFFSET })

    let state = ''
    if (args.state !== undefined && args.state !== null && args.state !== '') {
      if (typeof args.state !== 'string') throw new TypeError('invalid state')
      const text = args.state.trim()
      if (text !== 'all') {
        if (!VALID_STATES.has(text)) throw new TypeError('invalid state')
        state = text
      }
    }
    let tier = ''
    if (args.tier !== undefined && args.tier !== null && args.tier !== '') {
      if (typeof args.tier !== 'string') throw new TypeError('invalid tier')
      tier = args.tier.trim()
    }

    const meta = readReportMetaMap()
    const notes = readNotesSet()
    let rows = loadWatchedRows().map((row) => {
      const m = meta.get(row.bvid) || {}
      return {
        ...row,
        tier: m.tier || '',
        why: m.why || '',
        note: notes.has(row.bvid),
      }
    })

    if (tier) rows = rows.filter((row) => row.tier === tier)
    if (state === 'picked') rows = rows.filter((row) => row.picked)
    else if (state === 'skipped') rows = rows.filter((row) => !row.picked)
    else if (state === 'commented') rows = rows.filter((row) => row.delivered || row.commented)

    rows.sort((a, b) => {
      if (a.day !== b.day) return a.day < b.day ? 1 : -1
      if (a.picked !== b.picked) return a.picked ? -1 : 1
      return 0
    })

    const total = rows.length
    return {
      ok: true,
      total,
      offset,
      limit,
      rows: rows.slice(offset, offset + limit),
    }
  }

  async function getCover(args = {}) {
    if (!isPlainObject(args)) throw new TypeError('getCover expects an object')
    const bvid = validateBvid(args.bvid)
    if (!bilibiliCore || (typeof bilibiliCore.callRaw !== 'function' && typeof bilibiliCore.call !== 'function')) {
      throw new TypeError('bilibiliCore must expose call or callRaw')
    }

    let meta
    let images = []
    if (typeof bilibiliCore.callRaw === 'function') {
      const raw = await bilibiliCore.callRaw('bili_cover', { bvid })
      if (isPlainObject(raw)) {
        meta = isPlainObject(raw.json)
          ? { ...raw.json }
          : (typeof raw.json === 'string' ? { text: raw.json } : {})
        images = Array.isArray(raw.images) ? raw.images : []
      } else if (typeof raw === 'string') {
        meta = { text: raw }
      } else {
        meta = {}
      }
    } else {
      const got = await bilibiliCore.call('bili_cover', { bvid })
      if (isPlainObject(got)) meta = { ...got }
      else if (typeof got === 'string') meta = { text: got }
      else meta = {}
    }

    const failed = meta.ok === false || (meta.ok === undefined && typeof meta.error === 'string' && meta.error !== '')
    if (failed) {
      return {
        ...meta,
        ok: false,
        bvid,
        error: typeof meta.error === 'string' && meta.error ? meta.error : '取封面失败',
        images_available: false,
        image: null,
      }
    }

    const first = images.find((img) => isPlainObject(img) && typeof img.data === 'string')
    const image = first
      ? {
          data: first.data,
          mimeType: typeof first.mimeType === 'string' && first.mimeType
            ? first.mimeType
            : (typeof first.mime_type === 'string' && first.mime_type ? first.mime_type : 'image/jpeg'),
        }
      : null
    return {
      ...meta,
      ok: meta.ok !== false,
      bvid,
      images_available: Boolean(image),
      image,
    }
  }

  return Object.freeze({
    getReport,
    listWatched,
    getCover,
  })
}
