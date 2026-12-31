// node --test test/up-query.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { normalizeUpQuery, queryUp, followUp } from '../lib/up-query.mjs'

function fakeCore({ users = [], info = {}, videosByOrder = {} } = {}) {
  const calls = []
  return {
    calls,
    async call(name, args) {
      calls.push({ name, args })
      if (name === 'bili_search_user') {
        const kw = String(args.keyword || '')
        return { ok: true, keyword: kw, users: users.filter((u) => u.name.includes(kw) || kw.includes(u.name)).length ? users.filter((u) => u.name.includes(kw) || kw.includes(u.name)) : users }
      }
      if (name === 'bili_user_info') return info
      if (name === 'bili_user_videos') return { ok: true, uid: args.uid, videos: videosByOrder[args.order] || [] }
      return { ok: true }
    },
  }
}

const NOW = Date.parse('2026-12-31T12:00:00.000Z')
const day = 86400

test('normalizeUpQuery strips natural language wrappers', () => {
  assert.equal(normalizeUpQuery('查一下UP主何同学最近视频'), '何同学')
  assert.equal(normalizeUpQuery('帮我搜一下 何同学 的投稿'), '何同学')
  assert.equal(normalizeUpQuery('UP主：老师好我叫何同学'), '老师好我叫何同学')
  assert.equal(normalizeUpQuery('关注一下 UP主何同学'), '何同学')
  assert.equal(normalizeUpQuery('取关 UP主 何同学 的视频'), '何同学')
  assert.equal(normalizeUpQuery('何同学'), '何同学')
  assert.equal(normalizeUpQuery('   '), '')
})

test('queryUp resolves natural language to UP and ranks candidates by play + recency', async () => {
  const core = fakeCore({
    users: [
      { uid: 1, name: '路人甲', fans: 999999, videos: 10, level: 5 },
      { uid: 163637592, name: '老师好我叫何同学', fans: 13000000, videos: 102, level: 6 },
      { uid: 2, name: '何同学小号', fans: 100, videos: 1, level: 2 },
    ],
    info: { uid: 163637592, name: '老师好我叫何同学', sign: 'hi', fans: 13000000, following: 5, level: 6, videos: 102 },
    videosByOrder: {
      pubdate: [
        { bvid: 'BV1newnewnew1', title: '新视频但播放一般', author: '老师好我叫何同学', play: 50000, comment: 10, created: Math.floor((NOW - 2 * day) / 1000), duration: '05:00' },
        { bvid: 'BV1oldoldold1', title: '老爆款', author: '老师好我叫何同学', play: 5000000, comment: 1000, created: Math.floor((NOW - 400 * day) / 1000), duration: '10:00' },
      ],
      click: [
        { bvid: 'BV1oldoldold1', title: '老爆款', author: '老师好我叫何同学', play: 5000000, comment: 1000, created: Math.floor((NOW - 400 * day) / 1000), duration: '10:00' },
        { bvid: 'BV1burstburst1', title: '近期爆款', author: '老师好我叫何同学', play: 1000000, comment: 500, created: Math.floor((NOW - 30 * day) / 1000), duration: '08:00' },
      ],
    },
  })
  const res = await queryUp({ bilibiliCore: core, query: '查一下UP主何同学最近的视频', limit: 2, nowMs: NOW })
  assert.equal(res.ok, true)
  assert.equal(res.resolved_by, 'query')
  assert.equal(res.query, '何同学')
  assert.equal(res.up.uid, 163637592)
  assert.equal(res.up.name, '老师好我叫何同学')
  assert.equal(res.total_fetched, 3)
  assert.equal(res.candidates.length, 2)
  // 播放 log 归一化 + 时效半衰期：近期爆款应排第一
  assert.equal(res.candidates[0].bvid, 'BV1burstburst1')
  assert.ok(res.candidates[0].candidate_score > res.candidates[1].candidate_score)
  assert.ok(res.candidates[0].score_parts.recency > res.candidates[1].score_parts.recency)
  // 去重：同一 bvid 只出现一次
  assert.equal(new Set(res.candidates.map((v) => v.bvid)).size, res.candidates.length)
  // 发起了两次 user_videos 查询（pubdate + click）与一次用户搜索
  assert.equal(core.calls.filter((c) => c.name === 'bili_user_videos').length, 2)
  assert.equal(core.calls.filter((c) => c.name === 'bili_search_user').length, 1)
  assert.ok(res.up_candidates.length >= 1)
  assert.equal(res.up_candidates[0].uid, 163637592)
})

