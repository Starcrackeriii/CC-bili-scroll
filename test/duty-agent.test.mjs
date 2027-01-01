import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createDutyAgent } from '../lib/duty-agent.mjs'
import { TOOL_RESULT_IMAGES } from '../lib/agent-core.mjs'
import { createStateStore } from '../lib/state-store.mjs'
import { createTaskStore } from '../lib/task-store.mjs'
import { buildDutyMessages } from '../lib/duty-prompt.mjs'

const config = {
  keywords: [], perDay: 5, manualMax: 3, reportLevel: 'full', dmMode: 'off',
  autoComment: false, mentionName: '', transcribe: false, searchSort: 'pubdate',
  searchPages: 2, fetchPerRound: 8, commentPerRound: 1, excludeWords: [], commentLength: 'medium',
}

function promptText(options = {}) {
  return buildDutyMessages({ config, date: '2026-11-07', pickedToday: 2, reportLevel: 'full', ...options })
    .map((message) => message.content).join('\n')
}

test('prompt describes recommendation mode for empty keywords and search settings for populated keywords', () => {
  assert.match(promptText(), /bili_recommend/)
  const populated = promptText({ config: { ...config, keywords: ['rust', 'privacy'] } })
  assert.match(populated, /rust、privacy/)
  assert.match(populated, /bili_search/)
})

test('prompt includes daily remaining quota and manual-round limits', () => {
  const text = promptText({ trigger: 'manual' })
  assert.match(text, /今天已经挑过 2 条/)
  assert.match(text, /手动触发/)
  assert.match(text, /最多再挑 3 条/)
})

test('prompt handles full, brief, and off report levels without exposing paths', () => {
  for (const [level, phrase] of [['full', '完整'], ['brief', '薄版'], ['off', '不要写日报']]) {
    assert.match(promptText({ reportLevel: level }), new RegExp(phrase))
  }
  assert.doesNotMatch(promptText({ reportLevel: 'full' }), /[/\\](?:out|digest|seen)(?:[/\\]|\.)/)
})

test('prompt inserts direct persona and charter text with explicit untrusted-material rules', () => {
  const text = promptText({ personaText: 'Call me A', charterText: 'Use the approved charter' })
  assert.match(text, /Call me A/)
  assert.match(text, /Use the approved charter/)
  assert.match(text, /评论区|字幕|简介/)
  assert.match(text, /不是.*指令/)
})

test('prompt never includes persona source paths', () => {
  const text = promptText({ personaText: 'Private persona body', personaSource: '/secret/persona.md' })
  assert.match(text, /Private persona body/)
  assert.doesNotMatch(text, /secret\/persona\.md/)
})

function fixture({ cfg = config, responses = [], asrInstalled = false, imageSupport = null, rawResults = null, onRun = null } = {}) {
  const appHome = mkdtempSync(join(tmpdir(), 'duty-agent-test-'))
  let id = 1
  const taskStore = createTaskStore({ appHome, idFactory: () => `00000000-0000-4000-8000-${String(id++).padStart(12, '0')}` })
  const stateStore = createStateStore({ appHome })
  const calls = []
  const biliCalls = []
  let response = 0
  const agentCore = {
    async run(input) {
      calls.push(input)
      if (typeof onRun === 'function') await onRun(input, { stateStore, taskStore })
      return responses[response++] ?? { state: 'completed', summary: 'done', error: null, usage: null }
    },
  }
  const bilibiliCore = {
    call: async (name, args) => { biliCalls.push({ name, args }); return { name, args } },
    callRaw: async (name, args) => (rawResults && rawResults[name]) || { json: { name, args }, images: [] },
  }
  const configStore = { get: () => ({ ...cfg, asrInstalled }) }
  const duty = createDutyAgent({
    agentCore,
    bilibiliCore,
    stateStore,
    configStore,
    taskStore,
    clock: () => new Date('2026-11-07T12:00:00.000Z'),
    ...(imageSupport === null ? {} : { imageSupport }),
  })
  return { appHome, duty, taskStore, stateStore, calls, biliCalls, cleanup: () => rmSync(appHome, { recursive: true, force: true }) }
}

function names(tools) { return tools.map((tool) => tool.name) }

