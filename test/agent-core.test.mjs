// node --test test/agent-core.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAgentCore, AGENT_CORE_DEFAULT_LIMITS, withToolImages } from '../lib/agent-core.mjs'
import { createTaskStore } from '../lib/task-store.mjs'
import { ProviderError } from '../lib/provider/openai-compatible.mjs'

const USER_MESSAGES = [
  { role: 'system', content: 'System prompt' },
  { role: 'user', content: 'Do the task' },
]

function usage(inputTokens, outputTokens) {
  return { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens }
}

function textResponse(assistantMessage, u) {
  return { assistantMessage, toolCalls: [], usage: u }
}

function toolResponse(toolCalls, { assistantMessage = '', usage: u } = {}) {
  return { assistantMessage, toolCalls, usage: u }
}

function toolDef(name, { validate = (args) => args, execute = async (args) => ({ ok: true, args }) } = {}) {
  return {
    name,
    description: `${name} tool`,
    parameters: { type: 'object', properties: {} },
    validate,
    execute,
  }
}

function scriptedProvider(script) {
  const calls = []
  let index = 0
  const provider = {
    async complete(input) {
      const snapshot = {
        messages: structuredClone(input.messages),
        tools: structuredClone(input.tools ?? []),
        signal: input.signal,
      }
      calls.push(snapshot)
      const step = typeof script === 'function' ? script(snapshot, index) : script[index]
      index++
      if (typeof step === 'function') return step(input, snapshot)
      if (step instanceof Error) throw step
      if (step === undefined) throw new Error('script exhausted')
      return step
    },
  }
  return { provider, calls }
}

function setup(t, { tools = [], limits, script = [] } = {}) {
  const appHome = mkdtempSync(join(tmpdir(), 'agent-core-test-'))
  t.after(() => rmSync(appHome, { recursive: true, force: true }))
  let id = 0
  const taskStore = createTaskStore({
    appHome,
    idFactory: () => `00000000-0000-4000-8000-${String(++id).padStart(12, '0')}`,
  })
  const created = taskStore.create({ kind: 'agent_test', trigger: 'manual', configSnapshot: {} })
  const { provider, calls } = scriptedProvider(script)
  const events = []
  const core = createAgentCore({
    provider,
    taskStore,
    toolRegistry: tools,
    limits,
    onEvent: (event) => { events.push(event) },
  })
  return { appHome, taskStore, taskId: created.task_id, provider, calls, core, events }
}

test('default limits match the documented concrete values', () => {
  assert.deepEqual(AGENT_CORE_DEFAULT_LIMITS, {
    maxTurns: 12,
    maxToolCalls: 24,
    timeoutMs: 20 * 60_000,
    maxToolResultChars: 30_000,
  })
})

test('runs to completion on final assistant text and persists completed state', async (t) => {
  const f = setup(t, { script: [textResponse('  All done.  ', usage(10, 5))] })
  const result = await f.core.run({ taskId: f.taskId, messages: USER_MESSAGES, allowedTools: [] })

  assert.deepEqual(result, {
    state: 'completed',
    summary: 'All done.',
    usage: usage(10, 5),
    error: null,
  })
  assert.equal(f.calls.length, 1)
  assert.deepEqual(f.calls[0].messages, USER_MESSAGES)
  assert.deepEqual(f.calls[0].tools, [])
  assert.ok(f.calls[0].signal instanceof AbortSignal)

  const task = f.taskStore.get(f.taskId)
  assert.equal(task.state, 'completed')
  assert.equal(task.stage, 'completed')
  assert.equal(task.result.summary, 'All done.')
  assert.deepEqual(task.result.usage, usage(10, 5))
  assert.equal(task.error, null)
  assert.ok(task.started_at)
  assert.ok(task.finished_at)

  assert.equal(f.events[0].type, 'task_started')
  assert.equal(f.events[0].stage, 'running')
  assert.equal(f.events.at(-1).type, 'task_finished')
  assert.equal(f.events.at(-1).stage, 'completed')
  assert.equal(f.events.at(-1).turn, 1)
  assert.equal(f.events.at(-1).toolCalls, 0)
})

