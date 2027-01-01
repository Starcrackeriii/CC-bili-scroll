import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createBilibiliActions } from '../lib/bilibili-actions.mjs'
import { DEFAULT_CONFIG } from '../lib/config-store.mjs'
import { createStateStore } from '../lib/state-store.mjs'

const bv = (ch) => 'BV1' + ch.repeat(9)
const TODAY = new Date(2026, 10, 7, 12, 0, 0)   // 2026-11-07 本地时间

function makeFixture(t, { cfg = {}, handlers = {}, stateStoreFactory } = {}) {
  const appHome = mkdtempSync(join(tmpdir(), 'bilibili-actions-test-'))
  t.after(() => rmSync(appHome, { recursive: true, force: true }))
  let current = new Date(TODAY.getTime())
  const clock = () => new Date(current.getTime())
  const realStore = createStateStore({ appHome, clock })
  const stateStore = stateStoreFactory ? stateStoreFactory(appHome, realStore) : realStore
  const config = { ...DEFAULT_CONFIG, dmMode: 'both', ...cfg }
  const configStore = { get: () => ({ ...config }) }
  const calls = []
  const tools = {
    bili_reply: () => ({ success: true, rpid: 123456789, message: '评论发送成功' }),
    bili_favorite_add: () => ({ ok: true }),
    bili_comments: () => ({ bvid: 'ignored', comments: [] }),
    ...handlers,
  }
  const bilibiliCore = {
    async call(name, args) {
      calls.push({ name, args })
      const handler = tools[name]
      if (!handler) throw new Error(`unexpected tool: ${name}`)
      return typeof handler === 'function' ? handler(args) : handler
    },
  }
  const actions = createBilibiliActions({ configStore, bilibiliCore, stateStore, clock })
  return {
    appHome,
    stateStore,
    realStore,
    config,
    configStore,
    bilibiliCore,
    calls,
    actions,
    setConfig(patch) { Object.assign(config, patch) },
    setNow(date) { current = new Date(date) },
    setHandler(name, handler) { tools[name] = handler },
  }
}

function openCommentConfig(overrides = {}) {
  return {
    autoComment: true,
    mentionName: '主人',
    dmMode: 'both',
    replyToComments: true,
    commentPerRound: 10,
    replyPerRound: 10,
    ...overrides,
  }
}

// ───────────────────────── reply gates ─────────────────────────

test('reply：默认关闭，未开自动评论且没填 @ 对象时直接阻止且不调用 B站', async (t) => {
  const f = makeFixture(t, { cfg: { autoComment: false, mentionName: '', dmMode: 'both' } })
  const res = await f.actions.reply({ bvid: bv('a'), text: '值得一看' })
  assert.equal(res.ok, false)
  assert.equal(res.blocked, true)
  assert.equal(res.sent, false)
  assert.equal(f.calls.length, 0)
})

test('reply：autoComment 与 mentionName 缺一不可，调用时实时读配置', async (t) => {
  const f = makeFixture(t, { cfg: { autoComment: true, mentionName: '', dmMode: 'both' } })
  const A = bv('a')

  const noMention = await f.actions.reply({ bvid: A, text: 'hi' })
  assert.equal(noMention.ok, false)
  assert.equal(noMention.blocked, true)
  assert.equal(f.calls.length, 0)

  f.setConfig({ mentionName: '   ' })
  const blank = await f.actions.reply({ bvid: A, text: 'hi' })
  assert.equal(blank.blocked, true)

  f.setConfig({ mentionName: '主人', autoComment: false })
  const off = await f.actions.reply({ bvid: A, text: 'hi' })
  assert.equal(off.blocked, true)
  assert.equal(f.calls.length, 0)

  f.setConfig({ autoComment: true })
  const ok = await f.actions.reply({ bvid: A, text: 'hi' })
  assert.equal(ok.ok, true)
  assert.equal(ok.sent, true)
  assert.equal(f.calls.length, 1)
  assert.equal(f.calls[0].name, 'bili_reply')
  assert.deepEqual(f.calls[0].args, { bvid: A, text: 'hi', rpid: 0 })
})

