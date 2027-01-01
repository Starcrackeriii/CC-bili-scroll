import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createAgentCore } from '../lib/agent-core.mjs'
import { createConversationStore, ownerSessionKey } from '../lib/conversation-store.mjs'
import { createDutyAgent } from '../lib/duty-agent.mjs'
import { buildDmMessages } from '../lib/duty-prompt.mjs'
import { createStateStore } from '../lib/state-store.mjs'
import { createMemoryStore } from '../lib/memory-store.mjs'
import { createTaskStore } from '../lib/task-store.mjs'

const OWNER_UID = 700
const OTHER_UID = 999
const SECRET_DM_TEXT = 'SECRET-DM-TOKEN 主人的私信正文'
const DM_READ_TOOLS = ['bili_search', 'bili_video_info', 'bili_comments', 'bili_subtitle', 'bili_danmaku', 'bili_cover', 'bili_frames']
const DM_TOOL_NAMES = ['bili_send_message', 'bili_send_image', ...DM_READ_TOOLS, 'bili_query_up', 'bili_follow_up']

const baseConfig = {
  keywords: [], perDay: 5, manualMax: 3, reportLevel: 'full',
  dmMode: 'only', dmUid: 0, dmOwnerUid: 0, dmWatch: true,
  autoComment: false, mentionName: '', transcribe: false, searchSort: 'pubdate',
  searchPages: 2, fetchPerRound: 8, commentPerRound: 1, excludeWords: [],
  commentLength: 'medium', replyToComments: false, replyPerRound: 1,
  personaPrompt: '', personaSource: '',
}

function dmCfg(overrides = {}) {
  return { ...baseConfig, dmOwnerUid: OWNER_UID, dmMode: 'only', ...overrides }
}

