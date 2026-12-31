// node --test test/state-store.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createStateStore } from '../lib/state-store.mjs'
import { pickIdsFromReport } from '../lib/state.mjs'

function tempRoot(t) {
  const dir = mkdtempSync(join(tmpdir(), 'bili-state-store-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function tempHome(t) {
  const root = tempRoot(t)
  const home = join(root, 'app')
  mkdirSync(home, { recursive: true })
  return { root, home }
}

const BV_A = 'BV1aaaaaaaaa'
const BV_B = 'BV1bbbbbbbbb'
const BV_C = 'BV1ccccccccc'
const BV_D = 'BV1ddddddddd'

// ───────────────────────── state/state.json ─────────────────────────

test('createStateStore 拒绝空 appHome，且不暴露任意读写文件方法', (t) => {
  assert.throws(() => createStateStore({ appHome: '' }), TypeError)
  assert.throws(() => createStateStore({ appHome: '   ' }), TypeError)
  assert.throws(() => createStateStore({ appHome: null }), TypeError)

  const { home } = tempHome(t)
  const store = createStateStore({ appHome: home })
  assert.equal(store.readFile, undefined)
  assert.equal(store.writeFile, undefined)
  assert.equal(store.readFileSync, undefined)
  assert.equal(store.writeFileSync, undefined)
})

test('readState：文件不存在、损坏或非对象 JSON 时返回空对象', (t) => {
  const { home } = tempHome(t)
  const store = createStateStore({ appHome: home })
  assert.deepEqual(store.readState(), {})

  mkdirSync(join(home, 'memory', 'ledger'), { recursive: true })
  writeFileSync(join(home, 'memory', 'ledger', 'state.json'), '{broken', 'utf8')
  assert.deepEqual(store.readState(), {})

  writeFileSync(join(home, 'memory', 'ledger', 'state.json'), '[1,2,3]', 'utf8')
  assert.deepEqual(store.readState(), {})

  writeFileSync(join(home, 'memory', 'ledger', 'state.json'), 'null', 'utf8')
  assert.deepEqual(store.readState(), {})
})

test('patchState：浅合并到当前状态并原子写入 state/state.json', (t) => {
  const { home } = tempHome(t)
  const store = createStateStore({ appHome: home })

  const first = store.patchState({ day: '2026-11-07', count: 1 })
  assert.deepEqual(first, { day: '2026-11-07', count: 1 })
  assert.equal(typeof first.then, 'undefined')

  const second = store.patchState({ picked: 2 })
  assert.deepEqual(second, { day: '2026-11-07', count: 1, picked: 2 })
  assert.deepEqual(store.readState(), second)

  const file = join(home, 'memory', 'ledger', 'state.json')
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), second)
  assert.deepEqual(readdirSync(join(home, 'memory', 'ledger')), ['state.json'])
})

test('patchState：非法补丁被拒绝，不改变已有状态', (t) => {
  const { home } = tempHome(t)
  const store = createStateStore({ appHome: home })
  store.patchState({ ok: true })

  assert.throws(() => store.patchState(null), TypeError)
  assert.throws(() => store.patchState([]), TypeError)
  assert.throws(() => store.patchState('x'), TypeError)

  const polluted = JSON.parse('{"__proto__":{"polluted":true}}')
  assert.throws(() => store.patchState(polluted), TypeError)
  assert.deepEqual(store.readState(), { ok: true })
  assert.equal({}.polluted, undefined)
})

test('patchState：rename 失败时同步抛错并清理临时文件', (t) => {
  const { home } = tempHome(t)
  const store = createStateStore({ appHome: home })
  const stateDir = join(home, 'memory', 'ledger')
  mkdirSync(join(stateDir, 'state.json'), { recursive: true })
  writeFileSync(join(stateDir, 'state.json', 'keep'), 'x', 'utf8')

  assert.throws(() => store.patchState({ n: 1 }))
  const leftovers = readdirSync(stateDir).filter((name) => name.endsWith('.tmp'))
  assert.deepEqual(leftovers, [])
})

