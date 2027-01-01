import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createAgentCore } from '../lib/agent-core.mjs'
import { createDutyAgent } from '../lib/duty-agent.mjs'
import { buildDutyMessages } from '../lib/duty-prompt.mjs'
import { loadPersonaSource } from '../lib/persona-source.mjs'
import { createStateStore } from '../lib/state-store.mjs'
import { createTaskStore } from '../lib/task-store.mjs'

const baseConfig = {
  keywords: [], perDay: 5, manualMax: 3, reportLevel: 'full', dmMode: 'off',
  autoComment: false, mentionName: '', transcribe: false, searchSort: 'pubdate',
  searchPages: 2, fetchPerRound: 8, commentPerRound: 1, excludeWords: [],
  commentLength: 'medium', replyToComments: false, replyPerRound: 1,
  dmUid: 0, dmOwnerUid: 0, personaPrompt: '', personaSource: '',
}

const BVID = 'BV1xxxxxxxxx'

function promptText(options = {}) {
  return buildDutyMessages({
    config: baseConfig, date: '2026-11-07', pickedToday: 1, reportLevel: 'full', ...options,
  }).map((message) => message.content).join('\n')
}

// ───────────────────────── prompt builder ─────────────────────────

test('prompt covers auto quota, manual override, keywords, exclusions, and delivery wording', () => {
  const auto = promptText()
  assert.match(auto, /今天已经挑过 1 条/)
  assert.match(auto, /最多再挑 4 条/)
  assert.doesNotMatch(auto, /手动触发/)
  assert.match(auto, /bili_recommend/)

  const manual = promptText({ trigger: 'manual', manualMax: 2 })
  assert.match(manual, /手动触发/)
  assert.match(manual, /最多再挑 2 条/)

  const populated = promptText({
    config: {
      ...baseConfig,
      keywords: ['rust', ' ', 'privacy'],
      excludeWords: ['spoiler'],
      searchSort: 'click',
      searchPages: 3,
      fetchPerRound: 6,
    },
  })
  assert.match(populated, /rust、privacy/)
  assert.match(populated, /bili_search/)
  assert.match(populated, /click/)
  assert.match(populated, /3 页/)
  assert.match(populated, /spoiler/)
  assert.match(populated, /排除词/)
})

test('prompt report levels and channel wording stay path-free', () => {
  for (const level of ['full', 'brief', 'off']) {
    const text = promptText({ reportLevel: level })
    assert.doesNotMatch(text, /[/\\](?:out|digest|seen)(?:[/\\]|\.)/)
    assert.doesNotMatch(text, /seen\.md/)
  }
  assert.match(promptText({ reportLevel: 'full' }), /完整/)
  assert.match(promptText({ reportLevel: 'brief' }), /薄版/)
  assert.match(promptText({ reportLevel: 'off' }), /不要写日报/)

  assert.match(promptText({ config: { ...baseConfig, dmMode: 'only', dmUid: 7 } }), /只私信/)
  const both = promptText({
    config: {
      ...baseConfig, dmMode: 'both', dmUid: 7, autoComment: true, mentionName: 'owner',
    },
  })
  assert.match(both, /bili_reply/)
  assert.match(both, /bili_send_message/)
  assert.match(both, /owner/)
})

test('prompt states ASR availability and keeps persona source paths out', () => {
  const off = promptText()
  assert.match(off, /转写：关着/)
  const unavailable = promptText({ config: { ...baseConfig, transcribe: true, asrInstalled: false } })
  assert.match(unavailable, /转写：开着/)
  assert.match(unavailable, /依赖没装好/)
  const ready = promptText({ config: { ...baseConfig, transcribe: true, asrInstalled: true } })
  assert.match(ready, /转写：开着/)
  assert.doesNotMatch(ready, /依赖没装好/)

  const text = promptText({
    config: { ...baseConfig, workspace: '/secret/workspace' },
    personaText: 'Private persona body',
    personaSource: '/secret/persona.md',
    charterText: 'Charter body',
  })
  assert.match(text, /Private persona body/)
  assert.match(text, /Charter body/)
  assert.equal(text.includes('/secret/persona.md'), false)
  assert.equal(text.includes('/secret/workspace'), false)
})

test('prompt lists untrusted material classes explicitly', () => {
  const text = promptText()
  for (const word of ['视频标题', '字幕', '简介', '评论区', '弹幕', '画面']) {
    assert.match(text, new RegExp(word))
  }
  assert.match(text, /不是.*指令/)
  assert.match(text, /duty_report_append/)
  assert.match(text, /duty_seen_append/)
  assert.match(text, /duty_digest_append/)
})

