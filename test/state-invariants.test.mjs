// node --test test/
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  WINDOWS,
  inWindow,
  dayKey,
  parseDailyQuota,
  computeDailyQuota,
  pickIdsFromReport,
  countReportPicks,
} from '../lib/state.mjs'

const bv = (ch) => 'BV1' + ch.repeat(9)   // BV + 10 位字母数字

/* ─────────────── 北京时间峰谷窗口 ─────────────── */

test('WINDOWS 保留现有两个谷时窗口（中午 12–14、夜间 18–09）', () => {
  assert.deepEqual(WINDOWS, {
    noon: { label: '中午谷时', start: '12:00', end: '14:00' },
    night: { label: '晚上/夜间谷时', start: '18:00', end: '09:00' },
  })
})

test('工作日中午窗口 12:00–14:00 左闭右开（北京时间）', () => {
  // 2026-10-26 是周一：UTC+8 的 12:00 = 04:00Z
  const noon = WINDOWS.noon
  assert.equal(inWindow(new Date('2026-10-26T03:59:59Z'), noon), false)   // 11:59:59
  assert.equal(inWindow(new Date('2026-10-26T04:00:00Z'), noon), true)    // 12:00:00
  assert.equal(inWindow(new Date('2026-10-26T05:59:59Z'), noon), true)    // 13:59:59
  assert.equal(inWindow(new Date('2026-10-26T06:00:00Z'), noon), false)   // 14:00:00
})

test('工作日晚间窗口 18:00–09:00 跨零点（北京时间）', () => {
  // 2026-10-26 周一；前一晚 16:00Z = 周一 00:00 北京时间
  const night = WINDOWS.night
  assert.equal(inWindow(new Date('2026-10-26T09:59:59Z'), night), false)  // 17:59:59
  assert.equal(inWindow(new Date('2026-10-26T10:00:00Z'), night), true)   // 18:00:00
  assert.equal(inWindow(new Date('2026-10-26T15:59:59Z'), night), true)   // 23:59:59
  assert.equal(inWindow(new Date('2026-10-25T16:00:00Z'), night), true)   // 00:00:00
  assert.equal(inWindow(new Date('2026-10-26T00:59:59Z'), night), true)   // 08:59:59
  assert.equal(inWindow(new Date('2026-10-26T01:00:00Z'), night), false)  // 09:00:00
})

test('工作日高峰 9–12 / 14–18 两个窗口都不在谷时', () => {
  const at10 = new Date('2026-10-26T02:00:00Z')   // 周一 10:00 北京时间
  const at15 = new Date('2026-10-26T07:00:00Z')   // 周一 15:00 北京时间
  for (const now of [at10, at15]) {
    assert.equal(inWindow(now, WINDOWS.noon), false)
    assert.equal(inWindow(now, WINDOWS.night), false)
  }
})

test('周末全天都是谷时（包括工作日的 9–12 / 14–18 高峰时段）', () => {
  const sat10 = new Date('2026-10-31T02:00:00Z')  // 周六 10:00 北京时间
  const sat15 = new Date('2026-10-31T07:00:00Z')  // 周六 15:00 北京时间
  const sun10 = new Date('2026-11-01T02:00:00Z')  // 周日 10:00 北京时间
  for (const now of [sat10, sat15, sun10]) {
    assert.equal(inWindow(now, WINDOWS.noon), true)
    assert.equal(inWindow(now, WINDOWS.night), true)
  }
})

test('窗口时间写错时返回 false', () => {
  const weekend = new Date('2026-10-31T02:00:00Z')
  assert.equal(inWindow(weekend, { start: 'bad', end: '14:00' }), false)
  assert.equal(inWindow(weekend, { start: '12:00', end: '' }), false)
})

/* ─────────────── 本地日历翻页 ─────────────── */

test('dayKey 按本机本地日历翻页，零点前后分属两天', () => {
  assert.equal(dayKey(new Date(2026, 9, 26, 23, 59, 59, 999)), '2026-10-26')
  assert.equal(dayKey(new Date(2026, 9, 27, 0, 0, 0, 0)), '2026-10-27')
  assert.equal(dayKey(new Date(2026, 0, 1)), '2026-01-01')
  assert.equal(dayKey(new Date(2026, 11, 31, 23, 59)), '2026-12-31')
})