test('executes an allowlisted tool, validates args, passes task context, and feeds result back', async (t) => {
  const executed = []
  const echo = toolDef('echo', {
    validate: (args) => ({ text: String(args.text).trim() }),
    execute: async (args, ctx) => {
      executed.push({ args, ctx })
      return { ok: true, echo: args.text, items: [1, 2] }
    },
  })
  const f = setup(t, {
    tools: [echo],
    script: [
      toolResponse([{ id: 'c1', name: 'echo', arguments: { text: '  hi  ', extra: 'nope' } }], {
        assistantMessage: 'thinking',
        usage: usage(3, 2),
      }),
      textResponse('final answer', usage(4, 6)),
    ],
  })
  const result = await f.core.run({ taskId: f.taskId, messages: USER_MESSAGES, allowedTools: ['echo'] })

  assert.equal(result.state, 'completed')
  assert.equal(result.summary, 'final answer')
  assert.deepEqual(result.usage, usage(7, 8))
  assert.equal(executed.length, 1)
  assert.deepEqual(executed[0].args, { text: 'hi' })
  assert.equal(executed[0].ctx.taskId, f.taskId)
  assert.ok(executed[0].ctx.signal instanceof AbortSignal)

  assert.equal(f.calls[0].tools.length, 1)
  assert.equal(f.calls[0].tools[0].name, 'echo')
  assert.equal(f.calls[0].tools[0].parameters.type, 'object')

  const secondMessages = f.calls[1].messages
  assert.equal(secondMessages.length, USER_MESSAGES.length + 2)
  assert.deepEqual(secondMessages[2], {
    role: 'assistant',
    content: 'thinking',
    toolCalls: [{ id: 'c1', name: 'echo', arguments: { text: '  hi  ', extra: 'nope' } }],
  })
  assert.deepEqual(secondMessages[3], {
    role: 'tool',
    toolCallId: 'c1',
    content: { ok: true, echo: 'hi', items: [1, 2] },
  })

  const task = f.taskStore.get(f.taskId)
  assert.equal(task.state, 'completed')
  assert.equal(task.result.summary, 'final answer')
  assert.deepEqual(task.result.usage, usage(7, 8))
})

test('supports multiple tool calls in sequence and aggregates usage', async (t) => {
  const order = []
  const first = toolDef('first', { execute: async (args) => { order.push('first'); return { n: args.n } } })
  const second = toolDef('second', { execute: async (args) => { order.push('second'); return { n: args.n } } })
  const f = setup(t, {
    tools: [first, second],
    script: [
      toolResponse([{ id: 'c1', name: 'first', arguments: { n: 1 } }], { usage: usage(1, 1) }),
      toolResponse([{ id: 'c2', name: 'second', arguments: { n: 2 } }], { usage: usage(2, 2) }),
      textResponse('done', usage(3, 3)),
    ],
  })
  const result = await f.core.run({
    taskId: f.taskId,
    messages: USER_MESSAGES,
    allowedTools: ['first', 'second'],
  })

  assert.equal(result.state, 'completed')
  assert.deepEqual(order, ['first', 'second'])
  assert.deepEqual(result.usage, usage(6, 6))
  assert.equal(f.calls.length, 3)
  assert.equal(f.calls[2].messages.length, USER_MESSAGES.length + 4)
  assert.deepEqual(
    f.events.filter((e) => e.type === 'tool_executed').map((e) => e.toolCalls),
    [1, 2],
  )
})

test('aggregates prompt cache hit/miss tokens across provider responses', async (t) => {
  const f = setup(t, {
    script: [
      {
        assistantMessage: '',
        toolCalls: [{ id: 'c1', name: 'echo', arguments: {} }],
        usage: {
          inputTokens: 10, outputTokens: 2, totalTokens: 12,
          cacheHitTokens: 6, cacheMissTokens: 4,
        },
      },
      {
        assistantMessage: 'done',
        toolCalls: [],
        usage: {
          inputTokens: 20, outputTokens: 3, totalTokens: 23,
          cacheHitTokens: 15, cacheMissTokens: 5,
        },
      },
    ],
    tools: [toolDef('echo')],
  })
  const result = await f.core.run({
    taskId: f.taskId,
    messages: USER_MESSAGES,
    allowedTools: ['echo'],
  })
  assert.equal(result.state, 'completed')
  assert.deepEqual(result.usage, {
    inputTokens: 30,
    outputTokens: 5,
    totalTokens: 35,
    cacheHitTokens: 21,
    cacheMissTokens: 9,
  })
})

test('malformed tool arguments fail validation without executing the tool', async (t) => {
  const executed = []
  const echo = toolDef('echo', {
    validate: (args) => {
      if (typeof args.text !== 'string' || args.text.trim() === '') throw new Error('text is required')
      return { text: args.text }
    },
    execute: async () => { executed.push('echo'); return { ok: true } },
  })
  const f = setup(t, {
    tools: [echo],
    script: [toolResponse([{ id: 'c1', name: 'echo', arguments: {} }], { usage: usage(2, 1) })],
  })
  const result = await f.core.run({ taskId: f.taskId, messages: USER_MESSAGES, allowedTools: ['echo'] })

  assert.equal(result.state, 'failed')
  assert.equal(result.summary, null)
  assert.equal(result.error.code, 'tool_validation_failed')
  assert.match(result.error.message, /text is required/)
  assert.deepEqual(result.usage, usage(2, 1))
  assert.equal(executed.length, 0)
  assert.equal(f.calls.length, 1)

  const task = f.taskStore.get(f.taskId)
  assert.equal(task.state, 'failed')
  assert.equal(task.error.code, 'tool_validation_failed')
})

