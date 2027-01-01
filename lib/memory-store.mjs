/**
 * lib/memory-store.mjs —— 本地优先的分层记忆存储（记忆系统 Phase 0/1 基础）
 * ============================================================================
 * 目录（统一记忆根 <appHome>/memory/，必须位于 appHome 内）：
 *   INDEX.md                        自动生成的精简索引（≤200 行 / ≤16KB）
 *   user/USER.md                    主人可读偏好摘要（由 user 条目生成）
 *   user/items.jsonl                主人/用户记忆（结构化）
 *   semantic/items.jsonl            语义知识记忆
 *   procedural/skills.jsonl         程序性/技能记忆（默认走候选审核）
 *   core/proposals.jsonl            人格提案（慢变化，默认候选）
 *   episodic/YYYY-MM.jsonl          情景事件（按事件月份分片）
 *   candidates/YYYY-MM-DD.jsonl     待审核候选（隔离区）
 *   log/memory_events.jsonl         全量变更审计
 *   log/recall_ledger.jsonl         检索/注入/反馈账本
 *
 * 安全不变量（与设计文档一致）：
 *   · 内容里的凭证/密钥（sk-...、github_pat_...、SESSDATA=...、Bearer ... 等）一律拒绝写入；
 *   · sensitivity=secret_never_store 直接拒绝；
 *   · untrusted_content（视频/评论/弹幕/画面文本）只能产出 semantic 记忆，不能直接成为
 *     user / procedural / persona；
 *   · 默认自动生效（autoApproveCandidates=true）：候选记忆落盘时自动提升为 active，
 *     并自动检索同类型/同 scope 的矛盾旧记忆，将其归档（status=archived + superseded_by），
 *     不删除历史记录；
 *   · 所有写入先落 JSONL 主存储 + 审计日志，再重建可读索引。
 * ============================================================================
 */
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { createHash, randomBytes } from 'node:crypto'
import path from 'node:path'
import { evaluateCandidate } from './memory-eval.mjs'

export const MEMORY_TYPES = Object.freeze(['user', 'semantic', 'episodic', 'procedural', 'persona'])
export const MEMORY_TRUSTS = Object.freeze([
  'untrusted_content',
  'derived_observation',
  'verified_outcome',
  'user_explicit',
  'system_authoritative',
])
export const MEMORY_SENSITIVITIES = Object.freeze(['public', 'owner_private', 'secret_never_store'])
export const MEMORY_STABILITIES = Object.freeze(['fast', 'medium', 'slow'])

const ID_RE = /^mem_[A-Za-z0-9_-]{6,64}$/
const MAX_CONTENT_CHARS = 4000
const MAX_TAG_CHARS = 60
const MAX_TAGS = 20
const MAX_ENTITIES = 20
const INDEX_MAX_LINES = 200
const INDEX_MAX_BYTES = 16000
const SEARCH_DEFAULT_LIMIT = 10
const SEARCH_MAX_LIMIT = 50

const SECRET_CONTENT_RE = new RegExp([
  '\\b(?:ghp|gho|ghs|ghu)_[A-Za-z0-9]{20,}\\b',
  '\\bgithub_pat_[A-Za-z0-9_]{20,}\\b',
  '\\bsk-[A-Za-z0-9_-]{16,}\\b',
  '\\bBearer\\s+[A-Za-z0-9._~+/-]{12,}=*',
  '(?:sessdata|bili_jct|dedeuserid|buvid3)\\s*[:=]\\s*\\S{6,}',
  '(?:api[_-]?key|access[_-]?token|refresh[_-]?token|password|passwd|secret[_-]?key)\\s*[:=]\\s*\\S{4,}',
].join('|'), 'i')

const UNTRUSTED_ALLOWED_TYPE = 'semantic'
const CANDIDATE_BY_DEFAULT_TYPES = new Set(['procedural', 'persona'])

const DEFAULT_CONFIDENCE = {
  untrusted_content: 0.35,
  derived_observation: 0.6,
  verified_outcome: 0.85,
  user_explicit: 0.95,
  system_authoritative: 0.99,
}
const DEFAULT_TTL_DAYS = {
  user: 365,
  semantic: 180,
  episodic: 30,
  procedural: 365,
  persona: 365,
}
const DEFAULT_STABILITY = {
  user: 'slow',
  semantic: 'medium',
  episodic: 'fast',
  procedural: 'medium',
  persona: 'slow',
}