test('queryUp with uid skips user search and respects limit/keyword', async () => {
  const core = fakeCore({
    info: { uid: 42, name: '某UP', fans: 1000, following: 1, level: 4 },
    videosByOrder: {
      pubdate: [
        { bvid: 'BV1aaaaaaaaa', title: 'A', author: '某UP', play: 100, created: Math.floor((NOW - day) / 1000) },
        { bvid: 'BV1bbbbbbbbb', title: 'B', author: '某UP', play: 200, created: Math.floor((NOW - 100 * day) / 1000) },
      ],
      click: [],
    },
  })
  const res = await queryUp({ bilibiliCore: core, uid: 42, limit: 99, keyword: '测试', nowMs: NOW })
  assert.equal(res.ok, true)
  assert.equal(res.resolved_by, 'uid')
  assert.equal(res.limit, 20)
  assert.equal(res.candidates.length, 2)
  assert.equal(res.keyword, '测试')
  assert.equal(core.calls.some((c) => c.name === 'bili_search_user'), false)
  const videoCalls = core.calls.filter((c) => c.name === 'bili_user_videos')
  assert.ok(videoCalls.every((c) => c.args.keyword === '测试' && c.args.uid === 42))
})

test('queryUp fails clearly for missing target / no matched user / core errors', async () => {
  assert.equal((await queryUp({ bilibiliCore: fakeCore(), query: '  ' })).ok, false)
  const none = await queryUp({ bilibiliCore: fakeCore({ users: [] }), query: '不存在的人' })
  assert.equal(none.ok, false)
  assert.match(none.error, /未找到/)
  const broken = { async call() { throw new Error('network down') } }
  const err = await queryUp({ bilibiliCore: broken, query: '测试' })
  assert.equal(err.ok, false)
})


test('followUp resolves uid/query and calls bili_follow_user with follow/unfollow', async () => {
  const calls = []
  const core = {
    async call(name, args) {
      calls.push({ name, args })
      if (name === 'bili_search_user') {
        return { ok: true, users: [{ uid: 163637592, name: '老师好我叫何同学', fans: 13000000, videos: 102, level: 6 }] }
      }
      if (name === 'bili_user_info') return { ok: true, uid: args.uid, name: '老师好我叫何同学', fans: 13000000 }
      if (name === 'bili_follow_user') return { ok: true, uid: args.uid, action: args.action }
      return { ok: true }
    },
  }
  const byUid = await followUp({ bilibiliCore: core, uid: 163637592 })
  assert.equal(byUid.ok, true)
  assert.equal(byUid.action, 'follow')
  assert.equal(byUid.resolved_by, 'uid')
  assert.deepEqual(calls.find((c) => c.name === 'bili_follow_user').args, { uid: 163637592, action: 'follow' })
  assert.equal(calls.some((c) => c.name === 'bili_search_user'), false)

  calls.length = 0
  const byQuery = await followUp({ bilibiliCore: core, query: '关注一下 UP主何同学', unfollow: true })
  assert.equal(byQuery.ok, true)
  assert.equal(byQuery.action, 'unfollow')
  assert.equal(byQuery.resolved_by, 'query')
  assert.equal(byQuery.up.uid, 163637592)
  assert.equal(byQuery.up.name, '老师好我叫何同学')
  assert.equal(byQuery.query, '何同学')
  assert.deepEqual(calls.find((c) => c.name === 'bili_follow_user').args, { uid: 163637592, action: 'unfollow' })
  assert.equal(calls.filter((c) => c.name === 'bili_user_info').length, 1)

  const failedCore = { async call(name) { if (name === 'bili_follow_user') return { ok: false, error: '风控' }; return { ok: true } } }
  const failed = await followUp({ bilibiliCore: failedCore, uid: 42 })
  assert.equal(failed.ok, false)
  assert.match(failed.error, /风控/)

  const emptyQuery = await followUp({ bilibiliCore: core, query: '  ' })
  assert.equal(emptyQuery.ok, false)
  const noUser = await followUp({ bilibiliCore: { async call(name) { if (name === 'bili_search_user') return { ok: true, users: [] }; return { ok: true } } }, query: '没有的人' })
  assert.equal(noUser.ok, false)
})