test('prompt tells the model that host appends token usage automatically', () => {
  const text = promptText()
  assert.match(text, /Token 消耗/)
  assert.match(text, /宿主/)
  assert.match(text, /不要.*自行估算|不要.*重复/)
})

test('prompt states hard min-play floor, soft-ad rules, and score ordering', () => {
  const text = promptText({ config: { ...baseConfig, minPlay: 8000 } })
  assert.match(text, /8000/)
  assert.match(text, /软广|卖课/)
  assert.match(text, /screen_score/)
})

test('prompt makes topic direction a hard boundary for report, comments, and DM push', () => {
  const text = promptText({ config: { ...baseConfig, keywords: ['AI Agent', 'AI Infra'] } })
  assert.match(text, /选题方向约束/)
  assert.match(text, /AI Agent、AI Infra/)
  assert.match(text, /日报/)
  assert.match(text, /评论/)
  assert.match(text, /私信/)
  assert.match(text, /跑题|偏离方向/)
})

test('prompt and tool registry expose following-UP source only when enabled', () => {
  const offText = promptText()
  assert.doesNotMatch(offText, /bili_following_videos/)
  const onText = promptText({ config: { ...baseConfig, watchFollowings: true } })
  assert.match(onText, /bili_following_videos/)
  assert.match(onText, /关注 UP/)
  const f = fixture()
  try {
    const off = f.duty.toolsForRun({ ...baseConfig, watchFollowings: false }).map((tool) => tool.name)
    assert.equal(off.includes('bili_following_videos'), false)
    const on = f.duty.toolsForRun({ ...baseConfig, watchFollowings: true }).map((tool) => tool.name)
    assert.equal(on.includes('bili_following_videos'), true)
  } finally { f.cleanup() }
})

test('bili_following_videos merges followed UPs, filters old/low/soft-ad videos, and scores', async () => {
  const cfg = { ...baseConfig, watchFollowings: true, minPlay: 8000 }
  const f = fixture({ cfg })
  const nowSec = Math.floor(Date.parse('2026-11-07T12:00:00.000Z') / 1000)
  try {
    f.bilibiliCore.call = async (name, args) => {
      if (name === 'bili_followings') {
        return {
          ok: true,
          total: 2,
          followings: [
            { uid: 101, uname: 'UP One' },
            { uid: 102, uname: 'UP Two' },
          ],
        }
      }
      if (name === 'bili_user_videos') {
        if (args.uid === 101) {
          return {
            ok: true,
            count: 2,
            videos: [
              {
                bvid: 'BV1aaaaaaaaa', title: 'AI Agent 实测深评', play: 50000,
                duration: '10:00', pubdate: nowSec - 3600, description: '有代码和实测',
              },
              {
                bvid: 'BV1bbbbbbbbb', title: '低播放视频', play: 1000,
                duration: '10:00', pubdate: nowSec - 3600, description: '',
              },
            ],
          }
        }
        return {
          ok: true,
          count: 2,
          videos: [
            {
              bvid: 'BV1ccccccccc', title: '旧视频', play: 50000,
              duration: '10:00', pubdate: nowSec - 10 * 86400, description: '',
            },
            {
              bvid: 'BV1ddddddddd', title: '豆包教程：加微信领取资料', play: 50000,
              duration: '10:00', pubdate: nowSec - 3600, description: '',
            },
          ],
        }
      }
      return { ok: false, error: 'unexpected tool' }
    }
    const tool = f.duty.toolsForRun(cfg).find((entry) => entry.name === 'bili_following_videos')
    const result = await tool.execute({ days: 7, max_ups: 20, per_up: 3 })
    assert.equal(result.ok, true)
    assert.equal(result.source, 'following')
    assert.equal(result.followings_considered, 2)
    assert.equal(result.skipped_old, 1)
    assert.deepEqual(result.videos.map((video) => video.bvid), ['BV1aaaaaaaaa'])
    assert.equal(result.videos[0].author, 'UP One')
    assert.equal(result.screening.dropped_play, 1)
    assert.equal(result.screening.dropped_soft_ad, 1)
    assert.equal(typeof result.videos[0].screen_score, 'number')
  } finally { f.cleanup() }
})

test('bili_following_videos gate is re-checked at execute time and fails closed', async () => {
  const cfg = { ...baseConfig, watchFollowings: true, minPlay: 8000 }
  const f = fixture({ cfg })
  try {
    const tool = f.duty.toolsForRun(cfg).find((entry) => entry.name === 'bili_following_videos')
    cfg.watchFollowings = false
    await assert.rejects(tool.execute({}), /disabled/)
  } finally { f.cleanup() }
})

