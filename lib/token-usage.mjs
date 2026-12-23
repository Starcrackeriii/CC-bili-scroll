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
  return { inputTokens, outputTokens, totalTokens }
}

function formatCounts(usage) {
  const u = normalizeTokenUsage(usage) || { inputTokens: 0, outputTokens: 0, totalTokens: 0 }
  return `输入 ${u.inputTokens} / 输出 ${u.outputTokens} / 合计 ${u.totalTokens}`
}

/** 追加到日报的 Token 消耗小节。 */
export function formatReportTokenSection(roundUsage, dailyUsage = null) {
  const lines = ['## Token 消耗', `- 本轮：${formatCounts(roundUsage)}`]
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