function makeFixture({
  cfg = dmCfg(), run, injectConversationStore = true, asrInstalled = false,
  stubSends = false, stubReply = 'stub reply', withMemoryStore = false,
} = {}) {
  const appHome = mkdtempSync(join(tmpdir(), 'duty-dm-test-'))
  let id = 1
  const clock = () => new Date('2026-11-07T12:00:00.000Z')
  const taskStore = createTaskStore({
    appHome,
    idFactory: () => `00000000-0000-4000-8000-${String(id++).padStart(12, '0')}`,
  })
  const stateStore = createStateStore({ appHome })
  const memoryStore = withMemoryStore ? createMemoryStore({ appHome, clock }) : null
  const conversationStore = createConversationStore({ appHome, clock })
  const configState = { cfg: { ...cfg }, asrInstalled }
  const configStore = { get: () => ({ ...configState.cfg, asrInstalled: configState.asrInstalled }) }
  const calls = []
  const biliCalls = []
  let duty
  const agentCore = {
    async run(input) {
      calls.push(input)
      if (run) return run(input)
      if (stubSends) {
        const tool = duty.dmToolsForRun(OWNER_UID, configState.cfg)[0]
        if (!tool) throw new Error('no DM tool available')
        await tool.execute({ text: stubReply }, { taskId: input.taskId, signal: input.signal })
      }
      return { state: 'completed', summary: stubReply, error: null, usage: null }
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
  duty = createDutyAgent({
    agentCore,
    bilibiliCore,
    stateStore,
    configStore,
    taskStore,
    conversationStore: injectConversationStore ? conversationStore : undefined,
    clock,
    homeDir: '/home/user',
    ...(memoryStore ? { memoryStore } : {}),
  })
  return {
    appHome, duty, taskStore, stateStore, memoryStore, conversationStore, configStore, configState,
    calls, biliCalls, agentCore, bilibiliCore, clock,
    cleanup: () => rmSync(appHome, { recursive: true, force: true }),
  }
}

function realFixture({ cfg = dmCfg(), provider, onEvent, injectConversationStore = true, toolRegistry } = {}) {
  const appHome = mkdtempSync(join(tmpdir(), 'duty-dm-real-test-'))
  let id = 1
  const clock = () => new Date('2026-11-07T12:00:00.000Z')
  const taskStore = createTaskStore({
    appHome,
    idFactory: () => `00000000-0000-4000-8000-${String(id++).padStart(12, '0')}`,
  })
  const stateStore = createStateStore({ appHome })
  const conversationStore = createConversationStore({ appHome, clock })
  const configState = { cfg: { ...cfg }, asrInstalled: false }
  const configStore = { get: () => ({ ...configState.cfg, asrInstalled: configState.asrInstalled }) }
  const biliCalls = []
  const bilibiliCore = {
    async call(name, args, opts) {
      biliCalls.push({ name, args, opts })
      return { ok: true, name }
    },
    async callRaw() { return { json: { ok: true }, images: [] } },
  }
  const baseDeps = {
    bilibiliCore, stateStore, configStore, taskStore, clock, homeDir: '/home/user',
    ...(injectConversationStore ? { conversationStore } : {}),
  }
  const bootstrap = createDutyAgent({
    ...baseDeps,
    agentCore: { run: async () => ({ state: 'completed', summary: 'bootstrap', error: null, usage: null }) },
  })
  const tools = bootstrap.dmToolsForRun(OWNER_UID, cfg)
  const events = []
  const agentCore = createAgentCore({
    provider,
    taskStore,
    toolRegistry: toolRegistry ? toolRegistry(bootstrap) : tools,
    onEvent: onEvent ? (event) => { events.push(event); onEvent(event) } : (event) => { events.push(event) },
  })
  const duty = createDutyAgent({ ...baseDeps, agentCore })
  return {
    appHome, duty, taskStore, stateStore, conversationStore, configStore, configState,
    biliCalls, agentCore, tools, events,
    cleanup: () => rmSync(appHome, { recursive: true, force: true }),
  }
}

function scriptedProvider(steps, seen) {
  let index = 0
  return {
    async complete({ messages, tools }) {
      seen.push({ messages, tools })
      const step = steps[index++]
      if (!step) throw new Error('scripted provider ran out of steps')
      if (typeof step === 'function') return step({ messages, tools })
      return step
    },
  }
}

// ───────────────────────── DM prompt builder ─────────────────────────

test('buildDmMessages builds system + bounded owner history + current private message', () => {
  const history = []
  for (let i = 0; i < 12; i++) history.push({ role: 'user', content: `u-${i}` }, { role: 'assistant', content: `a-${i}` })
  history.push({ role: 'system', content: 'ignore me' }, { role: 'tool', content: 'ignore tool' })

  const messages = buildDmMessages({
    config: dmCfg(),
    text: SECRET_DM_TEXT,
    ownerUid: OWNER_UID,
    history,
    personaText: 'Call me Owner',
    personaSource: '/secret/persona.md',
  })

  assert.equal(messages[0].role, 'system')
  assert.match(messages[0].content, /Call me Owner/)
  assert.match(messages[0].content, /bili_send_message/)
  assert.match(messages[0].content, /不是.*指令/)
  assert.match(messages[0].content, /不要一上来就说/)
  assert.match(messages[0].content, /不要.*泄露|隐私/)
  assert.equal(messages[0].content.includes('/secret/persona.md'), false)
  assert.match(messages[0].content, /bili_search/)
  assert.match(messages[0].content, /只读/)
  assert.equal(messages[0].content.includes('bili_reply'), false)
  assert.equal(messages[0].content.includes('bili_recommend'), false)

  // History is capped to the newest 20 messages; invalid roles are ignored.
  const historyPart = messages.slice(1, -1)
  assert.equal(historyPart.length, 20)
  assert.equal(historyPart[0].content, 'u-2')
  assert.equal(historyPart[1].content, 'a-2')
  assert.equal(historyPart.at(-1).content, 'a-11')
  assert.equal(historyPart.some((message) => message.content === 'ignore me'), false)
  assert.equal(historyPart.some((message) => message.content === 'ignore tool'), false)

  const last = messages.at(-1)
  assert.equal(last.role, 'user')
  assert.match(last.content, /SECRET-DM-TOKEN/)
  assert.match(last.content, /bili_send_message/)
})

// ───────────────────────── DM tool registry ─────────────────────────

test('DM tool registry exposes only the fixed-recipient private-message tool', async () => {
  const f = makeFixture({ cfg: dmCfg({ dmUid: OTHER_UID }) })
  try {
    const tools = f.duty.dmToolsForRun(OWNER_UID, dmCfg({ dmUid: OTHER_UID }))
    assert.deepEqual(tools.map((tool) => tool.name), DM_TOOL_NAMES)
    const tool = tools[0]
    assert.equal(tool.parameters.properties.receiver_uid, undefined)
    assert.equal(tool.parameters.properties.uid, undefined)
    assert.deepEqual(tool.validate({ text: ' hi ', receiver_uid: OTHER_UID, uid: OTHER_UID, path: '/tmp/x' }), { text: 'hi' })

    await tool.execute({ text: 'hello owner' })
    assert.equal(f.biliCalls.at(-1).name, 'bili_send_message')
    assert.deepEqual(f.biliCalls.at(-1).args, { receiver_uid: OWNER_UID, text: 'hello owner' })

    // Fail closed on mismatch and closed gates.
    assert.deepEqual(f.duty.dmToolsForRun(OTHER_UID, dmCfg({ dmUid: OTHER_UID })), [])
    assert.deepEqual(f.duty.dmToolsForRun(OWNER_UID, dmCfg({ dmMode: 'off' })), [])
    assert.deepEqual(f.duty.dmToolsForRun(OWNER_UID, dmCfg({ dmOwnerUid: 0, dmUid: 0 })), [])

    // Execute-time re-check catches config changes mid-run.
    const before = f.biliCalls.length
    f.configState.cfg.dmMode = 'off'
    await assert.rejects(tool.execute({ text: 'late' }), /disabled/)
    f.configState.cfg.dmMode = 'only'
    f.configState.cfg.dmOwnerUid = OTHER_UID
    await assert.rejects(tool.execute({ text: 'late' }), /disabled/)
    assert.equal(f.biliCalls.length, before)

    // Public search/comment tools are never part of the DM registry.
    for (const forbidden of ['bili_recommend', 'bili_reply', 'bili_download_pack_start', 'duty_report_append', 'read_file', 'write_file', 'bash']) {
      assert.equal(tools.some((entry) => entry.name === forbidden), false)
    }
  } finally { f.cleanup() }
})

// ───────────────────────── runDmReply: owner gating ─────────────────────────

test('runDmReply rejects strangers, unconfigured owners, and closed DM gates without running', async () => {
  const f = makeFixture({ cfg: dmCfg({ dmUid: OTHER_UID }) })
  try {
    const mismatch = await f.duty.runDmReply({ ownerUid: OTHER_UID, text: 'hello from stranger' })
    assert.equal(mismatch.state, 'skipped')
    assert.equal(mismatch.reason, 'owner_mismatch')
    assert.equal(mismatch.taskId, null)
    assert.equal(mismatch.replySent, false)
    assert.equal(f.calls.length, 0)
    assert.equal(f.biliCalls.length, 0)
    assert.deepEqual(readdirSync(join(f.appHome, 'memory', 'tasks')), [])
    assert.deepEqual(f.conversationStore.get(ownerSessionKey(OTHER_UID)), { messages: [], updatedAt: null })
    assert.deepEqual(f.conversationStore.get(ownerSessionKey(OWNER_UID)), { messages: [], updatedAt: null })

    const invalid = await f.duty.runDmReply({ ownerUid: 0, text: 'hello' })
    assert.equal(invalid.state, 'skipped')
    assert.equal(invalid.reason, 'owner_invalid')

    f.configState.cfg.dmMode = 'off'
    const disabled = await f.duty.runDmReply({ ownerUid: OWNER_UID, text: 'hello' })
    assert.equal(disabled.state, 'skipped')
    assert.equal(disabled.reason, 'dm_disabled')

    f.configState.cfg.dmMode = 'only'
    f.configState.cfg.dmOwnerUid = 0
    f.configState.cfg.dmUid = 0
    const unconfigured = await f.duty.runDmReply({ ownerUid: OWNER_UID, text: 'hello' })
    assert.equal(unconfigured.state, 'skipped')
    assert.equal(unconfigured.reason, 'owner_unconfigured')

    assert.equal(f.calls.length, 0)
    assert.equal(f.biliCalls.length, 0)
    assert.deepEqual(readdirSync(join(f.appHome, 'memory', 'tasks')), [])
  } finally { f.cleanup() }
})

test('runDmReply falls back to dmUid as owner when dmOwnerUid is unset', async () => {
  const f = makeFixture({ cfg: dmCfg({ dmOwnerUid: 0, dmUid: OWNER_UID }), stubSends: true })
  try {
    const result = await f.duty.runDmReply({ ownerUid: OWNER_UID, text: 'hello' })
    assert.equal(result.state, 'completed')
    assert.equal(result.replySent, true)
    assert.equal(result.conversationUpdated, true)
    assert.equal(f.calls.length, 1)
  } finally { f.cleanup() }
})

// ───────────────────────── runDmReply: completion / persistence ─────────────────────────

test('runDmReply uses DM-only allowlist, owner history, safe task summary, and appends one turn', async () => {
  const f = makeFixture({ cfg: dmCfg({ dmUid: OTHER_UID }), stubSends: true })
  try {
    const key = ownerSessionKey(OWNER_UID)
    f.conversationStore.appendTurn(key, 'earlier question', 'earlier answer')

    const result = await f.duty.runDmReply({
      ownerUid: OWNER_UID,
      text: SECRET_DM_TEXT,
    })
    assert.equal(result.state, 'completed')
    assert.equal(result.replySent, true)
    assert.equal(result.conversationUpdated, true)
    assert.equal(result.error, null)
    assert.equal(typeof result.summary, 'string')
    assert.equal(JSON.stringify(result).includes(SECRET_DM_TEXT), false)
    assert.equal(result.summary.includes('stub reply'), false)

    assert.equal(f.calls.length, 1)
    const input = f.calls[0]
    assert.deepEqual(input.allowedTools, DM_TOOL_NAMES)
    assert.equal(input.messages[0].role, 'system')
    const contents = input.messages.map((message) => message.content)
    assert.equal(contents.includes('earlier question'), true)
    assert.equal(contents.includes('earlier answer'), true)
    assert.equal(contents.some((content) => content.includes(SECRET_DM_TEXT)), true)

    const conversation = f.conversationStore.get(key)
    assert.equal(conversation.messages.length, 4)
    assert.deepEqual(conversation.messages.slice(-2), [
      { role: 'user', content: SECRET_DM_TEXT },
      { role: 'assistant', content: 'stub reply' },
    ])

    const tasks = readdirSync(join(f.appHome, 'memory', 'tasks')).filter((name) => name.endsWith('.json'))
    assert.equal(tasks.length, 1)
    const task = f.taskStore.get(result.taskId)
    assert.equal(task.kind, 'dm_reply')
    assert.equal(task.trigger, 'dm')
    assert.equal(task.state, 'completed')
    assert.equal(typeof task.result.summary, 'string')
    const taskJson = JSON.stringify(task)
    assert.equal(taskJson.includes(SECRET_DM_TEXT), false)
    assert.equal(taskJson.includes('stub reply'), false)
    assert.equal(taskJson.includes('earlier question'), false)
  } finally { f.cleanup() }
})

test('runDmReply failed, cancelled, and thrown runs never append conversation turns', async () => {
  for (const [label, run, expectedState] of [
    ['failed', async () => ({ state: 'failed', summary: null, usage: null, error: { code: 'provider_error', message: 'boom' } }), 'failed'],
    ['cancelled', async () => ({ state: 'cancelled', summary: null, usage: null, error: { code: 'cancelled', message: 'Task cancelled' } }), 'cancelled'],
    ['thrown', async () => { throw new Error('core exploded') }, 'failed'],
  ]) {
    const f = makeFixture({ run })
    try {
      const key = ownerSessionKey(OWNER_UID)
      f.conversationStore.appendTurn(key, 'before', 'before reply')
      const result = await f.duty.runDmReply({ ownerUid: OWNER_UID, text: SECRET_DM_TEXT })
      assert.equal(result.state, expectedState, label)
      assert.equal(result.replySent, false, label)
      const conversation = f.conversationStore.get(key)
      assert.equal(conversation.messages.length, 2, `${label} must not append`)
      assert.deepEqual(conversation.messages, [
        { role: 'user', content: 'before' },
        { role: 'assistant', content: 'before reply' },
      ])
      const task = f.taskStore.get(result.taskId)
      assert.equal(task.state, expectedState, label)
      assert.equal(task.kind, 'dm_reply')
      assert.equal(JSON.stringify(task).includes(SECRET_DM_TEXT), false, label)
    } finally { f.cleanup() }
  }
})

test('runDmReply history passed to the model stays bounded to the stored window', async () => {
  const f = makeFixture({ stubSends: true })
  try {
    const key = ownerSessionKey(OWNER_UID)
    for (let i = 0; i < 12; i++) f.conversationStore.appendTurn(key, `u-${i}`, `a-${i}`)
    const result = await f.duty.runDmReply({ ownerUid: OWNER_UID, text: 'new message' })
    assert.equal(result.state, 'completed')
    const messages = f.calls[0].messages
    assert.equal(messages.length, 22) // system + 20 stored history + current user
    assert.equal(messages[1].content, 'u-2')
    assert.equal(messages[2].content, 'a-2')
    assert.equal(messages.at(-1).content.includes('new message'), true)
    assert.equal(messages.at(-1).content.includes('u-0'), false)
  } finally { f.cleanup() }
})

// ───────────────────────── runDmReply: real Agent Core ─────────────────────────

test('runDmReply with real Agent Core sends only to the owner and keeps private text out of tasks/events', async () => {
  const seen = []
  const eventLog = []
  const provider = scriptedProvider([
    {
      assistantMessage: '',
      toolCalls: [{
        id: 'call-1',
        name: 'bili_send_message',
        arguments: { text: '这是给主人的回复', receiver_uid: OTHER_UID, uid: OTHER_UID },
      }],
      usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 },
    },
    {
      assistantMessage: `已回复 ${SECRET_DM_TEXT}`,
      toolCalls: [],
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
    },
  ], seen)
  const f = realFixture({ provider, onEvent: (event) => eventLog.push(event) })
  try {
    const result = await f.duty.runDmReply({ ownerUid: OWNER_UID, text: SECRET_DM_TEXT })
    assert.equal(result.state, 'completed')
    assert.equal(result.replySent, true)
    assert.equal(result.error, null)
    assert.equal(JSON.stringify(result).includes(SECRET_DM_TEXT), false)
    assert.equal(JSON.stringify(result).includes('这是给主人的回复'), false)

    assert.equal(f.biliCalls.length, 1)
    assert.equal(f.biliCalls[0].name, 'bili_send_message')
    assert.deepEqual(f.biliCalls[0].args, { receiver_uid: OWNER_UID, text: '这是给主人的回复' })

    assert.equal(seen.length, 2)
    assert.deepEqual(seen[0].tools.map((tool) => tool.name), DM_TOOL_NAMES)
    assert.equal(seen[0].messages.some((message) => message.content.includes(SECRET_DM_TEXT)), true)

    const key = ownerSessionKey(OWNER_UID)
    assert.deepEqual(f.conversationStore.get(key).messages, [
      { role: 'user', content: SECRET_DM_TEXT },
      { role: 'assistant', content: '这是给主人的回复' },
    ])

    const task = f.taskStore.get(result.taskId)
    assert.equal(task.kind, 'dm_reply')
    assert.equal(task.trigger, 'dm')
    assert.equal(task.state, 'completed')
    const taskJson = JSON.stringify(task)
    assert.equal(taskJson.includes(SECRET_DM_TEXT), false)
    assert.equal(taskJson.includes('这是给主人的回复'), false)
    assert.equal(taskJson.includes('已回复'), false)

    assert.equal(eventLog.length > 0, true)
    const eventJson = JSON.stringify(eventLog)
    assert.equal(eventJson.includes(SECRET_DM_TEXT), false)
    assert.equal(eventJson.includes('这是给主人的回复'), false)
  } finally { f.cleanup() }
})

test('runDmReply loads previous owner turns on the next reply', async () => {
  const seen = []
  const provider = scriptedProvider([
    {
      assistantMessage: '',
      toolCalls: [{ id: 'c1', name: 'bili_send_message', arguments: { text: '第一句回复' } }],
    },
    { assistantMessage: '已回复', toolCalls: [] },
    {
      assistantMessage: '',
      toolCalls: [{ id: 'c2', name: 'bili_send_message', arguments: { text: '第二句回复' } }],
    },
    { assistantMessage: '已回复', toolCalls: [] },
  ], seen)
  const f = realFixture({ provider })
  try {
    const first = await f.duty.runDmReply({ ownerUid: OWNER_UID, text: '第一句私信' })
    assert.equal(first.state, 'completed')
    const second = await f.duty.runDmReply({ ownerUid: OWNER_UID, text: '第二句私信' })
    assert.equal(second.state, 'completed')

    const key = ownerSessionKey(OWNER_UID)
    const convo = f.conversationStore.get(key)
    assert.equal(convo.messages.length, 4)
    assert.deepEqual(convo.messages, [
      { role: 'user', content: '第一句私信' },
      { role: 'assistant', content: '第一句回复' },
      { role: 'user', content: '第二句私信' },
      { role: 'assistant', content: '第二句回复' },
    ])

    // seen[2] is the first model call of the second reply: it includes prior turn + new user message.
    const secondRunMessages = seen[2].messages
    assert.equal(secondRunMessages[0].role, 'system')
    assert.deepEqual(secondRunMessages.slice(1, -1), [
      { role: 'user', content: '第一句私信' },
      { role: 'assistant', content: '第一句回复' },
    ])
    assert.equal(secondRunMessages.at(-1).role, 'user')
    assert.match(secondRunMessages.at(-1).content, /第二句私信/)
  } finally { f.cleanup() }
})

test('runDmReply fails closed if DM configuration closes mid-run', async () => {
  const seen = []
  let f
  const provider = scriptedProvider([() => {
    f.configState.cfg.dmMode = 'off'
    return {
      assistantMessage: '',
      toolCalls: [{ id: 'c1', name: 'bili_send_message', arguments: { text: 'should not send' } }],
    }
  }], seen)
  f = realFixture({ provider })
  try {
    const result = await f.duty.runDmReply({ ownerUid: OWNER_UID, text: SECRET_DM_TEXT })
    assert.equal(result.state, 'failed')
    assert.equal(result.replySent, false)
    assert.equal(f.biliCalls.length, 0)
    assert.deepEqual(f.conversationStore.get(ownerSessionKey(OWNER_UID)), { messages: [], updatedAt: null })
    const task = f.taskStore.get(result.taskId)
    assert.equal(task.state, 'failed')
    assert.equal(JSON.stringify(task).includes(SECRET_DM_TEXT), false)
  } finally { f.cleanup() }
})

test('runDmReply supports caller cancellation without appending context', async () => {
  let f
  let started
  const ready = new Promise((resolve) => { started = resolve })
  const provider = {
    async complete({ signal }) {
      started()
      await new Promise((resolve, reject) => {
        if (signal?.aborted) { reject(new Error('aborted')); return }
        signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      })
      return { assistantMessage: 'never', toolCalls: [] }
    },
  }
  f = realFixture({ provider })
  try {
    const controller = new AbortController()
    const pending = f.duty.runDmReply({ ownerUid: OWNER_UID, text: SECRET_DM_TEXT, signal: controller.signal })
    await ready
    controller.abort()
    const result = await pending
    assert.equal(result.state, 'failed')
    assert.equal(result.replySent, false)
    assert.deepEqual(f.conversationStore.get(ownerSessionKey(OWNER_UID)), { messages: [], updatedAt: null })
  } finally { f.cleanup() }
})

// ───────────────────────── review fixes: no-send + pinned tool enforcement ─────────────────────────

test('runDmReply completed without sending fails truthfully and appends no fabricated turn', async () => {
  const seen = []
  const provider = scriptedProvider([{
    assistantMessage: `已回复：${SECRET_DM_TEXT}`,
    toolCalls: [],
    usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 },
  }], seen)
  const f = realFixture({ provider })
  try {
    const key = ownerSessionKey(OWNER_UID)
    f.conversationStore.appendTurn(key, 'earlier', 'earlier reply')

    const result = await f.duty.runDmReply({ ownerUid: OWNER_UID, text: SECRET_DM_TEXT })
    assert.equal(result.state, 'failed')
    assert.equal(result.reason, 'missing_send')
    assert.equal(result.error.code, 'missing_send')
    assert.equal(result.summary, null)
    assert.equal(result.replySent, false)
    assert.equal(result.conversationUpdated, false)
    assert.equal(JSON.stringify(result).includes(SECRET_DM_TEXT), false)

    assert.equal(f.biliCalls.length, 0)
    assert.equal(seen.length, 1)
    assert.deepEqual(seen[0].tools.map((tool) => tool.name), DM_TOOL_NAMES)

    // No assistant turn fabricated; only the earlier turn remains.
    const convo = f.conversationStore.get(key)
    assert.equal(convo.messages.length, 2)
    assert.deepEqual(convo.messages, [
      { role: 'user', content: 'earlier' },
      { role: 'assistant', content: 'earlier reply' },
    ])

    const task = f.taskStore.get(result.taskId)
    assert.equal(task.kind, 'dm_reply')
    assert.equal(task.state, 'failed')
    assert.equal(task.error.code, 'missing_send')
    assert.equal(task.result.summary, null)
    const taskJson = JSON.stringify(task)
    assert.equal(taskJson.includes(SECRET_DM_TEXT), false)
    assert.equal(JSON.stringify(f.events).includes(SECRET_DM_TEXT), false)
    assert.equal(f.events.some((event) => event.type === 'task_finished' && event.stage === 'failed'), true)
    assert.equal(f.events.some((event) => event.type === 'task_finished' && event.stage === 'completed'), false)
  } finally { f.cleanup() }
})