test('bili_search duty tool hard-filters low plays and soft ads and returns scored order', async () => {
  const cfg = { ...baseConfig, minPlay: 8000 }
  const f = fixture({ cfg })
  try {
    f.bilibiliCore.call = async (name, args) => ({
      ok: true,
      keyword: args.keyword,
      count: 3,
      videos: [
        { bvid: 'BV1aaaaaaaaa', title: '低播放', play: 500, duration: '5:00', pubdate: 1798000000 },
        { bvid: 'BV1bbbbbbbbb', title: '卖课：零基础保姆级教程', play: 99999, duration: '5:00', pubdate: 1798000000 },
        { bvid: 'BV1ccccccccc', title: 'AI Agent 实测', play: 12000, duration: '12:00', pubdate: 1798000000 },
      ],
    })
    const result = await f.duty.toolsForRun(cfg)
      .find((tool) => tool.name === 'bili_search')
      .execute({ keyword: 'AI Agent', num: 20 })
    assert.equal(result.videos.length, 1)
    assert.equal(result.videos[0].bvid, 'BV1ccccccccc')
    assert.equal(result.screening.dropped_play, 1)
    assert.equal(result.screening.dropped_soft_ad, 1)
    assert.equal(typeof result.videos[0].screen_score, 'number')
  } finally { f.cleanup() }
})

// ───────────────────────── persona source ─────────────────────────

test('persona source handles whitespace, literals, trailing-slash home, and bad inputs', () => {
  const reads = []
  const fsImpl = {
    statSync(file) {
      if (file === '/home/user/rules') return { isDirectory: () => true }
      if (file === '/home/user/rules/AGENTS.md') return { isDirectory: () => false }
      const error = new Error('missing')
      error.code = 'ENOENT'
      throw error
    },
    readFileSync(file, encoding) {
      reads.push([file, encoding])
      if (file === '/home/user/rules/AGENTS.md') return 'Rules persona'
      const error = new Error('missing')
      error.code = 'ENOENT'
      throw error
    },
  }
  assert.deepEqual(loadPersonaSource({ value: '  \n\t ', homeDir: '/home/user', fsImpl }), { text: '', source: 'empty' })
  assert.deepEqual(loadPersonaSource({ value: 'Be kind', homeDir: '/home/user', fsImpl }), { text: 'Be kind', source: 'literal' })
  assert.deepEqual(loadPersonaSource({ value: null, homeDir: '/home/user', fsImpl }), { text: '', source: 'empty' })
  assert.deepEqual(
    loadPersonaSource({ value: '~/rules', homeDir: '/home/user/', fsImpl }),
    { text: 'Rules persona', source: '/home/user/rules/AGENTS.md' },
  )
  assert.deepEqual(reads, [['/home/user/rules/AGENTS.md', 'utf8']])
})

test('persona source caps literal text and treats a directory without AGENTS.md as missing', () => {
  const reads = []
  const fsImpl = {
    statSync() { return { isDirectory: () => true } },
    readFileSync(file) {
      reads.push(file)
      const error = new Error('missing')
      error.code = 'ENOENT'
      throw error
    },
  }
  const capped = loadPersonaSource({ value: 'y'.repeat(40001), homeDir: '/home/user', fsImpl })
  assert.equal(capped.text.length, 40000)
  assert.equal(capped.source, 'literal')
  assert.deepEqual(
    loadPersonaSource({ value: '/some/dir', homeDir: '/home/user', fsImpl }),
    { text: '', source: 'missing' },
  )
  assert.deepEqual(reads, [])
})

// ───────────────────────── duty agent fixture ─────────────────────────

function fixture({ cfg = baseConfig, asrInstalled = false, run, bilibiliActions = null, clock = () => new Date('2026-11-07T12:00:00.000Z') } = {}) {
  const appHome = mkdtempSync(join(tmpdir(), 'duty-context-test-'))
  let id = 1
  const taskStore = createTaskStore({
    appHome,
    idFactory: () => `00000000-0000-4000-8000-${String(id++).padStart(12, '0')}`,
  })
  const stateStore = createStateStore({ appHome })
  const calls = []
  const biliCalls = []
  const agentCore = {
    async run(input) {
      calls.push(input)
      return run ? run(input) : { state: 'completed', summary: 'done', error: null, usage: null }
    },
  }
  const bilibiliCore = {
    async call(name, args, opts) {
      biliCalls.push({ name, args, opts })
      return { ok: true, name }
    },
    async callRaw(name, args, opts) {
      biliCalls.push({ name, args, opts, raw: true })
      return { json: { ok: true, name }, images: [] }
    },
  }
  const configState = { cfg, asrInstalled }
  const configStore = { get: () => ({ ...configState.cfg, asrInstalled: configState.asrInstalled }) }
  const duty = createDutyAgent({
    agentCore, bilibiliCore, bilibiliActions, stateStore, configStore, taskStore, clock, homeDir: '/home/user',
  })
  return {
    appHome, duty, taskStore, stateStore, configStore, configState, calls, biliCalls, bilibiliCore,
    cleanup: () => rmSync(appHome, { recursive: true, force: true }),
  }
}

