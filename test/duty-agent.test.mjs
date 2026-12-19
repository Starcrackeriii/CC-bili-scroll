import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createDutyAgent } from '../lib/duty-agent.mjs'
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

function fixture({ cfg = config, responses = [], asrInstalled = false } = {}) {
  const appHome = mkdtempSync(join(tmpdir(), 'duty-agent-test-'))
  let id = 1
  const taskStore = createTaskStore({ appHome, idFactory: () => `00000000-0000-4000-8000-${String(id++).padStart(12, '0')}` })
  const stateStore = createStateStore({ appHome })
  const calls = []
  let response = 0
  const agentCore = {
    async run(input) {
      calls.push(input)
      return responses[response++] ?? { state: 'completed', summary: 'done', error: null, usage: null }
    },
  }
  const bilibiliCore = {
    call: async (name, args) => ({ name, args }),
    callRaw: async (name, args) => ({ json: { name, args }, images: [] }),
  }
  const configStore = { get: () => ({ ...cfg, asrInstalled }) }
  const duty = createDutyAgent({ agentCore, bilibiliCore, stateStore, configStore, taskStore, clock: () => new Date('2026-11-07T12:00:00.000Z') })
  return { appHome, duty, taskStore, stateStore, calls, cleanup: () => rmSync(appHome, { recursive: true, force: true }) }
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