test('non-object tool arguments and invalid validator output fail validation', async (t) => {
  const executed = []
  const echo = toolDef('echo', { execute: async () => { executed.push('echo'); return {} } })
  const nonObject = setup(t, {
    tools: [echo],
    script: [toolResponse([{ id: 'c1', name: 'echo', arguments: 'not-an-object' }])],
  })
  const first = await nonObject.core.run({ taskId: nonObject.taskId, messages: USER_MESSAGES, allowedTools: ['echo'] })
  assert.equal(first.state, 'failed')
  assert.equal(first.error.code, 'tool_validation_failed')
  assert.equal(executed.length, 0)
  assert.equal(nonObject.taskStore.get(nonObject.taskId).state, 'failed')

  const badValidator = toolDef('bad_validator', { validate: () => null, execute: async () => { executed.push('bad'); return {} } })
  const second = setup(t, {
    tools: [badValidator],
    script: [toolResponse([{ id: 'c1', name: 'bad_validator', arguments: {} }])],
  })
  const secondResult = await second.core.run({ taskId: second.taskId, messages: USER_MESSAGES, allowedTools: ['bad_validator'] })
  assert.equal(secondResult.state, 'failed')
  assert.equal(secondResult.error.code, 'tool_validation_failed')
  assert.equal(executed.length, 0)
  assert.equal(second.taskStore.get(second.taskId).error.code, 'tool_validation_failed')
})

test('unknown tools fail with a distinct outcome and are not executed', async (t) => {
  const echo = toolDef('echo')
  const f = setup(t, {
    tools: [echo],
    script: [toolResponse([{ id: 'c1', name: 'ghost', arguments: {} }])],
  })
  const result = await f.core.run({
    taskId: f.taskId,
    messages: USER_MESSAGES,
    allowedTools: ['echo', 'ghost'],
  })
  assert.equal(result.state, 'failed')
  assert.equal(result.error.code, 'unknown_tool')
  assert.match(result.error.message, /ghost/)
  const task = f.taskStore.get(f.taskId)
  assert.equal(task.state, 'failed')
  assert.equal(task.error.code, 'unknown_tool')
})

test('tools outside the run allowlist are not exposed or executed', async (t) => {
  const executed = []
  const echo = toolDef('echo', { execute: async () => { executed.push('echo'); return {} } })
  const dangerous = toolDef('delete_all', { execute: async () => { executed.push('delete_all'); return {} } })
  const f = setup(t, {
    tools: [echo, dangerous],
    script: [toolResponse([{ id: 'c1', name: 'delete_all', arguments: {} }])],
  })
  const result = await f.core.run({ taskId: f.taskId, messages: USER_MESSAGES, allowedTools: ['echo'] })

  assert.deepEqual(f.calls[0].tools.map((tool) => tool.name), ['echo'])
  assert.equal(result.state, 'failed')
  assert.equal(result.error.code, 'tool_not_allowed')
  assert.match(result.error.message, /delete_all/)
  assert.equal(executed.length, 0)
  const task = f.taskStore.get(f.taskId)
  assert.equal(task.state, 'failed')
  assert.equal(task.error.code, 'tool_not_allowed')
})

test('omitting allowedTools fails closed and exposes no tools', async (t) => {
  const executed = []
  const echo = toolDef('echo', { execute: async () => { executed.push('echo'); return {} } })
  const f = setup(t, {
    tools: [echo],
    script: [toolResponse([{ id: 'c1', name: 'echo', arguments: {} }])],
  })
  const result = await f.core.run({ taskId: f.taskId, messages: USER_MESSAGES })
  assert.deepEqual(f.calls[0].tools, [])
  assert.equal(result.state, 'failed')
  assert.equal(result.error.code, 'tool_not_allowed')
  assert.equal(executed.length, 0)
  assert.equal(f.taskStore.get(f.taskId).state, 'failed')
})

test('thrown tool errors persist failed outcome and redact secrets', async (t) => {
  const secret = 'sk-live-secret-abcdef123456'
  const token = 'super-secret-bearer-token-987'
  const boom = toolDef('boom', {
    execute: async () => { throw new Error(`tool crashed Bearer ${token} with ${secret}`) },
  })
  const f = setup(t, {
    tools: [boom],
    script: [toolResponse([{ id: 'c1', name: 'boom', arguments: {} }])],
  })
  const result = await f.core.run({ taskId: f.taskId, messages: USER_MESSAGES, allowedTools: ['boom'] })

  assert.equal(result.state, 'failed')
  assert.equal(result.summary, null)
  assert.equal(result.error.code, 'tool_execution_failed')
  assert.match(result.error.message, /tool crashed/)
  assert.equal(result.error.message.includes(secret), false)
  assert.equal(result.error.message.includes(token), false)
  assert.equal(f.calls.length, 1)

  const raw = readFileSync(join(f.appHome, 'memory', 'tasks', `${f.taskId}.json`), 'utf8')
  assert.equal(raw.includes(secret), false)
  assert.equal(raw.includes(token), false)
  const task = f.taskStore.get(f.taskId)
  assert.equal(task.state, 'failed')
  assert.equal(task.error.code, 'tool_execution_failed')
})