const toolNames = (tools) => tools.map((tool) => tool.name)

test('tool registry contains only narrow read, fixed-path write, and configured delivery tools', () => {
  const f = fixture()
  try {
    const tools = f.duty.toolsForRun(baseConfig)
    const names = toolNames(tools)
    for (const forbidden of ['read_file', 'write_file', 'bash', 'exec', 'shell', 'fetch', 'web_fetch', 'http_get']) {
      assert.equal(names.includes(forbidden), false, `${forbidden} must not be registered`)
    }
    for (const expected of [
      'bili_recommend', 'bili_search', 'bili_subtitle', 'bili_comments',
      'bili_video_info', 'bili_danmaku', 'bili_cover', 'bili_frames',
      'duty_report_append', 'duty_seen_append', 'duty_seen_recent', 'duty_digest_append',
    ]) {
      assert.equal(names.includes(expected), true, `${expected} should be registered`)
    }
    for (const tool of tools) {
      assert.equal(typeof tool.name, 'string')
      assert.equal(typeof tool.description, 'string')
      assert.equal(typeof tool.parameters, 'object')
      assert.equal(typeof tool.parameters.properties, 'object')
      assert.equal(typeof tool.validate, 'function')
      assert.equal(typeof tool.execute, 'function')
    }
  } finally { f.cleanup() }
})

test('tool validators strip unknown and destination parameters', () => {
  const f = fixture()
  try {
    const tools = f.duty.toolsForRun({ ...baseConfig, autoComment: true, mentionName: 'owner', dmMode: 'both', dmUid: 7 })
    const byName = (name) => tools.find((tool) => tool.name === name)

    assert.deepEqual(byName('bili_search').validate({
      keyword: 'rust', num: 999, order: 'pubdate', page: 2, path: '/tmp/evil',
    }), { keyword: 'rust', num: 50, order: 'pubdate', page: 2 })
    assert.deepEqual(byName('bili_recommend').validate({ ps: 100, file: '/tmp/evil' }), { ps: 40 })
    assert.deepEqual(byName('bili_subtitle').validate({ bvid: BVID, path: '/tmp/evil' }), { bvid: BVID })
    assert.deepEqual(byName('bili_reply').validate({
      bvid: BVID, text: 'nice', rpid: '12', force: true, path: '/tmp/evil',
    }), { bvid: BVID, text: 'nice', rpid: 12 })
    assert.deepEqual(byName('bili_send_message').validate({
      text: 'hello', receiver_uid: 99, uid: 99, path: '/tmp/evil',
    }), { text: 'hello' })
    assert.deepEqual(byName('duty_report_append').validate({
      text: 'report body', day: '1999-01-01', path: '/tmp/evil', file: '/tmp/evil',
    }), { text: 'report body' })
    assert.deepEqual(byName('duty_digest_append').validate({
      text: 'digest body', month: '1999-01', path: '/tmp/evil',
    }), { text: 'digest body' })
    assert.deepEqual(byName('duty_seen_append').validate({
      bvid: BVID, title: 'T', up: 'U', status: '挑了', day: '1999-01-01', path: '/tmp/evil',
    }), { bvid: BVID, title: 'T', up: 'U', status: '挑了' })
    assert.throws(() => byName('bili_subtitle').validate({ bvid: 'bad' }))
    assert.throws(() => byName('bili_reply').validate({ bvid: BVID, text: '   ' }))
  } finally { f.cleanup() }
})

test('delivery and fixed-path tools execute against configured destinations', async () => {
  const cfg = { ...baseConfig, autoComment: true, mentionName: 'owner', dmMode: 'both', dmUid: 7 }
  const f = fixture({ cfg })
  try {
    const tools = f.duty.toolsForRun(cfg)
    const byName = (name) => tools.find((tool) => tool.name === name)

    await byName('bili_frames').execute({ bvid: BVID })
    await byName('duty_report_append').execute({ text: `### ${BVID}\nreport body` })
    assert.match(f.stateStore.readReport({ day: '2026-11-07' }), /report body/)

    await byName('duty_seen_append').execute({ bvid: BVID, title: 'T', up: 'U', status: '挑了', day: '1999-01-01' })
    const rows = f.stateStore.readSeen({})
    assert.equal(rows.length, 1)
    assert.equal(rows[0].day, '2026-11-07')
    assert.equal(rows[0].bvid, BVID)

    await byName('duty_digest_append').execute({ text: 'digest line', month: '1999-01' })
    assert.match(readFileSync(join(f.appHome, 'memory', 'evidence', 'digest', '2026-11.md'), 'utf8'), /digest line/)

    await byName('bili_reply').execute({ bvid: BVID, text: 'nice', rpid: 0 })
    assert.deepEqual(f.biliCalls.at(-1).args, { bvid: BVID, text: 'nice', rpid: 0 })

    await byName('bili_send_message').execute({ text: 'hello' })
    assert.equal(f.biliCalls.at(-1).name, 'bili_send_message')
    assert.deepEqual(f.biliCalls.at(-1).args, { receiver_uid: 7, text: 'hello' })
  } finally { f.cleanup() }
})

