/**
 * lib/state-store.mjs —— 独立版的固定路径状态 / 报告 / 判重 / 归档存储
 * ============================================================================
 * 所有路径都由本模块从 appHome 推出，调用方只能给「校验过的语义值」
 * （day = YYYY-MM-DD、month = YYYY-MM、bvid = BV...），**不接受任何路径片段**，
 * 也绝不向 Agent Core 暴露通用的 readFile / writeFile。
 *
 * 固定布局（与独立版设计稿一致）：
 *   <appHome>/state/state.json      运行状态（原子更新，浅合并）
 *   <appHome>/out/YYYY-MM-DD.md     日报（追加，不覆盖同一天更早的轮次）
 *   <appHome>/digest/YYYY-MM.md     月归档（追加）
 *   <appHome>/seen.md               判重表（Markdown 表格，兼容旧 index.js / Python MCP 格式）
 *
 * 并发：所有读写都是同步临界区（Node 单线程内不会交错），写操作先拼好完整内容，
 *       再用「同目录临时文件 + rename」原子落盘；中断不会留下半截文件。
 * 兼容：日报标题、判重表表头与行格式、归档的「一行一条」都沿用旧版；
 *       "老文件本来就有的内容"只追加、不改写。
 * ============================================================================
 */
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { randomBytes } from 'node:crypto'
import path from 'node:path'
import { dayKey, seenDay } from './state.mjs'
import { defaultMemoryDir, evidenceDirOf } from './memory-layout.mjs'

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/
const MONTH_RE = /^(\d{4})-(0[1-9]|1[0-2])$/
const BVID_RE = /^BV[0-9A-Za-z]{10}$/
const UNSAFE_STATE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const MAX_SEEN_LIMIT = 200

/** 旧 index.js 预建 seen.md 时用的表头；新的第一行沿用同一结构，旧解析器照样认得。 */
const SEEN_HEADER = [
  '# 刷B站 · 判重表（宿主预建，那一轮只往后面追加）',
  '',
  '## 评论记录（BV | rpid | root（楼中楼才填） | 时间 | 正文前 20 字）',
  '',
  '| BV | rpid | root（楼中楼才填） | 时间 | 正文前 20 字 |',
  '| --- | --- | --- | --- | --- |',
  '',
  '## 看过的视频',
  '',
  '| 日期 | bvid | 标题 | UP | 状态 |',
  '| --- | --- | --- | --- | --- |',
  '',
].join('\n')

const isPlainObject = (value) => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function describe(value) {
  try {
    return typeof value === 'string' ? JSON.stringify(value) : String(value)
  } catch {
    return '<unprintable>'
  }
}

function isWithin(root, candidate) {
  const rel = path.relative(root, candidate)
  if (rel === '') return true
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
}

function assertAppHome(appHome) {
  if (typeof appHome !== 'string' || appHome.trim() === '') {
    throw new TypeError('appHome must be a non-empty string')
  }
  if (appHome.includes('\0')) throw new TypeError('appHome contains an invalid character')
  return path.resolve(appHome)
}

function daysInMonth(year, month) {
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0
  return [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1]
}

function validateDay(day) {
  if (typeof day !== 'string' || !DAY_RE.test(day)) throw new TypeError(`invalid day: ${describe(day)}`)
  const y = Number(day.slice(0, 4))
  const m = Number(day.slice(5, 7))
  const d = Number(day.slice(8, 10))
  if (y < 1 || m < 1 || m > 12 || d < 1 || d > daysInMonth(y, m)) {
    throw new TypeError(`invalid day: ${describe(day)}`)
  }
  return day
}

function validateMonth(month) {
  if (typeof month !== 'string') throw new TypeError(`invalid month: ${describe(month)}`)
  const match = MONTH_RE.exec(month)
  if (!match || Number(match[1]) < 1) throw new TypeError(`invalid month: ${describe(month)}`)
  return month
}

function validateBvid(bvid) {
  if (typeof bvid !== 'string' || !BVID_RE.test(bvid)) throw new TypeError(`invalid bvid: ${describe(bvid)}`)
  return bvid
}

function normalizeText(text) {
  return text.replace(/\r\n?/g, '\n').trim()
}

/** 判重表单元格：折叠空白、转义竖线、按旧 Python MCP 的上限截断。 */
function seenCell(value, limit) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim()
  return text.replace(/\|/g, '\\|').slice(0, limit)
}