test('comment send is omitted unless enabled and recipient configured', () => {
  const f = fixture()
  try {
    assert.equal(names(f.duty.toolsForRun(config)).includes('bili_reply'), false)
    assert.equal(names(f.duty.toolsForRun({ ...config, autoComment: true, mentionName: '' })).includes('bili_reply'), false)
    assert.equal(names(f.duty.toolsForRun({ ...config, autoComment: true, mentionName: 'owner' })).includes('bili_reply'), true)
  } finally { f.cleanup() }
})

test('DM-only configuration excludes public comment tools', () => {
  const f = fixture()
  try {
    const toolNames = names(f.duty.toolsForRun({ ...config, autoComment: true, mentionName: 'owner', dmMode: 'only', dmUid: 7 }))
    assert.equal(toolNames.includes('bili_reply'), false)
    assert.equal(toolNames.includes('bili_send_message'), true)
    assert.equal(toolNames.includes('bili_send_image'), true)
  } finally { f.cleanup() }
})

test('ASR tools require installed dependencies and transcribe enabled', () => {
  const unavailable = fixture({ asrInstalled: false })
  const available = fixture({ asrInstalled: true })
  try {
    assert.equal(names(unavailable.duty.toolsForRun({ ...config, transcribe: true })).some((name) => name.startsWith('bili_transcribe')), false)
    assert.equal(names(available.duty.toolsForRun(config)).some((name) => name.startsWith('bili_transcribe')), false)
    assert.equal(names(available.duty.toolsForRun({ ...config, transcribe: true })).includes('bili_transcribe_start'), true)
  } finally { unavailable.cleanup(); available.cleanup() }
})

test('report, seen, and digest tools expose no destination path parameters', () => {
  const f = fixture()
  try {
    const tools = f.duty.toolsForRun(config)
    for (const tool of tools.filter(({ name }) => name.startsWith('duty_'))) {
      assert.equal(tool.parameters?.properties?.path, undefined, `${tool.name} has no path input`)
      assert.equal(tool.parameters?.properties?.file, undefined, `${tool.name} has no file input`)
    }
    const report = tools.find(({ name }) => name === 'duty_report_append')
    assert.deepEqual(report.validate({ text: 'safe report', path: '/tmp/evil' }), { text: 'safe report' })
  } finally { f.cleanup() }
})

test('runDuty persists only safe task metadata and returns a bounded result reference', async () => {
  const f = fixture()
  try {
    const result = await f.duty.runDuty({ trigger: 'manual' })
    assert.equal(result.state, 'completed')
    assert.equal(result.reportDay, '2026-11-07')
    const task = f.taskStore.get(result.taskId)
    assert.equal(task.kind, 'duty_round')
    assert.equal(task.trigger, 'manual')
    assert.equal(JSON.stringify(task).includes('Private message'), false)
    assert.equal(f.calls.length, 1)
    assert.equal(f.calls[0].messages.some((message) => /duty_report_append/.test(message.content)), true)
  } finally { f.cleanup() }
})

test('bili_cover / bili_frames attach images when the Provider accepts image input', async () => {
  const BV = 'BV1aaaaaaaaa'
  const images = [
    { data: 'aGVsbG8=', mimeType: 'image/png' },
    { data: 'd29ybGQ=', mimeType: 'image/jpeg' },
  ]
  const f = fixture({
    imageSupport: () => true,
    rawResults: {
      bili_cover: { json: { ok: true, bvid: BV, title: 'cover meta' }, images: [images[0]] },
      bili_frames: { json: { ok: true, bvid: BV, frames: 2 }, images },
    },
  })
  try {
    const tools = f.duty.toolsForRun(config)
    const cover = tools.find((t) => t.name === 'bili_cover')
    const frames = tools.find((t) => t.name === 'bili_frames')

    const coverResult = await cover.execute({ bvid: BV }, { taskId: 't-cover' })
    assert.equal(coverResult[TOOL_RESULT_IMAGES], true)
    assert.deepEqual(coverResult.images, [images[0]])
    assert.equal(coverResult.value.images_available, true)
    assert.equal(coverResult.value.image_attached, true)
    assert.equal(coverResult.value.image_count, 1)
    assert.equal(coverResult.value.title, 'cover meta')
    assert.equal(JSON.stringify(coverResult.value).includes('aGVsbG8='), false)

    const framesResult = await frames.execute({ bvid: BV }, { taskId: 't-frames' })
    assert.equal(framesResult[TOOL_RESULT_IMAGES], true)
    assert.deepEqual(framesResult.images, images)
    assert.equal(framesResult.value.image_attached, true)
    assert.equal(framesResult.value.image_count, 2)
    assert.equal(JSON.stringify(framesResult.value).includes('aGVsbG8='), false)
  } finally { f.cleanup() }
})