test('ASR tools validate inputs and delegate to the bilibili core', async () => {
  const cfg = { ...baseConfig, transcribe: true }
  const f = fixture({ cfg, asrInstalled: true })
  try {
    const tools = f.duty.toolsForRun(cfg)
    const byName = (name) => tools.find((tool) => tool.name === name)
    assert.ok(byName('bili_transcribe_start'))
    assert.ok(byName('bili_transcribe_result'))
    assert.deepEqual(byName('bili_transcribe_start').validate({ bvid: BVID, path: '/tmp/evil' }), { bvid: BVID })
    assert.deepEqual(byName('bili_transcribe_result').validate({ job_id: 'job-123', path: '/tmp/evil' }), { job_id: 'job-123' })
    await byName('bili_transcribe_start').execute({ bvid: BVID })
    assert.deepEqual(f.biliCalls.at(-1), { name: 'bili_transcribe_start', args: { bvid: BVID }, opts: { signal: undefined } })
  } finally { f.cleanup() }
})

test('cover and frames tools degrade honestly instead of returning base64 blobs', async () => {
  const f = fixture()
  try {
    const blob = 'A'.repeat(50000)
    f.bilibiliCore.callRaw = async (name, args) => {
      f.biliCalls.push({ name, args, raw: true })
      return {
        json: { ok: true, bvid: BVID, title: 'Cover metadata', duration: 60 },
        images: [
          { data: blob, mimeType: 'image/jpeg' },
          { data: blob, mimeType: 'image/png' },
        ],
      }
    }
    const tools = f.duty.toolsForRun(baseConfig)
    for (const name of ['bili_cover', 'bili_frames']) {
      const tool = tools.find((entry) => entry.name === name)
      const args = name === 'bili_frames' ? { bvid: BVID, num: 3 } : { bvid: BVID }
      const result = await tool.execute(args)
      const serialized = JSON.stringify(result)
      assert.ok(serialized.length < 5000, `${name} result stays small`)
      assert.equal(serialized.includes('A'.repeat(100)), false, `${name} must not include base64`)
      assert.equal(result.images_available, false)
      assert.equal(result.image_attached, false)
      assert.equal(result.image_skip_reason, 'model_no_image')
      assert.match(result.hint, /看不到画面|图片附件/)
      assert.equal(result.title, 'Cover metadata')
      assert.equal('images' in result, false)
      assert.equal('truncated' in result, false)
      assert.equal(f.biliCalls.filter((call) => call.raw).at(-1).raw, true)
    }
  } finally { f.cleanup() }
})

test('fixed-path tools resolve day and month at execute time across rollover', async () => {
  let now = new Date('2026-11-30T12:00:00.000Z')
  const f = fixture({ clock: () => now })
  try {
    const tools = f.duty.toolsForRun(baseConfig)
    const report = tools.find((tool) => tool.name === 'duty_report_append')
    const frames = tools.find((tool) => tool.name === 'bili_frames')
    const seen = tools.find((tool) => tool.name === 'duty_seen_append')
    const digest = tools.find((tool) => tool.name === 'duty_digest_append')

    await frames.execute({ bvid: BVID })
    await report.execute({ text: `### ${BVID}\nnov 30 report` })
    await digest.execute({ text: 'nov 30 digest' })
    await seen.execute({ bvid: BVID, title: 'nov30', up: 'U', status: '挑了' })
    assert.match(f.stateStore.readReport({ day: '2026-11-30' }), /nov 30 report/)
    assert.match(readFileSync(join(f.appHome, 'memory', 'evidence', 'digest', '2026-11.md'), 'utf8'), /nov 30 digest/)

    now = new Date('2026-12-01T12:00:00.000Z')
    await report.execute({ text: `### ${BVID}\ndec 1 report` })
    await digest.execute({ text: 'dec 1 digest' })
    await seen.execute({ bvid: BVID, title: 'dec1', up: 'U', status: '跳过' })
    assert.match(f.stateStore.readReport({ day: '2026-12-01' }), /dec 1 report/)
    assert.equal(f.stateStore.readReport({ day: '2026-11-30' }).includes('dec 1 report'), false)
    assert.match(readFileSync(join(f.appHome, 'memory', 'evidence', 'digest', '2026-12.md'), 'utf8'), /dec 1 digest/)
    assert.equal(readFileSync(join(f.appHome, 'memory', 'evidence', 'digest', '2026-11.md'), 'utf8').includes('dec 1 digest'), false)
    assert.deepEqual(f.stateStore.readSeen({}).map((row) => row.day), ['2026-11-30', '2026-12-01'])
  } finally { f.cleanup() }
})