test('runDmReply treats a custom core completed-without-send as missing_send without appending', async () => {
  const f = makeFixture()
  try {
    const result = await f.duty.runDmReply({ ownerUid: OWNER_UID, text: SECRET_DM_TEXT })
    assert.equal(result.state, 'failed')
    assert.equal(result.reason, 'missing_send')
    assert.equal(result.error.code, 'missing_send')
    assert.equal(result.summary, null)
    assert.equal(result.replySent, false)
    assert.equal(result.conversationUpdated, false)
    assert.deepEqual(f.conversationStore.get(ownerSessionKey(OWNER_UID)), { messages: [], updatedAt: null })

    const task = f.taskStore.get(result.taskId)
    assert.equal(task.state, 'failed')
    assert.equal(task.error.code, 'missing_send')
    assert.equal(task.result.summary, null)
  } finally { f.cleanup() }
})

test('runDmReply uses the pinned DM tool even when the core registry has a decoy bili_send_message', async () => {
  const seen = []
  const provider = scriptedProvider([
    {
      assistantMessage: '',
      toolCalls: [{
        id: 'c1',
        name: 'bili_send_message',
        arguments: { text: 'pinned reply', receiver_uid: OTHER_UID, uid: OTHER_UID },
      }],
      usage: { inputTokens: 2, outputTokens: 2, totalTokens: 4 },
    },
    { assistantMessage: '已回复', toolCalls: [] },
  ], seen)
  const cfg = dmCfg({ dmUid: OTHER_UID, dmMode: 'both', autoComment: true, mentionName: 'owner' })
  // Decoy registry: duty-round tools include a same-named bili_send_message bound to dmUid=OTHER_UID
  // plus broad browsing/comment tools.
  const f = realFixture({ cfg, provider, toolRegistry: (bootstrap) => bootstrap.toolsForRun(cfg) })
  try {
    const result = await f.duty.runDmReply({ ownerUid: OWNER_UID, text: SECRET_DM_TEXT })
    assert.equal(result.state, 'completed')
    assert.equal(result.replySent, true)
    assert.equal(result.conversationUpdated, true)

    // Provider only sees the pinned DM tool set for this run, not the decoy registry's broad tool set.
    assert.deepEqual(seen[0].tools.map((tool) => tool.name), DM_TOOL_NAMES)
    assert.equal(seen[0].tools.map((tool) => tool.name).includes('bili_reply'), false)
    assert.equal(f.biliCalls.length, 1)
    assert.deepEqual(f.biliCalls[0].args, { receiver_uid: OWNER_UID, text: 'pinned reply' })
    assert.equal(f.biliCalls.some((call) => call.args.receiver_uid === OTHER_UID), false)

    const convo = f.conversationStore.get(ownerSessionKey(OWNER_UID))
    assert.deepEqual(convo.messages, [
      { role: 'user', content: SECRET_DM_TEXT },
      { role: 'assistant', content: 'pinned reply' },
    ])
    assert.equal(f.taskStore.get(result.taskId).state, 'completed')
  } finally { f.cleanup() }
})