test('provider errors persist a distinct provider failure and sanitize messages', async (t) => {
  const secret = 'sk-provider-secret-99887766'
  const f = setup(t, {
    script: [() => {
      throw new ProviderError(`upstream failed Bearer ${secret}`, { code: 'http_error', status: 502 })
    }],
  })
  const result = await f.core.run({ taskId: f.taskId, messages: USER_MESSAGES, allowedTools: [] })

  assert.equal(result.state, 'failed')
  assert.equal(result.error.code, 'provider_http_error')
  assert.match(result.error.message, /upstream failed/)
  assert.equal(result.error.message.includes(secret), false)
  assert.deepEqual(result.usage, { inputTokens: 0, outputTokens: 0, totalTokens: 0 })

  const task = f.taskStore.get(f.taskId)
  assert.equal(task.state, 'failed')
  assert.equal(task.error.code, 'provider_http_error')
  assert.equal(JSON.stringify(task).includes(secret), false)
})

test('generic provider throws and invalid provider responses fail distinctly', async (t) => {
  const generic = setup(t, { script: [new Error('socket closed')] })
  const genericResult = await generic.core.run({ taskId: generic.taskId, messages: USER_MESSAGES, allowedTools: [] })
  assert.equal(genericResult.state, 'failed')
  assert.equal(genericResult.error.code, 'provider_error')
  assert.match(genericResult.error.message, /socket closed/)
  assert.equal(generic.taskStore.get(generic.taskId).error.code, 'provider_error')

  const invalid = setup(t, { script: [{ assistantMessage: 42, toolCalls: [], usage: {} }] })
  const invalidResult = await invalid.core.run({ taskId: invalid.taskId, messages: USER_MESSAGES, allowedTools: [] })
  assert.equal(invalidResult.state, 'failed')
  assert.equal(invalidResult.error.code, 'provider_invalid_response')
  assert.equal(invalid.taskStore.get(invalid.taskId).error.code, 'provider_invalid_response')
})

test('empty final assistant text fails instead of reporting completion', async (t) => {
  const f = setup(t, { script: [textResponse('   ')] })
  const result = await f.core.run({ taskId: f.taskId, messages: USER_MESSAGES, allowedTools: [] })
  assert.equal(result.state, 'failed')
  assert.equal(result.error.code, 'empty_response')
  assert.equal(f.taskStore.get(f.taskId).state, 'failed')
  assert.equal(f.taskStore.get(f.taskId).error.code, 'empty_response')
})

test('caller AbortSignal aborts the run and persists an aborted failure', async (t) => {
  let signalSeen
  const controller = new AbortController()
  const f = setup(t, {
    script: [(input) => {
      signalSeen = input.signal
      return new Promise((_resolve, reject) => {
        input.signal.addEventListener(
          'abort',
          () => reject(new ProviderError('Provider request aborted', { code: 'aborted' })),
          { once: true },
        )
      })
    }],
  })
  const runPromise = f.core.run({
    taskId: f.taskId,
    messages: USER_MESSAGES,
    allowedTools: [],
    signal: controller.signal,
  })
  controller.abort()
  const result = await runPromise

  assert.equal(result.state, 'failed')
  assert.equal(result.error.code, 'aborted')
  assert.equal(signalSeen.aborted, true)
  const task = f.taskStore.get(f.taskId)
  assert.equal(task.state, 'failed')
  assert.equal(task.error.code, 'aborted')
})

test('pre-aborted caller signal fails as aborted without calling provider', async (t) => {
  const controller = new AbortController()
  controller.abort()
  const f = setup(t, { script: [textResponse('never')] })
  const result = await f.core.run({
    taskId: f.taskId,
    messages: USER_MESSAGES,
    allowedTools: [],
    signal: controller.signal,
  })
  assert.equal(result.state, 'failed')
  assert.equal(result.error.code, 'aborted')
  assert.deepEqual(result.usage, { inputTokens: 0, outputTokens: 0, totalTokens: 0 })
  assert.equal(f.calls.length, 0)
  assert.equal(f.taskStore.get(f.taskId).state, 'failed')
  assert.equal(f.taskStore.get(f.taskId).error.code, 'aborted')
})

test('cancel aborts the active task cooperatively and persists cancelled', async (t) => {
  let markStarted
  const started = new Promise((resolve) => { markStarted = resolve })
  let signalSeen
  const f = setup(t, {
    script: [(input) => {
      signalSeen = input.signal
      markStarted()
      return new Promise((_resolve, reject) => {
        input.signal.addEventListener(
          'abort',
          () => reject(new ProviderError('Provider request aborted', { code: 'aborted' })),
          { once: true },
        )
      })
    }],
  })
  assert.equal(f.core.cancel('00000000-0000-4000-8000-999999999999'), false)
  const runPromise = f.core.run({ taskId: f.taskId, messages: USER_MESSAGES, allowedTools: [] })
  await started
  assert.equal(f.core.cancel(f.taskId), true)
  const result = await runPromise

  assert.equal(result.state, 'cancelled')
  assert.equal(result.summary, null)
  assert.equal(result.error.code, 'cancelled')
  assert.equal(signalSeen.aborted, true)
  const task = f.taskStore.get(f.taskId)
  assert.equal(task.state, 'cancelled')
  assert.equal(task.error.code, 'cancelled')
  assert.equal(f.core.cancel(f.taskId), false)
})

