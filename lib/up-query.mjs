/**
 * lib/up-query.mjs —— 按 UID 或自然语言查询 UP 主 + 候选视频排序
 * ============================================================================
 * 流程：
 *   1. 有 uid 直接用；否则把自然语言 query 清洗成关键词，调核心 `bili_search_user`
 *      搜索用户并按「名称精确匹配 > 名称包含 > 粉丝数」选出最佳 UP；
 *   2. 调 `bili_user_info` 取 UP 资料（失败时退回搜索结果的字段）；
 *   3. 调 `bili_user_videos` 取「最新 50」+「播放最高 50」两页并合并去重；
 *   4. 候选视频综合打分（默认 0.65×播放量 + 0.35×时效性，播放取 log 归一化，
 *      时效按 180 天半衰期衰减），返回前 limit 个候选。
 *
 * 只读：只调用 B站读接口，不写任何状态。
 * ============================================================================
 */

const MAX_LIMIT = 20
const DEFAULT_LIMIT = 5

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function parseCoreJson(value) {
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value)
      return isPlainObject(parsed) ? parsed : { raw: value }
    } catch { return { raw: value } }
  }
  return isPlainObject(value) ? value : {}
}

/** 把「查一下 UP主何同学最近的视频」这类自然语言清洗成搜索关键词。 */
export function normalizeUpQuery(raw) {
  let text = String(raw || '').trim()
  if (!text) return ''
  const original = text
  text = text.replace(/^(?:请|麻烦)?(?:帮我|帮忙)?(?:取消关注|关注一下|关注|取关|订阅一下|订阅|查一下|查询|查查|查一查|搜索一下|搜索|搜一下|搜搜|找一下|找找|看看|查|搜|找)\s*/, '')
  text = text.replace(/^(?:up主|UP主|up|UP|博主|作者)\s*[:：]?\s*/, '')
  text = text.replace(/\s*(?:这个|的)?(?:up主|UP主|up|UP|博主)\s*(?:最近|最新)?\s*(?:的)?(?:投稿|视频|作品)?\s*$/, '')
  text = text.replace(/\s*(?:最近|最新)?\s*(?:的)?(?:投稿|视频|作品)\s*$/, '')
  text = text.replace(/^[“"'《]+|[”"'》]+$/g, '').trim()
  return text || original
}

function scoreVideo(video, nowSec) {
  const play = Math.max(0, Number(video.play) || 0)
  const pub = Math.max(0, Number(video.pubdate ?? video.created) || 0)
  const ageDays = pub > 0 ? Math.max(0, (nowSec - pub) / 86400) : null
  const playNorm = Math.log10(1 + play) / Math.log10(1_000_000) // 0..~1
  const recency = ageDays === null ? 0.5 : Math.pow(0.5, ageDays / 180)
  const playScore = Math.max(0, Math.min(1, playNorm))
  const score = Math.round((playScore * 0.65 + recency * 0.35) * 1000) / 10 // 0..100, 1 decimal
  return {
    score,
    parts: {
      play: Math.round(playScore * 1000) / 1000,
      recency: Math.round(recency * 1000) / 1000,
      age_days: ageDays === null ? null : Math.round(ageDays * 10) / 10,
    },
  }
}

/**
 * @param {object} options
 * @param {{ call?: Function }} options.bilibiliCore
 * @param {number} [options.uid]
 * @param {string} [options.query]
 * @param {number} [options.limit]
 * @param {string} [options.keyword]
 * @param {number} [options.nowMs]
 */
export async function queryUp({
  bilibiliCore,
  uid,
  query,
  limit = DEFAULT_LIMIT,
  keyword = '',
  nowMs = Date.now(),
} = {}) {
  if (!bilibiliCore || typeof bilibiliCore.call !== 'function') {
    return { ok: false, error: 'bilibiliCore is not available' }
  }
  const lim = Math.max(1, Math.min(MAX_LIMIT, Math.floor(Number(limit) || DEFAULT_LIMIT)))
  let targetUid = Number.isSafeInteger(Number(uid)) && Number(uid) > 0 ? Number(uid) : 0
  let resolvedBy = 'uid'
  let upCandidates = []
  let normalizedQuery = ''
  let up = null

  if (!targetUid) {
    normalizedQuery = normalizeUpQuery(query)
    if (!normalizedQuery) return { ok: false, error: '需要提供 uid 或查询关键词' }
    let searchRes
    try {
      searchRes = parseCoreJson(await bilibiliCore.call('bili_search_user', { keyword: normalizedQuery, num: 10 }))
    } catch (error) {
      return { ok: false, error: `搜索 UP 主失败：${String(error?.message || error).slice(0, 200)}` }
    }
    if (searchRes.ok === false) return { ok: false, error: searchRes.error || '搜索 UP 主失败' }
    const users = (Array.isArray(searchRes.users) ? searchRes.users : [])
      .filter((u) => isPlainObject(u) && Number(u.uid) > 0)
    if (!users.length) return { ok: false, error: `未找到与「${normalizedQuery}」匹配的 UP 主` }
    const q = normalizedQuery.toLowerCase()
    const ranked = users.slice().sort((a, b) => {
      const score = (u) => {
        const name = String(u.name || '').toLowerCase()
        const exact = name === q ? 1e12 : 0
        const contains = name.includes(q) ? 1e9 : 0
        return exact + contains + (Number(u.fans) || 0)
      }
      return score(b) - score(a)
    })
    upCandidates = ranked.slice(0, 5).map((u) => ({
      uid: u.uid, name: u.name || '', fans: u.fans || 0, videos: u.videos || 0,
    }))
    const best = ranked[0]
    targetUid = best.uid
    resolvedBy = 'query'
    up = {
      uid: best.uid,
      name: best.name || '',
      sign: best.sign || '',
      fans: best.fans || 0,
      videos: best.videos || 0,
      level: best.level || 0,
    }
  }

  // UP 资料（失败不致命，用搜索结果兜底）
  try {
    const info = parseCoreJson(await bilibiliCore.call('bili_user_info', { uid: targetUid }))
    if (isPlainObject(info) && info.ok !== false) {
      up = {
        uid: targetUid,
        name: info.name || (up && up.name) || '',
        sign: info.sign || '',
        fans: info.fans ?? (up && up.fans) ?? 0,
        following: info.following ?? null,
        level: info.level ?? (up && up.level) ?? 0,
        videos: (up && up.videos) || null,
        archive_view: info.archive_view ?? null,
        likes: info.likes ?? null,
        is_senior_member: info.is_senior_member ?? null,
      }
    }
  } catch { /* 用已有 up 信息 */ }

  // 取两路：最新 UP 视频 + 播放最高 UP 视频，合并去重
  const byBvid = new Map()
  let fetchedOk = 0
  let lastError = ''
  for (const order of ['pubdate', 'click']) {
    try {
      const payload = parseCoreJson(await bilibiliCore.call('bili_user_videos', {
        uid: targetUid, pn: 1, ps: 50, order, keyword: keyword || '',
      }))
      if (payload.ok === false) { lastError = payload.error || '取用户视频失败'; continue }
      fetchedOk++
      for (const v of (Array.isArray(payload.videos) ? payload.videos : [])) {
        if (!isPlainObject(v) || !v.bvid) continue
        const prev = byBvid.get(v.bvid)
        if (!prev || (Number(v.play) || 0) > (Number(prev.play) || 0)) byBvid.set(v.bvid, v)
      }
    } catch (error) {
      lastError = String(error?.message || error).slice(0, 200)
    }
  }
  if (!fetchedOk && lastError) return { ok: false, error: lastError }

  const nowSec = Math.floor(nowMs / 1000)
  const scored = []
  for (const v of byBvid.values()) {
    const s = scoreVideo(v, nowSec)
    scored.push({
      bvid: String(v.bvid),
      title: String(v.title || ''),
      author: String(v.author || (up && up.name) || ''),
      play: Number(v.play) || 0,
      comment: Number(v.comment) || 0,
      pubdate: Number(v.pubdate ?? v.created) || 0,
      duration: v.duration ?? v.length ?? '',
      description: String(v.description || '').slice(0, 200),
      url: `https://www.bilibili.com/video/${v.bvid}`,
      candidate_score: s.score,
      score_parts: s.parts,
    })
  }
  scored.sort((a, b) => b.candidate_score - a.candidate_score || b.play - a.play || b.pubdate - a.pubdate)
  const candidates = scored.slice(0, lim)

  return {
    ok: true,
    resolved_by: resolvedBy,
    ...(resolvedBy === 'query' ? { query: normalizedQuery, up_candidates: upCandidates } : {}),
    up: up || { uid: targetUid },
    total_fetched: scored.length,
    limit: lim,
    ...(keyword ? { keyword } : {}),
    score_formula: 'candidate_score = 0.65 * log10(1+play)/log10(1e6) + 0.35 * 0.5^(age_days/180), ×100',
    candidates,
  }
}

export default queryUp


/**
 * 关注 / 取关 UP 主：支持 uid 或自然语言 query（与 queryUp 相同的解析规则）。
 * @param {object} options
 * @param {{ call?: Function }} options.bilibiliCore
 * @param {number} [options.uid]
 * @param {string} [options.query]
 * @param {boolean} [options.unfollow] true=取关，默认 false=关注
 */
export async function followUp({ bilibiliCore, uid, query, unfollow = false } = {}) {
  if (!bilibiliCore || typeof bilibiliCore.call !== 'function') {
    return { ok: false, error: 'bilibiliCore is not available' }
  }
  let targetUid = Number.isSafeInteger(Number(uid)) && Number(uid) > 0 ? Number(uid) : 0
  let resolvedBy = 'uid'
  let normalizedQuery = ''
  let upCandidates = []
  let up = null
  if (!targetUid) {
    normalizedQuery = normalizeUpQuery(query)
    if (!normalizedQuery) return { ok: false, error: '需要提供 uid 或查询关键词' }
    let searchRes
    try {
      searchRes = parseCoreJson(await bilibiliCore.call('bili_search_user', { keyword: normalizedQuery, num: 10 }))
    } catch (error) {
      return { ok: false, error: `搜索 UP 主失败：${String(error?.message || error).slice(0, 200)}` }
    }
    if (searchRes.ok === false) return { ok: false, error: searchRes.error || '搜索 UP 主失败' }
    const users = (Array.isArray(searchRes.users) ? searchRes.users : [])
      .filter((u) => isPlainObject(u) && Number(u.uid) > 0)
    if (!users.length) return { ok: false, error: `未找到与「${normalizedQuery}」匹配的 UP 主` }
    const q = normalizedQuery.toLowerCase()
    const ranked = users.slice().sort((a, b) => {
      const score = (u) => {
        const name = String(u.name || '').toLowerCase()
        return (name === q ? 1e12 : 0) + (name.includes(q) ? 1e9 : 0) + (Number(u.fans) || 0)
      }
      return score(b) - score(a)
    })
    upCandidates = ranked.slice(0, 5).map((u) => ({
      uid: u.uid, name: u.name || '', fans: u.fans || 0, videos: u.videos || 0,
    }))
    const best = ranked[0]
    targetUid = best.uid
    resolvedBy = 'query'
    up = {
      uid: best.uid,
      name: best.name || '',
      sign: best.sign || '',
      fans: best.fans || 0,
      videos: best.videos || 0,
      level: best.level || 0,
    }
  }

  try {
    const info = parseCoreJson(await bilibiliCore.call('bili_user_info', { uid: targetUid }))
    if (isPlainObject(info) && info.ok !== false) {
      up = {
        uid: targetUid,
        name: info.name || (up && up.name) || '',
        sign: info.sign || '',
        fans: info.fans ?? (up && up.fans) ?? 0,
        following: info.following ?? null,
        level: info.level ?? (up && up.level) ?? 0,
        videos: (up && up.videos) || null,
      }
    }
  } catch { /* 忽略资料获取失败 */ }

  const action = unfollow === true ? 'unfollow' : 'follow'
  let result
  try {
    result = parseCoreJson(await bilibiliCore.call('bili_follow_user', { uid: targetUid, action }))
  } catch (error) {
    return { ok: false, error: `关注操作失败：${String(error?.message || error).slice(0, 200)}` }
  }
  if (result.ok === false) return { ok: false, error: result.error || '关注操作失败' }

  return {
    ok: true,
    action,
    resolved_by: resolvedBy,
    ...(resolvedBy === 'query' ? { query: normalizedQuery, up_candidates: upCandidates } : {}),
    up: up || { uid: targetUid },
  }
}