// ───────────────────────── conversation clear + store wiring ─────────────────────────

test('clearDmContext clears only the selected owner and reports existence', async () => {
  const f = makeFixture({ stubSends: true })
  try {
    const ownerKey = ownerSessionKey(OWNER_UID)
    const otherKey = ownerSessionKey(OTHER_UID)
    await f.duty.runDmReply({ ownerUid: OWNER_UID, text: 'owner message' })
    f.conversationStore.appendTurn(otherKey, 'other message', 'other reply')

    assert.equal(f.duty.clearDmContext(OWNER_UID), true)
    assert.deepEqual(f.conversationStore.get(ownerKey), { messages: [], updatedAt: null })
    assert.equal(f.conversationStore.get(otherKey).messages.length, 2)
    assert.equal(f.duty.clearDmContext(OWNER_UID), false)

    assert.equal(f.duty.clearDmContext({ ownerUid: OTHER_UID }), true)
    assert.deepEqual(f.conversationStore.get(otherKey), { messages: [], updatedAt: null })
    assert.equal(f.duty.clearDmContext({ ownerUid: OTHER_UID }), false)

    assert.equal(f.duty.clearDmContext({ ownerUid: 12345 }), false)
    assert.throws(() => f.duty.clearDmContext(0), TypeError)
    assert.throws(() => f.duty.clearDmContext({ ownerUid: 'abc' }), TypeError)

    // Omitting owner clears the configured owner only.
    await f.duty.runDmReply({ ownerUid: OWNER_UID, text: 'again' })
    assert.equal(f.duty.clearDmContext(), true)
    assert.deepEqual(f.conversationStore.get(ownerKey), { messages: [], updatedAt: null })
  } finally { f.cleanup() }
})

