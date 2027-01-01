// node --test test/memory-reflector.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createMemoryStore } from '../lib/memory-store.mjs'
import { createMemoryReflector } from '../lib/memory-reflector.mjs'
import { evaluateCandidate } from '../lib/memory-eval.mjs'

function tempHome(t) {
  const dir = mkdtempSync(join(tmpdir(), 'bili-memory-reflector-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function fakeProvider(content) {
  const calls = []
  return {
    calls,
    async complete({ messages }) {
      calls.push(messages)
      return { assistantMessage: content, toolCalls: [], usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } }
    },
  }
}

const enabledConfig = { get: () => ({ memoryEnabled: true, memoryReflectEnabled: true }) }

test('reflect: model JSON auto-updates semantic/procedural/persona memory with safety rules', async (t) => {
  const home = tempHome(t)
  const store = createMemoryStore({ appHome: home })
  store.recordEvent({ kind: 'duty_round', summary: '值班轮 completed：挑了 2 条', tags: ['duty_round', 'completed'], refs: ['task:t1'] })
  const modelOutput = '```json\n' + JSON.stringify({
    candidates: [
      { type: 'semantic', content: '某 UP 主主要做 AI Infra 评测', tags: ['AI Infra'], entities: ['UP:某某'], confidence: 0.62, importance: 6, source_refs: ['bvid:BV1aaaaaaaaa'] },
      { type: 'procedural', content: '评论时应引用视频中的具体细节', tags: ['评论'], confidence: 0.6, importance: 7, source_refs: ['task:t1'] },
      { type: 'persona', content: '表达上更简洁一点，少用空泛形容词', confidence: 0.55, importance: 6, source_refs: ['task:t1'] },
      { type: 'semantic', content: '模型可能记住的凭证 SESSDATA=abcdef1234567890', confidence: 0.9 },
      { type: 'user', content: '不合法类型', confidence: 0.9 },
      { type: 'semantic', content: 'x', confidence: 0.9 },
    ],
  }) + '\n```'
  const provider = fakeProvider(modelOutput)
  const reflector = createMemoryReflector({ memoryStore: store, provider, configStore: enabledConfig })

  const res = await reflector.reflect({ reportText: '### BV1aaaaaaaaa\n值得看：...', force: true })
  assert.equal(res.ok, true)
  assert.equal(res.skipped, false)
  assert.equal(res.candidates, 3)
  assert.equal(provider.calls.length, 1)
  assert.ok(provider.calls[0][1].content.includes('不可信数据'))

  assert.equal(store.listCandidates({}).count, 0)
  const stored = store.listAll({ types: ['semantic', 'procedural', 'persona'], includeCandidates: false, includeInactive: false })
    .filter((item) => item.source?.kind === 'reflection')
  assert.equal(stored.length, 3)
  const semantic = stored.find((x) => x.type === 'semantic')
  const procedural = stored.find((x) => x.type === 'procedural')
  const persona = stored.find((x) => x.type === 'persona')
  assert.ok(semantic && procedural && persona)
  assert.equal(semantic.source.trust, 'untrusted_content')
  assert.equal(procedural.source.trust, 'derived_observation')
  assert.equal(persona.source.trust, 'derived_observation')
  assert.ok(stored.every((x) => x.status === 'active'))
  assert.ok(Array.isArray(res.created) && res.created.every((x) => x.evaluation && x.evaluation.ok === true))
  assert.ok(res.created.every((x) => x.status === 'active'))
  assert.ok(procedural.source.refs.includes('task:t1'))

  // 自动生效后可直接检索
  assert.ok(store.search('AI Infra', { types: ['semantic'] }).count >= 1)
  assert.ok(store.search('评论时应引用', { types: ['procedural'] }).count >= 1)
  // 第二轮无新输入/冷却
  const again = await reflector.reflect({ force: false })
  assert.equal(again.skipped, true)
})

test('reflect: skips safely when provider unavailable / memory disabled / cooldown', async (t) => {
  const home = tempHome(t)
  const store = createMemoryStore({ appHome: home })
  const noProvider = createMemoryReflector({ memoryStore: store, provider: null, configStore: enabledConfig })
  assert.deepEqual(
    { skipped: (await noProvider.reflect()).skipped, reason: (await noProvider.reflect()).reason },
    { skipped: true, reason: 'provider_unavailable' },
  )

  const disabled = createMemoryReflector({
    memoryStore: store,
    provider: fakeProvider('{"candidates":[]}'),
    configStore: { get: () => ({ memoryEnabled: false }) },
  })
  const res = await disabled.reflect()
  assert.equal(res.skipped, true)
  assert.equal(res.reason, 'memory_disabled')

  let now = 1000000
  const clock = () => now
  store.recordEvent({ kind: 'duty_round', summary: '值班轮 completed', tags: ['duty_round', 'completed'] })
  const provider = fakeProvider('{"candidates":[]}')
  const reflector = createMemoryReflector({ memoryStore: store, provider, configStore: enabledConfig, clock, minIntervalMs: 60000 })
  const first = await reflector.reflect({ force: true })
  assert.equal(first.skipped, false)
  now += 1000
  const second = await reflector.reflect({ force: false })
  assert.equal(second.skipped, true)
  assert.equal(second.reason, 'cooldown')
  assert.equal(provider.calls.length, 1)
})

test('reflect: malformed model output fails without advancing cursor', async (t) => {
  const home = tempHome(t)
  const store = createMemoryStore({ appHome: home })
  store.recordEvent({ kind: 'duty_round', summary: '值班轮 completed', tags: ['duty_round', 'completed'] })
  const bad = createMemoryReflector({
    memoryStore: store,
    provider: fakeProvider('not json at all'),
    configStore: enabledConfig,
  })
  const res = await bad.reflect({ force: true })
  assert.equal(res.ok, false)
  assert.match(res.error, /parse failed/)
  assert.equal(bad.status().pendingEvents, 1)
})

test('evaluateCandidate: rule checks for trust/evidence/content/confidence', () => {
  const good = { type: 'procedural', content: '评论要带视频里的具体细节', source: { trust: 'derived_observation', refs: ['task:1'] }, confidence: 0.8 }
  assert.equal(evaluateCandidate(good).ok, true)
  const untrustedProc = { ...good, source: { trust: 'untrusted_content', refs: ['bvid:BV1aaaaaaaaa'] } }
  assert.equal(evaluateCandidate(untrustedProc).ok, false)
  const noEvidence = { type: 'semantic', content: '某知识条目示例内容', source: { trust: 'derived_observation', refs: [] }, confidence: 0.5 }
  assert.equal(evaluateCandidate(noEvidence).ok, false)
  const secret = { ...good, content: 'SESSDATA=abcdef1234567890' }
  assert.equal(evaluateCandidate(secret).ok, false)
  const lowConf = { ...good, confidence: 0.2 }
  assert.equal(evaluateCandidate(lowConf).ok, false)
})