test('cancel during a tool call stops remaining tool calls and persists cancelled', async (t) => {
  const executed = []
  let f
  const first = toolDef('first', {
    execute: async () => {
      executed.push('first')
      f.core.cancel(f.taskId)
      return { ok: true }
    },
  })
  const second = toolDef('second', {
    execute: async () => {
      executed.push('second')
      return { ok: true }
    },
  })
  f = setup(t, {
    tools: [first, second],
    script: [toolResponse([
      { id: 'c1', name: 'first', arguments: {} },
      { id: 'c2', name: 'second', arguments: {} },
    ])],
  })
  const result = await f.core.run({
    taskId: f.taskId,
    messages: USER_MESSAGES,
    allowedTools: ['first', 'second'],
  })
  assert.deepEqual(executed, ['first'])
  assert.equal(result.state, 'cancelled')
  assert.equal(result.error.code, 'cancelled')
  assert.equal(f.taskStore.get(f.taskId).state, 'cancelled')
})

test('turn limit fails with an explicit persisted error', async (t) => {
  const executed = []
  const loop = toolDef('loop', {
    execute: async (args) => {
      executed.push(args)
      return { step: executed.length }
    },
  })
  const f = setup(t, {
    tools: [loop],
    limits: { maxTurns: 2 },
    script: Array.from({ length: 5 }, (_, i) => toolResponse(
      [{ id: `c${i}`, name: 'loop', arguments: { n: i } }],
      { usage: usage(1, 1) },
    )),
  })
  const result = await f.core.run({ taskId: f.taskId, messages: USER_MESSAGES, allowedTools: ['loop'] })

  assert.equal(result.state, 'failed')
  assert.equal(result.error.code, 'max_turns_exceeded')
  assert.equal(f.calls.length, 2)
  assert.equal(executed.length, 2)
  assert.deepEqual(result.usage, usage(2, 2))
  const task = f.taskStore.get(f.taskId)
  assert.equal(task.state, 'failed')
  assert.equal(task.error.code, 'max_turns_exceeded')
})

test('total tool-call limit stops before executing over-limit calls', async (t) => {
  const executed = []
  const loop = toolDef('loop', {
    execute: async (args) => {
      executed.push(args)
      return { n: args.n }
    },
  })
  const f = setup(t, {
    tools: [loop],
    limits: { maxTurns: 10, maxToolCalls: 2 },
    script: [
      toolResponse([
        { id: 'c1', name: 'loop', arguments: { n: 1 } },
        { id: 'c2', name: 'loop', arguments: { n: 2 } },
      ]),
      toolResponse([{ id: 'c3', name: 'loop', arguments: { n: 3 } }]),
    ],
  })
  const result = await f.core.run({ taskId: f.taskId, messages: USER_MESSAGES, allowedTools: ['loop'] })

  assert.equal(result.state, 'failed')
  assert.equal(result.error.code, 'max_tool_calls_exceeded')
  assert.equal(executed.length, 2)
  assert.equal(f.calls.length, 2)
  const task = f.taskStore.get(f.taskId)
  assert.equal(task.state, 'failed')
  assert.equal(task.error.code, 'max_tool_calls_exceeded')
})

test('task timeout bounds a hung provider and persists timeout failure', async (t) => {
  let signalSeen
  const f = setup(t, {
    limits: { timeoutMs: 30 },
    script: [(input) => {
      signalSeen = input.signal
      return new Promise(() => {})
    }],
  })
  const startedAt = Date.now()
  const result = await f.core.run({ taskId: f.taskId, messages: USER_MESSAGES, allowedTools: [] })
  assert.ok(Date.now() - startedAt < 2000)

  assert.equal(result.state, 'failed')
  assert.equal(result.error.code, 'timeout')
  assert.equal(signalSeen.aborted, true)
  const task = f.taskStore.get(f.taskId)
  assert.equal(task.state, 'failed')
  assert.equal(task.error.code, 'timeout')
})

test('task timeout bounds a hung tool and persists timeout failure', async (t) => {
  const hang = toolDef('hang', { execute: () => new Promise(() => {}) })
  const f = setup(t, {
    tools: [hang],
    limits: { timeoutMs: 30 },
    script: [toolResponse([{ id: 'c1', name: 'hang', arguments: {} }])],
  })
  const startedAt = Date.now()
  const result = await f.core.run({ taskId: f.taskId, messages: USER_MESSAGES, allowedTools: ['hang'] })
  assert.ok(Date.now() - startedAt < 2000)

  assert.equal(result.state, 'failed')
  assert.equal(result.error.code, 'timeout')
  assert.equal(f.taskStore.get(f.taskId).state, 'failed')
  assert.equal(f.taskStore.get(f.taskId).error.code, 'timeout')
})

