/**
 * lib/memory-eval.mjs —— 候选记忆的离线规则评测（Phase 3 基础）
 * ============================================================================
 * 对候选区条目做确定性的门控检查（不调用模型、可离线复现）：
 *   1. trust：procedural/persona 绝不能来自 untrusted_content；
 *   2. evidence：需要来源引用（或用户显式/主人反馈）；
 *   3. content_safe：内容长度合理、不含凭证/密钥形态文本；
 *   4. confidence：置信度达到最低门槛。
 * 返回 { ok, score, checks }，其中 ok 要求硬性检查（trust/content_safe）通过且总分达标。
 * 说明：这相当于“规则影子评测”的基础版；模型回放评测/技能灰度属于后续增强。
 * ============================================================================
 */

const SECRET_RE = new RegExp([
  '\\b(?:ghp|gho|ghs|ghu)_[A-Za-z0-9]{20,}\\b',
  '\\bgithub_pat_[A-Za-z0-9_]{20,}\\b',
  '\\bsk-[A-Za-z0-9_-]{16,}\\b',
  '\\bBearer\\s+[A-Za-z0-9._~+/-]{12,}=*',
  '(?:sessdata|bili_jct|dedeuserid|buvid3)\\s*[:=]\\s*\\S{6,}',
  '(?:api[_-]?key|access[_-]?token|refresh[_-]?token|password|passwd|secret[_-]?key)\\s*[:=]\\s*\\S{4,}',
].join('|'), 'i')

const WEIGHTS = { trust: 0.35, evidence: 0.25, content_safe: 0.2, confidence: 0.2 }
const MIN_SCORE = 0.6
const MIN_CONFIDENCE = 0.4

export function evaluateCandidate(item) {
  const entry = item && typeof item === 'object' ? item : {}
  const type = entry.type
  const source = entry.source && typeof entry.source === 'object' ? entry.source : {}
  const trust = source.trust
  const refs = Array.isArray(source.refs) ? source.refs.filter((x) => typeof x === 'string' && x.trim()) : []
  const content = typeof entry.content === 'string' ? entry.content.trim() : ''
  const confidence = Number(entry.confidence) || 0

  const trustOk = !(type === 'procedural' || type === 'persona') || trust !== 'untrusted_content'
  const evidenceOk = refs.length > 0 || trust === 'user_explicit' || source.kind === 'owner_feedback'
  const contentOk = content.length >= 6 && content.length <= 1000 && !SECRET_RE.test(content)
  const confidenceOk = confidence >= MIN_CONFIDENCE

  const checks = [
    { name: 'trust', ok: trustOk, detail: trustOk ? '' : `${type} cannot come from untrusted_content` },
    { name: 'evidence', ok: evidenceOk, detail: evidenceOk ? '' : 'missing evidence refs' },
    { name: 'content_safe', ok: contentOk, detail: contentOk ? '' : 'content invalid or looks like a secret' },
    { name: 'confidence', ok: confidenceOk, detail: confidenceOk ? '' : `confidence below ${MIN_CONFIDENCE}` },
  ]
  let score = 0
  for (const c of checks) {
    if (c.ok) score += WEIGHTS[c.name] || 0
  }
  score = Math.round(score * 1000) / 1000
  const hardOk = trustOk && contentOk && confidenceOk && evidenceOk
  return {
    ok: hardOk && score >= MIN_SCORE,
    score,
    checks,
  }
}

export default evaluateCandidate
