/**
 * lib/memory-consolidator.mjs —— 记忆整合 / 轻量“睡眠期”反思（Phase 2 基础）
 * ============================================================================
 * 设计文档 §4.5：轮后/夜间把情景事件压缩成摘要，提取有证据的反思候选，做衰减清理。
 * 本实现完全本地、确定性、成本有界（不调用外部模型）：
 *   · 读 `memory/episodic/*.jsonl` 中未处理过的新事件（按游标去重）；
 *   · 按天生成一条 `daily_consolidation` 情景摘要（引用原事件 refs）；
 *   · 规则反思：近期出现多次值班轮失败/取消 → 生成一条 semantic 候选（candidate）；
 *   · 对超过 TTL/valid_to 的 active 条目归档（archiveExpired）；
 *   · 进度游标落在 `memory/index/consolidation.json`（可重建）。
 * 模型反思抽取属于后续增强；这里先保证不丢事件、不重复摘要、有证据可查。
 * ============================================================================
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import path from 'node:path'

const DEFAULT_MIN_INTERVAL_MS = 6 * 3600 * 1000
const MAX_EVENTS_PER_RUN = 500
const SUMMARY_TAG = 'consolidation'

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isWithin(parent, child) {
  const rel = path.relative(parent, child)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

export function createMemoryConsolidator({
  memoryStore,
  appHome,
  memoryDir,
  clock = Date.now,
  minIntervalMs = DEFAULT_MIN_INTERVAL_MS,
} = {}) {
  if (!memoryStore || typeof memoryStore.listAll !== 'function' || typeof memoryStore.recordEvent !== 'function') {
    throw new TypeError('memoryStore is required')
  }
  const home = path.resolve(typeof appHome === 'string' && appHome.trim() ? appHome : (memoryStore.appHome || '.'))
  const root = path.resolve(memoryDir || memoryStore.memoryDir || path.join(home, 'memory'))
  if (root !== home && !isWithin(home, root)) throw new Error('memoryDir must be inside appHome')
  const stateFile = path.join(root, 'index', 'consolidation.json')

  function nowMs() {
    const raw = typeof clock === 'function' ? clock() : clock
    const ms = raw instanceof Date ? raw.getTime() : Number(raw)
    if (!Number.isFinite(ms)) throw new Error('clock returned an invalid date')
    return ms
  }
  function iso(ms = nowMs()) { return new Date(ms).toISOString() }

  function loadState() {
    try {
      if (!existsSync(stateFile)) return {}
      const parsed = JSON.parse(readFileSync(stateFile, 'utf8'))
      return isPlainObject(parsed) ? parsed : {}
    } catch { return {} }
  }

  function saveState(state) {
    mkdirSync(path.dirname(stateFile), { recursive: true, mode: 0o700 })
    const tmp = `${stateFile}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
    let ok = false
    try {
      writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
      renameSync(tmp, stateFile)
      ok = true
    } finally {
      if (!ok) { try { rmSync(tmp, { force: true }) } catch { /* ignore */ } }
    }
  }

  function eventTs(event) {
    const ts = Date.parse(event?.source?.observed_at || event?.created_at || '')
    return Number.isFinite(ts) ? ts : 0
  }

  function pendingEvents() {
    const state = loadState()
    const lastAt = Number(state.last_event_at_ms) || 0
    const lastIds = new Set(Array.isArray(state.last_event_ids) ? state.last_event_ids : [])
    const events = memoryStore.listAll({ types: ['episodic'], includeCandidates: false, includeInactive: true })
      .filter((item) => {
        if (item.source?.kind === 'daily_consolidation') return false
        if (Array.isArray(item.tags) && item.tags.includes(SUMMARY_TAG)) return false
        return true
      })
      .map((item) => ({ item, ts: eventTs(item) }))
      .filter(({ item, ts }) => ts > lastAt || (ts === lastAt && !lastIds.has(item.id)))
      .sort((a, b) => a.ts - b.ts || String(a.item.id).localeCompare(String(b.item.id)))
    return events.slice(0, MAX_EVENTS_PER_RUN)
  }

  function summarizeDay(day, events) {
    const kindCounts = new Map()
    const tagCounts = new Map()
    const refs = []
    for (const { item } of events) {
      const kind = item.source?.kind || 'event'
      kindCounts.set(kind, (kindCounts.get(kind) || 0) + 1)
      for (const tag of item.tags || []) {
        if (tag === SUMMARY_TAG || tag === 'daily_summary') continue
        if (/^BV[0-9A-Za-z]{10}$/.test(tag)) continue
        tagCounts.set(tag, (tagCounts.get(tag) || 0) + 1)
      }
      for (const ref of item.source?.refs || []) {
        if (refs.length < 20 && !refs.includes(ref)) refs.push(ref)
      }
    }
    const kinds = [...kindCounts.entries()].map(([k, n]) => `${k}×${n}`).join('、')
    const states = [...tagCounts.entries()]
      .filter(([t]) => ['completed', 'failed', 'cancelled', 'skipped'].includes(t))
      .map(([t, n]) => `${t}×${n}`)
      .join('、')
    const text = `[整合摘要] ${day}：共 ${events.length} 条情景事件（${kinds}${states ? `；${states}` : ''}）`
    return { text, refs }
  }

  /**
   * 运行一次整合。
   * @param {{dryRun?: boolean, force?: boolean}} options
   */
  function consolidate({ dryRun = false, force = true } = {}) {
    const now = nowMs()
    const state = loadState()
    const lastRun = Number(state.last_run_at_ms) || 0
    if (!dryRun && !force && lastRun > 0 && now - lastRun < minIntervalMs) {
      return {
        ok: true,
        skipped: true,
        reason: 'cooldown',
        nextEligibleAt: iso(lastRun + minIntervalMs),
        pending: pendingEvents().length,
      }
    }

    const pending = pendingEvents()
    const byDay = new Map()
    for (const entry of pending) {
      const day = String(entry.item.source?.observed_at || entry.item.created_at || iso(now)).slice(0, 10)
      if (!byDay.has(day)) byDay.set(day, [])
      byDay.get(day).push(entry)
    }

    const summaries = []
    if (!dryRun) {
      for (const [day, events] of byDay) {
        const { text, refs } = summarizeDay(day, events)
        const res = memoryStore.recordEvent({
          kind: 'daily_consolidation',
          summary: text,
          refs,
          tags: [SUMMARY_TAG, 'daily_summary', day],
          importance: 4,
          trust: 'derived_observation',
          ttl_days: 180,
        })
        summaries.push({ day, id: res.item.id, events: events.length })
      }
    }

    // 规则反思：近期多次值班轮失败/取消 → semantic 候选（有证据引用）
    const failures = pending.filter(({ item }) =>
      (item.tags || []).some((t) => t === 'failed' || t === 'cancelled')
      || /失败|失败\/取消|failed|cancelled/i.test(String(item.content || '')))
    let reflection = null
    if (failures.length >= 2) {
      const refs = []
      for (const { item } of failures) {
        for (const ref of item.source?.refs || []) {
          if (refs.length < 10 && !refs.includes(ref)) refs.push(ref)
        }
      }
      const content = `反思：近期出现 ${failures.length} 次值班轮失败/取消，建议检查 Provider 配置、网络或额度（证据：${refs.slice(0, 5).join('、') || '情景事件'}）`
      if (!dryRun) {
        const res = memoryStore.remember({
          type: 'semantic',
          content,
          tags: ['reflection', 'reliability'],
          source: { kind: 'reflection', refs, trust: 'derived_observation' },
          candidate: true,
          confidence: 0.5,
          importance: 6,
        })
        reflection = { id: res.item.id, duplicate: res.duplicate === true, failures: failures.length }
      } else {
        reflection = { duplicate: false, failures: failures.length, dryRun: true }
      }
    }

    let archived = 0
    if (!dryRun && typeof memoryStore.archiveExpired === 'function') {
      archived = memoryStore.archiveExpired().archived
    }

    const last = pending.length ? pending[pending.length - 1] : null
    if (!dryRun) {
      const prevAt = Number(state.last_event_at_ms) || 0
      const prevIds = Array.isArray(state.last_event_ids) ? state.last_event_ids : []
      const lastTs = last ? last.ts : prevAt
      let lastIds = last
        ? pending.filter(({ ts }) => ts === last.ts).map(({ item }) => item.id)
        : prevIds
      if (last && last.ts === prevAt) lastIds = [...new Set([...prevIds, ...lastIds])]
      lastIds = lastIds.slice(-50)
      saveState({
        last_event_at_ms: lastTs,
        last_event_ids: lastIds,
        last_run_at_ms: now,
        last_run_at: iso(now),
        processed_total: (Number(state.processed_total) || 0) + pending.length,
        daily_summaries_total: (Number(state.daily_summaries_total) || 0) + summaries.length,
        candidates_total: (Number(state.candidates_total) || 0) + (reflection && !reflection.duplicate ? 1 : 0),
        archived_total: (Number(state.archived_total) || 0) + archived,
      })
    }

    return {
      ok: true,
      skipped: false,
      dryRun: dryRun === true,
      pending: pending.length,
      days: byDay.size,
      summaries,
      reflection,
      archived,
      lastRunAt: dryRun ? (state.last_run_at || null) : iso(now),
    }
  }

  function status() {
    const state = loadState()
    return {
      ok: true,
      lastRunAt: state.last_run_at || null,
      processedTotal: Number(state.processed_total) || 0,
      dailySummariesTotal: Number(state.daily_summaries_total) || 0,
      candidatesTotal: Number(state.candidates_total) || 0,
      pending: pendingEvents().length,
      minIntervalMs,
    }
  }

  return Object.freeze({ consolidate, status, memoryDir: root })
}

export default createMemoryConsolidator
