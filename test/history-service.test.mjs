import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createHistoryService } from '../lib/history-service.mjs'
import { createStateStore } from '../lib/state-store.mjs'

const bv = (ch) => 'BV1' + ch.repeat(9)

function makeFixture(t, { stateStoreFactory, core } = {}) {
  const appHome = mkdtempSync(join(tmpdir(), 'history-service-test-'))
  t.after(() => rmSync(appHome, { recursive: true, force: true }))
  const realStore = createStateStore({ appHome })
  const stateStore = stateStoreFactory ? stateStoreFactory(appHome, realStore) : realStore
  const calls = []
  const bilibiliCore = core || {
    async call(name, args) {
      calls.push({ kind: 'call', name, args })
      return { ok: true, name }
    },
    async callRaw(name, args) {
      calls.push({ kind: 'callRaw', name, args })
      return {
        json: { ok: true, bvid: args.bvid, title: '测试封面', cover_kb: 1 },
        images: [{ data: 'aGVsbG8=', mimeType: 'image/png' }],
      }
    },
  }
  const service = createHistoryService({ appHome, stateStore, bilibiliCore })
  return { appHome, stateStore, realStore, bilibiliCore, calls, service }
}

function writeSeenTable(appHome, rows) {
  mkdirSync(join(appHome, 'memory', 'evidence'), { recursive: true })
  writeFileSync(join(appHome, 'memory', 'evidence', 'seen.md'), [
    '# 刷B站 · 判重表',
    '',
    '## 评论记录（BV | rpid | root（楼中楼才填） | 时间 | 正文前 20 字）',
    '',
    '| BV | rpid | root（楼中楼才填） | 时间 | 正文前 20 字 |',
    '| --- | --- | --- | --- | --- |',
    ...rows,
    '',
    '## 看过的视频',
    '',
    '| 日期 | bvid | 标题 | UP | 状态 |',
    '| --- | --- | --- | --- | --- |',
  ].join('\n'))
}

// ───────────────────────── getReport ─────────────────────────

test('getReport：报告不存在时返回 exists=false 且内容为空', (t) => {
  const f = makeFixture(t)
  const got = f.service.getReport({ day: '2026-11-07' })
  assert.equal(got.ok, true)
  assert.equal(got.day, '2026-11-07')
  assert.equal(got.exists, false)
  assert.equal(got.content, '')
  assert.equal(got.text, '')
  assert.deepEqual(got.metadata.picks, [])
  assert.equal(got.metadata.pickCount, 0)
})

test('getReport：报告存在时返回正文与挑中 BV 元数据', (t) => {
  const f = makeFixture(t)
  const a = bv('a')
  const b = bv('b')
  f.realStore.appendReport({
    day: '2026-11-07',
    text: `### ${a}\n**档位**：值得看\n\n### ${b}\n**档位**：可以看`,
  })

  const got = f.service.getReport({ day: '2026-11-07' })
  assert.equal(got.exists, true)
  assert.match(got.content, new RegExp(a))
  assert.equal(got.text, got.content)
  assert.deepEqual(got.metadata.picks, [a, b])
  assert.equal(got.metadata.pickCount, 2)
  assert.equal(got.metadata.length, got.content.length)
})

test('getReport：非法 day、路径穿越与不存在的日历日期都被拒绝', (t) => {
  const f = makeFixture(t)
  const outside = join(f.appHome, '..', 'outside-secret.md')
  writeFileSync(outside, 'TOP-SECRET-OUTSIDE', 'utf8')
  t.after(() => rmSync(outside, { force: true }))

  for (const day of [
    '../outside-secret',
    '2026-11-07/../../outside-secret',
    '2026-11-07/../outside-secret',
    '2026-13-01',
    '2026-02-30',
    '20261107',
    '',
    null,
    20261107,
  ]) {
    assert.throws(() => f.service.getReport({ day }), TypeError, `day=${String(day)}`)
  }
  assert.throws(() => f.service.getReport(null), TypeError)
  // 即使带上 path 字段，也只能按 day 去固定位置取
  const got = f.service.getReport({ day: '2026-11-07', path: outside, file: outside })
  assert.equal(got.exists, false)
  assert.doesNotMatch(JSON.stringify(got), /TOP-SECRET-OUTSIDE/)
})

