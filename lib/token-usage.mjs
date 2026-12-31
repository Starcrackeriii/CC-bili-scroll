/**
 * lib/token-usage.mjs —— 每轮 Token 消耗的归一化与展示格式
 * ============================================================================
 * 数据来源：Agent Core 返回的 usage（inputTokens / outputTokens / totalTokens）。
 * 只在宿主侧使用：追加到日报末尾、附在私信正文末尾、写入 state.json 的日累计；
 * 不进入模型提示词，也不接受模型自行估算的数字。
 */

const MAX_DM_CHARS = 500

const isPlainObject = (value) => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function count(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0
}

/** 归一化 usage；没有可用 usage 对象时返回 null。 */
export function normalizeTokenUsage(raw) {
  if (!isPlainObject(raw)) return null
  const inputTokens = count(raw.inputTokens ?? raw.input_tokens ?? raw.prompt_tokens)
  const outputTokens = count(raw.outputTokens ?? raw.output_tokens ?? raw.completion_tokens)
  const rawTotal = raw.totalTokens ?? raw.total_tokens
  const totalTokens = typeof rawTotal === 'number' && Number.isFinite(rawTotal) && rawTotal >= 0
    ? rawTotal
    : inputTokens + outputTokens
  const out = { inputTokens, outputTokens, totalTokens }
  const promptDetails = isPlainObject(raw.prompt_tokens_details)
    ? raw.prompt_tokens_details
    : (isPlainObject(raw.input_tokens_details) ? raw.input_tokens_details : null)
  const optionalCount = (value) => (
    typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
  )
  const cacheHitRaw = optionalCount(
    raw.cacheHitTokens
      ?? raw.cache_hit_tokens
      ?? raw.prompt_cache_hit_tokens
      ?? raw.cachedTokens
      ?? raw.cached_tokens
      ?? promptDetails?.cached_tokens,
  )
  const cacheMissRaw = optionalCount(
    raw.cacheMissTokens ?? raw.cache_miss_tokens ?? raw.prompt_cache_miss_tokens,
  )
  if (cacheHitRaw !== null || cacheMissRaw !== null) {
    out.cacheHitTokens = cacheHitRaw !== null ? cacheHitRaw : Math.max(0, inputTokens - (cacheMissRaw ?? 0))
    out.cacheMissTokens = cacheMissRaw !== null ? cacheMissRaw : Math.max(0, inputTokens - out.cacheHitTokens)
  }
  return out
}

function formatCounts(usage) {
  const u = normalizeTokenUsage(usage) || { inputTokens: 0, outputTokens: 0, totalTokens: 0 }
  if (u.cacheHitTokens !== undefined || u.cacheMissTokens !== undefined) {
    const hit = u.cacheHitTokens ?? 0
    const miss = u.cacheMissTokens ?? Math.max(0, u.inputTokens - hit)
    return `输入 ${u.inputTokens}（缓存命中 ${hit} / 未命中 ${miss}） / 输出 ${u.outputTokens} / 合计 ${u.totalTokens}`
  }
  return `输入 ${u.inputTokens} / 输出 ${u.outputTokens} / 合计 ${u.totalTokens}`
}

/** 追加到日报的 Token 消耗小节。 */
export function formatReportTokenSection(roundUsage, dailyUsage = null, { memoryUsage = null } = {}) {
  const lines = ['## Token 消耗', `- 本轮：${formatCounts(roundUsage)}`]
  const memory = normalizeTokenUsage(memoryUsage)
  if (memory) lines.push(`- 其中记忆反思提取：${formatCounts(memory)}`)
  const daily = normalizeTokenUsage(dailyUsage)
  const rounds = Math.max(0, Math.floor(Number(dailyUsage?.rounds) || 0))
  if (daily && rounds > 0) {
    lines.push(`- 今日累计（${rounds} 轮）：${formatCounts(daily)}`)
  }
  return lines.join('\n')
}

/** 私信正文末尾附带的 Token 消耗行；总长超过 500 字时截短正文，不丢统计行。 */
export function appendTokenUsageToDm(text, usage, { maxChars = MAX_DM_CHARS } = {}) {
  const base = typeof text === 'string' ? text : ''
  if (!normalizeTokenUsage(usage)) return base
  const suffix = `\n\nToken 消耗：${formatCounts(usage)}`
  if (base.length + suffix.length <= maxChars) return base + suffix
  const room = Math.max(0, maxChars - suffix.length - 1)
  return `${base.slice(0, room).trimEnd()}…${suffix}`
}