test('reply：@ 通知带上 at_name_to_mid（B站需要它才会真正提醒被 @ 的人）', async (t) => {
  const A = bv('a')
  const f = makeFixture(t, { cfg: openCommentConfig({ dmOwnerUid: 87580026 }) })
  const res = await f.actions.reply({ bvid: A, text: '@主人 这个 0/2000 的进度条是跑出来的吗', rpid: 0 })
  assert.equal(res.ok, true)
  const call = f.calls.find((c) => c.name === 'bili_reply')
  assert.equal(call.args.at_name_to_mid, JSON.stringify({ 主人: 87580026 }))
  assert.equal(call.args.bvid, A)
  assert.equal(call.args.text, '@主人 这个 0/2000 的进度条是跑出来的吗')
})

test('reply：dmMode=only 硬禁止公开评论，即使 autoComment 和 mentionName 都开着', async (t) => {
  const f = makeFixture(t, { cfg: openCommentConfig({ dmMode: 'only' }) })
  const res = await f.actions.reply({ bvid: bv('a'), text: 'hi' })
  assert.equal(res.ok, false)
  assert.equal(res.blocked, true)
  assert.match(res.error, /只私信|dmMode=only/)
  assert.equal(f.calls.length, 0)
})

test('reply：回复评论（rpid>0）还要 replyToComments=true，force + 显式用户可越过', async (t) => {
  const f = makeFixture(t, { cfg: openCommentConfig({ replyToComments: false }) })
  const A = bv('a')

  const comment = await f.actions.reply({ bvid: A, text: '发新评论可以' })
  assert.equal(comment.ok, true)
  assert.equal(f.calls.length, 1)

  const blockedReply = await f.actions.reply({ bvid: A, text: '回一句', rpid: 100 })
  assert.equal(blockedReply.ok, false)
  assert.equal(blockedReply.blocked, true)
  assert.equal(blockedReply.reason, 'replies_disabled')
  assert.equal(f.calls.length, 1)

  const forced = await f.actions.reply({
    bvid: A, text: '用户当场要求回复', rpid: 100, force: true, principal: 'user',
  })
  assert.equal(forced.ok, true)
  assert.equal(f.calls.length, 2)
  assert.deepEqual(f.calls[1].args, { bvid: A, text: '用户当场要求回复', rpid: 100 })
})

test('reply：force 只能由显式 user principal 触发', async (t) => {
  const f = makeFixture(t, {
    cfg: { autoComment: false, mentionName: '', dmMode: 'only', commentPerRound: 10 },
  })
  const A = bv('a')

  for (const principal of [
    undefined,
    null,
    '',
    'agent',
    'model',
    'automation',
    { type: 'agent' },
    { kind: 'model', explicit: true },
    { type: 'user', explicit: false },
    { explicit: false },
  ]) {
    const res = await f.actions.reply({ bvid: A, text: 'hi', force: true, principal })
    assert.equal(res.ok, false, `principal=${JSON.stringify(principal)}`)
    assert.equal(res.blocked, true)
    assert.equal(f.calls.length, 0, `principal=${JSON.stringify(principal)}`)
  }

  const str = await f.actions.reply({ bvid: A, text: 'hi', force: true, principal: 'user' })
  assert.equal(str.ok, true)
  assert.equal(str.sent, true)
  assert.equal(f.calls.length, 1)

  const obj = await f.actions.reply({
    bvid: A, text: 'hi2', force: true, principal: { type: 'user', explicit: true },
  })
  assert.equal(obj.ok, true)
  assert.equal(f.calls.length, 2)
})

test('reply：force=false 时显式 principal 也不能绕过关闭状态', async (t) => {
  const f = makeFixture(t, { cfg: { autoComment: false, mentionName: '', dmMode: 'both' } })
  const res = await f.actions.reply({
    bvid: bv('a'), text: 'hi', force: false, principal: 'user',
  })
  assert.equal(res.ok, false)
  assert.equal(res.blocked, true)
  assert.equal(f.calls.length, 0)
})