/** 拆一行 Markdown 表格（认 `\|` 转义），去掉首尾竖线。 */
function splitRow(line) {
  const s = line.trim()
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
 * 解析判重表的一行；规则与旧 index.js 的 parseSeenTable 一致：
 *   · 只认表格行；BV 用扫描定位（标题里带竖线也不容易错位）
 *   · 日期取 BV 前一格（没有就第一格），允许带时间 / 短日期（seenDay）
 *   · 「评论记录」表 BV 在第一格、没有日期列 ⇒ 自然被跳过
 */
function parseSeenLine(line, now) {
  const cells = splitRow(line)
  if (!cells || cells.length < 3) return null
  const bvIdx = cells.findIndex((cell) => BVID_RE.test(cell))
  if (bvIdx < 0) return null
  const bvid = cells[bvIdx]
  const dayRaw = bvIdx > 0 ? cells[bvIdx - 1] : cells[0]
  const day = seenDay(dayRaw, now)
  if (!day) return null
  return {
    day,
    bvid,
    title: cells[bvIdx + 1] ?? '',
    up: cells[bvIdx + 2] ?? '',
    status: cells[cells.length - 1] ?? '',
  }
}

export function createStateStore({ appHome, memoryDir, clock = Date.now } = {}) {
  const home = assertAppHome(appHome)
  let memoryRoot
  if (memoryDir === undefined || memoryDir === null || memoryDir === '') {
    memoryRoot = defaultMemoryDir(home)
  } else {
    if (typeof memoryDir !== 'string') throw new TypeError('memoryDir must be a string')
    memoryRoot = path.resolve(memoryDir)
    if (memoryRoot !== home && !isWithin(home, memoryRoot)) {
      throw new Error('memoryDir must be inside appHome')
    }
  }
  const evidenceRoot = evidenceDirOf(memoryRoot)
  const ledgerRoot = path.join(memoryRoot, 'ledger')

  function nowDate() {
    const raw = typeof clock === 'function' ? clock() : clock
    const date = raw instanceof Date ? new Date(raw.getTime()) : new Date(raw)
    if (!Number.isFinite(date.getTime())) throw new Error('clock returned an invalid date')
    return date
  }

  function resolveDay(day) {
    return day === undefined ? dayKey(nowDate()) : validateDay(day)
  }

  function resolveMonth(month) {
    return month === undefined ? resolveDay(undefined).slice(0, 7) : validateMonth(month)
  }

  /** 固定路径拼接 + 词法包含检查（第二道防线由 ensureNoEscape 的符号链接检查补上）。 */
  function targetPath(...segments) {
    const file = path.resolve(home, ...segments)
    if (file === home || !isWithin(home, file)) throw new Error('path escapes appHome')
    return file
  }

  /** 记忆/档案类 Markdown（seen.md/comments.md/out/digest/reports）的根目录：<memoryDir>/evidence。 */
  function memoryPath(...segments) {
    const file = path.resolve(evidenceRoot, ...segments)
    if (file === evidenceRoot || !isWithin(evidenceRoot, file)) throw new Error('path escapes memoryDir')
    if (file === home || !isWithin(home, file)) throw new Error('path escapes appHome')
    return file
  }

  /** 运行态账本根目录：<memoryDir>/ledger（state.json / verify-state.json / dm-deliveries.jsonl）。 */
  function ledgerPath(...segments) {
    const file = path.resolve(ledgerRoot, ...segments)
    if (file === ledgerRoot || !isWithin(ledgerRoot, file)) throw new Error('path escapes memoryDir')
    if (file === home || !isWithin(home, file)) throw new Error('path escapes appHome')
    return file
  }

  /**
   * 路径逃逸防护（纵深防御）：
   *   1. 词法上必须在 appHome 之内；
   *   2. appHome 已存在时，逐段检查相对路径上的符号链接 —— 指向家目录之外的拒绝；
   *      指向家目录之内的允许；坏链接也拒绝（避免借 rename/读取绕路）。
   */
  function ensureNoEscape(file) {
    if (file === home || !isWithin(home, file)) throw new Error('path escapes appHome')
    if (!existsSync(home)) return
    let rootReal
    try { rootReal = realpathSync(home) } catch { return }
    const segments = path.relative(home, file).split(path.sep).filter(Boolean)
    let cur = home
    for (const segment of segments) {
      cur = path.join(cur, segment)
      let stat
      try {
        stat = lstatSync(cur)
      } catch (err) {
        if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') break
        throw err
      }
      if (stat.isSymbolicLink()) {
        let real
        try { real = realpathSync(cur) } catch { throw new Error('path escapes appHome') }
        if (!isWithin(rootReal, real)) throw new Error('path escapes appHome')
      }
    }
  }

  function writeFileAtomic(file, content) {
    ensureNoEscape(file)
    mkdirSync(path.dirname(file), { recursive: true })
    ensureNoEscape(file)
    const tmp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
    let renamed = false
    try {
      writeFileSync(tmp, content, { encoding: 'utf8', mode: 0o600 })
      renameSync(tmp, file)
      renamed = true
    } finally {
      if (!renamed) {
        try { rmSync(tmp, { force: true }) } catch { /* 清理失败不掩盖原错误 */ }
      }
    }
  }

  function readTextIfExists(file) {
    if (!existsSync(file)) return null
    ensureNoEscape(file)
    return readFileSync(file, 'utf8')
  }

  // ───────────────────────── state/state.json ─────────────────────────

  function readState() {
    const file = ledgerPath('state.json')
    if (!existsSync(home)) return {}
    ensureNoEscape(file)
    let raw
    try {
      raw = JSON.parse(readFileSync(file, 'utf8'))
    } catch {
      return {}
    }
    return isPlainObject(raw) ? raw : {}
  }

  function patchState(patch) {
    if (!isPlainObject(patch)) throw new TypeError('state patch must be a plain object')
    for (const key of Object.keys(patch)) {
      if (UNSAFE_STATE_KEYS.has(key)) throw new TypeError(`invalid state patch key: ${describe(key)}`)
    }
    let clean
    try {
      const serialized = JSON.stringify(patch)
      clean = serialized === undefined ? {} : JSON.parse(serialized)
    } catch {
      throw new TypeError('state patch must be JSON-compatible')
    }
    if (!isPlainObject(clean)) throw new TypeError('state patch must be a JSON object')
    const file = ledgerPath('state.json')
    const current = readState()
    let next
    try {
      next = JSON.parse(JSON.stringify({ ...current, ...clean }))
    } catch {
      throw new TypeError('state must be JSON-compatible')
    }
    // 保留 JSON 的稳定格式（同 config-store：2 空格缩进 + 结尾换行）。
    writeFileAtomic(file, JSON.stringify(next, null, 2) + '\n')
    return next
  }

  // ───────────────────────── out/YYYY-MM-DD.md ─────────────────────────

  function appendReport(args = {}) {
    if (!isPlainObject(args)) throw new TypeError('appendReport expects an object')
    const day = resolveDay(args.day)
    if (typeof args.text !== 'string') throw new TypeError('report text must be a string')
    const body = normalizeText(args.text)
    if (!body) return null
    const file = memoryPath('out', `${day}.md`)
    const current = readTextIfExists(file)
    let payload = ''
    if (current === null) payload += `# 刷B站日报 ${day}\n\n`
    else if (current.length > 0 && !current.endsWith('\n')) payload += '\n'
    payload += body + '\n'
    writeFileAtomic(file, (current ?? '') + payload)
    return file
  }

  function readReport(args = {}) {
    if (!isPlainObject(args)) throw new TypeError('readReport expects an object')
    const day = resolveDay(args.day)
    const file = memoryPath('out', `${day}.md`)
    if (!existsSync(file)) return null
    ensureNoEscape(file)
    try {
      return readFileSync(file, 'utf8')
    } catch {
      return null
    }
  }

  // ───────────────────────── digest/YYYY-MM.md ─────────────────────────

  function appendDigest(args = {}) {
    if (!isPlainObject(args)) throw new TypeError('appendDigest expects an object')
    const month = resolveMonth(args.month)
    if (typeof args.text !== 'string') throw new TypeError('digest text must be a string')
    const body = normalizeText(args.text)
    if (!body) return null
    const file = memoryPath('digest', `${month}.md`)
    const current = readTextIfExists(file)
    const separator = current !== null && current.length > 0 && !current.endsWith('\n') ? '\n' : ''
    writeFileAtomic(file, (current ?? '') + separator + body + '\n')
    return file
  }

  // ───────────────────────── seen.md ─────────────────────────

  function appendSeen(args = {}) {
    if (!isPlainObject(args)) throw new TypeError('appendSeen expects an object')
    const day = resolveDay(args.day)
    const bvid = validateBvid(args.bvid)
    const row = `| ${seenCell(day, 10)} | ${seenCell(bvid, 16)} | ${seenCell(args.title, 60)} | `
      + `${seenCell(args.up, 30)} | ${seenCell(args.status, 8)} |\n`
    const file = memoryPath('seen.md')
    const current = readTextIfExists(file)
    const header = current === null ? SEEN_HEADER : ''
    const separator = current !== null && current.length > 0 && !current.endsWith('\n') ? '\n' : ''
    writeFileAtomic(file, (current ?? '') + header + separator + row)
    return file
  }

  function readSeen(args = {}) {
    if (!isPlainObject(args)) throw new TypeError('readSeen expects an object')
    let filterBvid = null
    if (args.bvid !== undefined && args.bvid !== null && args.bvid !== '') {
      filterBvid = validateBvid(args.bvid)
    }
    let limit = null
    if (args.limit !== undefined && args.limit !== null) {
      if (!Number.isInteger(args.limit) || args.limit < 0) {
        throw new TypeError('limit must be a non-negative integer')
      }
      limit = Math.min(args.limit, MAX_SEEN_LIMIT)
    }
    const file = memoryPath('seen.md')
    if (!existsSync(file)) return []
    ensureNoEscape(file)
    let text
    try {
      text = readFileSync(file, 'utf8')
    } catch {
      return []
    }
    const now = nowDate()
    const rows = []
    for (const line of text.split(/\r?\n/)) {
      const row = parseSeenLine(line, now)
      if (!row) continue
      if (filterBvid && row.bvid !== filterBvid) continue
      rows.push(row)
    }
    if (limit === null) return rows
    if (limit === 0) return []
    return rows.slice(-limit)
  }

  // 只暴露这些固定语义方法；不提供任意路径的 readFile / writeFile。
  // appHome 是只读的家目录标识，供同进程内其他存储（如 conversation-store）按固定布局派生路径。
  return Object.freeze({
    appHome: home,
    memoryDir: memoryRoot,
    evidenceDir: evidenceRoot,
    ledgerDir: ledgerRoot,
    readState,
    patchState,
    appendReport,
    readReport,
    appendSeen,
    readSeen,
    appendDigest,
  })
}