test('patchState：连续补丁跨多个 store 实例不丢更新', (t) => {
  const { home } = tempHome(t)
  const a = createStateStore({ appHome: home })
  const b = createStateStore({ appHome: home })
  const N = 24
  for (let i = 0; i < N; i++) {
    const target = i % 2 === 0 ? a : b
    const out = target.patchState({ [`k${i}`]: i })
    assert.equal(out[`k${i}`], i)
  }
  const state = a.readState()
  for (let i = 0; i < N; i++) assert.equal(state[`k${i}`], i)
})

// ───────────────────────── report: out/YYYY-MM-DD.md ─────────────────────────

test('appendReport：新文件带日报标题，后续轮次只追加不覆盖', (t) => {
  const { home } = tempHome(t)
  const store = createStateStore({ appHome: home })
  const day = '2026-11-07'

  const file1 = store.appendReport({ day, text: `### ${BV_A}\n- 第一轮` })
  assert.equal(file1, join(home, 'memory', 'evidence', 'out', `${day}.md`))
  assert.equal(typeof file1.then, 'undefined')
  const text1 = store.readReport({ day })
  assert.match(text1, /^# 刷B站日报 2026-11-07\n\n### BV1aaaaaaaaa\n- 第一轮\n$/)

  store.appendReport({ day, text: `### ${BV_B}\n- 第二轮` })
  const text2 = store.readReport({ day })
  assert.ok(text2.startsWith(text1))
  assert.match(text2, /第一轮\n### BV1bbbbbbbbb\n- 第二轮\n$/)
  assert.deepEqual(pickIdsFromReport(text2), [BV_A, BV_B])
})

test('appendReport：已有文件末尾没有换行时补换行，空正文不写', (t) => {
  const { home } = tempHome(t)
  const store = createStateStore({ appHome: home })
  const day = '2026-11-08'
  const file = join(home, 'memory', 'evidence', 'out', `${day}.md`)
  mkdirSync(join(home, 'memory', 'evidence', 'out'), { recursive: true })
  writeFileSync(file, '# 自定义开头\n第一轮没有换行', 'utf8')

  assert.equal(store.appendReport({ day, text: '第二轮\n' }), file)
  assert.equal(readFileSync(file, 'utf8'), '# 自定义开头\n第一轮没有换行\n第二轮\n')

  assert.equal(store.appendReport({ day, text: '   \r\n ' }), null)
  assert.equal(readFileSync(file, 'utf8'), '# 自定义开头\n第一轮没有换行\n第二轮\n')
})

test('readReport：缺失返回 null；未给 day 时用注入时钟取当天', (t) => {
  const { home } = tempHome(t)
  const clock = () => new Date(2026, 10, 7, 12, 0, 0)
  const store = createStateStore({ appHome: home, clock })

  assert.equal(store.readReport({ day: '2026-11-06' }), null)

  store.appendReport({ text: '今天的内容' })
  const today = store.readReport({})
  assert.match(today, /^# 刷B站日报 2026-11-07\n\n今天的内容\n$/)
  assert.equal(store.readReport(), today)
})

test('appendReport：拒绝无效日期与路径穿越，不写到 appHome 外', (t) => {
  const { root, home } = tempHome(t)
  const store = createStateStore({ appHome: home })
  const badDays = [
    '2026-02-30',
    '2026-13-01',
    '2026-00-10',
    '2026-1-1',
    '20261107',
    '../2026-11-07',
    '2026-11-07/../../evil',
    '2026-11-07\\..\\evil',
    '/2026-11-07',
    '2026-11-07\0',
    '',
    20261107,
  ]
  for (const day of badDays) {
    assert.throws(() => store.appendReport({ day, text: 'x' }), TypeError, String(day))
  }
  assert.equal(existsSync(join(root, 'evil.md')), false)
  assert.equal(existsSync(join(home, 'memory', 'evidence', 'out')), false)
})

test('appendReport：拒绝符号链接目录逃出 appHome（同步抛错）', { skip: process.platform === 'win32' }, (t) => {
  const { root, home } = tempHome(t)
  const outside = join(root, 'outside')
  mkdirSync(outside, { recursive: true })
  mkdirSync(join(home, 'memory', 'evidence'), { recursive: true })
  symlinkSync(outside, join(home, 'memory', 'evidence', 'out'), 'dir')
  const store = createStateStore({ appHome: home })

  assert.throws(() => store.appendReport({ day: '2026-11-07', text: 'x' }), /escapes appHome/)
  assert.deepEqual(readdirSync(outside), [])
})

// ───────────────────────── digest: digest/YYYY-MM.md ─────────────────────────

test('appendDigest：按月追加并保留已有内容；默认月份取时钟', (t) => {
  const { home } = tempHome(t)
  const clock = () => new Date(2026, 10, 7, 12, 0, 0)
  const store = createStateStore({ appHome: home })

  assert.equal(store.appendDigest({ month: '2026-11', text: '第一条 · BV1aaaaaaaaa' }), join(home, 'memory', 'evidence', 'digest', '2026-11.md'))
  store.appendDigest({ month: '2026-11', text: '第二条 · BV1bbbbbbbbb' })
  const file = join(home, 'memory', 'evidence', 'digest', '2026-11.md')
  assert.equal(readFileSync(file, 'utf8'), '第一条 · BV1aaaaaaaaa\n第二条 · BV1bbbbbbbbb\n')

  const timed = createStateStore({ appHome: home, clock })
  timed.appendDigest({ text: '时钟月份' })
  assert.ok(readFileSync(file, 'utf8').endsWith('时钟月份\n'))
})

test('appendDigest：拒绝无效月份与路径穿越', (t) => {
  const { root, home } = tempHome(t)
  const store = createStateStore({ appHome: home })
  for (const month of ['2026-13', '2026-00', '2026-1', '2026-11-01', '../2026-11', '2026-11/../../evil', '/2026-11', '', 202611]) {
    assert.throws(() => store.appendDigest({ month, text: 'x' }), TypeError, String(month))
  }
  assert.equal(existsSync(join(root, 'evil.md')), false)
  assert.equal(existsSync(join(home, 'memory', 'evidence', 'digest')), false)
})

// ───────────────────────── seen.md ─────────────────────────

test('appendSeen / readSeen：预建兼容表头并追加标准行，支持按 BV 过滤与 limit', (t) => {
  const { home } = tempHome(t)
  const store = createStateStore({ appHome: home })

  const file = store.appendSeen({
    day: '2026-11-07',
    bvid: BV_A,
    title: '标题 A|B\n换行',
    up: 'UP 主',
    status: '挑了（值得看）',
  })
  assert.equal(file, join(home, 'memory', 'evidence', 'seen.md'))
  assert.equal(typeof file.then, 'undefined')
  store.appendSeen({ day: '2026-11-07', bvid: BV_B, title: '标题 B', up: 'UP2', status: '跳过（无字幕）' })
  store.appendSeen({ day: '2026-11-06', bvid: BV_C, title: '标题 C', up: 'UP3', status: '跳过' })

  const raw = readFileSync(file, 'utf8')
  assert.match(raw, /^# 刷B站 · 判重表/)
  assert.match(raw, /## 看过的视频/)
  assert.match(raw, /\| 日期 \| bvid \| 标题 \| UP \| 状态 \|/)
  assert.match(raw, /\| 2026-11-07 \| BV1aaaaaaaaa \| 标题 A\\\|B 换行 \| UP 主 \| 挑了（值得看） \|/)

  const all = store.readSeen()
  assert.deepEqual(all, [
    { day: '2026-11-07', bvid: BV_A, title: '标题 A|B 换行', up: 'UP 主', status: '挑了（值得看）' },
    { day: '2026-11-07', bvid: BV_B, title: '标题 B', up: 'UP2', status: '跳过（无字幕）' },
    { day: '2026-11-06', bvid: BV_C, title: '标题 C', up: 'UP3', status: '跳过' },
  ])

  assert.deepEqual(store.readSeen({ bvid: BV_B }), [
    { day: '2026-11-07', bvid: BV_B, title: '标题 B', up: 'UP2', status: '跳过（无字幕）' },
  ])
  assert.deepEqual(store.readSeen({ limit: 2 }).map((r) => r.bvid), [BV_B, BV_C])
  assert.deepEqual(store.readSeen({ limit: 0 }), [])
})

test('readSeen：缺失返回 []；按注入时钟补全短日期；拒绝非法 BV 与 limit', (t) => {
  const { home } = tempHome(t)
  const clock = () => new Date(2026, 10, 7, 12, 0, 0)
  const store = createStateStore({ appHome: home, clock })

  assert.deepEqual(store.readSeen(), [])

  store.appendSeen({ bvid: BV_A, title: 'A', up: 'U', status: '挑了' })
  assert.equal(store.readSeen()[0].day, '2026-11-07')
  const text = readFileSync(join(home, 'memory', 'evidence', 'seen.md'), 'utf8')
  writeFileSync(join(home, 'memory', 'evidence', 'seen.md'), text + '| 11-05 | BV1bbbbbbbbb | B | U2 | 跳过 |\n', 'utf8')
  assert.equal(store.readSeen({ limit: 1 })[0].day, '2026-11-05')

  assert.throws(() => store.readSeen({ bvid: '../BV1aaaaaaaaa' }), TypeError)
  assert.throws(() => store.readSeen({ bvid: 'BV123' }), TypeError)
  assert.throws(() => store.readSeen({ limit: -1 }), TypeError)
  assert.throws(() => store.readSeen({ limit: 1.5 }), TypeError)
})

test('appendSeen：拒绝非法 BV / 日期，不落盘', (t) => {
  const { home } = tempHome(t)
  const store = createStateStore({ appHome: home })
  const base = { day: '2026-11-07', title: 'T', up: 'U', status: '挑了' }
  for (const bvid of ['BV123', 'BV1aaaaaaaa', 'BV1aaaaaaaaaa', 'bv1aaaaaaaaa', '../BV1aaaaaaaaa', 'BV1aaaaaaaaa/../../x', '', null, 123]) {
    assert.throws(() => store.appendSeen({ ...base, bvid }), TypeError, String(bvid))
  }
  for (const day of ['2026-02-30', '2026/11/07', '../2026-11-07', '11-07', '']) {
    assert.throws(() => store.appendSeen({ ...base, bvid: BV_A, day }), TypeError, String(day))
  }
  assert.equal(existsSync(join(home, 'memory', 'evidence', 'seen.md')), false)
})

test('重复初始化（多个 store 实例）不会重复写表头', (t) => {
  const { home } = tempHome(t)
  const a = createStateStore({ appHome: home })
  const b = createStateStore({ appHome: home })
  a.appendSeen({ day: '2026-11-07', bvid: BV_A, title: 'A', up: 'U', status: '挑了' })
  b.appendSeen({ day: '2026-11-07', bvid: BV_B, title: 'B', up: 'U', status: '跳过' })
  const text = readFileSync(join(home, 'memory', 'evidence', 'seen.md'), 'utf8')
  assert.equal((text.match(/^# 刷B站 · 判重表/gm) || []).length, 1)
  assert.equal(b.readSeen().length, 2)

  a.appendReport({ day: '2026-11-07', text: '第一轮' })
  b.appendReport({ day: '2026-11-07', text: '第二轮' })
  const report = a.readReport({ day: '2026-11-07' })
  assert.equal((report.match(/^# 刷B站日报/gm) || []).length, 1)
  assert.match(report, /第一轮\n第二轮\n$/)
})

// ───────────────────────── 同步写入契约 ─────────────────────────

test('写方法同步返回普通值；错误一律同步抛出（不返回 Promise）', (t) => {
  const { home } = tempHome(t)
  const store = createStateStore({ appHome: home })

  const state = store.patchState({ ready: true })
  assert.deepEqual(state, { ready: true })
  assert.equal(typeof state.then, 'undefined')

  const reportPath = store.appendReport({ day: '2026-11-07', text: '日报' })
  const seenPath = store.appendSeen({ day: '2026-11-07', bvid: BV_A, title: 'T', up: 'U', status: '挑了' })
  const digestPath = store.appendDigest({ month: '2026-11', text: '归档' })
  for (const value of [reportPath, seenPath, digestPath]) {
    assert.equal(typeof value, 'string')
    assert.equal(typeof value.then, 'undefined')
  }

  // 参数校验与文件系统错误都在调用点同步抛出，行为一致。
  assert.throws(() => store.appendReport({ day: '../2026-11-07', text: 'x' }), TypeError)
  assert.throws(() => store.appendSeen({ day: '2026-11-07', bvid: '../BV1aaaaaaaaa', title: 'T', up: 'U', status: '挑了' }), TypeError)
  assert.throws(() => store.appendDigest({ month: '../2026-11', text: 'x' }), TypeError)
  assert.throws(() => store.patchState(null), TypeError)

  mkdirSync(join(home, 'memory', 'evidence', 'digest', '2026-12.md'), { recursive: true })
  writeFileSync(join(home, 'memory', 'evidence', 'digest', '2026-12.md', 'keep'), 'x', 'utf8')
  assert.throws(() => store.appendDigest({ month: '2026-12', text: 'x' }))
})

test('连续同步 appendReport / appendSeen / appendDigest 跨 store 实例不交错、不丢行', (t) => {
  const { home } = tempHome(t)
  const a = createStateStore({ appHome: home })
  const b = createStateStore({ appHome: home })
  const day = '2026-11-07'
  const month = '2026-11'

  for (let i = 0; i < 20; i++) {
    const target = i % 2 === 0 ? a : b
    const reportPath = target.appendReport({ day, text: `第${i}轮\n### BV1${String(i).padStart(9, '0')}` })
    const seenPath = target.appendSeen({
      day,
      bvid: `BV1${String(i).padStart(9, '0')}`,
      title: `标题${i}`,
      up: 'UP',
      status: '挑了',
    })
    assert.equal(typeof reportPath, 'string')
    assert.equal(typeof seenPath, 'string')
    if (i < 10) {
      const digestPath = target.appendDigest({ month, text: `归档 ${i}` })
      assert.equal(typeof digestPath, 'string')
    }
  }

  const report = a.readReport({ day })
  assert.equal((report.match(/^### BV1\d{9}$/gm) || []).length, 20)
  for (let i = 0; i < 20; i++) {
    assert.match(report, new RegExp(`第${i}轮\\n### BV1${String(i).padStart(9, '0')}\\n`))
  }

  const rows = a.readSeen()
  assert.equal(rows.length, 20)
  assert.deepEqual(new Set(rows.map((r) => r.bvid)), new Set(Array.from({ length: 20 }, (_, i) => `BV1${String(i).padStart(9, '0')}`)))

  const digest = readFileSync(join(home, 'memory', 'evidence', 'digest', `${month}.md`), 'utf8')
  for (let i = 0; i < 10; i++) {
    assert.equal(digest.split(`归档 ${i}\n`).length - 1, 1)
  }
  const reportDirFiles = readdirSync(join(home, 'memory', 'evidence', 'out'))
  assert.deepEqual(reportDirFiles, [`${day}.md`])
})

// ───────────────────────── 历史格式兼容 fixture ─────────────────────────

const REPORT_FIXTURE = [
  '# 刷B站日报 2026-11-07',
  '',
  '## 第一轮',
  '',
  '### BV1aaaaaaaaa',
  '- 标题：一个真正值得看的视频',
  '- UP：某位UP主',
  '- 链接：https://www.bilibili.com/video/BV1aaaaaaaaa',
  '- **档位**：值得看',
  '- 为什么值得：讲得清楚，例子扎实。',
  '',
  '因无字幕跳过 0 条',
  '',
  '## 评论复核（宿主自动跑的，不是那一轮自己说的）',
  '',
  '- `BV1aaaaaaaaa` rpid **317831597441** —— 公开可见（赞 3） · 依据：顶层·最新一页',
  '',
].join('\n')

const SEEN_FIXTURE = [
  '# 刷B站 · 判重表（宿主预建，那一轮只往后面追加）',
  '',
  '## 评论记录（BV | rpid | root（楼中楼才填） | 时间 | 正文前 20 字）',
  '',
  '| BV | rpid | root（楼中楼才填） | 时间 | 正文前 20 字 |',
  '| --- | --- | --- | --- | --- |',
  '| BV1aaaaaaaaa | 317831597441 |  | 2026-11-06 20:10 | 这条说得挺清楚 |',
  '',
  '## 看过的视频',
  '',
  '| 2026-11-06 | BV1bbbbbbbbb | 旧格式没有表头 | 某UP | 挑了（值得看） |',
  '| 2026-11-06 18:51 | BV1ccccccccc | 带时间的日期 | 某UP2 | 跳过（无字幕） |',
  '| 11-05 | BV1ddddddddd | 短日期写法 | 某UP3 | 跳过 |',
  '',
].join('\n')

const DIGEST_FIXTURE = [
  '# 刷B站归档 · 2026-11',
  '',
  '2026-11-05 · BV1bbbbbbbbb · 旧归档条目 · 某UP · 值得看 · https://www.bilibili.com/video/BV1bbbbbbbbb',
  '',
].join('\n')

test('兼容 fixture：历史 out/*.md 可读、可继续追加，且计数规则不变', (t) => {
  const { home } = tempHome(t)
  const store = createStateStore({ appHome: home })
  const day = '2026-11-07'
  const file = join(home, 'memory', 'evidence', 'out', `${day}.md`)
  mkdirSync(join(home, 'memory', 'evidence', 'out'), { recursive: true })
  writeFileSync(file, REPORT_FIXTURE, 'utf8')

  const read = store.readReport({ day })
  assert.equal(read, REPORT_FIXTURE)
  assert.equal(readFileSync(file, 'utf8'), REPORT_FIXTURE)
  assert.deepEqual(pickIdsFromReport(read), [BV_A])

  store.appendReport({ day, text: `### ${BV_B}\n- 第二轮补录` })
  const after = readFileSync(file, 'utf8')
  assert.ok(after.startsWith(REPORT_FIXTURE))
  assert.deepEqual(pickIdsFromReport(after), [BV_A, BV_B])
  assert.match(after, /rpid \*\*317831597441\*\*/)
})

test('兼容 fixture：历史 seen.md 可解析且只读不改写，追加保留旧行', (t) => {
  const { home } = tempHome(t)
  const clock = () => new Date(2026, 10, 7, 12, 0, 0)
  const store = createStateStore({ appHome: home, clock })
  const file = join(home, 'memory', 'evidence', 'seen.md')
  mkdirSync(join(home, 'memory', 'evidence'), { recursive: true })
  writeFileSync(file, SEEN_FIXTURE, 'utf8')

  const rows = store.readSeen()
  assert.equal(rows.length, 3)
  assert.deepEqual(rows.map(({ day, bvid, status }) => ({ day, bvid, status })), [
    { day: '2026-11-06', bvid: BV_B, status: '挑了（值得看）' },
    { day: '2026-11-06', bvid: BV_C, status: '跳过（无字幕）' },
    { day: '2026-11-05', bvid: BV_D, status: '跳过' },
  ])
  assert.equal(readFileSync(file, 'utf8'), SEEN_FIXTURE)

  store.appendSeen({ day: '2026-11-07', bvid: BV_A, title: '新条目', up: '某UP4', status: '挑了' })
  const after = readFileSync(file, 'utf8')
  assert.ok(after.startsWith(SEEN_FIXTURE))
  const updated = store.readSeen()
  assert.equal(updated.length, 4)
  assert.deepEqual(updated[3], { day: '2026-11-07', bvid: BV_A, title: '新条目', up: '某UP4', status: '挑了' })
})

test('兼容 fixture：历史 digest/*.md 可继续追加且保留原文', (t) => {
  const { home } = tempHome(t)
  const store = createStateStore({ appHome: home })
  const file = join(home, 'memory', 'evidence', 'digest', '2026-11.md')
  mkdirSync(join(home, 'memory', 'evidence', 'digest'), { recursive: true })
  writeFileSync(file, DIGEST_FIXTURE, 'utf8')

  store.appendDigest({ month: '2026-11', text: '2026-11-07 · BV1aaaaaaaaa · 新条目 · 某UP · 挑了 · https://www.bilibili.com/video/BV1aaaaaaaaa' })
  const after = readFileSync(file, 'utf8')
  assert.ok(after.startsWith(DIGEST_FIXTURE))
  assert.match(after, /2026-11-07 · BV1aaaaaaaaa · 新条目/)
})
