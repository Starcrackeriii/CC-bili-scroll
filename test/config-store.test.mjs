// node --test test/config-store.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  DEFAULT_CONFIG,
  normalizeConfig,
  clampConfigPatch,
  loadConfig,
  saveConfig,
} from '../lib/config-store.mjs'

function tempHome(t) {
  const dir = mkdtempSync(join(tmpdir(), 'bili-config-store-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

const EXPECTED_DEFAULTS = {
  dmWatch: true,
  dmWatchMinutes: 1,
  dmReplyPerDay: 0,
  dmOwnerUid: 0,
  personaPrompt: '',
  personaSource: '',
  perDay: 5,
  peakValley: false,
  noon: true,
  night: true,
  autoComment: false,
  transcribe: false,
  asrModel: 'small',
  dmMode: 'only',
  dmUid: 0,
  keywords: [],
  commentPerRound: 1,
  mentionName: '',
  pythonPath: 'python',
  dshBin: '',
  headlessProfile: 'headless',
  overlayMcp: true,
  workspace: '',
  reportLevel: 'full',
  replyToComments: false,
  replyPerRound: 1,
  favFolderId: 0,
  manualMax: 3,
  manualCooldownMin: 3,
  searchSort: 'pubdate',
  searchPages: 2,
  fetchPerRound: 8,
  minPlay: 8000,
  watchFollowings: false,
  excludeWords: [],
  commentLength: 'medium',
  modelProvider: '',
  modelName: '',
  providerBaseUrl: '',
  providerModel: '',
  providerSupportsImages: false,
  allowInsecureLocalProvider: false,
  runTimeoutMinutes: 20,
  agentMaxTurns: 40,
  agentMaxToolCalls: 80,
  memoryEnabled: false,
  memoryBudgetTokens: 1500,
  memoryReflectEnabled: true,
}

test('DEFAULT_CONFIG 包含全部用户选项和独立版新增字段', () => {
  assert.deepEqual(DEFAULT_CONFIG, EXPECTED_DEFAULTS)
  assert.equal(Object.isFrozen(DEFAULT_CONFIG), true)
})

test('normalizeConfig 空输入返回默认值，且数组是独立副本', () => {
  const a = normalizeConfig()
  const b = normalizeConfig({})
  assert.deepEqual(a, EXPECTED_DEFAULTS)
  assert.deepEqual(b, EXPECTED_DEFAULTS)
  assert.notEqual(a, DEFAULT_CONFIG)
  assert.notEqual(a.keywords, b.keywords)
  assert.notEqual(a.excludeWords, DEFAULT_CONFIG.excludeWords)
  a.keywords.push('should-not-leak')
  assert.deepEqual(DEFAULT_CONFIG.keywords, [])
  assert.deepEqual(normalizeConfig({}).keywords, [])
})

test('无效类型回退到默认值（布尔 / 数字 / 字符串 / 数组 / 枚举）', () => {
  const cfg = normalizeConfig({
    // 布尔：只认真正的 boolean
    peakValley: 'yes',
    noon: 0,
    autoComment: 'true',
    transcribe: 1,
    replyToComments: 'false',
    watchFollowings: 'true',
    providerSupportsImages: 'true',
    allowInsecureLocalProvider: 1,
    dmWatch: 0,
    // 数字：非数字字符串、对象、数组、布尔都不算数
    perDay: 'abc',
    commentPerRound: {},
    dmWatchMinutes: null,
    dmReplyPerDay: [],
    favFolderId: true,
    runTimeoutMinutes: undefined,
    // 字符串：非字符串不算数
    personaPrompt: 42,
    personaSource: true,
    mentionName: ['x'],
    modelProvider: {},
    providerBaseUrl: 5,
    providerModel: null,
    // 数组：非数组回退默认；数组里只留字符串
    keywords: 'AI',
    excludeWords: [1, null, '广告', true, '代肝'],
    // 枚举：未知值回退默认
    reportLevel: 'verbose',
    dmMode: 'all',
  })
  assert.equal(cfg.peakValley, false)
  assert.equal(cfg.noon, true)
  assert.equal(cfg.autoComment, false)
  assert.equal(cfg.transcribe, false)
  assert.equal(cfg.replyToComments, false)
  assert.equal(cfg.watchFollowings, false)
  assert.equal(cfg.providerSupportsImages, false)
  assert.equal(cfg.allowInsecureLocalProvider, false)
  assert.equal(cfg.dmWatch, true)
  assert.equal(cfg.perDay, 5)
  assert.equal(cfg.commentPerRound, 1)
  assert.equal(cfg.dmWatchMinutes, 1)
  assert.equal(cfg.dmReplyPerDay, 0)
  assert.equal(cfg.favFolderId, 0)
  assert.equal(cfg.runTimeoutMinutes, 20)
  assert.equal(cfg.personaPrompt, '')
  assert.equal(cfg.personaSource, '')
  assert.equal(cfg.mentionName, '')
  assert.equal(cfg.modelProvider, '')
  assert.equal(cfg.providerBaseUrl, '')
  assert.equal(cfg.providerModel, '')
  assert.deepEqual(cfg.keywords, [])
  assert.deepEqual(cfg.excludeWords, ['广告', '代肝'])
  assert.equal(cfg.reportLevel, 'full')
  assert.equal(cfg.dmMode, 'only')
})

test('数字字符串按旧 normalize 语义接受并转成数字', () => {
  const cfg = normalizeConfig({ perDay: '8', dmWatchMinutes: '5', dmUid: '12345' })
  assert.equal(cfg.perDay, 8)
  assert.equal(cfg.dmWatchMinutes, 5)
  assert.equal(cfg.dmUid, 12345)
})

test('数字上下界与合法枚举', () => {
  const low = normalizeConfig({
    perDay: -1,
    commentPerRound: -2,
    dmWatchMinutes: 0,
    dmReplyPerDay: -1,
    dmOwnerUid: -5,
    dmUid: -5,
    replyPerRound: 0,
    favFolderId: -5,
    manualMax: 0,
    manualCooldownMin: -1,
    searchPages: 0,
    fetchPerRound: 0,
    minPlay: -5,
    runTimeoutMinutes: 0,
    agentMaxTurns: 0,
    agentMaxToolCalls: -1,
  })
  assert.equal(low.perDay, 0)
  assert.equal(low.commentPerRound, 0)
  assert.equal(low.dmWatchMinutes, 0.25)
  assert.equal(low.dmReplyPerDay, 0)
  assert.equal(low.dmOwnerUid, 0)
  assert.equal(low.dmUid, 0)
  assert.equal(low.replyPerRound, 1)
  assert.equal(low.favFolderId, 0)
  assert.equal(low.manualMax, 1)
  assert.equal(low.manualCooldownMin, 0)
  assert.equal(low.searchPages, 1)
  assert.equal(low.fetchPerRound, 1)
  assert.equal(low.minPlay, 0)
  assert.equal(low.runTimeoutMinutes, 1)
  assert.equal(low.agentMaxTurns, 1)
  assert.equal(low.agentMaxToolCalls, 0)

  const high = normalizeConfig({
    perDay: 999,
    commentPerRound: 999,
    dmWatchMinutes: 999,
    dmReplyPerDay: 999,
    replyPerRound: 999,
    favFolderId: 3.9,
    dmUid: 12.8,
    dmOwnerUid: 7.9,
    manualMax: 999,
    manualCooldownMin: 999,
    searchPages: 999,
    fetchPerRound: 999,
    minPlay: 3.9,
    runTimeoutMinutes: 999,
    agentMaxTurns: 9999,
    agentMaxToolCalls: 9999,
  })
  assert.equal(high.perDay, 50)
  assert.equal(high.commentPerRound, 20)
  assert.equal(high.dmWatchMinutes, 120)
  assert.equal(high.dmReplyPerDay, 20)
  assert.equal(high.replyPerRound, 10)
  assert.equal(high.favFolderId, 3)
  assert.equal(high.dmUid, 12)
  assert.equal(high.dmOwnerUid, 7)
  assert.equal(high.manualMax, 50)
  assert.equal(high.manualCooldownMin, 120)
  assert.equal(high.searchPages, 20)
  assert.equal(high.fetchPerRound, 50)
  assert.equal(high.minPlay, 3)
  assert.equal(high.runTimeoutMinutes, 120)
  assert.equal(high.agentMaxTurns, 200)
  assert.equal(high.agentMaxToolCalls, 2000)

  for (const level of ['full', 'brief', 'off']) {
    assert.equal(normalizeConfig({ reportLevel: level }).reportLevel, level)
  }
  for (const mode of ['off', 'only', 'both']) {
    assert.equal(normalizeConfig({ dmMode: mode }).dmMode, mode)
  }
})

test('字符串清洗：模型字段去空白限长，人设截到 60000，新增路径/地址去空白', () => {
  const cfg = normalizeConfig({
    modelProvider: '  deepseek  ',
    modelName: '  deepseek-chat  ',
    personaPrompt: 'x'.repeat(60005),
    providerBaseUrl: '  https://example.com/v1  ',
    providerModel: '  gpt-4o  ',
    personaSource: '  ~/persona.md  ',
  })
  assert.equal(cfg.modelProvider, 'deepseek')
  assert.equal(cfg.modelName, 'deepseek-chat')
  assert.equal(cfg.personaPrompt.length, 60000)
  assert.equal(cfg.providerBaseUrl, 'https://example.com/v1')
  assert.equal(cfg.providerModel, 'gpt-4o')
  assert.equal(cfg.personaSource, '~/persona.md')

  const sliced = normalizeConfig({ modelProvider: 'p'.repeat(200), modelName: 'm'.repeat(200) })
  assert.equal(sliced.modelProvider.length, 120)
  assert.equal(sliced.modelName.length, 160)
})

test('关键词与排除词数组只保留字符串', () => {
  const cfg = normalizeConfig({
    keywords: ['AI 编程', 42, null, '', 'B站'],
    excludeWords: ['代肝', false, ' 带货 '],
  })
  assert.deepEqual(cfg.keywords, ['AI 编程', '', 'B站'])
  assert.deepEqual(cfg.excludeWords, ['代肝', ' 带货 '])
})

test('reportLevel 枚举非法值回退 full', () => {
  assert.equal(normalizeConfig({ reportLevel: 'bogus' }).reportLevel, 'full')
  assert.equal(normalizeConfig({ reportLevel: 3 }).reportLevel, 'full')
  assert.equal(normalizeConfig({ reportLevel: 'brief' }).reportLevel, 'brief')
})

test('未知字段（含旧 DSH 的 _set）在 normalizeConfig / clampConfigPatch 中一律丢弃', () => {
  const cfg = normalizeConfig({ perDay: 7, unknownKey: 1, _set: ['perDay'], nested: { a: 1 } })
  assert.equal(cfg.perDay, 7)
  for (const k of ['unknownKey', '_set', 'nested']) assert.equal(k in cfg, false)

  assert.deepEqual(clampConfigPatch({ perDay: 7, unknownKey: 1, _set: ['perDay'] }), { perDay: 7 })
})

test('clampConfigPatch 只保留合法字段：钳范围、清无效类型、清洗枚举与字符串', () => {
  assert.deepEqual(
    clampConfigPatch({
      perDay: 999,
      commentPerRound: -5,
      reportLevel: 'brief',
      dmMode: 'bogus',
      dmWatch: 'yes',
      personaPrompt: '  keep  ',
      modelProvider: '  m  ',
      keywords: ['a', 1, 'b'],
      unknown: true,
    }),
    {
      perDay: 50,
      commentPerRound: 0,
      reportLevel: 'brief',
      dmMode: 'only',
      personaPrompt: '  keep  ',
      modelProvider: 'm',
      keywords: ['a', 'b'],
    },
  )
  assert.deepEqual(clampConfigPatch(null), {})
  assert.deepEqual(clampConfigPatch('nope'), {})
})

test('密钥类字段被剥离，不会出现在 normalizeConfig / clampConfigPatch 结果中', () => {
  const secrets = {
    apiKey: 'sk-aaa',
    BILI_AGENT_API_KEY: 'sk-bbb',
    token: 'tok',
    credential: 'cred',
    secret: 'sec',
    accessToken: 'at',
    client_secret: 'cs',
    password: 'pw',
  }
  const cfg = normalizeConfig({ ...secrets, perDay: 2 })
  assert.equal(cfg.perDay, 2)
  for (const k of Object.keys(secrets)) assert.equal(k in cfg, false)

  const clean = clampConfigPatch({ ...secrets, perDay: 2 })
  assert.deepEqual(clean, { perDay: 2 })
})

test('loadConfig：缺少 config.json 时返回默认值', (t) => {
  const home = tempHome(t)
  assert.deepEqual(loadConfig(home), EXPECTED_DEFAULTS)
})

test('loadConfig：损坏的 JSON 或非对象 JSON 回退默认值', (t) => {
  const home = tempHome(t)
  writeFileSync(join(home, 'config.json'), '{not json', 'utf8')
  assert.deepEqual(loadConfig(home), EXPECTED_DEFAULTS)

  writeFileSync(join(home, 'config.json'), '[1,2,3]', 'utf8')
  assert.deepEqual(loadConfig(home), EXPECTED_DEFAULTS)

  writeFileSync(join(home, 'config.json'), 'null', 'utf8')
  assert.deepEqual(loadConfig(home), EXPECTED_DEFAULTS)
})

test('loadConfig：读取时同样做归一化、钳范围和丢弃未知/密钥字段', (t) => {
  const home = tempHome(t)
  writeFileSync(join(home, 'config.json'), JSON.stringify({
    perDay: 999,
    dmWatch: 'no',
    reportLevel: 'verbose',
    keywords: ['ok', 7],
    unknownKey: 'x',
    apiKey: 'sk-leak',
  }), 'utf8')
  const cfg = loadConfig(home)
  assert.equal(cfg.perDay, 50)
  assert.equal(cfg.dmWatch, true)
  assert.equal(cfg.reportLevel, 'full')
  assert.deepEqual(cfg.keywords, ['ok'])
  assert.equal('unknownKey' in cfg, false)
  assert.equal('apiKey' in cfg, false)
})

test('saveConfig：合并补丁并落盘，返回完整 config，loadConfig 能原样读回', (t) => {
  const home = join(tempHome(t), 'nested', 'app-home')   // 目录不存在，也应自动创建
  const saved = saveConfig(home, {
    perDay: 8,
    keywords: ['AI', 2, 'B站'],
    reportLevel: 'brief',
    providerBaseUrl: '  https://api.example.com/v1  ',
    providerSupportsImages: true,
    allowInsecureLocalProvider: true,
    personaSource: '~/persona.md',
  })
  assert.equal(saved.perDay, 8)
  assert.deepEqual(saved.keywords, ['AI', 'B站'])
  assert.equal(saved.reportLevel, 'brief')
  assert.equal(saved.providerBaseUrl, 'https://api.example.com/v1')
  assert.equal(saved.providerSupportsImages, true)
  assert.equal(saved.allowInsecureLocalProvider, true)
  assert.equal(saved.personaSource, '~/persona.md')
  assert.equal(saved.mentionName, '')

  const again = saveConfig(home, { mentionName: '小明' })
  assert.equal(again.mentionName, '小明')
  assert.equal(again.perDay, 8)   // 前一次的值保留
  assert.deepEqual(again.keywords, ['AI', 'B站'])

  assert.deepEqual(loadConfig(home), again)
  const onDisk = JSON.parse(readFileSync(join(home, 'config.json'), 'utf8'))
  assert.deepEqual(onDisk, again)
})

test('saveConfig：非法类型不覆盖已有值；密钥字段与未知字段不写入文件', (t) => {
  const home = tempHome(t)
  saveConfig(home, { perDay: 8, mentionName: '小明' })
  const saved = saveConfig(home, {
    perDay: 'not-a-number',
    mentionName: 123,
    apiKey: 'sk-secret',
    BILI_AGENT_API_KEY: 'sk-env',
    token: 'tok',
    credential: 'cred',
    secret: 'sec',
    unknownKey: 'x',
  })
  assert.equal(saved.perDay, 8)
  assert.equal(saved.mentionName, '小明')

  const raw = readFileSync(join(home, 'config.json'), 'utf8')
  for (const needle of ['apiKey', 'BILI_AGENT_API_KEY', 'token', 'credential', 'secret', 'unknownKey']) {
    assert.equal(raw.includes(needle), false, `config.json 不应包含 ${needle}`)
  }
  const onDisk = JSON.parse(raw)
  assert.equal(onDisk.perDay, 8)
  assert.equal(onDisk.mentionName, '小明')
})

test('saveConfig：原子写只留 config.json，无临时文件残留，重复保存仍是合法 JSON', (t) => {
  const home = tempHome(t)
  const c1 = saveConfig(home, { perDay: 3 })
  const c2 = saveConfig(home, { perDay: 9, keywords: ['x'] })
  assert.equal(c1.perDay, 3)
  assert.equal(c2.perDay, 9)

  const entries = readdirSync(home)
  assert.deepEqual(entries, ['config.json'])
  const raw = readFileSync(join(home, 'config.json'), 'utf8')
  assert.doesNotThrow(() => JSON.parse(raw))
  assert.deepEqual(JSON.parse(raw), c2)
})

test('saveConfig：rename 失败时清理临时文件', (t) => {
  const home = tempHome(t)
  // 让 config.json 变成一个非空目录 ⇒ rename 覆盖必然失败
  mkdirSync(join(home, 'config.json'))
  writeFileSync(join(home, 'config.json', 'keep'), 'x', 'utf8')
  assert.throws(() => saveConfig(home, { perDay: 1 }))
  assert.deepEqual(readdirSync(home), ['config.json'])
})

test('配置是独立文件，不同 appHome 互不影响', (t) => {
  const root = tempHome(t)
  const a = join(root, 'a')
  const b = join(root, 'b')
  saveConfig(a, { perDay: 11 })
  saveConfig(b, { perDay: 22 })
  assert.equal(loadConfig(a).perDay, 11)
  assert.equal(loadConfig(b).perDay, 22)
})

test('loadConfig / saveConfig 对空 appHome 抛出明确错误', () => {
  assert.throws(() => loadConfig(''), TypeError)
  assert.throws(() => saveConfig('   ', { perDay: 1 }), TypeError)
  assert.throws(() => loadConfig(null), TypeError)
})
