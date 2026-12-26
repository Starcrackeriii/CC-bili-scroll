import assert from 'node:assert/strict'
import test from 'node:test'
import {
  appendTokenUsageToDm,
  formatReportTokenSection,
  normalizeTokenUsage,
} from '../lib/token-usage.mjs'

test('normalizeTokenUsage reads DeepSeek cache hit/miss fields and OpenAI nested cached tokens', () => {
  assert.deepEqual(
    normalizeTokenUsage({
      prompt_tokens: 100,
      completion_tokens: 10,
      total_tokens: 110,
      prompt_cache_hit_tokens: 64,
      prompt_cache_miss_tokens: 36,
    }),
    {
      inputTokens: 100,
      outputTokens: 10,
      totalTokens: 110,
      cacheHitTokens: 64,
      cacheMissTokens: 36,
    },
  )
  assert.deepEqual(
    normalizeTokenUsage({
      prompt_tokens: 50,
      completion_tokens: 5,
      total_tokens: 55,
      prompt_tokens_details: { cached_tokens: 20 },
    }),
    {
      inputTokens: 50,
      outputTokens: 5,
      totalTokens: 55,
      cacheHitTokens: 20,
      cacheMissTokens: 30,
    },
  )
})

test('report and DM coverage show cache hit/miss breakdown when available', () => {
  const usage = {
    inputTokens: 100,
    outputTokens: 10,
    totalTokens: 110,
    cacheHitTokens: 64,
    cacheMissTokens: 36,
  }
  const report = formatReportTokenSection(usage, { ...usage, rounds: 1 })
  assert.match(report, /本轮：输入 100（缓存命中 64 \/ 未命中 36） \/ 输出 10 \/ 合计 110/)
  assert.match(report, /今日累计（1 轮）：输入 100（缓存命中 64 \/ 未命中 36） \/ 输出 10 \/ 合计 110/)
  const dm = appendTokenUsageToDm('今日推荐', usage)
  assert.match(dm, /输入 100（缓存命中 64 \/ 未命中 36） \/ 输出 10 \/ 合计 110/)
})