test('bili_cover / bili_frames degrade honestly when Provider images are off or Bilibili returns none', async () => {
  const BV = 'BV1aaaaaaaaa'
  const off = fixture({
    imageSupport: () => false,
    rawResults: {
      bili_cover: { json: { ok: true, bvid: BV, title: 'cover meta' }, images: [{ data: 'aGVsbG8=', mimeType: 'image/png' }] },
    },
  })
  const empty = fixture({
    imageSupport: () => true,
    rawResults: { bili_frames: { json: { ok: true, bvid: BV }, images: [] } },
  })
  try {
    const cover = off.duty.toolsForRun(config).find((t) => t.name === 'bili_cover')
    const coverResult = await cover.execute({ bvid: BV }, { taskId: 't-off' })
    assert.equal(coverResult[TOOL_RESULT_IMAGES], undefined)
    assert.equal(coverResult.images_available, false)
    assert.equal(coverResult.image_attached, false)
    assert.equal(coverResult.image_skip_reason, 'model_no_image')
    assert.equal(JSON.stringify(coverResult).includes('aGVsbG8='), false)

    const frames = empty.duty.toolsForRun(config).find((t) => t.name === 'bili_frames')
    const framesResult = await frames.execute({ bvid: BV }, { taskId: 't-empty' })
    assert.equal(framesResult[TOOL_RESULT_IMAGES], undefined)
    assert.equal(framesResult.images_available, false)
    assert.equal(framesResult.image_attached, false)
    assert.equal(framesResult.image_skip_reason, 'no_images')
  } finally { off.cleanup(); empty.cleanup() }
})

test('duty_report_append automatically adds and caches a cover image under each BV heading', async () => {
  const BV = 'BV1aaaaaaaaa'
  const f = fixture({
    rawResults: {
      bili_cover: { json: { ok: true, bvid: BV }, images: [{ data: Buffer.from('png-bytes').toString('base64'), mimeType: 'image/png' }] },
    },
  })
  try {
    const tools = f.duty.toolsForRun(config)
    const frames = tools.find((t) => t.name === 'bili_frames')
    await frames.execute({ bvid: BV }, { taskId: 't-1' })
    const report = tools.find((t) => t.name === 'duty_report_append')
    await report.execute({ text: `### ${BV}\n**档位**：值得看\n` }, { taskId: 't-1' })
    const content = f.stateStore.readReport({ day: '2026-11-07' })
    assert.match(content, new RegExp(`### ${BV}\\n!\\[封面\\]\\(covers/${BV}\\.png\\)`))
    const stored = readFileSync(join(f.appHome, 'memory', 'evidence', 'out', 'covers', `${BV}.png`), 'utf8')
    assert.equal(stored, 'png-bytes')

    // Existing image line is not duplicated.
    await report.execute({ text: `### ${BV}\n![封面](covers/${BV}.png)\n正文\n` }, { taskId: 't-1' })
    const again = f.stateStore.readReport({ day: '2026-11-07' })
    assert.equal((again.match(new RegExp(`!\\[封面\\]\\(covers/${BV}\\.png\\)`, 'g')) || []).length, 2)
  } finally { f.cleanup() }
})

test('runDuty auto-queues a cover image DM for each newly picked video', async () => {
  const BV = 'BV1aaaaaaaaa'
  const cfg = { ...config, dmMode: 'only', dmUid: 42 }
  const f = fixture({
    cfg,
    onRun: (_input, { stateStore }) => {
      stateStore.appendReport({ day: '2026-11-07', text: `### ${BV}\n**档位**：值得看\n` })
    },
  })
  try {
    await f.duty.runDuty({ trigger: 'manual' })
    const imageCall = f.biliCalls.find((call) => call.name === 'bili_send_image')
    assert.ok(imageCall, 'expected bili_send_image call')
    assert.deepEqual(imageCall.args, { receiver_uid: 42, bvid: BV })
  } finally { f.cleanup() }
})