test('oversized tool results are bounded before entering the conversation', async (t) => {
  const bigTool = toolDef('big', {
    execute: async () => ({ data: 'x'.repeat(2000), nested: { list: [1, 2, 3] } }),
  })
  const f = setup(t, {
    tools: [bigTool],
    limits: { maxToolResultChars: 120 },
    script: [
      toolResponse([{ id: 'c1', name: 'big', arguments: {} }]),
      textResponse('done after big'),
    ],
  })
  const result = await f.core.run({ taskId: f.taskId, messages: USER_MESSAGES, allowedTools: ['big'] })
  assert.equal(result.state, 'completed')

  const toolMessage = f.calls[1].messages.find((message) => message.role === 'tool')
  const serialized = JSON.stringify(toolMessage.content)
  assert.ok(serialized.length <= 120, `tool result serialized length ${serialized.length} exceeds 120`)
  assert.equal(toolMessage.content.truncated, true)
  assert.equal(typeof toolMessage.content.preview, 'string')
  assert.match(toolMessage.content.preview, /xxxxxxxx/)
  assert.equal(serialized.includes('x'.repeat(500)), false)
})

test('progress events contain only stage and counts, never prompts, credentials, or raw results', async (t) => {
  const PROMPT = 'PROMPT_SENTINEL_private_prompt_42'
  const PRIVATE = 'PRIVATE_MESSAGE_SENTINEL_hello'
  const SECRET = 'sk-event-secret-abcdef123456'
  const RAW = 'RAW_TOOL_RESULT_SENTINEL_payload'
  const echo = toolDef('echo', { execute: async (args) => ({ raw: RAW, args }) })
  const f = setup(t, {
    tools: [echo],
    script: [
      toolResponse([{ id: 'c1', name: 'echo', arguments: { credential: SECRET, note: PRIVATE } }]),
      textResponse('FINAL_TEXT_SENTINEL'),
    ],
  })
  const messages = [
    { role: 'system', content: `${PROMPT} credential ${SECRET}` },
    { role: 'user', content: PRIVATE },
  ]
  const result = await f.core.run({ taskId: f.taskId, messages, allowedTools: ['echo'] })
  assert.equal(result.state, 'completed')

  assert.ok(f.events.length >= 3)
  const allowedKeys = new Set(['type', 'taskId', 'stage', 'turn', 'toolCalls', 'requestedToolCalls'])
  for (const event of f.events) {
    for (const key of Object.keys(event)) {
      assert.ok(allowedKeys.has(key), `unexpected event key: ${key}`)
    }
    assert.equal(event.taskId, f.taskId)
    assert.equal(typeof event.stage, 'string')
    for (const value of Object.values(event)) {
      if (typeof value === 'number') assert.ok(Number.isFinite(value) && value >= 0)
    }
  }
  const serialized = JSON.stringify(f.events)
  for (const sentinel of [PROMPT, PRIVATE, SECRET, RAW, 'FINAL_TEXT_SENTINEL']) {
    assert.equal(serialized.includes(sentinel), false, `events leaked ${sentinel}`)
  }
  assert.deepEqual(
    f.events.map((event) => event.type),
    ['task_started', 'model_response', 'tool_executed', 'model_response', 'task_finished'],
  )
  assert.equal(f.events[1].requestedToolCalls, 1)
  const finished = f.events.at(-1)
  assert.equal(finished.stage, 'completed')
  assert.equal(finished.turn, 2)
  assert.equal(finished.toolCalls, 1)
})

test('start transition failure returns failure and never calls provider', async () => {
  const calls = []
  const provider = { complete: async (input) => { calls.push(input); return textResponse('never') } }
  const taskStore = {
    transition() {
      throw Object.assign(new Error('task not found'), { code: 'not_found' })
    },
  }
  const core = createAgentCore({ provider, taskStore, toolRegistry: [] })
  const result = await core.run({
    taskId: '00000000-0000-4000-8000-000000000001',
    messages: USER_MESSAGES,
    allowedTools: [],
  })
  assert.equal(result.state, 'failed')
  assert.equal(result.error.code, 'task_start_failed')
  assert.match(result.error.message, /task not found/)
  assert.equal(calls.length, 0)
})

test('final completed transition failure is never reported as success', async () => {
  const transitions = []
  const taskStore = {
    transition(taskId, nextState, patch) {
      transitions.push({ taskId, nextState, patch })
      if (nextState === 'running') return { task_id: taskId, state: 'running', result: { usage: null } }
      throw Object.assign(new Error('disk full'), { code: 'lock_timeout' })
    },
  }
  const { provider } = scriptedProvider([textResponse('done')])
  const core = createAgentCore({ provider, taskStore, toolRegistry: [] })
  const result = await core.run({
    taskId: '00000000-0000-4000-8000-000000000001',
    messages: USER_MESSAGES,
    allowedTools: [],
  })
  assert.notEqual(result.state, 'completed')
  assert.equal(result.state, 'failed')
  assert.equal(result.error.code, 'task_persist_failed')
  assert.match(result.error.message, /disk full/)
  assert.deepEqual(transitions.map((item) => item.nextState), ['running', 'completed'])
})