test('reply：非法输入 fail closed，且不会把 path 字段当成文件路径', async (t) => {
  const f = makeFixture(t, { cfg: openCommentConfig() })
  const A = bv('a')
  const cases = [
    { bvid: '../etc/passwd', text: 'hi' },
    { bvid: 'BV123', text: 'hi' },
    { bvid: A, text: '' },
    { bvid: A, text: '   ' },
    { bvid: A, text: 'x'.repeat(2001) },
    { bvid: A, text: 'hi', rpid: -1 },
    { bvid: A, text: 'hi', rpid: 'abc' },
    { bvid: A, text: 'hi', rpid: 1.5 },
    { bvid: A, text: 'hi', path: '/etc/passwd', file: '/etc/passwd' },
  ]
  for (const args of cases) {
    const res = await f.actions.reply(args)
    assert.equal(res.ok, false, JSON.stringify(args))
    assert.equal(res.sent, false)
  }
  const good = await f.actions.reply({ bvid: A, text: 'hi' })
  assert.equal(good.ok, true)
  assert.deepEqual(f.calls.at(-1).args, { bvid: A, text: 'hi', rpid: 0 })
})

test('reply：接受合法 rpid 回复并原样透传', async (t) => {
  const f = makeFixture(t, { cfg: openCommentConfig() })
  const A = bv('a')
  f.setHandler('bili_reply', () => ({ success: true, rpid: 999, root: 42, parent: 42 }))
  const res = await f.actions.reply({ bvid: A, text: '回复你', rpid: 42 })
  assert.equal(res.ok, true)
  assert.equal(res.sent, true)
  assert.deepEqual(f.calls[0], { name: 'bili_reply', args: { bvid: A, text: '回复你', rpid: 42 } })
  assert.equal(res.rpid, 999)
  assert.equal(res.root, 42)
})

// ───────────────────────── reply limits / dedupe ─────────────────────────

test('reply：commentPerRound 限制新评论条数，重复内容去重，跨天重置', async (t) => {
  const f = makeFixture(t, { cfg: openCommentConfig({ commentPerRound: 1, replyPerRound: 1 }) })
  const A = bv('a')

  const first = await f.actions.reply({ bvid: A, text: '第一条' })
  assert.equal(first.ok, true)
  assert.equal(f.calls.length, 1)

  const dup = await f.actions.reply({ bvid: A, text: '第一条' })
  assert.equal(dup.ok, false)
  assert.equal(dup.blocked, true)
  assert.ok(dup.duplicate === true || dup.deduped === true)
  assert.equal(f.calls.length, 1)

  const second = await f.actions.reply({ bvid: A, text: '第二条' })
  assert.equal(second.ok, false)
  assert.equal(second.blocked, true)
  assert.equal(second.reason, 'limit_reached')
  assert.equal(f.calls.length, 1)

  const reply1 = await f.actions.reply({ bvid: A, text: '回一楼', rpid: 100 })
  assert.equal(reply1.ok, true)
  assert.equal(f.calls.length, 2)
  const reply2 = await f.actions.reply({ bvid: A, text: '回二楼', rpid: 101 })
  assert.equal(reply2.ok, false)
  assert.equal(reply2.reason, 'limit_reached')
  assert.equal(f.calls.length, 2)

  f.setNow(new Date(2026, 10, 8, 12, 0, 0))
  const nextDay = await f.actions.reply({ bvid: A, text: '第二天' })
  assert.equal(nextDay.ok, true)
  assert.equal(f.calls.length, 3)
})

