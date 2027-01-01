// node --test test/memory-consolidator.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createMemoryStore } from '../lib/memory-store.mjs'
import { createMemoryConsolidator } from '../lib/memory-consolidator.mjs'

function tempHome(t) {
  const dir = mkdtempSync(join(tmpdir(), 'bili-memory-consolidator-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

let tick = Date.parse('2026-12-31T12:00:00.000Z')
const clock = () => { tick += 1000; return tick }

test('consolidate: daily summary, cursor, cooldown, and auto-applied reflection memory', (t) => {
  const home = tempHome(t)
  const store = createMemoryStore({ appHome: home, clock })
  const cons = createMemoryConsolidator({ memoryStore: store, appHome: home, clock, minIntervalMs: 60000 })

  const e1 = store.recordEvent({ kind: 'duty_round', summary: '值班轮 completed：挑了 2 条', tags: ['duty_round', 'completed'], refs: ['task:t1'] })
  const e2 = store.recordEvent({ kind: 'duty_round', summary: '值班轮 failed：Provider 超时', tags: ['duty_round', 'failed'], refs: ['task:t2'] })
  const e3 = store.recordEvent({ kind: 'duty_round', summary: '值班轮 failed：网络错误', tags: ['duty_round', 'failed'], refs: ['task:t3'] })
  assert.equal(e1.ok && e2.ok && e3.ok, true)

  const dry = cons.consolidate({ dryRun: true })
  assert.equal(dry.dryRun, true)
  assert.equal(dry.pending, 3)
  assert.equal(dry.days, 1)
  assert.equal(dry.reflection.failures, 2)
  // dryRun 不落盘：仍是 3 条情景事件、没有自动反思记忆
  assert.equal(store.listAll({ types: ['episodic'] }).length, 3)
  assert.equal(store.listCandidates({}).count, 0)

  const res = cons.consolidate({ force: true })
  assert.equal(res.pending, 3)
  assert.equal(res.summaries.length, 1)
  assert.equal(res.summaries[0].events, 3)
  assert.equal(res.reflection.failures, 2)
  const epi = store.listAll({ types: ['episodic'] })
  const summary = epi.find((x) => x.source?.kind === 'daily_consolidation')
  assert.ok(summary)
  assert.match(summary.content, /整合摘要/)
  assert.ok(summary.tags.includes('daily_summary'))
  assert.deepEqual(summary.tags.includes('consolidation'), true)

  assert.equal(store.listCandidates({}).count, 0)
  const reflected = store.listAll({ types: ['semantic'], includeCandidates: false, includeInactive: false })
    .filter((x) => Array.isArray(x.tags) && x.tags.includes('reflection'))
  assert.equal(reflected.length, 1)
  assert.equal(reflected[0].status, 'active')
  assert.match(reflected[0].content, /2 次值班轮失败\/取消/)
  assert.ok(reflected[0].source.refs.includes('task:t2'))

  // 第二次运行：没有新事件
  const again = cons.consolidate({ force: true })
  assert.equal(again.pending, 0)
  assert.equal(again.summaries.length, 0)

  // 冷却：force=false 且间隔太短则跳过
  const skipped = cons.consolidate({ force: false })
  assert.equal(skipped.skipped, true)
  assert.equal(skipped.reason, 'cooldown')

  // 新事件入游标
  store.recordEvent({ kind: 'comment_verify', summary: '评论复核完成：检查 1 条', tags: ['comment_verify'], refs: ['task:t4'] })
  const next = cons.consolidate({ force: true })
  assert.equal(next.pending, 1)
  assert.equal(cons.status().processedTotal, 4)
})

test('consolidate: archives expired items and summary does not loop into next run', (t) => {
  let now = Date.parse('2026-12-31T12:00:00.000Z')
  const clock2 = () => now
  const home = tempHome(t)
  const store = createMemoryStore({ appHome: home, clock: clock2 })
  const cons = createMemoryConsolidator({ memoryStore: store, appHome: home, clock: clock2, minIntervalMs: 1000 })
  const old = store.remember({ type: 'semantic', content: '会过期的知识', ttl_days: 1 })
  store.recordEvent({ kind: 'duty_round', summary: '值班轮 completed', tags: ['duty_round', 'completed'] })
  const first = cons.consolidate({ force: true })
  assert.equal(first.pending, 1)
  assert.equal(first.archived, 0)

  now += 3 * 86400000
  const second = cons.consolidate({ force: true })
  assert.equal(second.pending, 0, 'daily_consolidation 摘要不应被再次当输入')
  assert.equal(second.archived, 1)
  assert.equal(store.get(old.item.id).item.status, 'archived')
})

test('snapshot / rollback / export keep memory state restorable', (t) => {
  const home = tempHome(t)
  const store = createMemoryStore({ appHome: home, clock })
  const keep = store.remember({ type: 'user', content: '主人喜欢有细节的短评' })
  const drop = store.remember({ type: 'semantic', content: '临时知识条目' })
  const snap = store.createSnapshot()
  assert.equal(snap.ok, true)
  assert.match(snap.snapshot, /^[A-Za-z0-9._-]+\.json$/)
  assert.equal(store.listSnapshots().some((x) => x.snapshot === snap.snapshot), true)

  store.forget(drop.item.id, { reason: 'test' })
  assert.equal(store.get(drop.item.id).item.status, 'deleted')
  const restored = store.rollbackSnapshot(snap.snapshot)
  assert.equal(restored.ok, true)
  assert.equal(restored.restored.semantic, 1)
  assert.equal(store.get(drop.item.id).item.status, 'active')
  assert.equal(store.get(keep.item.id).item.status, 'active')
  assert.match(readFileSync(join(home, 'memory', 'INDEX.md'), 'utf8'), /临时知识条目/)

  const exp = store.exportBundle()
  assert.equal(exp.ok, true)
  assert.equal(existsSync(join(home, 'memory', 'exports', exp.file)), true)
  const exported = JSON.parse(readFileSync(join(home, 'memory', 'exports', exp.file), 'utf8'))
  assert.equal(exported.data.user.length, 1)
  assert.equal(exported.data.semantic.length, 1)

  assert.throws(() => store.rollbackSnapshot('../escape.json'), /snapshot/i)
  assert.equal(store.rollbackSnapshot('missing.json').ok, false)
})