test('createAgentCore validates dependencies, tool registry, and limits', () => {
  const provider = { complete: async () => textResponse('ok') }
  const taskStore = { transition() { return { state: 'completed' } } }
  for (const limits of [
    { maxTurns: 0 },
    { maxTurns: 1.5 },
    { maxToolCalls: -1 },
    { maxToolCalls: 1.5 },
    { timeoutMs: 0 },
    { timeoutMs: -5 },
    { timeoutMs: Infinity },
    { timeoutMs: 2_147_483_648 },
    { maxToolResultChars: 0 },
    { maxToolResultChars: 2.5 },
  ]) {
    assert.throws(() => createAgentCore({ provider, taskStore, toolRegistry: [], limits }), TypeError)
  }
  assert.throws(() => createAgentCore({ provider: {}, taskStore, toolRegistry: [] }), TypeError)
  assert.throws(() => createAgentCore({ provider, taskStore: {}, toolRegistry: [] }), TypeError)
  assert.throws(() => createAgentCore({ provider, taskStore, toolRegistry: [], limits: 'bad' }), TypeError)
  assert.throws(() => createAgentCore({ provider, taskStore, toolRegistry: [], onEvent: 'nope' }), TypeError)
  assert.throws(() => createAgentCore({ provider, taskStore, toolRegistry: 'nope' }), TypeError)
  assert.throws(() => createAgentCore({ provider, taskStore, toolRegistry: [toolDef('a'), toolDef('a')] }), TypeError)
  assert.throws(() => createAgentCore({
    provider, taskStore, toolRegistry: [{ name: 'a', validate() {}, execute: 'nope' }],
  }), TypeError)
  assert.throws(() => createAgentCore({
    provider, taskStore, toolRegistry: [{ name: '', validate() {}, execute() {} }],
  }), TypeError)
  assert.throws(() => createAgentCore({
    provider, taskStore, toolRegistry: [{ name: 'a', validate() {}, execute() {}, parameters: 'bad' }],
  }), TypeError)
})

test('run validates inputs before touching task state', async (t) => {
  const f = setup(t, { script: [textResponse('ok')] })
  await assert.rejects(() => f.core.run({ taskId: f.taskId, messages: [], allowedTools: [] }), TypeError)
  await assert.rejects(() => f.core.run({ taskId: f.taskId, messages: 'nope', allowedTools: [] }), TypeError)
  await assert.rejects(() => f.core.run({ taskId: f.taskId, messages: USER_MESSAGES, allowedTools: 'echo' }), TypeError)
  await assert.rejects(() => f.core.run({ taskId: f.taskId, messages: USER_MESSAGES, allowedTools: ['echo', 3] }), TypeError)
  await assert.rejects(() => f.core.run({ taskId: '', messages: USER_MESSAGES, allowedTools: [] }), TypeError)
  await assert.rejects(() => f.core.run({ taskId: f.taskId, messages: USER_MESSAGES, allowedTools: [], signal: {} }), TypeError)
  assert.equal(f.calls.length, 0)
  assert.equal(f.taskStore.get(f.taskId).state, 'queued')
})

test('accepts a Map tool registry and rejects duplicate concurrent runs of the same task', async (t) => {
  let markStarted
  const started = new Promise((resolve) => { markStarted = resolve })
  const echo = toolDef('echo')
  const f = setup(t, { script: [(input) => {
    markStarted()
    return new Promise((_resolve, reject) => {
      input.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
    })
  }] })
  const mapCore = createAgentCore({
    provider: f.provider,
    taskStore: f.taskStore,
    toolRegistry: new Map([['echo', echo]]),
  })
  const runPromise = mapCore.run({ taskId: f.taskId, messages: USER_MESSAGES, allowedTools: ['echo'] })
  await started
  const duplicate = await mapCore.run({ taskId: f.taskId, messages: USER_MESSAGES, allowedTools: ['echo'] })
  assert.equal(duplicate.state, 'failed')
  assert.equal(duplicate.error.code, 'task_already_active')
  assert.equal(mapCore.cancel(f.taskId), true)
  const result = await runPromise
  assert.equal(result.state, 'cancelled')
})