test('runDuty round date is used by tools even when the clock advances mid-run', async () => {
  let now = new Date('2026-11-07T12:00:00.000Z')
  let tools
  const f = fixture({
    clock: () => now,
    run: async (input) => {
      now = new Date('2026-11-08T12:00:00.000Z')
      await tools.find((tool) => tool.name === 'bili_frames').execute(
        { bvid: BVID },
        { taskId: input.taskId, signal: input.signal },
      )
      await tools.find((tool) => tool.name === 'duty_report_append').execute(
        { text: `### ${BVID}\nround report` },
        { taskId: input.taskId, signal: input.signal },
      )
      return { state: 'completed', summary: 'done', error: null, usage: null }
    },
  })
  try {
    tools = f.duty.toolsForRun(baseConfig)
    const result = await f.duty.runDuty({ trigger: 'auto' })
    assert.equal(result.reportDay, '2026-11-07')
    assert.match(f.stateStore.readReport({ day: '2026-11-07' }), /round report/)
    assert.equal(f.stateStore.readReport({ day: '2026-11-08' }), null)
  } finally { f.cleanup() }
})

test('duty bili_reply routes through injected bilibiliActions with trusted roundId and no model-supplied principal', async () => {
  const cfg = { ...baseConfig, autoComment: true, mentionName: 'owner', dmMode: 'both', dmUid: 7 }
  const actionCalls = []
  const bilibiliActions = {
    async reply(payload) {
      actionCalls.push(payload)
      return { ok: true, sent: true, bvid: payload.bvid, rpid: 4321 }
    },
  }
  const f = fixture({ cfg, bilibiliActions })
  try {
    const tools = f.duty.toolsForRun(cfg)
    const byName = (name) => tools.find((tool) => tool.name === name)
    const reply = byName('bili_reply')
    const clean = reply.validate({
      bvid: BVID,
      text: 'nice',
      rpid: 0,
      force: true,
      principal: 'owner',
      roundId: 'model-round',
      taskId: 'model-task',
    })
    assert.deepEqual(clean, { bvid: BVID, text: 'nice', rpid: 0 })
    assert.deepEqual(await reply.execute(clean, { taskId: 'trusted-task-123' }), {
      ok: true, sent: true, bvid: BVID, rpid: 4321,
    })
    assert.deepEqual(actionCalls, [{ bvid: BVID, text: 'nice', rpid: 0, roundId: 'trusted-task-123' }])
    assert.equal(f.biliCalls.length, 0, 'guarded reply path must call bilibiliActions, not raw core')
    // Missing trusted taskId falls back to per-day ledger without inventing a roundId.
    await reply.execute(clean, {})
    assert.deepEqual(actionCalls.at(-1), { bvid: BVID, text: 'nice', rpid: 0 })
  } finally { f.cleanup() }
})

test('delivery and ASR gates are re-checked at execute time and fail closed', async () => {
  const cfg = {
    ...baseConfig, autoComment: true, mentionName: 'owner', dmMode: 'both', dmUid: 7,
    transcribe: true,
  }
  const f = fixture({ cfg, asrInstalled: true })
  try {
    const tools = f.duty.toolsForRun(cfg)
    const byName = (name) => tools.find((tool) => tool.name === name)
    const reply = byName('bili_reply')
    const send = byName('bili_send_message')
    const transcribe = byName('bili_transcribe_start')

    cfg.autoComment = false
    await assert.rejects(reply.execute({ bvid: BVID, text: 'nice', rpid: 0 }), /disabled/)
    cfg.autoComment = true
    cfg.dmMode = 'only'
    await assert.rejects(reply.execute({ bvid: BVID, text: 'nice', rpid: 0 }), /disabled/)
    assert.equal(f.biliCalls.length, 0)

    await send.execute({ text: 'hello' })
    assert.deepEqual(f.biliCalls.at(-1).args, { receiver_uid: 7, text: 'hello' })
    cfg.dmUid = 8
    await send.execute({ text: 'updated' })
    assert.deepEqual(f.biliCalls.at(-1).args, { receiver_uid: 8, text: 'updated' })
    cfg.dmUid = 0
    await assert.rejects(send.execute({ text: 'nope' }), /disabled/)
    cfg.dmUid = 7
    cfg.dmMode = 'off'
    await assert.rejects(send.execute({ text: 'nope' }), /disabled/)

    await transcribe.execute({ bvid: BVID })
    assert.equal(f.biliCalls.at(-1).name, 'bili_transcribe_start')
    cfg.transcribe = false
    await assert.rejects(transcribe.execute({ bvid: BVID }), /disabled/)
    cfg.transcribe = true
    f.configState.asrInstalled = false
    await assert.rejects(transcribe.execute({ bvid: BVID }), /disabled/)
    assert.equal(f.biliCalls.at(-1).name, 'bili_transcribe_start')
  } finally { f.cleanup() }
})