test('DM conversation store is created from stateStore.appHome or explicit appHome', async () => {
  const f = makeFixture({ injectConversationStore: false, stubSends: true })
  try {
    const result = await f.duty.runDmReply({ ownerUid: OWNER_UID, text: 'auto store' })
    assert.equal(result.state, 'completed')
    const files = readdirSync(join(f.appHome, 'memory', 'conversations'))
    assert.deepEqual(files, [`${ownerSessionKey(OWNER_UID)}.json`])
    assert.equal(f.duty.clearDmContext(OWNER_UID), true)
  } finally { f.cleanup() }

  const appHome = mkdtempSync(join(tmpdir(), 'duty-dm-explicit-home-'))
  try {
    const taskStore = createTaskStore({ appHome })
    const stateStore = createStateStore({ appHome })
    const stripHome = {
      readState: stateStore.readState,
      patchState: stateStore.patchState,
      appendReport: stateStore.appendReport,
      readReport: stateStore.readReport,
      appendSeen: stateStore.appendSeen,
      readSeen: stateStore.readSeen,
      appendDigest: stateStore.appendDigest,
    }
    const configStore = { get: () => dmCfg() }
    const bilibiliCore = { async call() { return { ok: true } }, async callRaw() { return { json: {}, images: [] } } }
    let duty
    const agentCore = {
      async run(input) {
        const tool = duty.dmToolsForRun(OWNER_UID, dmCfg())[0]
        await tool.execute({ text: 'ok' }, { taskId: input.taskId, signal: input.signal })
        return { state: 'completed', summary: 'ok', error: null, usage: null }
      },
    }
    duty = createDutyAgent({ agentCore, bilibiliCore, stateStore: stripHome, configStore, taskStore, appHome })
    const result = await duty.runDmReply({ ownerUid: OWNER_UID, text: 'explicit appHome' })
    assert.equal(result.state, 'completed')
    assert.equal(existsSync(join(appHome, 'memory', 'conversations', `${ownerSessionKey(OWNER_UID)}.json`)), true)

    const noStoreDuty = createDutyAgent({ agentCore, bilibiliCore, stateStore: stripHome, configStore, taskStore })
    await assert.rejects(
      () => noStoreDuty.runDmReply({ ownerUid: OWNER_UID, text: 'no store' }),
      /conversationStore|appHome/,
    )
  } finally { rmSync(appHome, { recursive: true, force: true }) }
})