const isPlainObject = (value) => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function isWithin(parent, child) {
  const rel = path.relative(parent, child)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

function sanitizeList(value, { max = 20, itemMax = 60 } = {}) {
  if (!Array.isArray(value)) return []
  const out = []
  for (const item of value) {
    if (typeof item !== 'string') continue
    const text = item.trim().slice(0, itemMax)
    if (text && !out.includes(text)) out.push(text)
    if (out.length >= max) break
  }
  return out
}

function memoryError(code, message) {
  const err = new Error(message)
  err.code = code
  err.name = 'MemoryError'
  return err
}

function normalizeScope(raw, type, ownerDefault = 'global') {
  const src = isPlainObject(raw) ? raw : {}
  const owner = typeof src.owner === 'string' && src.owner.trim()
    ? src.owner.trim().slice(0, 120)
    : (type === 'user' ? 'owner' : ownerDefault)
  return {
    owner,
    topic: sanitizeList(src.topic, { max: 10, itemMax: 60 }),
    up_uid: Number.isSafeInteger(Number(src.up_uid)) && Number(src.up_uid) > 0 ? Number(src.up_uid) : null,
    bvid: typeof src.bvid === 'string' && /^BV[0-9A-Za-z]{10}$/.test(src.bvid) ? src.bvid : null,
  }
}

function assertId(id) {
  if (typeof id !== 'string' || !ID_RE.test(id)) {
    throw memoryError('invalid_memory_id', 'invalid memory id')
  }
  return id
}

function tokenize(text) {
  const s = String(text || '').toLowerCase()
  const tokens = new Set()
  for (const m of s.matchAll(/[a-z0-9_]{2,}/g)) tokens.add(m[0])
  for (const m of s.matchAll(/[一-鿿]+/g)) {
    const run = m[0]
    if (run.length === 1) tokens.add(run)
    for (let i = 0; i + 1 < run.length; i++) tokens.add(run.slice(i, i + 2))
  }
  return [...tokens]
}

/**
 * @param {object} options
 * @param {string} options.appHome
 * @param {string} [options.memoryDir] 默认 <appHome>/memory
 * @param {() => number} [options.clock]
 * @param {() => string} [options.idFactory]
 */
export function createMemoryStore({
  appHome,
  memoryDir,
  clock = Date.now,
  idFactory,
  autoApproveCandidates = true,
} = {}) {
  if (typeof appHome !== 'string' || appHome.trim() === '') {
    throw new TypeError('appHome must be a non-empty string')
  }
  const home = path.resolve(appHome)
  const root = memoryDir === undefined || memoryDir === null || memoryDir === ''
    ? path.join(home, 'memory')
    : path.resolve(memoryDir)
  if (root !== home && !isWithin(home, root)) {
    throw memoryError('invalid_memory_dir', 'memoryDir must be inside appHome')
  }

  function nowMs() {
    const raw = typeof clock === 'function' ? clock() : clock
    const ms = raw instanceof Date ? raw.getTime() : Number(raw)
    if (!Number.isFinite(ms)) throw new Error('clock returned an invalid date')
    return ms
  }
  function iso(ms = nowMs()) {
    return new Date(ms).toISOString()
  }

  function resolvePath(...segments) {
    const file = path.resolve(root, ...segments)
    if (file === root || !isWithin(root, file) || !isWithin(home, file)) {
      throw memoryError('path_escape', 'path escapes memoryDir')
    }
    return file
  }

  function ensureDir(dir) {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
  }

  function writeAtomic(file, content) {
    ensureDir(path.dirname(file))
    const tmp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
    let ok = false
    try {
      writeFileSync(tmp, content, { encoding: 'utf8', mode: 0o600 })
      renameSync(tmp, file)
      ok = true
    } finally {
      if (!ok) { try { rmSync(tmp, { force: true }) } catch { /* ignore */ } }
    }
  }

  function readJsonl(file) {
    try {
      if (!existsSync(file)) return []
      const out = []
      for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
        const text = line.trim()
        if (!text) continue
        try {
          const parsed = JSON.parse(text)
          if (isPlainObject(parsed) && typeof parsed.id === 'string') out.push(parsed)
        } catch { /* 忽略损坏行 */ }
      }
      return out
    } catch {
      return []
    }
  }

  function writeJsonl(file, items) {
    const content = items.map((item) => JSON.stringify(item)).join('\n') + (items.length ? '\n' : '')
    writeAtomic(file, content)
  }

  function appendJsonl(file, record) {
    ensureDir(path.dirname(file))
    appendFileSync(file, JSON.stringify(record) + '\n', { encoding: 'utf8', mode: 0o600 })
  }

  function activeFiles(type) {
    switch (type) {
      case 'user': return [resolvePath('user', 'items.jsonl')]
      case 'semantic': return [resolvePath('semantic', 'items.jsonl')]
      case 'procedural': return [resolvePath('procedural', 'skills.jsonl')]
      case 'persona': return [resolvePath('core', 'proposals.jsonl')]
      case 'episodic': {
        const dir = resolvePath('episodic')
        try {
          return readdirSync(dir)
            .filter((name) => /^\d{4}-\d{2}\.jsonl$/.test(name))
            .sort()
            .map((name) => resolvePath('episodic', name))
        } catch { return [] }
      }
      default: throw memoryError('invalid_type', `unknown memory type: ${type}`)
    }
  }

  function loadActiveType(type) {
    const items = []
    for (const file of activeFiles(type)) items.push(...readJsonl(file))
    return items
  }

  function saveActiveItems(type, items) {
    if (type === 'episodic') {
      const byFile = new Map()
      for (const item of items) {
        const month = String(item.source?.observed_at || item.created_at || iso()).slice(0, 7)
        const key = /^\d{4}-\d{2}$/.test(month) ? month : iso().slice(0, 7)
        if (!byFile.has(key)) byFile.set(key, [])
        byFile.get(key).push(item)
      }
      for (const [month, list] of byFile) writeJsonl(resolvePath('episodic', `${month}.jsonl`), list)
      return
    }
    const file = activeFiles(type)[0]
    writeJsonl(file, items)
  }

  function candidateFiles() {
    const dir = resolvePath('candidates')
    try {
      return readdirSync(dir)
        .filter((name) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(name))
        .sort()
        .map((name) => resolvePath('candidates', name))
    } catch { return [] }
  }

  function loadCandidates() {
    const items = []
    for (const file of candidateFiles()) items.push(...readJsonl(file))
    return items
  }

  function saveCandidates(items) {
    const byFile = new Map()
    for (const item of items) {
      const day = String(item.created_at || iso()).slice(0, 10)
      const key = /^\d{4}-\d{2}-\d{2}$/.test(day) ? day : iso().slice(0, 10)
      if (!byFile.has(key)) byFile.set(key, [])
      byFile.get(key).push(item)
    }
    const dir = resolvePath('candidates')
    ensureDir(dir)
    // 清理旧候选文件中被移除的条目（保留当日文件重建）
    const existing = candidateFiles()
    const wanted = new Set([...byFile.keys()].map((day) => resolvePath('candidates', `${day}.jsonl`)))
    for (const file of existing) {
      if (!wanted.has(file)) {
        const remaining = readJsonl(file).filter((item) => items.some((x) => x.id === item.id))
        if (remaining.length) writeJsonl(file, remaining)
        else { try { rmSync(file, { force: true }) } catch { /* ignore */ } }
      }
    }
    for (const [day, list] of byFile) writeJsonl(resolvePath('candidates', `${day}.jsonl`), list)
  }

  function findAny(id) {
    assertId(id)
    for (const type of MEMORY_TYPES) {
      const found = loadActiveType(type).find((item) => item.id === id)
      if (found) return { item: found, type, candidate: false }
    }
    const cand = loadCandidates().find((item) => item.id === id)
    if (cand) return { item: cand, type: cand.type, candidate: true }
    return null
  }

  function saveItemRecord(found, updatedItem) {
    if (found.candidate) {
      const items = loadCandidates()
      const idx = items.findIndex((x) => x.id === updatedItem.id)
      if (idx >= 0) items[idx] = updatedItem
      else items.push(updatedItem)
      saveCandidates(items)
      return
    }
    const items = loadActiveType(found.type)
    const idx = items.findIndex((x) => x.id === updatedItem.id)
    if (idx >= 0) items[idx] = updatedItem
    else items.push(updatedItem)
    saveActiveItems(found.type, items)
  }

  function appendEvent(event) {
    try {
      appendJsonl(resolvePath('log', 'memory_events.jsonl'), { at: iso(), ...event })
    } catch { /* 审计失败不阻塞主流程 */ }
  }

  function appendRecall(entry) {
    try {
      appendJsonl(resolvePath('log', 'recall_ledger.jsonl'), { at: iso(), ...entry })
    } catch { /* 账本失败不阻塞 */ }
  }

  function contentHash(content, scope, type) {
    return createHash('sha256')
      .update(JSON.stringify({ type, content: content.trim().toLowerCase(), scope }))
      .digest('hex')
      .slice(0, 32)
  }

  function nextId() {
    if (typeof idFactory === 'function') {
      const id = idFactory()
      if (typeof id === 'string' && ID_RE.test(id)) return id
    }
    return `mem_${nowMs().toString(36)}_${randomBytes(4).toString('hex')}`
  }

  function normalizeInput(input, { actor = 'owner' } = {}) {
    if (!isPlainObject(input)) throw memoryError('invalid_memory_input', 'memory input must be an object')
    const type = typeof input.type === 'string' ? input.type.trim() : ''
    if (!MEMORY_TYPES.includes(type) || type === 'episodic') {
      throw memoryError('invalid_type', `unsupported memory type: ${type || '(empty)'}`)
    }
    let content = typeof input.content === 'string' ? input.content.trim() : ''
    if (!content) throw memoryError('invalid_content', 'content is required')
    if (content.length > MAX_CONTENT_CHARS) content = content.slice(0, MAX_CONTENT_CHARS)
    if (SECRET_CONTENT_RE.test(content)) {
      throw memoryError('secret_never_store', 'content looks like a credential/secret and cannot be stored')
    }
    const sensitivity = typeof input.sensitivity === 'string' ? input.sensitivity.trim() : ''
    if (sensitivity && !MEMORY_SENSITIVITIES.includes(sensitivity)) {
      throw memoryError('invalid_sensitivity', 'invalid sensitivity')
    }
    if (sensitivity === 'secret_never_store') {
      throw memoryError('secret_never_store', 'secret memory is never stored')
    }

    const sourceRaw = isPlainObject(input.source) ? input.source : {}
    const trustRaw = typeof sourceRaw.trust === 'string' ? sourceRaw.trust.trim() : ''
    const defaultTrust = actor === 'owner' ? 'user_explicit' : 'derived_observation'
    const trust = trustRaw || defaultTrust
    if (!MEMORY_TRUSTS.includes(trust)) throw memoryError('invalid_trust', 'invalid source trust')
    if (trust === 'untrusted_content' && type !== UNTRUSTED_ALLOWED_TYPE) {
      throw memoryError('untrusted_content_rejected', 'untrusted content can only create semantic memory candidates')
    }

    const scope = normalizeScope(input.scope, type)
    const tags = sanitizeList(input.tags, { max: MAX_TAGS, itemMax: MAX_TAG_CHARS })
    const entities = sanitizeList(input.entities, { max: MAX_ENTITIES, itemMax: 80 })

    const forceCandidate = input.candidate === true
      || CANDIDATE_BY_DEFAULT_TYPES.has(type)
      || trust === 'untrusted_content'
    const sensitivityFinal = sensitivity || (type === 'user' ? 'owner_private' : 'public')
    const confidenceRaw = Number(input.confidence)
    const confidence = Number.isFinite(confidenceRaw)
      ? Math.max(0, Math.min(1, confidenceRaw))
      : DEFAULT_CONFIDENCE[trust]
    const importanceRaw = Number(input.importance)
    const importance = Number.isFinite(importanceRaw)
      ? Math.max(0, Math.min(10, importanceRaw))
      : 5
    const ttlRaw = Number(input.ttl_days)
    const ttl_days = Number.isFinite(ttlRaw) && ttlRaw >= 0
      ? Math.max(0, Math.min(3650, Math.floor(ttlRaw)))
      : DEFAULT_TTL_DAYS[type]
    const stability = MEMORY_STABILITIES.includes(input.stability)
      ? input.stability
      : DEFAULT_STABILITY[type]
    const now = iso()

    return {
      id: nextId(),
      type,
      scope,
      content,
      entities,
      tags,
      source: {
        kind: typeof sourceRaw.kind === 'string' && sourceRaw.kind.trim() ? sourceRaw.kind.trim().slice(0, 60) : (actor === 'owner' ? 'owner_feedback' : 'system'),
        refs: sanitizeList(sourceRaw.refs, { max: 10, itemMax: 120 }),
        trust,
        observed_at: typeof sourceRaw.observed_at === 'string' ? sourceRaw.observed_at.slice(0, 40) : now,
        valid_from: typeof sourceRaw.valid_from === 'string' ? sourceRaw.valid_from.slice(0, 40) : now,
        valid_to: typeof sourceRaw.valid_to === 'string' ? sourceRaw.valid_to.slice(0, 40) : null,
        system_known_at: now,
      },
      confidence: Math.round(confidence * 1000) / 1000,
      importance: Math.round(importance * 100) / 100,
      stability,
      status: forceCandidate ? 'candidate' : 'active',
      version: 1,
      supersedes: null,
      last_accessed_at: null,
      access_count: 0,
      sensitivity: sensitivityFinal,
      ttl_days,
      content_hash: contentHash(content, scope, type),
      created_at: now,
      updated_at: now,
      feedback: { useful: 0, not_useful: 0, corrected: 0 },
    }
  }

  function isExpired(item, now = nowMs()) {
    if (item.status === 'deleted' || item.status === 'archived' || item.status === 'superseded') return true
    const validTo = item.source?.valid_to
    if (typeof validTo === 'string' && validTo) {
      const t = Date.parse(validTo)
      if (Number.isFinite(t) && t <= now) return true
    }
    const ttl = Number(item.ttl_days)
    if (Number.isFinite(ttl) && ttl > 0) {
      const created = Date.parse(item.created_at || item.source?.system_known_at || '')
      if (Number.isFinite(created) && created + ttl * 86400000 <= now) return true
    }
    return false
  }

  // ───────────────────────── 索引 / 可读视图 ─────────────────────────

  function rebuildUserView() {
    const items = loadActiveType('user').filter((item) => item.status === 'active' && !isExpired(item))
    const lines = [
      '# 主人记忆（自动生成，可直接查看；修改请用 memory 工具）',
      '',
    ]
    for (const item of items) {
      lines.push(`- ${item.content.replace(/\s+/g, ' ').slice(0, 300)} (${item.id}, 置信度 ${item.confidence}, 标签 ${item.tags.join('/') || '-'})`)
    }
    if (!items.length) lines.push('（暂无主人记忆）')
    try { writeAtomic(resolvePath('user', 'USER.md'), lines.join('\n') + '\n') } catch { /* ignore */ }
  }

  function rebuildIndex() {
    const sections = [
      ['user', '主人偏好（user）'],
      ['semantic', '语义知识（semantic）'],
      ['procedural', '技能/程序性记忆（procedural）'],
      ['persona', '人格提案（persona）'],
    ]
    const lines = [
      '# 记忆索引（自动生成）',
      '',
      `> 生成时间：${iso()}；详细内容通过 memory_search / memory_get 按需读取。`,
      '',
    ]
    let total = 0
    for (const [type, title] of sections) {
      const items = loadActiveType(type)
        .filter((item) => item.status === 'active' && !isExpired(item))
        .sort((a, b) => (b.importance * b.confidence) - (a.importance * a.confidence))
      lines.push(`## ${title} (${items.length})`)
      lines.push('')
      if (!items.length) lines.push('（暂无）')
      for (const item of items) {
        total++
        const tags = item.tags.length ? ` · #${item.tags.join(' #')}` : ''
        lines.push(`- [${item.id}] ${item.content.replace(/\s+/g, ' ').slice(0, 160)}（置信度 ${item.confidence}${tags}）`)
      }
      lines.push('')
    }
    // 限额：行数 ≤ 200（保留头部），字节 ≤ 16KB
    let capped = lines.slice(0, INDEX_MAX_LINES)
    while (capped.length && Buffer.byteLength(capped.join('\n') + '\n', 'utf8') > INDEX_MAX_BYTES) {
      capped = capped.slice(0, -1)
    }
    try { writeAtomic(resolvePath('INDEX.md'), capped.join('\n') + '\n') } catch { /* ignore */ }
    return { lines: capped.length, total }
  }

  // ───────────────────────── 写入 ─────────────────────────

  function stripDigitTokens(tokens) {
    return new Set(tokens.filter((token) => !/\d/.test(token)))
  }

  function jaccardSets(a, b) {
    if (!a.size || !b.size) return 0
    let shared = 0
    for (const token of a) if (b.has(token)) shared++
    return shared / (a.size + b.size - shared)
  }

  function sharedCount(a, b) {
    if (!Array.isArray(a) || !Array.isArray(b)) return 0
    const setB = new Set(b)
    return a.reduce((n, item) => n + (setB.has(item) ? 1 : 0), 0)
  }

  /**
   * 自动矛盾/更新判断：同类型 + 同 scope，内容高度相似（或数字/版本变化但主体相同），
   * 或共享实体/主题/标签且内容相关 → 视为旧记忆被新记忆取代。
   */
  function isContradiction(newItem, oldItem) {
    if (!newItem || !oldItem) return false
    if (newItem.type !== oldItem.type || newItem.type === 'episodic') return false
    if (JSON.stringify(newItem.scope || {}) !== JSON.stringify(oldItem.scope || {})) return false
    const newTokens = tokenize(newItem.content)
    const oldTokens = tokenize(oldItem.content)
    if (!newTokens.length || !oldTokens.length) return false
    const full = jaccardSets(new Set(newTokens), new Set(oldTokens))
    const stripped = jaccardSets(stripDigitTokens(newTokens), stripDigitTokens(oldTokens))
    if (full >= 0.55 || stripped >= 0.72) return true
    const sharedEntities = sharedCount(newItem.entities, oldItem.entities)
    const sharedTopic = sharedCount(newItem.scope?.topic, oldItem.scope?.topic)
    const sharedTags = sharedCount(newItem.tags, oldItem.tags)
    if (newItem.type === 'user' && full >= 0.3) return true
    if (sharedEntities >= 1 && full >= 0.3) return true
    if (sharedTopic >= 1 && full >= 0.3) return true
    if (sharedTags >= 2 && full >= 0.25) return true
    const sameAnchor = Boolean(newItem.scope?.bvid && newItem.scope.bvid === oldItem.scope?.bvid)
      || Boolean(newItem.scope?.up_uid && newItem.scope.up_uid === oldItem.scope?.up_uid)
    if (sameAnchor && full >= 0.35) return true
    return false
  }

  /** 把与新条目矛盾的 active 旧记忆归档（保留审计，不物理删除）。 */
  function archiveConflicting(item) {
    const active = loadActiveType(item.type)
    let changed = false
    const archived = []
    const now = iso()
    for (const old of active) {
      if (!old || old.id === item.id) continue
      if (old.status !== 'active' || isExpired(old)) continue
      if (!isContradiction(item, old)) continue
      old.status = 'archived'
      old.archived_at = now
      old.archived_reason = 'superseded_by_newer_memory'
      old.superseded_by = item.id
      old.updated_at = now
      old.source = { ...(old.source || {}), valid_to: now }
      changed = true
      archived.push({ id: old.id, type: old.type, content: String(old.content || '').slice(0, 120) })
      if (!item.supersedes) item.supersedes = old.id
      item.version = Math.max(Number(item.version) || 1, (Number(old.version) || 1) + 1)
      appendEvent({ event: 'auto_archive', id: old.id, by: item.id, type: old.type, reason: 'contradiction' })
    }
    if (changed) saveActiveItems(item.type, active)
    return archived
  }

  function remember(input, options = {}) {
    const item = normalizeInput(input, options)
    // 去重：同类型 + 同 content_hash 的 active/candidate 条目直接返回
    const existingPool = [...loadActiveType(item.type).filter((x) => x.status === 'active'), ...loadCandidates()]
    const dup = existingPool.find((x) => x.type === item.type && x.content_hash === item.content_hash
      && JSON.stringify(x.scope) === JSON.stringify(item.scope))
    if (dup) {
      return { ok: true, duplicate: true, item: dup }
    }
    if (typeof input.supersedes === 'string' && input.supersedes) {
      const old = findAny(input.supersedes)
      if (old) {
        old.item.status = 'superseded'
        old.item.source = { ...(old.item.source || {}), valid_to: iso() }
        old.item.updated_at = iso()
        item.supersedes = old.item.id
        item.version = (Number(old.item.version) || 1) + 1
        saveItemRecord(old, old.item)
        appendEvent({ event: 'supersede', id: old.item.id, by: item.id, type: old.type })
      }
    }
    const autoApprove = options.autoApprove === undefined
      ? autoApproveCandidates === true
      : options.autoApprove === true
    const explicitCandidate = isPlainObject(input) && input.candidate === true
    const autoPromoted = autoApprove && !explicitCandidate && item.status === 'candidate'
    if (autoPromoted) item.status = 'active'


    if (item.status === 'candidate') {
      const items = loadCandidates()
      items.push(item)
      saveCandidates(items)
      appendEvent({ event: 'candidate_create', id: item.id, type: item.type, trust: item.source.trust })
    } else {
      const archived = archiveConflicting(item)
      const items = loadActiveType(item.type)
      items.push(item)
      saveActiveItems(item.type, items)
      appendEvent({ event: 'create', id: item.id, type: item.type, trust: item.source.trust })
      if (autoPromoted) {
        appendEvent({ event: 'auto_approve', id: item.id, type: item.type, trust: item.source.trust, archived: archived.length })
      }
      if (item.type === 'user') rebuildUserView()
      rebuildIndex()
      return { ok: true, duplicate: false, item, autoApproved: autoPromoted, archived }
    }
    rebuildIndex()
    return { ok: true, duplicate: false, item, autoApproved: false, archived: [] }
  }

  function recordEvent(input = {}) {
    if (!isPlainObject(input)) throw memoryError('invalid_event', 'event input must be an object')
    const summary = typeof input.summary === 'string' ? input.summary.trim() : ''
    if (!summary) throw memoryError('invalid_event', 'event summary is required')
    if (summary.length > MAX_CONTENT_CHARS) throw memoryError('invalid_event', 'event summary too long')
    if (SECRET_CONTENT_RE.test(summary)) throw memoryError('secret_never_store', 'event summary looks like a secret')
    const now = iso()
    const type = 'episodic'
    const scope = normalizeScope(input.scope, type)
    const trust = MEMORY_TRUSTS.includes(input.trust) ? input.trust : 'verified_outcome'
    const item = {
      id: nextId(),
      type,
      scope,
      content: summary,
      entities: sanitizeList(input.entities, { max: MAX_ENTITIES, itemMax: 80 }),
      tags: sanitizeList(input.tags, { max: MAX_TAGS, itemMax: MAX_TAG_CHARS }),
      source: {
        kind: typeof input.kind === 'string' && input.kind.trim() ? input.kind.trim().slice(0, 60) : 'round_outcome',
        refs: sanitizeList(input.refs, { max: 10, itemMax: 120 }),
        trust,
        observed_at: now,
        valid_from: now,
        valid_to: null,
        system_known_at: now,
      },
      confidence: Math.max(0, Math.min(1, Number.isFinite(Number(input.confidence)) ? Number(input.confidence) : DEFAULT_CONFIDENCE[trust])),
      importance: Math.max(0, Math.min(10, Number.isFinite(Number(input.importance)) ? Number(input.importance) : 4)),
      stability: 'fast',
      status: 'active',
      version: 1,
      supersedes: null,
      last_accessed_at: null,
      access_count: 0,
      sensitivity: 'public',
      ttl_days: Number.isFinite(Number(input.ttl_days)) && Number(input.ttl_days) > 0 ? Math.floor(Number(input.ttl_days)) : DEFAULT_TTL_DAYS.episodic,
      content_hash: contentHash(summary, scope, type),
      created_at: now,
      updated_at: now,
      feedback: { useful: 0, not_useful: 0, corrected: 0 },
    }
    appendJsonl(resolvePath('episodic', `${now.slice(0, 7)}.jsonl`), item)
    appendEvent({ event: 'episodic', id: item.id, type, kind: item.source.kind })
    return { ok: true, item }
  }

  // ───────────────────────── 读取 / 检索 ─────────────────────────

  function scoreItem(item, queryTokens, queryText) {
    if (!queryTokens.length) {
      const conf = Number(item.confidence) || 0
      const imp = Number(item.importance) || 0
      const ts = Date.parse(item.updated_at || item.created_at || '')
      const recency = Number.isFinite(ts) ? Math.max(0, 1 - (nowMs() - ts) / (30 * 86400000)) : 0
      return imp / 10 * 0.5 + conf * 0.35 + recency * 0.15
    }
    const haystack = [
      item.content,
      ...(item.tags || []),
      ...(item.entities || []),
      ...(item.scope?.topic || []),
    ].join(' ').toLowerCase()
    let matched = 0
    for (const token of queryTokens) {
      if (haystack.includes(token)) matched++
    }
    if (matched === 0) return -1
    const relevance = matched / queryTokens.length
    const conf = Number(item.confidence) || 0
    const imp = Number(item.importance) || 0
    const ts = Date.parse(item.updated_at || item.created_at || '')
    const recency = Number.isFinite(ts) ? Math.max(0, 1 - (nowMs() - ts) / (60 * 86400000)) : 0
    const exact = queryText && haystack.includes(queryText.toLowerCase()) ? 0.1 : 0
    return relevance * 0.55 + exact + imp / 10 * 0.15 + conf * 0.15 + recency * 0.1
  }

  function search(query = '', options = {}) {
    const opts = isPlainObject(options) ? options : {}
    const q = typeof query === 'string' ? query.trim().slice(0, 200) : ''
    const types = Array.isArray(opts.types) && opts.types.length
      ? opts.types.filter((t) => MEMORY_TYPES.includes(t))
      : [...MEMORY_TYPES]
    const includeCandidates = opts.includeCandidates === true
    const limit = Math.max(1, Math.min(SEARCH_MAX_LIMIT, Math.floor(Number(opts.limit) || SEARCH_DEFAULT_LIMIT)))
    const tokens = tokenize(q)
    const pool = []
    for (const type of types) {
      for (const item of loadActiveType(type)) {
        if (item.status !== 'active' || isExpired(item)) continue
        pool.push(item)
      }
    }
    if (includeCandidates) {
      for (const item of loadCandidates()) {
        if (item.status === 'candidate' && !isExpired(item)) pool.push(item)
      }
    }
    const scored = []
    for (const item of pool) {
      if (opts.tag && !(item.tags || []).includes(opts.tag)) continue
      if (opts.bvid && item.scope?.bvid !== opts.bvid) continue
      if (opts.owner && item.scope?.owner !== opts.owner) continue
      const score = scoreItem(item, tokens, q)
      if (tokens.length && score < 0) continue
      scored.push({ item, score })
    }
    scored.sort((a, b) => b.score - a.score || String(b.item.updated_at).localeCompare(String(a.item.updated_at)))
    const picked = scored.slice(0, limit).map(({ item, score }) => ({ ...item, _score: Math.round(score * 1000) / 1000 }))
    appendRecall({
      action: 'search',
      query: q,
      types,
      context: typeof opts.context === 'string' ? opts.context.slice(0, 80) : '',
      ids: picked.map((item) => item.id),
    })
    return { ok: true, query: q, total: scored.length, count: picked.length, items: picked }
  }

  function getItem(id, { touch = true, context = '' } = {}) {
    assertId(id)
    const found = findAny(id)
    if (!found) return { ok: true, found: false, item: null }
    if (touch) {
      const item = found.item
      item.last_accessed_at = iso()
      item.access_count = (Number(item.access_count) || 0) + 1
      try { saveItemRecord(found, item) } catch { /* ignore */ }
      appendRecall({ action: 'get', ids: [id], context: typeof context === 'string' ? context.slice(0, 80) : '' })
    }
    return { ok: true, found: true, candidate: found.candidate, item: found.item }
  }

  function feedback(id, signal, { note = '', context = '' } = {}) {
    assertId(id)
    if (!['useful', 'not_useful', 'corrected'].includes(signal)) {
      throw memoryError('invalid_feedback', 'signal must be useful | not_useful | corrected')
    }
    const found = findAny(id)
    if (!found) return { ok: false, error: 'memory not found' }
    const item = found.item
    item.feedback = { useful: 0, not_useful: 0, corrected: 0, ...(isPlainObject(item.feedback) ? item.feedback : {}) }
    item.feedback[signal] = (Number(item.feedback[signal]) || 0) + 1
    const delta = signal === 'useful' ? 0.03 : (signal === 'not_useful' ? -0.05 : -0.02)
    item.confidence = Math.round(Math.max(0, Math.min(1, (Number(item.confidence) || 0.5) + delta)) * 1000) / 1000
    if (signal === 'useful') item.importance = Math.min(10, Math.round(((Number(item.importance) || 5) + 0.2) * 100) / 100)
    if (signal === 'not_useful') item.importance = Math.max(0, Math.round(((Number(item.importance) || 5) - 0.3) * 100) / 100)
    item.updated_at = iso()
    saveItemRecord(found, item)
    appendEvent({ event: 'feedback', id, signal, note: String(note || '').slice(0, 120) })
    appendRecall({ action: 'feedback', ids: [id], signal, note: String(note || '').slice(0, 120), context: String(context || '').slice(0, 80) })
    rebuildIndex()
    return { ok: true, item }
  }

  function forget(id, { reason = '' } = {}) {
    assertId(id)
    const found = findAny(id)
    if (!found) return { ok: false, error: 'memory not found' }
    const item = found.item
    item.status = 'deleted'
    item.updated_at = iso()
    item.deleted_at = iso()
    item.deleted_reason = String(reason || '').slice(0, 120)
    saveItemRecord(found, item)
    appendEvent({ event: 'forget', id, reason: item.deleted_reason })
    appendRecall({ action: 'forget', ids: [id], note: item.deleted_reason })
    rebuildIndex()
    if (found.type === 'user') rebuildUserView()
    return { ok: true, item }
  }

  function listCandidates({ type } = {}) {
    const items = loadCandidates()
      .filter((item) => item.status === 'candidate' && !isExpired(item))
      .filter((item) => !type || item.type === type)
      .map((item) => ({ ...item, evaluation: evaluateCandidate(item) }))
    return { ok: true, count: items.length, items }
  }

  function reviewCandidate(id, decision, { note = '' } = {}) {
    assertId(id)
    if (!['approve', 'reject'].includes(decision)) {
      throw memoryError('invalid_decision', 'decision must be approve or reject')
    }
    const items = loadCandidates()
    const idx = items.findIndex((item) => item.id === id)
    if (idx < 0) return { ok: false, error: 'candidate not found' }
    const item = items[idx]
    items.splice(idx, 1)
    saveCandidates(items)
    if (decision === 'approve') {
      item.status = 'active'
      item.updated_at = iso()
      const archived = archiveConflicting(item)
      const active = loadActiveType(item.type)
      active.push(item)
      saveActiveItems(item.type, active)
      appendEvent({ event: 'approve', id, type: item.type, note: String(note || '').slice(0, 120), archived: archived.length })
      if (item.type === 'user') rebuildUserView()
      rebuildIndex()
      return { ok: true, item: { ...item, evaluation: evaluateCandidate(item) }, archived }
    }
    appendEvent({ event: 'reject', id, type: item.type, note: String(note || '').slice(0, 120) })
    return { ok: true, item: { ...item, status: 'archived' } }
  }

  /**
   * 自动把候选区里的待审核记忆提升为 active（默认行为；也用于启动时处理遗留候选），
   * 同时自动归档与其矛盾的旧记忆。
   */
  function promoteCandidates({ reason = 'auto_promote' } = {}) {
    const allCandidates = loadCandidates()
    const pending = allCandidates.filter((item) => item.status === 'candidate' && !isExpired(item))
    if (!pending.length) return { ok: true, promoted: 0, items: [], archived: [] }
    const pendingIds = new Set(pending.map((item) => item.id))
    saveCandidates(allCandidates.filter((item) => !pendingIds.has(item.id)))
    const now = iso()
    const promoted = []
    const archived = []
    for (const raw of pending) {
      const item = { ...raw, status: 'active', updated_at: now }
      const conflicts = archiveConflicting(item)
      const active = loadActiveType(item.type)
      active.push(item)
      saveActiveItems(item.type, active)
      appendEvent({ event: 'auto_approve', id: item.id, type: item.type, trust: item.source?.trust, reason })
      if (item.type === 'user') rebuildUserView()
      promoted.push({ id: item.id, type: item.type, supersedes: item.supersedes || null })
      archived.push(...conflicts)
    }
    rebuildIndex()
    return { ok: true, promoted: promoted.length, items: promoted, archived }
  }

  function profile() {
    const user = loadActiveType('user').filter((item) => item.status === 'active' && !isExpired(item))
    rebuildUserView()
    let userMd = ''
    try { userMd = readFileSync(resolvePath('user', 'USER.md'), 'utf8') } catch { userMd = '' }
    return { ok: true, count: user.length, items: user, USER_MD: userMd }
  }

  function listAll({ types, includeCandidates = true, includeInactive = true } = {}) {
    const want = Array.isArray(types) && types.length ? types.filter((t) => MEMORY_TYPES.includes(t)) : [...MEMORY_TYPES]
    const out = []
    for (const type of want) {
      for (const item of loadActiveType(type)) {
        if (!includeInactive && item.status !== 'active') continue
        out.push(item)
      }
    }
    if (includeCandidates) {
      for (const item of loadCandidates()) {
        if (!includeInactive && item.status !== 'candidate') continue
        out.push(item)
      }
    }
    return out
  }

  function archiveExpired() {
    let archived = 0
    for (const type of MEMORY_TYPES) {
      const items = loadActiveType(type)
      let changed = false
      for (const item of items) {
        if (item.status === 'active' && isExpired(item)) {
          item.status = 'archived'
          item.archived_at = iso()
          item.updated_at = iso()
          archived++
          changed = true
          appendEvent({ event: 'archive', id: item.id, type, reason: 'ttl_or_valid_to' })
        }
      }
      if (changed) saveActiveItems(type, items)
    }
    if (archived > 0) rebuildIndex()
    return { archived }
  }

  function snapshotFilesData() {
    const data = { user: [], semantic: [], episodic: [], procedural: [], persona: [], candidates: [] }
    for (const type of MEMORY_TYPES) data[type] = loadActiveType(type)
    data.candidates = loadCandidates()
    return data
  }

  function createSnapshot() {
    const stamp = iso().replace(/[:.]/g, '-')
    const name = `${stamp}.json`
    const file = resolvePath('core', 'snapshots', name)
    ensureDir(path.dirname(file))
    // 快照不包含凭证；只包含记忆库条目（可能含 owner_private，文件 0600）
    writeAtomic(file, JSON.stringify({ version: 1, created_at: iso(), data: snapshotFilesData() }, null, 2) + '\n')
    appendEvent({ event: 'snapshot', name })
    return { ok: true, snapshot: name, path: file, counts: Object.fromEntries(Object.entries(snapshotFilesData()).map(([k, v]) => [k, v.length])) }
  }

  function listSnapshots() {
    const dir = resolvePath('core', 'snapshots')
    try {
      return readdirSync(dir).filter((n) => /^[A-Za-z0-9._-]+\.json$/.test(n)).sort().reverse()
        .map((n) => {
          const stat = existsSync(path.join(dir, n)) ? readFileSync(path.join(dir, n), 'utf8') : ''
          let created_at = ''
          try { created_at = JSON.parse(stat).created_at || '' } catch { /* ignore */ }
          return { snapshot: n, created_at }
        })
    } catch { return [] }
  }

  function rollbackSnapshot(name) {
    if (typeof name !== 'string' || !/^[A-Za-z0-9._-]{3,120}\.json$/.test(name)) {
      throw memoryError('invalid_snapshot', 'invalid snapshot name')
    }
    const file = resolvePath('core', 'snapshots', name)
    let parsed
    try { parsed = JSON.parse(readFileSync(file, 'utf8')) } catch { return { ok: false, error: 'snapshot not found or invalid' } }
    const data = isPlainObject(parsed) && isPlainObject(parsed.data) ? parsed.data : null
    if (!data) return { ok: false, error: 'snapshot has invalid data' }
    const restored = {}
    for (const type of MEMORY_TYPES) {
      const items = Array.isArray(data[type]) ? data[type].filter((x) => isPlainObject(x) && typeof x.id === 'string') : []
      saveActiveItems(type, items)
      restored[type] = items.length
    }
    saveCandidates(Array.isArray(data.candidates) ? data.candidates.filter((x) => isPlainObject(x) && typeof x.id === 'string') : [])
    restored.candidates = Array.isArray(data.candidates) ? data.candidates.length : 0
    appendEvent({ event: 'rollback', name })
    rebuildIndex()
    rebuildUserView()
    return { ok: true, snapshot: name, restored }
  }

  function exportBundle() {
    const stamp = iso().replace(/[:.]/g, '-')
    const name = `export-${stamp}.json`
    const file = resolvePath('exports', name)
    const data = snapshotFilesData()
    writeAtomic(file, JSON.stringify({
      version: 1,
      exported_at: iso(),
      warning: 'memory export may contain owner-private data; check before sharing',
      data,
      stats: { ...stats(), memoryDir: undefined },
    }, null, 2) + '\n')
    appendEvent({ event: 'export', name })
    return { ok: true, file: name, path: file, counts: Object.fromEntries(Object.entries(data).map(([k, v]) => [k, v.length])) }
  }

  function stats() {
    const counts = {}
    for (const type of MEMORY_TYPES) {
      const items = loadActiveType(type)
      counts[type] = {
        active: items.filter((item) => item.status === 'active' && !isExpired(item)).length,
        total: items.length,
      }
    }
    const candidates = loadCandidates().filter((item) => item.status === 'candidate' && !isExpired(item)).length
    let indexBytes = 0
    try { indexBytes = existsSync(resolvePath('INDEX.md')) ? readFileSync(resolvePath('INDEX.md')).length : 0 } catch { /* ignore */ }
    return { ok: true, memoryDir: root, counts, candidates, indexBytes }
  }

  return Object.freeze({
    appHome: home,
    memoryDir: root,
    remember,
    recordEvent,
    search,
    get: getItem,
    feedback,
    forget,
    listCandidates,
    reviewCandidate,
    promoteCandidates,
    profile,
    stats,
    listAll,
    archiveExpired,
    createSnapshot,
    listSnapshots,
    rollbackSnapshot,
    exportBundle,
    rebuildIndex,
    rebuildUserView,
  })
}

export default createMemoryStore