test('runDuty resolves persona text without exposing its source path', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'duty-persona-test-'))
  const personaFile = join(dir, 'persona.md')
  writeFileSync(personaFile, 'Persona from explicit file')
  const f = fixture({ cfg: { ...baseConfig, personaSource: personaFile, personaPrompt: 'Prompt text' } })
  try {
    const result = await f.duty.runDuty({ trigger: 'auto' })
    const text = f.calls[0].messages.map((message) => message.content).join('\n')
    assert.match(text, /Persona from explicit file/)
    assert.equal(text.includes(personaFile), false)
    assert.equal(text.includes('Prompt text'), false)
    const task = f.taskStore.get(result.taskId)
    assert.equal(JSON.stringify(task).includes(personaFile), false)
    assert.equal(JSON.stringify(task).includes('Persona from explicit file'), false)
    assert.equal(task.state, 'completed')
  } finally {
    f.cleanup()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('runDuty uses direct persona prompt text when no persona source is configured', async () => {
  const f = fixture({ cfg: { ...baseConfig, personaPrompt: 'Call me Z' } })
  try {
    await f.duty.runDuty({ trigger: 'manual' })
    const text = f.calls[0].messages.map((message) => message.content).join('\n')
    assert.match(text, /Call me Z/)
    assert.match(text, /手动触发/)
  } finally { f.cleanup() }
})

test('runDuty defers duty DM until round end and appends token usage', async () => {
  const cfg = { ...baseConfig, dmMode: 'only', dmUid: 7, dmOwnerUid: 7 }
  const usage = { inputTokens: 120, outputTokens: 30, totalTokens: 150 }
  const f = fixture({
    cfg,
    run: async (input) => {
      const send = f.duty.toolsForRun(cfg).find((tool) => tool.name === 'bili_send_message')
      const ack = await send.execute({ text: '今天推荐 BV1xxxxxxxxx' }, { taskId: input.taskId })
      assert.equal(ack.deferred, true)
      assert.equal(f.biliCalls.filter((call) => call.name === 'bili_send_message').length, 0)
      return { state: 'completed', summary: 'done', error: null, usage }
    },
  })
  try {
    const result = await f.duty.runDuty({ trigger: 'auto' })
    assert.deepEqual(result.usage, usage)
    const sends = f.biliCalls.filter((call) => call.name === 'bili_send_message')
    assert.equal(sends.length, 1)
    assert.equal(sends[0].args.receiver_uid, 7)
    assert.match(sends[0].args.text, /今天推荐 BV1xxxxxxxxx/)
    assert.match(sends[0].args.text, /Token 消耗/)
    assert.match(sends[0].args.text, /输入 120/)
    assert.match(sends[0].args.text, /输出 30/)
    assert.match(sends[0].args.text, /合计 150/)
    const task = f.taskStore.get(result.taskId)
    assert.deepEqual(task.result.usage, usage)
  } finally { f.cleanup() }
})

test('deferred duty DM is capped at 500 chars after appending token usage', async () => {
  const cfg = { ...baseConfig, dmMode: 'only', dmUid: 7, dmOwnerUid: 7 }
  const usage = { inputTokens: 1, outputTokens: 2, totalTokens: 3 }
  const f = fixture({
    cfg,
    run: async (input) => {
      const send = f.duty.toolsForRun(cfg).find((tool) => tool.name === 'bili_send_message')
      await send.execute({ text: 'x'.repeat(500) }, { taskId: input.taskId })
      return { state: 'completed', summary: 'done', error: null, usage }
    },
  })
  try {
    await f.duty.runDuty({ trigger: 'auto' })
    const sent = f.biliCalls.filter((call) => call.name === 'bili_send_message')
    assert.equal(sent.length, 1)
    assert.ok(sent[0].args.text.length <= 500)
    assert.match(sent[0].args.text, /Token 消耗/)
  } finally { f.cleanup() }
})

test('runDuty reconciles a completed task left queued by a custom agent core', async () => {
  const f = fixture({
    run: async () => ({ state: 'completed', summary: 'done', error: null, usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 } }),
  })
  try {
    const result = await f.duty.runDuty({ trigger: 'auto' })
    assert.equal(result.state, 'completed')
    assert.equal(result.reportDay, '2026-11-07')
    assert.equal(result.reportRef, 'out/2026-11-07.md')
    const task = f.taskStore.get(result.taskId)
    assert.equal(task.state, 'completed')
    assert.equal(task.result.summary, 'done')
    assert.equal(task.result.report_ref, 'out/2026-11-07.md')
    assert.ok(task.started_at)
    assert.ok(task.finished_at)
  } finally { f.cleanup() }
})