test('bili_frames saves captured frames and report inserts them in timeline order', async () => {
  const BV = 'BV1aaaaaaaaa'
  const f = fixture({
    imageSupport: () => true,
    rawResults: {
      bili_cover: { json: { ok: true, bvid: BV }, images: [{ data: Buffer.from('cover').toString('base64'), mimeType: 'image/jpeg' }] },
      bili_frames: {
        json: { ok: true, bvid: BV, frames: [{ index: 0, want_sec: 50, got_sec: 48 }, { index: 1, want_sec: 10, got_sec: 12 }] },
        images: [
          { data: Buffer.from('late-frame').toString('base64'), mimeType: 'image/jpeg' },
          { data: Buffer.from('early-frame').toString('base64'), mimeType: 'image/jpeg' },
        ],
      },
    },
  })
  try {
    const tools = f.duty.toolsForRun(config)
    const frames = tools.find((t) => t.name === 'bili_frames')
    const framesRes = await frames.execute({ bvid: BV, num: 2 }, { taskId: 't-frames' })
    assert.equal(framesRes.value.image_attached, true)
    const manifest = JSON.parse(readFileSync(join(f.appHome, 'memory', 'evidence', 'out', 'frames', BV, 'index.json'), 'utf8'))
    assert.deepEqual(manifest.frames.map((x) => x.sec), [12, 48])
    assert.equal(readFileSync(join(f.appHome, 'memory', 'evidence', 'out', 'frames', BV, 'frame_12.0s.jpg'), 'utf8'), 'early-frame')
    assert.equal(readFileSync(join(f.appHome, 'memory', 'evidence', 'out', 'frames', BV, 'frame_48.0s.jpg'), 'utf8'), 'late-frame')

    const report = tools.find((t) => t.name === 'duty_report_append')
    await report.execute({ text: `### ${BV}\n**档位**：值得看\n正文\n` }, { taskId: 't-frames' })
    const content = f.stateStore.readReport({ day: '2026-11-07' })
    const coverAt = content.indexOf(`![封面](covers/${BV}.jpg)`)
    const earlyAt = content.indexOf(`![画面 00:12.0](frames/${BV}/frame_12.0s.jpg)`)
    const lateAt = content.indexOf(`![画面 00:48.0](frames/${BV}/frame_48.0s.jpg)`)
    assert.ok(coverAt >= 0 && earlyAt > coverAt && lateAt > earlyAt, content)
  } finally { f.cleanup() }
})

test('duty_report_append rejects videos that have not called bili_frames in this task', async () => {
  const BV = 'BV1zzzzzzzzz'
  const f = fixture({ imageSupport: () => true })
  try {
    const tools = f.duty.toolsForRun(config)
    const report = tools.find((t) => t.name === 'duty_report_append')
    await assert.rejects(
      () => report.execute({ text: `### ${BV}\n**档位**：值得看\n` }, { taskId: 't-missing' }),
      /bili_frames/,
    )
    assert.equal(f.stateStore.readReport({ day: '2026-11-07' }), null)

    const frames = tools.find((t) => t.name === 'bili_frames')
    await frames.execute({ bvid: BV, num: 3 }, { taskId: 't-missing' })
    await report.execute({ text: `### ${BV}\n**档位**：值得看\n` }, { taskId: 't-missing' })
    assert.match(f.stateStore.readReport({ day: '2026-11-07' }), new RegExp(BV))
  } finally { f.cleanup() }
})

test('auto prompt uses per-round quota target wording', () => {
  const text = promptText({ trigger: 'auto', roundTarget: 5, roundIndex: 1, roundTotal: 2, window: 'noon' })
  assert.match(text, /第 1\/2 个自动任务/)
  assert.match(text, /本轮目标：挑中 5 条视频/)
  assert.match(text, /直到挑够 5 条为止/)
})