// ───────────────────────── listWatched ─────────────────────────

test('listWatched：解析判重表、评论记录与私信回执，并标出 picked/commented/delivered', (t) => {
  const f = makeFixture(t)
  const A = bv('a')
  const B = bv('b')
  const C = bv('c')
  const D = bv('d')
  writeSeenTable(f.appHome, [
    `| ${C} | 987654321 | 0 | 2026-11-06 | 评论正文 |`,
    `| 2026-11-05 | ${A} | 标题A | UP1 | 挑了 |`,
    `| 2026-11-06 18:51 | ${B} | 标题\\|B | UP2 | 跳过 |`,
    `| 2026-11-06 | ${B} | 重复行应被跳过 | UP2 | 跳过 |`,
    `| 2026-11-06 | ${C} | 标题C | UP3 | 跳过 |`,
    `| 2026-11-06 | ${D} | 标题D | UP4 | 挑了 |`,
  ])
  mkdirSync(join(f.appHome, 'memory', 'ledger'), { recursive: true })
  writeFileSync(join(f.appHome, 'memory', 'ledger', 'dm-deliveries.jsonl'), JSON.stringify({
    day: '2026-11-06', bvids: [D, 'not-a-bv'],
  }) + '\n', 'utf8')

  const got = f.service.listWatched({})
  assert.equal(got.ok, true)
  assert.equal(got.total, 4)
  assert.deepEqual(got.rows.map((r) => r.bvid), [D, B, C, A])

  const by = Object.fromEntries(got.rows.map((r) => [r.bvid, r]))
  assert.equal(by[A].picked, true)
  assert.equal(by[A].commented, false)
  assert.equal(by[A].delivered, false)
  assert.equal(by[A].day, '2026-11-05')

  assert.equal(by[B].title, '标题|B')
  assert.equal(by[B].picked, false)
  assert.equal(by[B].delivered, false)

  assert.equal(by[C].picked, false)
  assert.equal(by[C].delivered, true)
  assert.equal(by[C].commented, false)

  assert.equal(by[D].picked, true)
  assert.equal(by[D].delivered, true)
  for (const row of got.rows) {
    assert.equal(row.url, `https://www.bilibili.com/video/${row.bvid}`)
  }
})

test('listWatched：合并报告里的档位与理由，并支持 tier 过滤', (t) => {
  const f = makeFixture(t)
  const A = bv('a')
  const B = bv('b')
  const C = bv('c')
  writeSeenTable(f.appHome, [
    `| 2026-11-06 | ${A} | 标题A | UP1 | 挑了 |`,
    `| 2026-11-06 | ${B} | 标题B | UP2 | 挑了 |`,
    `| 2026-11-06 | ${C} | 标题C | UP3 | 挑了 |`,
  ])
  f.realStore.appendReport({
    day: '2026-11-06',
    text: [
      `### ${A}`,
      '**档位**：值得看',
      '**为什么值得**：  内容   扎实 ',
      '',
      `### ${B}`,
      '**档位**：可以看',
      '**为什么值得**：挺不错',
    ].join('\n'),
  })

  const all = f.service.listWatched({})
  const by = Object.fromEntries(all.rows.map((r) => [r.bvid, r]))
  assert.equal(by[A].tier, '值得看')
  assert.equal(by[A].why, '内容 扎实')
  assert.equal(by[B].tier, '可以看')
  assert.equal(by[C].tier, '')
  assert.equal(by[C].why, '')

  const good = f.service.listWatched({ tier: '值得看' })
  assert.equal(good.total, 1)
  assert.deepEqual(good.rows.map((r) => r.bvid), [A])

  const ok = f.service.listWatched({ tier: '可以看' })
  assert.equal(ok.total, 1)
  assert.deepEqual(ok.rows.map((r) => r.bvid), [B])

  assert.equal(f.service.listWatched({ tier: '不值当' }).total, 0)
})