test('reply：传入可信 roundId 时限额按轮作用域计算，跨轮重置但当天仍全局去重', async (t) => {
  const f = makeFixture(t, { cfg: openCommentConfig({ commentPerRound: 1, replyPerRound: 1 }) })
  const A = bv('a')

  const r1a = await f.actions.reply({ bvid: A, text: '第一轮一', roundId: 'round-1' })
  assert.equal(r1a.ok, true)
  const r1b = await f.actions.reply({ bvid: A, text: '第一轮二', roundId: 'round-1' })
  assert.equal(r1b.ok, false)
  assert.equal(r1b.reason, 'limit_reached')
  assert.equal(f.calls.length, 1)

  const r2a = await f.actions.reply({ bvid: A, text: '第二轮一', roundId: 'round-2' })
  assert.equal(r2a.ok, true)
  assert.equal(f.calls.length, 2)

  const r2dup = await f.actions.reply({ bvid: A, text: '第一轮一', roundId: 'round-2' })
  assert.equal(r2dup.ok, false)
  assert.equal(r2dup.reason, 'duplicate')
  assert.equal(f.calls.length, 2)

  const r2reply = await f.actions.reply({ bvid: A, text: '第二轮回一楼', rpid: 77, taskId: 'round-2' })
  assert.equal(r2reply.ok, true)
  assert.equal(f.calls.length, 3)

  const badRound = await f.actions.reply({ bvid: A, text: '坏轮次', roundId: '../etc/passwd' })
  assert.equal(badRound.ok, false)
  assert.equal(badRound.reason, 'invalid_input')
  assert.equal(f.calls.length, 3)
})

test('reply：commentPerRound=0 时完全禁止新评论', async (t) => {
  const f = makeFixture(t, { cfg: openCommentConfig({ commentPerRound: 0 }) })
  const res = await f.actions.reply({ bvid: bv('a'), text: 'hi' })
  assert.equal(res.ok, false)
  assert.equal(res.blocked, true)
  assert.equal(f.calls.length, 0)
})

test('reply：发送失败不记入去重/限额账本，之后可以重试', async (t) => {
  let fail = true
  const f = makeFixture(t, {
    cfg: openCommentConfig({ commentPerRound: 1 }),
    handlers: {
      bili_reply: () => (fail
        ? { success: false, error: '风控拦截' }
        : { success: true, rpid: 777 }),
    },
  })
  const A = bv('a')
  const bad = await f.actions.reply({ bvid: A, text: 'hi' })
  assert.equal(bad.ok, false)
  assert.equal(bad.sent, false)
  assert.match(bad.error, /风控拦截/)

  fail = false
  const retry = await f.actions.reply({ bvid: A, text: 'hi' })
  assert.equal(retry.ok, true)
  assert.equal(retry.sent, true)
  assert.equal(f.calls.length, 2)
})

test('reply：并发重复请求只会向 B站 发送一次', async (t) => {
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const f = makeFixture(t, {
    cfg: openCommentConfig({ commentPerRound: 5 }),
    handlers: {
      bili_reply: async () => {
        await gate
        return { success: true, rpid: 555 }
      },
    },
  })
  const A = bv('a')
  const p1 = f.actions.reply({ bvid: A, text: '同一条' })
  await Promise.resolve()
  await Promise.resolve()
  const p2 = f.actions.reply({ bvid: A, text: '同一条' })
  release()
  const [r1, r2] = await Promise.all([p1, p2])
  assert.equal(r1.ok, true)
  assert.equal(r2.ok, false)
  assert.equal(r2.blocked, true)
  assert.equal(f.calls.length, 1)
})

test('reply：错误信息脱敏，不泄露凭证类字符串', async (t) => {
  const f = makeFixture(t, {
    cfg: openCommentConfig(),
    handlers: {
      bili_reply: () => { throw new Error('failed SESSDATA=secret-sess-cookie bili_jct=secret-jct-token') },
    },
  })
  const res = await f.actions.reply({ bvid: bv('a'), text: 'hi' })
  assert.equal(res.ok, false)
  const text = JSON.stringify(res)
  assert.doesNotMatch(text, /secret-sess-cookie/)
  assert.doesNotMatch(text, /secret-jct-token/)
})

// ───────────────────────── favoriteToday ─────────────────────────

