/**
 * lib/video-screen.mjs —— 值班轮候选视频的宿主侧硬筛选与综合打分
 * ============================================================================
 * 在 bili_search / bili_recommend 的结果交给模型之前运行：
 *   1. 播放量低于 minPlay（默认 8000）的直接剔除；
 *   2. 标题 / 简介 / UP 名命中卖课、引流、资料包、豆包入门教程等软广特征的剔除；
 *   3. 通过筛选的候选按综合分排序：
 *        播放量 50 + 时效性 25（14 天内线性衰减）+ 时长 15（3–30 分钟最佳）+ 互动 10
 * 结果附带 screening 统计和每条视频的 screen_score / screen_parts，模型只看得到
 * 通过硬筛选的候选。
 */

export const DEFAULT_MIN_PLAY = 8000

export const SCORE_WEIGHTS = Object.freeze({
  play: 50,
  freshness: 25,
  duration: 15,
  engagement: 10,
})

const SOFT_AD_RULES = Object.freeze([
  { id: 'course_sales', re: /卖课|训练营|训练班|付费社群|付费群|会员群|学习群|交流群|内部群|陪跑|私教/ },
  { id: 'lead_gen', re: /加微信|加\s*[vV](?:信|x)?(?![A-Za-z])|私信领取|私信我|评论区领取|免费领取|领取资料|资料包|全套资料|内部资料|电子书/ },
  { id: 'money_bait', re: /副业|变现|月入|日入|躺赚|接单|代做|代写|付费咨询|一对一辅导/ },
  { id: 'beginner_course', re: /零基础|手把手|保姆级|从入门到精通|速成|包教包会/ },
  { id: 'paid_course', re: /实战课|项目实战|开发实战|集训营|系统课|视频课|付费课|入门到实战|全栈集训|从0到1.{0,12}(?:实战|入门)|课程(?:招生|报名|购买|领取|咨询|链接)/ },
  {
    id: 'doubao_tutorial',
    re: /豆包.{0,16}(?:教程|怎么用|玩法|工作流|智能体|变现|副业|入门|零基础|保姆级|模板|指令)|(?:教程|怎么用|玩法).{0,16}豆包/,
  },
  { id: 'paid_promo', re: /恰饭|软广|广告合作|商单|品牌合作/ },
])

const isPlainObject = (value) => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function count(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value)
    if (Number.isFinite(n) && n >= 0) return n
  }
  return 0
}

const clamp = (value, min, max) => Math.max(min, Math.min(max, value))

/** 解析 B站 时长字段（"MM:SS" / "HH:MM:SS" / 秒数）→ 秒；认不出返回 0。 */
export function parseDurationSeconds(value) {
  if (typeof value === 'number') return Number.isFinite(value) && value > 0 ? Math.round(value) : 0
  if (typeof value !== 'string') return 0
  const text = value.trim()
  if (!text) return 0
  if (/^\d+(?:\.\d+)?$/.test(text)) {
    const num = Number(text)
    return Number.isFinite(num) && num > 0 ? Math.round(num) : 0
  }
  if (!/^\d+(?::\d{1,2}){1,2}$/.test(text)) return 0
  const parts = text.split(':').map(Number)
  let seconds = 0
  for (const part of parts) seconds = seconds * 60 + part
  return Number.isFinite(seconds) && seconds > 0 ? seconds : 0
}

/** 判断标题 / 简介 / UP 名是否命中软广或卖课特征。 */
export function detectSoftAd(video) {
  if (!isPlainObject(video)) return { matched: false, reasons: [] }
  const text = [video.title, video.description, video.author]
    .filter((part) => typeof part === 'string' && part.trim())
    .join(' ')
  if (!text) return { matched: false, reasons: [] }
  const reasons = []
  for (const rule of SOFT_AD_RULES) {
    if (rule.re.test(text)) reasons.push(rule.id)
  }
  return { matched: reasons.length > 0, reasons }
}