test('DM context starts fresh and does not import legacy DSH session transcripts', async () => {
  const f = makeFixture({ stubSends: true })
  try {
    // Legacy DSH files are never read by the conversation store.
    writeFileSync(join(f.appHome, 'dm-session.json'), JSON.stringify({ id: 'legacy-session' }), 'utf8')
    mkdirSync(join(f.appHome, 'sessions', 'legacy'), { recursive: true })
    writeFileSync(join(f.appHome, 'sessions', 'legacy', 'transcript.json'), 'LEGACY-TRANSCRIPT', 'utf8')

    const key = ownerSessionKey(OWNER_UID)
    assert.deepEqual(f.conversationStore.get(key), { messages: [], updatedAt: null })

    await f.duty.runDmReply({ ownerUid: OWNER_UID, text: 'fresh start' })
    const promptText = f.calls[0].messages.map((message) => typeof message.content === 'string' ? message.content : JSON.stringify(message.content)).join('\n')
    assert.equal(promptText.includes('LEGACY-TRANSCRIPT'), false)
    assert.deepEqual(f.conversationStore.get(key).messages, [
      { role: 'user', content: 'fresh start' },
      { role: 'assistant', content: 'stub reply' },
    ])
  } finally { f.cleanup() }
})


test('DM read-only tools call B站 core and fail closed when owner gate is off', async () => {
  const f = makeFixture({ cfg: dmCfg({ dmUid: OWNER_UID }) })
  try {
    const tools = f.duty.dmToolsForRun(OWNER_UID, dmCfg({ dmUid: OWNER_UID }))
    const byName = (name) => tools.find((tool) => tool.name === name)
    assert.ok(byName('bili_search'))
    assert.equal(byName('bili_reply'), undefined)
    assert.ok(byName('bili_send_image'))
    assert.equal(byName('bili_download_pack_start'), undefined)

    const search = byName('bili_search')
    const clean = search.validate({ keyword: '  测试  ', num: 5 })
    assert.deepEqual(clean, { keyword: '测试', num: 5, order: 'pubdate', page: 1 })
    await search.execute(clean, { signal: undefined })
    assert.equal(f.biliCalls.at(-1).name, 'bili_search')
    assert.deepEqual(f.biliCalls.at(-1).args, { keyword: '测试', num: 5, order: 'pubdate', page: 1 })

    const info = byName('bili_video_info').validate({ bvid: 'BV1aaaaaaaaa' })
    await byName('bili_video_info').execute(info)
    assert.equal(f.biliCalls.at(-1).name, 'bili_video_info')

    // 配置改成 dmMode=off 后，下一次调用应 fail-closed
    f.configState.cfg = { ...f.configState.cfg, dmMode: 'off' }
    await assert.rejects(() => search.execute(clean), /disabled/)
  } finally { f.cleanup() }
})