test('favoriteToday / verifyComments：非对象参数返回失败而不是抛错', async (t) => {
  const f = makeFixture(t)
  for (const bad of [null, [], 'x', 1]) {
    const fav = await f.actions.favoriteToday(bad)
    assert.equal(fav.ok, false)
    assert.match(fav.error, /expects an object/)
    const ver = await f.actions.verifyComments(bad)
    assert.equal(ver.ok, false)
    assert.match(ver.error, /expects an object/)
  }
  assert.equal(f.calls.length, 0)
})

test('favoriteToday：未配置收藏夹时失败关闭，不调用任何 B站工具', async (t) => {
  const f = makeFixture(t, { cfg: { favFolderId: 0 } })
  const res = await f.actions.favoriteToday({ trigger: 'manual' })
  assert.equal(res.ok, false)
  assert.match(res.error, /收藏夹/)
  assert.equal(f.calls.length, 0)

  f.setConfig({ favFolderId: -5 })
  const neg = await f.actions.favoriteToday({ trigger: 'manual' })
  assert.equal(neg.ok, false)
  assert.equal(f.calls.length, 0)

  f.setConfig({ favFolderId: 'not-a-number' })
  const bogus = await f.actions.favoriteToday({ trigger: 'manual' })
  assert.equal(bogus.ok, false)
  assert.equal(f.calls.length, 0)
})

test('favoriteToday：报告不存在或没有挑中视频时不调用 B站', async (t) => {
  const f = makeFixture(t, { cfg: { favFolderId: 123 } })
  const missing = await f.actions.favoriteToday({ trigger: 'manual' })
  assert.equal(missing.ok, false)
  assert.equal(f.calls.length, 0)

  f.realStore.appendReport({ day: '2026-11-07', text: '今天没挑中任何视频。' })
  const empty = await f.actions.favoriteToday({ trigger: 'manual' })
  assert.equal(empty.ok, false)
  assert.match(empty.error, /没有挑中/)
  assert.equal(f.calls.length, 0)
})

test('favoriteToday：按配置的收藏夹收藏今天报告里挑中的 BV，并去重/幂等', async (t) => {
  const f = makeFixture(t, { cfg: { favFolderId: 123 } })
  const A = bv('a')
  const B = bv('b')
  f.realStore.appendReport({
    day: '2026-11-07',
    text: `### ${A}\n**档位**：值得看\n\n### ${A}\n\n### ${B}`,
  })

  const first = await f.actions.favoriteToday({ trigger: 'manual' })
  assert.equal(first.ok, true)
  assert.equal(first.added, 2)
  assert.equal(first.total, 2)
  assert.deepEqual(first.failures, [])
  assert.deepEqual(f.calls.map((c) => c.name), ['bili_favorite_add', 'bili_favorite_add'])
  assert.deepEqual(f.calls.map((c) => c.args), [
    { bvid: A, media_id: 123 },
    { bvid: B, media_id: 123 },
  ])

  const second = await f.actions.favoriteToday({ trigger: 'manual' })
  assert.equal(second.ok, true)
  assert.equal(second.added, 0)
  assert.equal(second.total, 2)
  assert.deepEqual(second.failures, [])
  assert.equal(f.calls.length, 2, '已收藏过的 BV 不应重复调用 B站')
})

test('favoriteToday：单条失败如实记入 failures，且失败项下次可重试', async (t) => {
  const f = makeFixture(t, {
    cfg: { favFolderId: 456 },
    handlers: {
      bili_favorite_add: (args) => (args.bvid === bv('b')
        ? { ok: false, error: '收藏夹满了' }
        : { ok: true }),
    },
  })
  const A = bv('a')
  const B = bv('b')
  f.realStore.appendReport({ day: '2026-11-07', text: `### ${A}\n### ${B}` })

  const first = await f.actions.favoriteToday({ trigger: 'auto' })
  assert.equal(first.ok, true)
  assert.equal(first.added, 1)
  assert.equal(first.total, 2)
  assert.equal(first.failures.length, 1)
  assert.match(first.failures[0], new RegExp(B))
  assert.equal(f.calls.length, 2)

  f.setHandler('bili_favorite_add', () => ({ ok: true }))
  const second = await f.actions.favoriteToday({ trigger: 'manual' })
  assert.equal(second.ok, true)
  assert.equal(second.added, 1)
  assert.equal(second.total, 2)
  assert.deepEqual(second.failures, [])
  assert.equal(f.calls.length, 3)
  assert.equal(f.calls[2].args.bvid, B)
})