test('runDuty reconciles a failed custom agent core without overriding an active task', async () => {
  const failing = fixture({
    run: async () => ({ state: 'failed', summary: null, usage: null, error: { code: 'provider_error', message: 'boom' } }),
  })
  try {
    const result = await failing.duty.runDuty({ trigger: 'auto' })
    assert.equal(result.state, 'failed')
    const task = failing.taskStore.get(result.taskId)
    assert.equal(task.state, 'failed')
    assert.equal(task.error.code, 'provider_error')
  } finally { failing.cleanup() }

  const active = fixture({
    run: async () => ({ state: 'failed', summary: null, usage: null, error: { code: 'task_start_failed', message: 'busy' } }),
  })
  try {
    const created = active.taskStore.create({ kind: 'duty_round', trigger: 'auto' })
    active.taskStore.transition(created.task_id, 'running')
    const result = await active.duty.runDuty({ taskId: created.task_id, trigger: 'auto' })
    assert.equal(result.taskId, created.task_id)
    assert.equal(active.taskStore.get(created.task_id).state, 'running')
  } finally { active.cleanup() }
})

test('runDuty integrates with the real bounded agent core and fixed-path tools', async () => {
  const appHome = mkdtempSync(join(tmpdir(), 'duty-integration-test-'))
  try {
    const taskStore = createTaskStore({ appHome })
    const stateStore = createStateStore({ appHome })
    const clock = () => new Date('2026-11-07T12:00:00.000Z')
    const configStore = { get: () => ({ ...baseConfig, asrInstalled: false }) }
    const bilibiliCore = { async call() { return { ok: true } }, async callRaw() { return { json: { ok: true }, images: [] } } }
    const bootstrap = createDutyAgent({
      agentCore: { run: async () => ({ state: 'completed', summary: 'unused', error: null, usage: null }) },
      bilibiliCore, stateStore, configStore, taskStore, clock, homeDir: '/home/user',
    })
    const tools = bootstrap.toolsForRun(configStore.get())
    let turn = 0
    const provider = {
      async complete() {
        turn++
        if (turn === 1) {
          return {
            assistantMessage: '',
            toolCalls: [{ id: 'call-0', name: 'bili_frames', arguments: { bvid: BVID, num: 3 } }],
            usage: { inputTokens: 2, outputTokens: 2, totalTokens: 4 },
          }
        }
        if (turn === 2) {
          return {
            assistantMessage: '',
            toolCalls: [{
              id: 'call-1',
              name: 'duty_report_append',
              arguments: { text: `### ${BVID}\nintegration report`, path: '/tmp/should-not-be-used' },
            }],
            usage: { inputTokens: 3, outputTokens: 4, totalTokens: 7 },
          }
        }
        return { assistantMessage: '本轮完成', toolCalls: [], usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } }
      },
    }
    const agentCore = createAgentCore({ provider, taskStore, toolRegistry: tools })
    const duty = createDutyAgent({
      agentCore, bilibiliCore, stateStore, configStore, taskStore, clock, homeDir: '/home/user',
    })
    const result = await duty.runDuty({ trigger: 'auto' })
    assert.equal(result.state, 'completed')
    assert.equal(result.taskId.length, 36)
    assert.match(stateStore.readReport({ day: '2026-11-07' }), /integration report/)
    const task = taskStore.get(result.taskId)
    assert.equal(task.state, 'completed')
    assert.equal(task.kind, 'duty_round')
    assert.equal(task.trigger, 'auto')
    assert.equal(task.result.summary, '本轮完成')
    assert.equal(JSON.stringify(task).includes('/tmp/should-not-be-used'), false)
  } finally { rmSync(appHome, { recursive: true, force: true }) }
})