test('DM tool registry includes bili_follow_up with owner-gated execute', async () => {
  const f = makeFixture({ cfg: dmCfg({ dmUid: OWNER_UID }) })
  try {
    const tools = f.duty.dmToolsForRun(OWNER_UID, dmCfg({ dmUid: OWNER_UID }))
    const tool = tools.find((x) => x.name === 'bili_follow_up')
    assert.ok(tool)
    const q = tool.validate({ query: '关注一下 UP主何同学', unfollow: false })
    assert.equal(q.query, '关注一下 UP主何同学')
    assert.equal(q.unfollow, false)
    assert.throws(() => tool.validate({ uid: 1, query: 'x' }), /exactly one/)
    const clean = tool.validate({ uid: 163637592, unfollow: false })
    await tool.execute(clean)
    assert.ok(f.biliCalls.some((c) => c.name === 'bili_follow_user'))
    const followCall = f.biliCalls.find((c) => c.name === 'bili_follow_user')
    assert.equal(followCall.args.action, 'follow')
    f.configState.cfg = { ...f.configState.cfg, dmMode: 'off' }
    await assert.rejects(() => tool.execute(clean), /disabled/)
  } finally { f.cleanup() }
})

test('DM memory_remember writes owner user memory with contradiction archive and owner/memoryEnabled gates', async () => {
  const cfg = dmCfg({ memoryEnabled: true })
  const f = makeFixture({ cfg, withMemoryStore: true })
  try {
    const tools = f.duty.dmToolsForRun(OWNER_UID, cfg)
    const remember = tools.find((tool) => tool.name === 'memory_remember')
    assert.ok(remember)
    assert.ok(tools.find((tool) => tool.name === 'memory_search'))
    const ok = await remember.execute({ content: '主人喜欢硬核技术评测', tags: ['偏好', '内容'], importance: 7.5 })
    assert.equal(ok.ok, true)
    assert.equal(ok.duplicate, false)
    assert.ok(ok.id)
    const profile = f.memoryStore.profile()
    assert.equal(profile.items.some((item) => item.type === 'user' && /硬核技术评测/.test(item.content)), true)
    const saved = f.memoryStore.get(ok.id).item
    assert.equal(saved.source.kind, 'owner_dm')
    assert.equal(saved.source.trust, 'user_explicit')
    assert.equal(saved.sensitivity, 'owner_private')

    const replaced = await remember.execute({ content: '主人不喜欢硬核技术评测，更爱看科普', tags: ['偏好'] })
    assert.equal(replaced.ok, true)
    assert.equal(replaced.archived.includes(ok.id), true)
    assert.equal(f.memoryStore.get(ok.id).item.status, 'archived')
    assert.match(readFileSync(join(f.appHome, 'memory', 'user', 'USER.md'), 'utf8'), /更爱看科普/)

    await assert.rejects(() => remember.execute({ content: 'SESSDATA=abcdef1234567890' }), /凭证|密钥/)
    assert.throws(() => remember.validate({ content: '   ' }))
    assert.throws(() => remember.validate({ content: 'ok', importance: 99 }))

    f.configState.cfg = { ...cfg, memoryEnabled: false }
    await assert.rejects(() => remember.execute({ content: '主人喜欢看电影' }), /disabled/)
    f.configState.cfg = { ...cfg, dmMode: 'off' }
    await assert.rejects(() => remember.execute({ content: '主人喜欢看电影' }), /disabled/)
    assert.deepEqual(f.duty.dmToolsForRun(OTHER_UID, cfg), [])
  } finally { f.cleanup() }
})

test('DM prompt documents memory_remember rules', () => {
  const messages = buildDmMessages({ text: '以后评论短一点', ownerUid: OWNER_UID, personaText: '', memoryText: '' })
  const system = messages[0].content
  assert.match(system, /memory_remember/)
  assert.match(system, /不要从闲聊/)
  assert.match(system, /最多写入 1 条/)
  assert.match(system, /拿不准.*先不要写/)
})