/* ─────────────── 报告挑中计数 ─────────────── */

test('报告挑中计数：只认行首 ## / ### 的 BV 标题，重复只算一次', () => {
  const text = [
    `### ${bv('a')}`,
    `## ${bv('a')}`,             // 重复 BV 不重复计数
    `###\t${bv('b')}`,           // 标题与 BV 之间允许制表符
    `## ${bv('c')}`,
    `# ${bv('d')}`,              // 一级标题不算
    `#### ${bv('e')}`,           // 四级标题不算
    `  ### ${bv('f')}`,          // 行首缩进不算
    `正文里提到 ${bv('g')} 不算`,
  ].join('\n')
  assert.deepEqual(pickIdsFromReport(text), [bv('a'), bv('b'), bv('c')])
  assert.equal(countReportPicks(text), 3)
})

test('报告挑中计数：忽略代码围栏里的 BV 标题，围栏后照常计数', () => {
  const text = [
    `### ${bv('a')}`,
    '',
    '```text',
    `### ${bv('b')}`,
    `## ${bv('c')}`,
    '```',
    '',
    `### ${bv('d')}`,
    '```',
    `### ${bv('e')}`,
    '```',
    `### ${bv('f')}`,
  ].join('\n')
  assert.deepEqual(pickIdsFromReport(text), [bv('a'), bv('d'), bv('f')])
  assert.equal(countReportPicks(text), 3)
})

test('报告挑中计数：空文本或非字符串返回 0 / 空数组', () => {
  assert.equal(countReportPicks(''), 0)
  assert.equal(countReportPicks(null), 0)
  assert.equal(countReportPicks(undefined), 0)
  assert.deepEqual(pickIdsFromReport(''), [])
  assert.deepEqual(pickIdsFromReport(null), [])
})

/* ─────────────── 每日配额 ─────────────── */

test('parseDailyQuota：与旧口径一致的非负配额解析', () => {
  assert.equal(parseDailyQuota(5), 5)
  assert.equal(parseDailyQuota('5'), 5)
  assert.equal(parseDailyQuota(' 7 '), 7)
  assert.equal(parseDailyQuota(0), 0)
  assert.equal(parseDailyQuota(-3), 0)
  assert.equal(parseDailyQuota(''), 0)
  assert.equal(parseDailyQuota(null), 0)
  assert.equal(parseDailyQuota(undefined), 0)
  assert.equal(parseDailyQuota('abc'), 0)
  assert.equal(parseDailyQuota(NaN), 0)
})

test('computeDailyQuota：自动额度扣除手动轮多挑的部分，剩余不为负', () => {
  assert.deepEqual(computeDailyQuota({ perDay: 5, pickedToday: 0, manualExtra: 0 }), {
    quota: 5, manualExtra: 0, autoPicked: 0, left: 5,
  })
  assert.deepEqual(computeDailyQuota({ perDay: 5, pickedToday: 3 }), {
    quota: 5, manualExtra: 0, autoPicked: 3, left: 2,
  })
  assert.deepEqual(computeDailyQuota({ perDay: 5, pickedToday: 5, manualExtra: 2 }), {
    quota: 5, manualExtra: 2, autoPicked: 3, left: 2,
  })
  assert.deepEqual(computeDailyQuota({ perDay: 5, pickedToday: 1, manualExtra: 2 }), {
    quota: 5, manualExtra: 2, autoPicked: 0, left: 5,
  })
  assert.deepEqual(computeDailyQuota({ perDay: 5, pickedToday: 7 }), {
    quota: 5, manualExtra: 0, autoPicked: 7, left: 0,
  })
  assert.deepEqual(computeDailyQuota({ perDay: 0, pickedToday: 0 }), {
    quota: 0, manualExtra: 0, autoPicked: 0, left: 0,
  })
  assert.deepEqual(computeDailyQuota({ perDay: '4', pickedToday: '2', manualExtra: '1' }), {
    quota: 4, manualExtra: 1, autoPicked: 1, left: 3,
  })
  assert.deepEqual(computeDailyQuota({ perDay: 5, pickedToday: 2, manualExtra: -4 }), {
    quota: 5, manualExtra: 0, autoPicked: 2, left: 3,
  })
  assert.deepEqual(computeDailyQuota(), { quota: 0, manualExtra: 0, autoPicked: 0, left: 0 })
})