test('per-run tools replace the base registry, stay allowlisted, and completionCheck can reject completion', async (t) => {
  const executed = []
  const baseTool = toolDef('echo', {
    execute: async (args) => { executed.push(['base', args]); return { ok: true } },
  })
  const runTool = toolDef('echo', {
    execute: async (args) => { executed.push(['run', args]); return { ok: true } },
  })

  const first = setup(t, {
    tools: [baseTool],
    script: [
      toolResponse([{ id: 'c1', name: 'echo', arguments: { v: 1 } }]),
      textResponse('final'),
    ],
  })
  const accepted = await first.core.run({
    taskId: first.taskId,
    messages: USER_MESSAGES,
    allowedTools: ['echo'],
    tools: [runTool],
    completionCheck: ({ finalText }) => finalText === 'final' ? true : { ok: false, code: 'bad', message: 'bad' },
  })
  assert.equal(accepted.state, 'completed')
  assert.deepEqual(executed, [['run', { v: 1 }]])
  assert.deepEqual(first.calls[0].tools.map((tool) => tool.name), ['echo'])

  // Per-run tools still obey the allowedTools allowlist.
  const gated = setup(t, {
    tools: [baseTool],
    script: [toolResponse([{ id: 'c1', name: 'echo', arguments: { v: 2 } }])],
  })
  const blocked = await gated.core.run({
    taskId: gated.taskId,
    messages: USER_MESSAGES,
    allowedTools: [],
    tools: [runTool],
  })
  assert.equal(blocked.state, 'failed')
  assert.equal(blocked.error.code, 'tool_not_allowed')
  assert.deepEqual(executed, [['run', { v: 1 }]])

  // Rejected completion persists a truthful failed task with the requested code.
  const rejected = setup(t, {
    tools: [baseTool],
    script: [textResponse('claimed done')],
  })
  const verdict = await rejected.core.run({
    taskId: rejected.taskId,
    messages: USER_MESSAGES,
    allowedTools: [],
    completionCheck: () => ({ ok: false, code: 'missing_send', message: 'required side effect missing' }),
  })
  assert.equal(verdict.state, 'failed')
  assert.equal(verdict.error.code, 'missing_send')
  const task = rejected.taskStore.get(rejected.taskId)
  assert.equal(task.state, 'failed')
  assert.equal(task.error.code, 'missing_send')
  assert.equal(task.result.summary, null)

  // Invalid per-run tools are rejected before touching task state.
  const invalid = setup(t, { script: [textResponse('never')] })
  await assert.rejects(
    () => invalid.core.run({ taskId: invalid.taskId, messages: USER_MESSAGES, allowedTools: [], tools: [{ name: 'bad' }] }),
    TypeError,
  )
  assert.equal(invalid.taskStore.get(invalid.taskId).state, 'queued')
  assert.equal(invalid.calls.length, 0)
})

test('tool image attachments are sent as a follow-up user message, not inside tool result text', async (t) => {
  const look = toolDef('look', {
    execute: async () => withToolImages(
      { ok: true, bvid: 'BV1aaaaaaaaa', image_attached: true, image_count: 2 },
      [
        { data: 'aGVsbG8=', mimeType: 'image/png' },
        { data: 'd29ybGQ=', mimeType: 'image/jpeg' },
      ],
    ),
  })
  const f = setup(t, {
    tools: [look],
    script: [
      toolResponse([{ id: 'c1', name: 'look', arguments: {} }], { usage: usage(2, 1) }),
      textResponse('saw the frames', usage(5, 2)),
    ],
  })
  const result = await f.core.run({ taskId: f.taskId, messages: USER_MESSAGES, allowedTools: ['look'] })
  assert.equal(result.state, 'completed')
  assert.equal(result.summary, 'saw the frames')

  const second = f.calls[1].messages
  assert.equal(second.length, USER_MESSAGES.length + 3)
  assert.deepEqual(second[3], {
    role: 'tool',
    toolCallId: 'c1',
    content: { ok: true, bvid: 'BV1aaaaaaaaa', image_attached: true, image_count: 2 },
  })
  assert.equal(JSON.stringify(second[3]).includes('aGVsbG8='), false)
  assert.equal(second[4].role, 'user')
  assert.ok(Array.isArray(second[4].content))
  assert.equal(second[4].content[0].type, 'text')
  assert.match(second[4].content[0].text, /look/)
  assert.deepEqual(second[4].content.slice(1), [
    { type: 'image_url', image_url: { url: 'data:image/png;base64,aGVsbG8=' } },
    { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,d29ybGQ=' } },
  ])
  const task = f.taskStore.get(f.taskId)
  assert.equal(JSON.stringify(task).includes('aGVsbG8='), false)
})

test('tool image attachments with invalid data fail the task cleanly', async (t) => {
  for (const bad of [
    'not-an-array',
    [null],
    [{ data: '', mimeType: 'image/png' }],
    [{ data: 'aGVsbG8=', mimeType: 'text/html' }],
    [{ data: 'not base64!', mimeType: 'image/png' }],
  ]) {
    const look = toolDef('look', { execute: async () => withToolImages({ ok: true }, bad) })
    const f = setup(t, {
      tools: [look],
      script: [toolResponse([{ id: 'c1', name: 'look', arguments: {} }])],
    })
    const result = await f.core.run({ taskId: f.taskId, messages: USER_MESSAGES, allowedTools: ['look'] })
    assert.equal(result.state, 'failed', JSON.stringify(bad))
    assert.equal(result.error.code, 'tool_result_invalid')
  }
})