test('listWatched：同一 BV 出现在多份报告时沿用旧版优先级（窗口内较早的报告覆盖较新）', (t) => {
  const f = makeFixture(t)
  const A = bv('a')
  writeSeenTable(f.appHome, [`| 2026-11-06 | ${A} | 标题A | UP1 | 挑了 |`])
  f.realStore.appendReport({
    day: '2026-11-06',
    text: `### ${A}\n**档位**：值得看\n**为什么值得**：新版理由`,
  })
  f.realStore.appendReport({
    day: '2026-11-05',
    text: `### ${A}\n**档位**：可以看\n**为什么值得**：旧版理由`,
  })

  const got = f.service.listWatched({})
  assert.equal(got.rows.length, 1)
  assert.equal(got.rows[0].tier, '可以看')
  assert.equal(got.rows[0].why, '旧版理由')
})

test('listWatched：state 过滤支持 picked / skipped / commented', (t) => {
  const f = makeFixture(t)
  const A = bv('a')
  const B = bv('b')
  const C = bv('c')
  const D = bv('d')
  writeSeenTable(f.appHome, [
    `| ${C} | 123456789 | 0 | 2026-11-06 | x |`,
    `| 2026-11-06 | ${A} | A | U | 挑了 |`,
    `| 2026-11-06 | ${B} | B | U | 跳过 |`,
    `| 2026-11-06 | ${C} | C | U | 跳过 |`,
    `| 2026-11-06 | ${D} | D | U | 评论 |`,
  ])

  assert.deepEqual(
    f.service.listWatched({ state: 'picked' }).rows.map((r) => r.bvid),
    [A],
  )
  assert.deepEqual(
    f.service.listWatched({ state: 'skipped' }).rows.map((r) => r.bvid),
    [B, C, D],
  )
  assert.deepEqual(
    f.service.listWatched({ state: 'commented' }).rows.map((r) => r.bvid),
    [C, D],
  )
  assert.throws(() => f.service.listWatched({ state: 'bogus' }), TypeError)
})

test('listWatched：同一天内 picked 排在前面，其余保持插入顺序，重复调用稳定', (t) => {
  const f = makeFixture(t)
  const A = bv('a')
  const B = bv('b')
  const C = bv('c')
  const D = bv('d')
  writeSeenTable(f.appHome, [
    `| 2026-11-05 | ${A} | A | U | 挑了 |`,
    `| 2026-11-06 | ${B} | B | U | 跳过 |`,
    `| 2026-11-06 | ${C} | C | U | 跳过 |`,
    `| 2026-11-06 | ${D} | D | U | 挑了 |`,
  ])
  const first = f.service.listWatched({}).rows.map((r) => r.bvid)
  const second = f.service.listWatched({}).rows.map((r) => r.bvid)
  assert.deepEqual(first, [D, B, C, A])
  assert.deepEqual(second, first)
})

test('listWatched：limit/offset 被钳制在安全范围内，total 是过滤后的总数', (t) => {
  const f = makeFixture(t)
  const rows = []
  for (let i = 0; i < 205; i++) {
    const id = 'BV1' + String(i).padStart(9, '0')
    rows.push(`| 2026-11-06 | ${id} | T${i} | U | 挑了 |`)
  }
  writeSeenTable(f.appHome, rows)

  const big = f.service.listWatched({ limit: 9999, offset: 0 })
  assert.equal(big.total, 205)
  assert.equal(big.limit, 200)
  assert.equal(big.offset, 0)
  assert.equal(big.rows.length, 200)

  const neg = f.service.listWatched({ limit: 5, offset: -50 })
  assert.equal(neg.offset, 0)
  assert.equal(neg.rows.length, 5)

  const zero = f.service.listWatched({ limit: 0, offset: 0 })
  assert.equal(zero.limit, 1)
  assert.equal(zero.rows.length, 1)

  const past = f.service.listWatched({ limit: 10, offset: 500 })
  assert.equal(past.offset, 500)
  assert.equal(past.rows.length, 0)
  assert.equal(past.total, 205)
})