test('favoriteToday：并发调用被 busy 闸挡住，不重复收藏', async (t) => {
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const f = makeFixture(t, {
    cfg: { favFolderId: 789 },
    handlers: {
      bili_favorite_add: async () => {
        await gate
        return { ok: true }
      },
    },
  })
  const A = bv('a')
  f.realStore.appendReport({ day: '2026-11-07', text: `### ${A}` })
  const p1 = f.actions.favoriteToday({ trigger: 'manual' })
  await Promise.resolve()
  const p2 = f.actions.favoriteToday({ trigger: 'manual' })
  release()
  const [r1, r2] = await Promise.all([p1, p2])
  assert.equal(r1.ok, true)
  assert.equal(r1.added, 1)
  assert.equal(r2.ok, false)
  assert.match(r2.error, /还没跑完/)
  assert.equal(f.calls.length, 1)
})

// ───────────────────────── verifyComments ─────────────────────────

function writeCommentSeen(appHome, rows) {
  mkdirSync(join(appHome, 'memory', 'evidence'), { recursive: true })
  writeFileSync(join(appHome, 'memory', 'evidence', 'seen.md'), [
    '## 评论记录（BV | rpid | root（楼中楼才填） | 时间 | 正文前 20 字）',
    '',
    '| BV | rpid | root（楼中楼才填） | 时间 | 正文前 20 字 |',
    '| --- | --- | --- | --- | --- |',
    ...rows,
  ].join('\n'), 'utf8')
}

test('verifyComments：没查到评论可见性时如实报告未知，不声称已核实', async (t) => {
  const A = bv('a')
  const f = makeFixture(t, {
    handlers: { bili_comments: () => ({ bvid: A, count: 0, comments: [] }) },
  })
  writeCommentSeen(f.appHome, [`| ${A} | 317831597441 | 0 | 2026-11-07 | 正文 |`])

  const res = await f.actions.verifyComments({ trigger: 'manual' })
  assert.equal(res.checked.length, 1)
  assert.equal(res.checked[0].rpid, 317831597441)
  assert.equal(res.checked[0].bv, A)
  assert.equal(res.checked[0].visible, null, '列表里没找到只能是未知，不能当成公开可见')
  assert.notEqual(res.checked[0].visible, true)
  assert.equal(res.verified, 0)
  assert.equal(res.unknown, 1)
  assert.equal(res.ok, false, '未知可见性不能算复核成功')
  assert.match(res.text, /没查到/)
  assert.equal(f.calls.length, 1)
  assert.equal(f.calls[0].name, 'bili_comments')
  assert.deepEqual(f.calls[0].args, { bvid: A, num: 100, order: 'time' })
})

test('verifyComments：API 报错或返回畸形结果时可见性未知且失败关闭', async (t) => {
  const A = bv('a')
  const cases = [
    () => { throw new Error('request failed: SESSDATA=secret-verify-cookie') },
    () => ({ bvid: A, comments: [], error: 'risk control -412' }),
    () => null,
    () => ({ unexpected: true }),
  ]
  for (const handler of cases) {
    const f = makeFixture(t, { handlers: { bili_comments: handler } })
    writeCommentSeen(f.appHome, [`| ${A} | 317831597441 | 0 | 2026-11-07 | 正文 |`])
    const res = await f.actions.verifyComments({ trigger: 'manual' })
    assert.equal(res.ok, false)
    assert.equal(res.checked[0].visible, null)
    assert.equal(res.verified, 0)
    assert.equal(res.unknown, 1)
    assert.doesNotMatch(JSON.stringify(res), /secret-verify-cookie/)
  }
})