function durationScore(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return 8
  if (seconds < 60) return 5
  if (seconds < 180) return 10
  if (seconds <= 1800) return 15
  if (seconds <= 3600) return 10
  return 6
}

function scoreParts(video, { nowMs, minPlay }) {
  const play = count(video.play)
  const base = Math.max(1, minPlay > 0 ? minPlay : 1)
  const ratio = Math.max(1, play / base)
  const playSpan = Math.max(1, Math.log10(1_000_000 / base))
  const playScore = clamp(Math.log10(ratio) / playSpan, 0, 1) * SCORE_WEIGHTS.play

  const pubdate = count(video.pubdate)
  let ageDays = null
  let freshnessScore = SCORE_WEIGHTS.freshness * 0.4
  if (pubdate > 0) {
    ageDays = Math.max(0, (nowMs - pubdate * 1000) / 86_400_000)
    freshnessScore = clamp(1 - ageDays / 14, 0, 1) * SCORE_WEIGHTS.freshness
  }

  const durationSec = parseDurationSeconds(video.duration)
  const duration = durationScore(durationSec)

  const engagementRaw = count(video.like) + count(video.review) + count(video.danmaku)
  const engagement = clamp(Math.log10(1 + engagementRaw) / 3.5, 0, 1) * SCORE_WEIGHTS.engagement

  const score = Math.round((playScore + freshnessScore + duration + engagement) * 10) / 10
  return {
    score,
    ageDays: ageDays === null ? null : Math.round(ageDays * 100) / 100,
    durationSec,
    parts: {
      play: Math.round(playScore * 10) / 10,
      freshness: Math.round(freshnessScore * 10) / 10,
      duration,
      engagement: Math.round(engagement * 10) / 10,
    },
  }
}

/** 对搜索/推荐工具返回的 payload 做硬筛选 + 打分排序。 */
export function screenVideoList(payload, { minPlay = DEFAULT_MIN_PLAY, now = Date.now() } = {}) {
  if (!isPlainObject(payload) || !Array.isArray(payload.videos)) return payload
  const floor = Math.max(0, Math.floor(Number(minPlay) || 0))
  const nowRaw = now instanceof Date ? now.getTime() : Number(now)
  const nowMs = Number.isFinite(nowRaw) ? nowRaw : Date.now()
  const kept = []
  let droppedPlay = 0
  let droppedSoftAd = 0
  for (const video of payload.videos) {
    if (!isPlainObject(video)) continue
    const ad = detectSoftAd(video)
    if (ad.matched) {
      droppedSoftAd++
      continue
    }
    if (count(video.play) < floor) {
      droppedPlay++
      continue
    }
    const scored = scoreParts(video, { nowMs, minPlay: floor })
    kept.push({
      ...video,
      duration_sec: scored.durationSec,
      age_days: scored.ageDays,
      screen_score: scored.score,
      screen_parts: scored.parts,
    })
  }
  kept.sort((a, b) => (
    (b.screen_score - a.screen_score)
    || (count(b.play) - count(a.play))
    || (count(b.pubdate) - count(a.pubdate))
  ))
  return {
    ...payload,
    videos: kept,
    screening: {
      min_play: floor,
      total: payload.videos.length,
      kept: kept.length,
      dropped_play: droppedPlay,
      dropped_soft_ad: droppedSoftAd,
      scoring: `播放 ${SCORE_WEIGHTS.play} + 时效 ${SCORE_WEIGHTS.freshness} + 时长 ${SCORE_WEIGHTS.duration} + 互动 ${SCORE_WEIGHTS.engagement}`,
    },
    screening_hint: kept.length > 0
      ? '已按宿主硬筛选剔除低播放/软广并计算 screen_score；请按返回顺序优先细看，不要试图挑回被剔除的视频。'
      : '硬筛选后没有候选：可以换关键词、翻下一页或换排序重新搜索；不要绕过筛选。',
  }
}