test('listWatched：stateStore 没有 readSeen 时退回直接解析固定路径的 seen.md', (t) => {
  const f = makeFixture(t, {
    stateStoreFactory(appHome, realStore) {
      return { appHome, readReport: (args) => realStore.readReport(args) }
    },
  })
  const A = bv('a')
  const B = bv('b')
  writeSeenTable(f.appHome, [
    `| 2026-11-06 | ${A} | A | U | 挑了 |`,
    `| 2026-11-05 09:30 | ${B} | B | U | 跳过 |`,
  ])

  const got = f.service.listWatched({ state: 'picked' })
  assert.equal(got.total, 1)
  assert.equal(got.rows[0].bvid, A)
  assert.equal(got.rows[0].picked, true)
})

test('listWatched：stateStore.readSeen 抛错时同样退回固定路径解析', (t) => {
  const f = makeFixture(t, {
    stateStoreFactory(appHome, realStore) {
      return {
        appHome,
        readReport: (args) => realStore.readReport(args),
        readSeen() { throw new Error('broken readSeen') },
      }
    },
  })
  const A = bv('a')
  writeSeenTable(f.appHome, [`| 2026-11-06 | ${A} | A | U | 挑了 |`])
  const got = f.service.listWatched({})
  assert.equal(got.total, 1)
  assert.equal(got.rows[0].bvid, A)
})

// ───────────────────────── getCover ─────────────────────────

test('getCover：校验 BVID 后调用 bili_cover 并返回图片与元数据', async (t) => {
  const f = makeFixture(t)
  const A = bv('a')
  const got = await f.service.getCover({ bvid: A })
  assert.equal(got.ok, true)
  assert.equal(got.bvid, A)
  assert.equal(got.title, '测试封面')
  assert.equal(got.cover_kb, 1)
  assert.equal(got.images_available, true)
  assert.deepEqual(got.image, { data: 'aGVsbG8=', mimeType: 'image/png' })
  assert.equal(f.calls.length, 1)
  assert.equal(f.calls[0].name, 'bili_cover')
  assert.deepEqual(f.calls[0].args, { bvid: A })
})

test('getCover：接口失败或只有文字元数据时优雅返回 JSON', async (t) => {
  const A = bv('a')
  const failed = makeFixture(t, {
    core: {
      async callRaw() {
        return { json: { ok: false, bvid: A, error: '这个视频没有封面地址' }, images: [] }
      },
    },
  })
  const bad = await failed.service.getCover({ bvid: A })
  assert.equal(bad.ok, false)
  assert.equal(bad.bvid, A)
  assert.equal(bad.error, '这个视频没有封面地址')
  assert.equal(bad.images_available, false)
  assert.equal(bad.image, null)

  const textOnly = makeFixture(t, {
    core: {
      async callRaw() {
        return { json: { ok: true, bvid: A, title: 'T', cover_kb: 2 }, images: [] }
      },
    },
  })
  const text = await textOnly.service.getCover({ bvid: A })
  assert.equal(text.ok, true)
  assert.equal(text.title, 'T')
  assert.equal(text.images_available, false)
  assert.equal(text.image, null)

  const callOnly = makeFixture(t, {
    core: {
      async call(name, args) {
        assert.equal(name, 'bili_cover')
        assert.deepEqual(args, { bvid: A })
        return { ok: true, bvid: A, title: '纯文字', duration: 42 }
      },
    },
  })
  const only = await callOnly.service.getCover({ bvid: A })
  assert.equal(only.ok, true)
  assert.equal(only.title, '纯文字')
  assert.equal(only.images_available, false)
  assert.equal(only.image, null)
})

test('getCover：非法 BVID 或路径穿越在调用 B站工具前就被拒绝', async (t) => {
  const f = makeFixture(t)
  for (const bvid of [
    '../etc/passwd',
    'BV1aaaaaaaaa/../../x',
    'BV123',
    'bv1aaaaaaaaa',
    '',
    null,
    123,
  ]) {
    await assert.rejects(() => f.service.getCover({ bvid }), TypeError, `bvid=${String(bvid)}`)
  }
  assert.equal(f.calls.length, 0)
})

test('getCover：MCP 客户端抛错时原样拒绝，不返回假成功', async (t) => {
  const f = makeFixture(t, {
    core: {
      async callRaw() { throw new Error('MCP 子进程退出') },
    },
  })
  await assert.rejects(() => f.service.getCover({ bvid: bv('a') }), /MCP 子进程退出/)
})