test('verifyComments：在评论列表中确实找到 rpid 时才标为公开可见，并支持幂等跳过', async (t) => {
  const A = bv('a')
  const f = makeFixture(t, {
    handlers: {
      bili_comments: () => ({
        bvid: A,
        count: 1,
        comments: [{ rpid: 317831597441, like: 7, content: 'hi' }],
      }),
    },
  })
  writeCommentSeen(f.appHome, [`| ${A} | 317831597441 | 0 | 2026-11-07 | 正文 |`])

  const first = await f.actions.verifyComments({ trigger: 'manual' })
  assert.equal(first.ok, true)
  assert.equal(first.checked.length, 1)
  assert.equal(first.checked[0].visible, true)
  assert.equal(first.checked[0].likes, 7)
  assert.equal(first.verified, 1)
  assert.equal(first.unknown, 0)
  assert.match(first.text, /公开可见/)
  assert.equal(f.calls.length, 1)

  const second = await f.actions.verifyComments({ trigger: 'manual' })
  assert.equal(second.ok, true)
  assert.equal(second.checked.length, 0)
  assert.equal(second.skipped, 1)
  assert.equal(f.calls.length, 1, '最近已确认可见的记录不应重复查')
})

test('verifyComments：真实 vendor payload 里 invisible=true 时必须报不公开（不能死代码）', async (t) => {
  const A = bv('a')
  const f = makeFixture(t, {
    handlers: {
      bili_comments: () => ({
        bvid: A,
        count: 1,
        order: 'time',
        comments: [{
          rpid: 317831597441,
          root: 0,
          parent: 0,
          user: 'someone',
          content: '正文',
          like: 2,
          invisible: true,
          reply_count: 0,
          time: 1794000000,
        }],
      }),
    },
  })
  writeCommentSeen(f.appHome, [`| ${A} | 317831597441 | 0 | 2026-11-07 | 正文 |`])
  const res = await f.actions.verifyComments({ trigger: 'manual' })
  assert.equal(res.checked[0].visible, false)
  assert.notEqual(res.checked[0].visible, true)
  assert.equal(res.verified, 0)
  assert.match(res.checked[0].note, /invisible/)
  assert.equal(f.calls[0].args.order, 'time')
})

test('verifyComments：没有评论记录时明确说明，不调用 API', async (t) => {
  const f = makeFixture(t)
  const res = await f.actions.verifyComments({ trigger: 'manual' })
  assert.equal(res.ok, true)
  assert.deepEqual(res.checked, [])
  assert.equal(res.skipped, 0)
  assert.match(res.text, /还没有|没有.*评论|没什么可复核/)
  assert.equal(f.calls.length, 0)
})

test('verifyComments：兼容非表格的评论记录行（parseSeen 语义）', async (t) => {
  const A = bv('a')
  const f = makeFixture(t, {
    handlers: { bili_comments: () => ({ comments: [{ rpid: 123456789, like: 1 }] }) },
  })
  mkdirSync(join(f.appHome, 'memory', 'evidence'), { recursive: true })
  writeFileSync(join(f.appHome, 'memory', 'evidence', 'seen.md'), `- ${A} 123456789 root=0 2026-11-07\n`, 'utf8')
  const res = await f.actions.verifyComments({ trigger: 'manual' })
  assert.equal(res.checked.length, 1)
  assert.equal(res.checked[0].rpid, 123456789)
  assert.equal(res.checked[0].visible, true)
})

test('verifyComments：楼中楼按 root 调时间序接口，并从 top_replies 的 rpid 匹配子回复', async (t) => {
  const A = bv('a')
  const f = makeFixture(t, {
    handlers: {
      bili_comments: (args) => {
        assert.deepEqual(args, { bvid: A, num: 20, order: 'time', root: 444444444 })
        return {
          bvid: A,
          count: 1,
          order: 'time',
          root: 444444444,
          comments: [{
            rpid: 444444444,
            root: 0,
            parent: 0,
            user: 'root-user',
            content: 'root',
            like: 2,
            invisible: false,
            reply_count: 1,
            time: 1794000000,
            top_replies: [{
              rpid: 555555555,
              root: 444444444,
              parent: 444444444,
              user: 'me',
              content: 'sub reply',
              like: 3,
              invisible: false,
              time: 1794000100,
            }],
          }],
        }
      },
    },
  })
  writeCommentSeen(f.appHome, [`| ${A} | 555555555 | 444444444 | 2026-11-07 | 楼中楼 |`])
  const res = await f.actions.verifyComments({ trigger: 'manual' })
  assert.equal(f.calls.length, 1)
  assert.equal(res.checked.length, 1)
  assert.equal(res.checked[0].rpid, 555555555)
  assert.equal(res.checked[0].visible, true)
  assert.equal(res.checked[0].likes, 3)
  assert.equal(res.verified, 1)
})

test('verifyComments：只按 rpid 匹配，不把评论对象里的 id 数字当成 rpid', async (t) => {
  const A = bv('a')
  const f = makeFixture(t, {
    handlers: {
      bili_comments: () => ({
        bvid: A,
        order: 'time',
        comments: [{ id: 317831597441, rpid: 999, invisible: false, like: 1 }],
      }),
    },
  })
  writeCommentSeen(f.appHome, [`| ${A} | 317831597441 | 0 | 2026-11-07 | 正文 |`])
  const res = await f.actions.verifyComments({ trigger: 'manual' })
  assert.equal(res.checked[0].visible, null)
  assert.equal(res.ok, false)
})

test('verifyComments：只读消费已迁移的旧 verify-state.json（7 天内确认可见的跳过）', async (t) => {
  const A = bv('a')
  const f = makeFixture(t, {
    handlers: {
      bili_comments: () => { throw new Error('不应重复查询旧 verify-state 已确认的记录') },
    },
  })
  const legacy = JSON.stringify({
    317831597441: { visible: true, at: TODAY.getTime(), how: '顶层·最新一页', bv: A, likes: 5 },
  }, null, 2)
  mkdirSync(join(f.appHome, 'memory', 'ledger'), { recursive: true })
  writeFileSync(join(f.appHome, 'memory', 'ledger', 'verify-state.json'), legacy, 'utf8')
  writeCommentSeen(f.appHome, [`| ${A} | 317831597441 | 0 | 2026-11-07 | 正文 |`])

  const res = await f.actions.verifyComments({ trigger: 'manual' })
  assert.equal(res.ok, true)
  assert.equal(res.checked.length, 0)
  assert.equal(res.skipped, 1)
  assert.equal(f.calls.length, 0)
  assert.equal(readFileSync(join(f.appHome, 'memory', 'ledger', 'verify-state.json'), 'utf8'), legacy, '旧文件应保持只读不变')
})

test('verifyComments：commentVerify 账本会剪枝到最近 200 条', async (t) => {
  const A = bv('a')
  const f = makeFixture(t, {
    handlers: {
      bili_comments: () => ({
        bvid: A,
        order: 'time',
        comments: [{ rpid: 317831597441, invisible: false, like: 1 }],
      }),
    },
  })
  const seeded = {}
  for (let i = 0; i < 205; i++) {
    seeded[String(100000000 + i)] = { visible: true, at: 0, how: 'old', bv: A, likes: null }
  }
  f.realStore.patchState({ commentVerify: seeded })
  writeCommentSeen(f.appHome, [`| ${A} | 317831597441 | 0 | 2026-11-07 | 正文 |`])

  const res = await f.actions.verifyComments({ trigger: 'manual' })
  assert.equal(res.checked[0].visible, true)
  const stored = f.realStore.readState().commentVerify
  assert.ok(Object.keys(stored).length <= 200)
  assert.ok(stored['317831597441'])
})
